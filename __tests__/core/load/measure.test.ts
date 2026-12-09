import { describe, it, expect, beforeEach } from "vitest";
import { State } from "ts-fsrs";
import "../../setup.js";
import { getDb } from "../../../src/db/client.js";
import { createDeck } from "../../../src/core/deck/deck-service.js";
import { measureLoad, MEASURE_WINDOW_DAYS } from "../../../src/core/load/measure.js";

// Wednesday 2026-12-09: the window is 2026-11-09 (a Monday) to 2026-12-08.
const now = new Date(2026, 11, 9, 9);
const at = (month: number, date: number, hour = 9) => new Date(2026, month, date, hour);
let deckId: string;

async function card(over: { state?: number; inheritedFrom?: string; suspended?: boolean } = {}): Promise<string> {
  const c = await getDb().card.create({
    data: { deckId, front: `Q${Math.random()}`, back: "A", state: over.state ?? State.Review, inheritedFrom: over.inheritedFrom ?? null, suspended: over.suspended ?? false },
  });
  return c.id;
}

async function review(cardId: string, when: Date, responseMs: number | null = 20_000): Promise<void> {
  await getDb().review.create({ data: { cardId, rating: 3, stability: 5, difficulty: 5, elapsedDays: 1, reviewedAt: when, responseMs } });
}

describe("measureLoad", () => {
  beforeEach(async () => {
    deckId = (await createDeck("Measure")).id;
  });

  it("counts the window's reviews over every calendar day, today and before the window left out", async () => {
    const c = await card();
    await review(c, at(10, 8)); // the day before the window
    await review(c, at(10, 9, 0)); // the window's first minute... at midnight
    await review(c, at(11, 8, 23)); // its last day
    await review(c, at(11, 9, 8)); // today
    const m = await measureLoad(now);
    expect(m.from).toBe("2026-11-09");
    expect(m.to).toBe("2026-12-08");
    expect(m.reviews).toBe(2);
    expect(m.reviewsPerDay).toBeCloseTo(2 / MEASURE_WINDOW_DAYS);
    expect(m.studyDays).toBe(2);
  });

  it("counts study days and rest days apart, by Anki's Easy Days", async () => {
    const c = await card();
    await review(c, at(10, 10)); // Tuesday
    await review(c, at(10, 14)); // Saturday
    const weekend = [1, 1, 1, 1, 1, 0, 0];
    const m = await measureLoad(now, weekend);
    expect(m.restDays).toBe(8);
    expect(m.plannedDays).toBe(22);
    expect(m.plannedDaysStudied).toBe(1);
    expect(m.restDaysStudied).toBe(1);
    const none = await measureLoad(now);
    expect(none.restDays).toBe(0);
    expect(none.plannedDaysStudied).toBe(2);
  });

  it("tells new material from splits, and a card first seen before the window from both", async () => {
    const parent = await card();
    const fresh = await card();
    const split = await card({ inheritedFrom: parent });
    await review(parent, at(9, 1));
    await review(parent, at(10, 20));
    await review(fresh, at(10, 20));
    await review(split, at(10, 21));
    const m = await measureLoad(now);
    expect(m.newPerDay).toBeCloseTo(1 / MEASURE_WINDOW_DAYS);
    expect(m.splitsPerDay).toBeCloseTo(1 / MEASURE_WINDOW_DAYS);
  });

  it("caps a long answer time and leaves out a missing one", async () => {
    const c = await card();
    await review(c, at(10, 20), 10 * 60_000);
    await review(c, at(10, 21), 60_000);
    await review(c, at(10, 22), null);
    const m = await measureLoad(now);
    expect(m.secondsPerReview).toBe(180); // (300 + 60) / 2
  });

  it("counts the unsuspended New pool", async () => {
    await card({ state: State.New });
    await card({ state: State.New });
    await card({ state: State.New, suspended: true });
    expect((await measureLoad(now)).unseenCards).toBe(2);
  });
});
