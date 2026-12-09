import { describe, it, expect } from "vitest";
import { newCardAllowance, type NewAllowanceInput } from "../../../src/core/study/new-allowance.js";

const base: NewAllowanceInput = {
  restDay: false,
  limits: { newPerDay: 5, reviewsPerDay: 50, newCardsIgnoreReviewLimit: false },
  newToday: 0,
  borrowed: 0,
  sessionSize: 30,
  sessionMaxNew: 30,
  reviewsQueued: 0,
  dueReviews: 0,
  reviewBudget: 50,
};

describe("newCardAllowance", () => {
  it("fills the session up to the daily limit", () => {
    expect(newCardAllowance({ ...base, reviewsQueued: 8, dueReviews: 8 })).toBe(5);
  });

  it("keeps the floor of 3 when reviews fill the session", () => {
    expect(newCardAllowance({ ...base, reviewsQueued: 30, dueReviews: 30 })).toBe(3);
  });

  it("caps the floor by what the day has left", () => {
    expect(newCardAllowance({ ...base, newToday: 4, reviewsQueued: 30, dueReviews: 30 })).toBe(1);
    expect(newCardAllowance({ ...base, limits: { ...base.limits, newPerDay: 2 }, reviewsQueued: 30, dueReviews: 30 })).toBe(2);
  });

  it("takes the borrowed cards off the day", () => {
    expect(newCardAllowance({ ...base, borrowed: 4 })).toBe(1);
  });

  it("brings none on a rest day", () => {
    expect(newCardAllowance({ ...base, restDay: true })).toBe(0);
  });

  it("follows the session's own cap (the backlog's)", () => {
    expect(newCardAllowance({ ...base, sessionMaxNew: 3 })).toBe(3);
    expect(newCardAllowance({ ...base, sessionMaxNew: 0 })).toBe(0);
  });

  it("counts new cards toward the review limit unless they ignore it", () => {
    expect(newCardAllowance({ ...base, reviewBudget: 32, dueReviews: 30, reviewsQueued: 30 })).toBe(2);
    expect(newCardAllowance({ ...base, reviewBudget: 32, dueReviews: 30, reviewsQueued: 30, limits: { ...base.limits, newCardsIgnoreReviewLimit: true } })).toBe(3);
  });
});
