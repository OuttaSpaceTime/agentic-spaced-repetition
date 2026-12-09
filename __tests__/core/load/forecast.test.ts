import { describe, it, expect } from "vitest";
import { Rating, State } from "ts-fsrs";
import { averageOver, seededRandom, simulateLoad, type IntakePolicy } from "../../../src/core/load/forecast.js";
import { DEFAULT_HABITS } from "../../../src/core/load/habits.js";
import { sessionIntake } from "../../../src/core/load/intake.js";
import type { StudySettings } from "../../../src/core/study/session-service.js";
import type { SchedulableCard } from "../../../src/core/scheduling/scheduler.js";

const start = new Date(2026, 11, 9, 7);
const fixed =
  (newCards: number, reviewBudget = 1000): IntakePolicy =>
  () => ({ newCards, reviewBudget });

const reviewCardDue = (daysAgo: number, stability: number): SchedulableCard => ({
  due: new Date(start.getTime() - 3600_000),
  stability,
  difficulty: 5,
  reps: 3,
  lapses: 0,
  state: State.Review,
  lastReview: new Date(start.getTime() - daysAgo * 86_400_000),
  interval: daysAgo,
  learningStep: 0,
});

const settings = (over: Partial<StudySettings["limits"]> = {}, easyDays?: number[]): StudySettings => ({
  params: { requestRetention: 0.9, easyDays },
  limits: { newPerDay: 5, reviewsPerDay: 200, newCardsIgnoreReviewLimit: false, ...over },
  sessionSize: 30,
  sessionMaxNew: 30,
});

describe("simulateLoad", () => {
  it("repeats exactly for a seed", async () => {
    const run = () => simulateLoad({ cards: [], params: {}, habits: DEFAULT_HABITS, intake: fixed(3), start, days: 60, seed: 7 });
    expect(await run()).toEqual(await run());
  });

  it("counts every rating of a new card, its learning steps included", async () => {
    const days = await simulateLoad({ cards: [], params: {}, habits: DEFAULT_HABITS, intake: fixed(4), start, days: 1, seed: 1 });
    expect(days[0]?.newCards).toBe(4);
    // 1m and 10m steps: at least two ratings a card on its first day unless rated Easy.
    expect(days[0]?.reviews).toBeGreaterThanOrEqual(4);
  });

  it("an empty deck with no intake asks nothing", async () => {
    const days = await simulateLoad({ cards: [], params: {}, habits: DEFAULT_HABITS, intake: fixed(0), start, days: 30, seed: 1 });
    expect(days.every((d) => d.reviews === 0 && d.newCards === 0)).toBe(true);
  });

  it("holds back reviews past the day's limit, lowest recall first", async () => {
    const cards = [reviewCardDue(30, 5), reviewCardDue(30, 5), reviewCardDue(30, 5)];
    const days = await simulateLoad({ cards, params: {}, habits: DEFAULT_HABITS, intake: fixed(0, 1), start, days: 1, seed: 1 });
    expect(days[0]?.heldBack).toBe(2);
  });

  it("asks more reviews at a higher requested retention", async () => {
    const run = (requestRetention: number) =>
      simulateLoad({ cards: [], params: { requestRetention }, habits: DEFAULT_HABITS, intake: fixed(5), start, days: 240, seed: 3 });
    const low = averageOver(await run(0.8), 120, 240, (d) => d.reviews) as number;
    const high = averageOver(await run(0.95), 120, 240, (d) => d.reviews) as number;
    expect(high).toBeGreaterThan(low * 1.2);
  });

  it("does not touch the cards it is given", async () => {
    const card = reviewCardDue(30, 5);
    const copy = { ...card };
    await simulateLoad({ cards: [card], params: {}, habits: DEFAULT_HABITS, intake: fixed(0), start, days: 5, seed: 1 });
    expect(card).toEqual(copy);
  });

  it("passes Review cards with the recall it is given", async () => {
    const cards = Array.from({ length: 200 }, () => reviewCardDue(10, 10));
    const days = await simulateLoad({
      cards,
      params: {},
      // Relearning steps always passed, so each card takes exactly two ratings.
      habits: { ...DEFAULT_HABITS, steps: { [Rating.Again]: 0, [Rating.Hard]: 0, [Rating.Good]: 1, [Rating.Easy]: 0 } },
      intake: fixed(0),
      start,
      days: 1,
      seed: 1,
      recall: () => 0,
    });
    // Every one fails, so every one comes back for its relearning step the same day.
    expect(days[0]?.reviews).toBe(400);
  });

  it("scales forgetting by the recall factor", async () => {
    const cards = Array.from({ length: 400 }, () => reviewCardDue(10, 10));
    const run = (recallFactor: number) =>
      simulateLoad({ cards, params: {}, habits: DEFAULT_HABITS, intake: fixed(0), start, days: 1, seed: 2, recall: () => 0.5, recallFactor });
    // With R = 0.5, a factor of 0.5 forgets a quarter, 1.5 three quarters: each fail adds a relearning step.
    const fewer = (await run(0.5))[0]?.reviews as number;
    const more = (await run(1.5))[0]?.reviews as number;
    expect(fewer).toBeLessThan(550);
    expect(more).toBeGreaterThan(650);
  });

  it("skips days at the study share, and the same days for every intake", async () => {
    const run = (n: number) => simulateLoad({ cards: [], params: {}, habits: DEFAULT_HABITS, intake: fixed(n), start, days: 400, seed: 5, studyShare: 0.7 });
    const a = await run(3);
    const b = await run(6);
    const share = a.filter((d) => !d.skipped).length / a.length;
    expect(share).toBeGreaterThan(0.62);
    expect(share).toBeLessThan(0.78);
    expect(a.map((d) => d.skipped)).toEqual(b.map((d) => d.skipped));
    expect(a.filter((d) => d.skipped).every((d) => d.reviews === 0 && d.newCards === 0)).toBe(true);
  });

  it("skips rest days at their own share, apart from study days", async () => {
    // Saturday and Sunday rest; never studied on a rest day, always on a study day.
    const params = { easyDays: [1, 1, 1, 1, 1, 0, 0] };
    const days = await simulateLoad({ cards: [], params, habits: DEFAULT_HABITS, intake: fixed(2), start, days: 70, seed: 3, studyShare: 1, restDayShare: 0 });
    const weekday = (d: number) => new Date(2026, 11, 9 + d).getDay();
    days.forEach((d, i) => expect(d.skipped, `day ${i}`).toBe(weekday(i) === 0 || weekday(i) === 6));
  });

  it("follows the learning steps it is given", async () => {
    const run = (learningSteps: string[]) =>
      simulateLoad({ cards: [], params: { learningSteps: learningSteps as never }, habits: DEFAULT_HABITS, intake: fixed(5), start, days: 1, seed: 4 });
    const none = (await run([]))[0]?.reviews as number;
    const three = (await run(["1m", "10m", "30m"]))[0]?.reviews as number;
    expect(three).toBeGreaterThan(none);
  });

  it("follows the FSRS weights it is given", async () => {
    const run = (weights?: number[]) =>
      simulateLoad({ cards: [], params: weights ? { weights } : {}, habits: DEFAULT_HABITS, intake: fixed(5), start, days: 200, seed: 6 });
    // A first stability ten times larger spaces every card out: far fewer reviews.
    const base = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
    const slow = base.map((w, i) => (i < 4 ? w * 10 : w));
    const a = averageOver(await run(base), 100, 200, (d) => d.reviews) as number;
    const b = averageOver(await run(slow), 100, 200, (d) => d.reviews) as number;
    expect(b).toBeLessThan(a);
  });

  it("counts a learning step in the backlog only once its time has come", async () => {
    const seen: number[] = [];
    const step: SchedulableCard = { ...reviewCardDue(1, 1), state: State.Learning, due: new Date(2026, 11, 9, 20) };
    await simulateLoad({
      cards: [step],
      params: {},
      habits: DEFAULT_HABITS,
      intake: ({ backlog }) => (seen.push(backlog), { newCards: 0, reviewBudget: 100 }),
      start,
      days: 1,
      seed: 1,
    });
    expect(seen).toEqual([0]);
  });
});

