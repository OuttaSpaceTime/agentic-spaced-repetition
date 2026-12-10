import { describe, it, expect } from "vitest";
import { adviseLoad, DEFAULT_ADVICE_RULES, type AdviceInput, type ForecastSummary } from "../../../src/core/load/advice.js";
import type { LoadMeasurement } from "../../../src/core/load/measure.js";

const measured: LoadMeasurement = {
  windowDays: 30,
  from: "2026-11-09",
  to: "2026-12-08",
  reviews: 600,
  reviewsPerDay: 20,
  studyDays: 28,
  plannedDays: 22,
  plannedDaysStudied: 21,
  restDays: 8,
  restDaysStudied: 7,
  secondsPerReview: 40,
  minutesPerDay: 13,
  newPerDay: 3,
  splitsPerDay: 0,
  unseenCards: 200,
};

const f = (newPerDay: number, settlesAt: number, intakePerDay = newPerDay * 0.6): ForecastSummary => ({
  newPerDay,
  nextMonth: settlesAt * 0.7,
  firstYear: settlesAt * 0.9,
  settlesAt,
  settlesPerStudyDay: settlesAt * 1.1,
  intakePerDay,
  heldBackPerDay: 0,
});

const input = (over: Partial<AdviceInput> = {}): AdviceInput => ({
  measured,
  current: f(5, 24),
  higher: f(6, 28),
  lower: f(4, 21),
  settledDays: null,
  reviewsPerDay: 200,
  ...over,
});

describe("adviseLoad", () => {
  it("raises when one more a day settles near the target and nothing stands in the way", () => {
    const a = adviseLoad(input());
    expect(a.verdict).toBe("raise");
    expect(a.suggestNewPerDay).toBe(6);
    expect(a.headline).toBe("Room for more: raise New cards/day in Anki from 5 to 6.");
  });

  it("holds when one more would pass the target", () => {
    const a = adviseLoad(input({ current: f(5, 30), higher: f(6, 36) }));
    expect(a.verdict).toBe("hold");
    expect(a.suggestNewPerDay).toBeNull();
    expect(a.headline).toBe("Keep New cards/day at 5.");
    expect(a.reasons).toEqual(["With 6 a day it would settle at about 36 reviews a day, over your goal of 30."]);
  });

  it("keeps a margin at the edge, so the advice does not flip day to day", () => {
    // 32.5 is under 30 × 1.1 = 33, but not by the margin of 1.
    expect(adviseLoad(input({ higher: f(6, 32.5) })).verdict).toBe("hold");
    expect(adviseLoad(input({ higher: f(6, 31.9) })).verdict).toBe("raise");
  });

  it("holds when the backlog cap, not the limit, decides intake", () => {
    const a = adviseLoad(input({ current: f(5, 24, 2.9), higher: f(6, 25, 3.1) }));
    expect(a.verdict).toBe("hold");
    expect(a.reasons[0]).toBe("Raising it would barely help: once 20 reviews are due, a session takes only 3 new cards, so 6 a day adds just 0.2 cards a day.");
  });

  it("says a gain lost in the noise as none", () => {
    const a = adviseLoad(input({ current: f(5, 24, 2.9), higher: f(6, 25, 2.85) }));
    expect(a.reasons[0]).toBe("Raising it would barely help: once 20 reviews are due, a session takes only 3 new cards, so 6 a day adds no more cards.");
  });

  it("says one day's worth in the singular", () => {
    const a = adviseLoad(input({ measured: { ...measured, unseenCards: 1 }, current: f(5, 24, 1) }));
    expect(a.reasons.join(" ")).toContain("Only 1 new card is left, about 1 day's worth: write more cards first.");
  });

  it("holds while studying too few days, and says so", () => {
    const a = adviseLoad(input({ measured: { ...measured, plannedDaysStudied: 17 } }));
    expect(a.verdict).toBe("hold");
    expect(a.reasons.join(" ")).toContain("You studied on 17 of the last 22 study days; raising waits until it is 19.");
  });

  it("counts the habit over study days, so rest days never stand in the way", () => {
    // Two rest days a week leave 22 study days in 30: 19 of them is enough, though 19 is less than 25 of 30.
    const a = adviseLoad(input({ measured: { ...measured, studyDays: 19, plannedDaysStudied: 19, restDaysStudied: 0 } }));
    expect(a.verdict).toBe("raise");
  });

  it("holds while a change of the limit is still settling", () => {
    const a = adviseLoad(input({ settledDays: 10 }));
    expect(a.verdict).toBe("hold");
    expect(a.reasons.join(" ")).toContain("You changed it 10 days ago, and a change takes about 42 days to show in the load.");
    expect(adviseLoad(input({ settledDays: DEFAULT_ADVICE_RULES.settleDays })).verdict).toBe("raise");
  });

  it("holds when the unseen cards would run out", () => {
    const a = adviseLoad(input({ measured: { ...measured, unseenCards: 9 } }));
    expect(a.verdict).toBe("hold");
    // 9 cards at 3 a day: 3 days, said in days rather than "0 weeks".
    expect(a.reasons.join(" ")).toContain("Only 9 new cards are left, about 3 days' worth: write more cards first.");
  });

  it("eases off when the current limit settles well past the target", () => {
    const a = adviseLoad(input({ current: f(5, 40), lower: f(4, 34), higher: f(6, 46) }));
    expect(a.verdict).toBe("ease");
    expect(a.suggestNewPerDay).toBe(4);
    expect(a.headline).toBe("Lower New cards/day in Anki from 5 to 4.");
  });

  it("does not ease again while the last change is settling, so it never ratchets", () => {
    const a = adviseLoad(input({ current: f(4, 40), lower: f(3, 34), higher: f(5, 46), settledDays: 1 }));
    expect(a.verdict).toBe("hold");
    expect(a.reasons.join(" ")).toContain("You changed it 1 day ago");
  });

  it("eases without a number when one fewer would not lower the load", () => {
    const a = adviseLoad(input({ current: f(0, 40), lower: null, higher: f(1, 41) }));
    expect(a.verdict).toBe("ease");
    expect(a.suggestNewPerDay).toBeNull();
  });

  it("says when the review limit holds reviews back", () => {
    const a = adviseLoad(input({ current: { ...f(5, 24), heldBackPerDay: 12 }, reviewsPerDay: 20 }));
    expect(a.reasons.join(" ")).toContain("Anki's review limit (20 a day) pushes about 12 due reviews a day to later.");
  });

  it("takes its target from the rules", () => {
    const a = adviseLoad(input(), { ...DEFAULT_ADVICE_RULES, targetReviewsPerDay: 20 });
    expect(a.verdict).toBe("hold");
  });
});
