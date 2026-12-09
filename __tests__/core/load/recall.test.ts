import { describe, it, expect } from "vitest";
import { State } from "ts-fsrs";
import { MIN_RECALL_REVIEWS, RECALL_FACTOR_MAX, RECALL_FACTOR_MIN, recallFrom, type RecallReview } from "../../../src/core/load/recall.js";

const day = 86_400_000;
const t0 = new Date(2026, 9, 1, 9).getTime();

/** `n` cards, each reviewed once to stability 10, then again `gap` days later with `rating`. */
function pairs(n: number, gap: number, rating: (i: number) => number): RecallReview[] {
  const rows: RecallReview[] = [];
  for (let i = 0; i < n; i++) {
    rows.push({ cardId: `c${i}`, rating: 3, stability: 10, elapsedDays: 0, state: State.New, reviewedAt: new Date(t0) });
    rows.push({ cardId: `c${i}`, rating: rating(i), stability: 12, elapsedDays: gap, state: State.Review, reviewedAt: new Date(t0 + gap * day) });
  }
  return rows;
}

describe("recallFrom", () => {
  it("keeps the model as it is below the minimum of reviews", () => {
    const r = recallFrom(pairs(MIN_RECALL_REVIEWS - 1, 10, () => 1), {}, new Date(t0));
    expect(r.factor).toBe(1);
    expect(r.reviews).toBe(MIN_RECALL_REVIEWS - 1);
  });

  it("counts Hard as recalled, as FSRS does", () => {
    const r = recallFrom(pairs(100, 10, () => 2), {}, new Date(t0));
    expect(r.observed).toBe(1);
    expect(r.factor).toBe(RECALL_FACTOR_MIN);
  });

  it("measures the gap between predicted and observed forgetting", () => {
    // At 10 days on stability 10, FSRS predicts recall of 0.9 (stability is the 90% interval).
    const r = recallFrom(pairs(100, 10, (i) => (i < 20 ? 1 : 3)), {}, new Date(t0));
    expect(r.predicted).toBeCloseTo(0.9, 2);
    expect(r.observed).toBeCloseTo(0.8, 5);
    expect(r.factor).toBeCloseTo(2, 1);
  });

  it("bounds the factor", () => {
    const r = recallFrom(pairs(100, 10, () => 1), {}, new Date(t0));
    expect(r.factor).toBe(RECALL_FACTOR_MAX);
  });

  it("leaves out learning steps and reviews before the window", () => {
    const rows = pairs(100, 10, () => 1).map((r) => (r.state === State.Review ? { ...r, state: State.Relearning } : r));
    expect(recallFrom(rows, {}, new Date(t0)).reviews).toBe(0);
    expect(recallFrom(pairs(100, 10, () => 1), {}, new Date(t0 + 20 * day)).reviews).toBe(0);
  });
});