describe("sessionIntake", () => {
  const day = (d: number) => new Date(2026, 11, 7 + d, 8); // 2026-12-07 is a Monday

  it("takes the daily limit with room, the floor at the backlog's warn, none at pause", () => {
    const intake = sessionIntake(settings());
    expect(intake({ day: day(0), dueReviews: 5, backlog: 5 }).newCards).toBe(5);
    expect(intake({ day: day(0), dueReviews: 25, backlog: 25 }).newCards).toBe(3);
    expect(intake({ day: day(0), dueReviews: 60, backlog: 60 }).newCards).toBe(0);
  });

  it("brings none on a rest day from Anki's Easy Days", () => {
    const intake = sessionIntake(settings({}, [1, 1, 1, 1, 1, 0, 0]));
    expect(intake({ day: day(0), dueReviews: 0, backlog: 0 }).newCards).toBe(5);
    expect(intake({ day: day(5), dueReviews: 0, backlog: 0 }).newCards).toBe(0);
  });

  it("weighs another limit without touching the rest", () => {
    expect(sessionIntake(settings(), 7)({ day: day(0), dueReviews: 0, backlog: 0 }).newCards).toBe(7);
    expect(sessionIntake(settings(), 0)({ day: day(0), dueReviews: 0, backlog: 0 }).newCards).toBe(0);
  });

  it("fills past the review limit's held-back cards when new cards ignore it", () => {
    // 15 due, 10 allowed: the session queues 10 reviews and fills 20 new, under the day's 30.
    const intake = sessionIntake({ ...settings({ reviewsPerDay: 10, newCardsIgnoreReviewLimit: true, newPerDay: 30 }), sessionMaxNew: 30 });
    expect(intake({ day: day(0), dueReviews: 15, backlog: 15 }).newCards).toBe(20);
  });

  it("passes the review limit through", () => {
    expect(sessionIntake(settings({ reviewsPerDay: 50 }))({ day: day(0), dueReviews: 0, backlog: 0 }).reviewBudget).toBe(50);
  });
});

describe("seededRandom", () => {
  it("stays in [0, 1)", () => {
    const r = seededRandom(42);
    for (let i = 0; i < 1000; i++) {
      const v = r();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
