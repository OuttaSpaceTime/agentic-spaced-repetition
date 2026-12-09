import { describe, it, expect, beforeEach } from "vitest";
import { State } from "ts-fsrs";
import "../../setup.js";
import { getDb } from "../../../src/db/client.js";
import { checkLoad } from "../../../src/core/load/load-check.js";
import { createDeck } from "../../../src/core/deck/deck-service.js";

const now = new Date(2026, 11, 9, 9);
const quick = { now, forecastDays: 60, forecastRuns: 1 };

async function seedDeck(): Promise<void> {
  const db = getDb();
  const deck = await createDeck("Load");
  for (let i = 0; i < 20; i++) {
    await db.card.create({
      data: {
        deckId: deck.id,
        front: `Q${i}`,
        back: `A${i}`,
        state: i < 5 ? State.New : State.Review,
        stability: i < 5 ? 0 : 5 + i,
        difficulty: 5,
        reps: i < 5 ? 0 : 3,
        due: new Date(now.getTime() + (i - 10) * 86_400_000),
        lastReview: i < 5 ? null : new Date(now.getTime() - 10 * 86_400_000),
        interval: 10,
      },
    });
  }
  await db.config.create({ data: { id: "default", newPerDay: 5, reviewsPerDay: 50 } });
}

describe("checkLoad", () => {
  beforeEach(seedDeck);

  it("measures, forecasts three limits and advises", async () => {
    const r = await checkLoad(quick);
    expect(r.day).toBe("2026-12-09");
    expect(r.measured.unseenCards).toBe(5);
    expect(r.forecasts.map((f) => f.newPerDay)).toEqual([4, 5, 6]);
    expect(r.current.newPerDay).toBe(5);
    expect(["raise", "hold", "ease"]).toContain(r.advice.verdict);
    for (const f of r.forecasts) expect(Number.isFinite(f.settlesAt)).toBe(true);
  });

  it("keeps the day's forecast and reuses it", async () => {
    const first = await checkLoad(quick);
    const row = await getDb().loadForecast.findUnique({ where: { day: "2026-12-09" } });
    expect(row).not.toBeNull();
    const second = await checkLoad(quick);
    expect(second.forecasts).toEqual(first.forecasts);
    const again = await getDb().loadForecast.findUnique({ where: { day: "2026-12-09" } });
    expect(again?.ranAt.getTime()).toBe(row?.ranAt.getTime());
  });

  it("keeps the day's forecast through a review today", async () => {
    await checkLoad(quick);
    const before = await getDb().loadForecast.findUnique({ where: { day: "2026-12-09" } });
    const card = await getDb().card.findFirst({ where: { state: State.Review } });
    await getDb().review.create({ data: { cardId: card?.id as string, rating: 3, state: State.Review, stability: 9, difficulty: 5, elapsedDays: 3, reviewedAt: new Date(now.getTime() + 3600_000) } });
    await checkLoad({ ...quick, now: new Date(now.getTime() + 2 * 3600_000) });
    const after = await getDb().loadForecast.findUnique({ where: { day: "2026-12-09" } });
    expect(after?.fingerprint).toBe(before?.fingerprint);
    expect(after?.ranAt.getTime()).toBe(before?.ranAt.getTime());
  });

  it("shares one run between two checks at once", async () => {
    const [a, b] = await Promise.all([checkLoad(quick), checkLoad(quick)]);
    expect(b.forecasts).toEqual(a.forecasts);
    expect(await getDb().loadForecast.count()).toBe(1);
  });

  it("runs again when an Anki setting changes: weights, steps, Easy Days, limits", async () => {
    const db = getDb();
    const print = async () => (await db.loadForecast.findUnique({ where: { day: "2026-12-09" } }))?.fingerprint;
    await checkLoad(quick);
    const changes = [
      { fsrsWeights: JSON.stringify([0.3, 1.2, 2.3, 8.3, 6.4, 0.83, 3.0, 0.001, 1.87, 0.17, 0.8, 1.48, 0.06, 0.26, 1.65, 0.6, 1.87, 0.54, 0.09, 0.07, 0.15]) },
      { learningSteps: "1m,10m,1h" },
      { easyDays: "[1,1,1,1,1,0,0]" },
      { newPerDay: 7 },
      { reviewsPerDay: 20 },
    ];
    let last = await print();
    for (const data of changes) {
      await db.config.update({ where: { id: "default" }, data });
      await checkLoad(quick);
      const next = await print();
      expect(next, JSON.stringify(data)).not.toBe(last);
      last = next;
    }
  });

  it("runs again when an FSRS setting from Anki changes", async () => {
    await checkLoad(quick);
    const before = await getDb().loadForecast.findUnique({ where: { day: "2026-12-09" } });
    await getDb().config.update({ where: { id: "default" }, data: { requestRetention: 0.97 } });
    const r = await checkLoad(quick);
    const after = await getDb().loadForecast.findUnique({ where: { day: "2026-12-09" } });
    expect(after?.fingerprint).not.toBe(before?.fingerprint);
    expect(r.settings.requestRetention).toBe(0.97);
  });

  it("counts the days since the new-card limit changed", async () => {
    const db = getDb();
    const row = (day: string, newPerDay: number) => ({ day, fingerprint: "x", settings: JSON.stringify({ newPerDay }), forecasts: "[]" });
    await db.loadForecast.create({ data: row("2026-11-20", 4) });
    await db.loadForecast.create({ data: row("2026-11-25", 5) });
    // Changed by 11-25 at the latest, the first day on record with 5.
    expect((await checkLoad(quick)).settledDays).toBe(14);
  });

  it("counts a change on record only the day before as 0 days settled", async () => {
    await getDb().loadForecast.create({ data: { day: "2026-12-08", fingerprint: "x", settings: JSON.stringify({ newPerDay: 4 }), forecasts: "[]" } });
    expect((await checkLoad(quick)).settledDays).toBe(0);
  });

  it("knows of no change with no history", async () => {
    expect((await checkLoad(quick)).settledDays).toBeNull();
  });

  it("takes the target from the rules", async () => {
    const r = await checkLoad({ ...quick, rules: { targetReviewsPerDay: 12 } });
    expect(r.rules.targetReviewsPerDay).toBe(12);
  });
});
