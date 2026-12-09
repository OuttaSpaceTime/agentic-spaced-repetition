import { describe, it, expect } from "vitest";
import { Rating, State } from "ts-fsrs";
import { DEFAULT_HABITS, habitsFrom, MIN_HABIT_REVIEWS, type HabitReview } from "../../../src/core/load/habits.js";

describe("habitsFrom", () => {
  const at = (d: number) => new Date(2026, 10, d);
  it("falls back to the defaults below the minimum", () => {
    const h = habitsFrom([], at(1));
    expect(h.first).toEqual(DEFAULT_HABITS.first);
    expect(h.sampled).toEqual({ first: 0, steps: 0, pass: 0 });
  });

  it("splits first ratings, steps and passes by the state before the review", () => {
    const rows: HabitReview[] = [];
    for (let i = 0; i < MIN_HABIT_REVIEWS; i++) {
      rows.push({ cardId: `c${i}`, rating: Rating.Good, state: State.New, reviewedAt: at(2) });
      rows.push({ cardId: `c${i}`, rating: Rating.Easy, state: State.Learning, reviewedAt: at(3) });
      rows.push({ cardId: `c${i}`, rating: Rating.Hard, state: State.Review, reviewedAt: at(4) });
      rows.push({ cardId: `c${i}`, rating: Rating.Again, state: State.Review, reviewedAt: at(5) });
    }
    const h = habitsFrom(rows, at(1));
    expect(h.first[Rating.Good]).toBe(MIN_HABIT_REVIEWS);
    expect(h.steps[Rating.Easy]).toBe(MIN_HABIT_REVIEWS);
    expect(h.pass[Rating.Hard]).toBe(MIN_HABIT_REVIEWS);
    expect(h.pass[Rating.Again]).toBe(0);
    expect(h.sampled).toEqual({ first: MIN_HABIT_REVIEWS, steps: MIN_HABIT_REVIEWS, pass: MIN_HABIT_REVIEWS });
  });

  it("leaves out rows after the window's end: today, as the measurement does", () => {
    const rows: HabitReview[] = Array.from({ length: MIN_HABIT_REVIEWS }, (_, i) => ({ cardId: `c${i}`, rating: 3, state: 0, reviewedAt: at(9) }));
    expect(habitsFrom(rows, at(1), at(9)).sampled.first).toBe(0);
    expect(habitsFrom(rows, at(1), at(10)).sampled.first).toBe(MIN_HABIT_REVIEWS);
  });

  it("leaves out rows before the window and rows with no state, for all three alike", () => {
    const rows: HabitReview[] = Array.from({ length: MIN_HABIT_REVIEWS }, (_, i) => ({ cardId: `c${i}`, rating: 3, state: 0, reviewedAt: at(1) }));
    rows.push(...Array.from({ length: MIN_HABIT_REVIEWS }, (_, i) => ({ cardId: `d${i}`, rating: 3, state: null, reviewedAt: at(5) })));
    const h = habitsFrom(rows, at(2));
    expect(h.first).toEqual(DEFAULT_HABITS.first);
    expect(h.sampled.first).toBe(0);
  });
});

