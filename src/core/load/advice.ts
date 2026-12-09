import type { LoadMeasurement } from "./measure.js";

/**
 * The thresholds the advice weighs, in one place, so tuning it is one edit
 * and a test can pass its own.
 */
export interface AdviceRules {
  /** Reviews a day, a calendar day's average as the measurement counts them, the load should settle at. */
  targetReviewsPerDay: number;
  /** Raise only when one more new card a day settles at most this far over the target... */
  raiseTolerance: number;
  /** ...less this many reviews, so a forecast hovering at the edge does not flip the advice day to day. */
  raiseMargin: number;
  /**
   * Raise only when one more a day actually brings this many more new cards a
   * day: with enough due, the backlog's cap of 3 a session decides intake, and
   * the limit no longer does.
   */
  minIntakeGain: number;
  /** Advise easing off when the current limit settles this far over the target. */
  easeTolerance: number;
  /** Raise only after studying this share of the window's study days (rest days apart): a higher load needs the habit first. */
  minStudyShare: number;
  /** Raise only with this many weeks of unseen cards at the current intake. */
  minRunwayWeeks: number;
  /** Wait this long after the new-card limit changed, either way: what a change does shows in the load over weeks. */
  settleDays: number;
}

export const DEFAULT_ADVICE_RULES: AdviceRules = {
  targetReviewsPerDay: 30,
  raiseTolerance: 1.1,
  raiseMargin: 1,
  minIntakeGain: 0.5,
  easeTolerance: 1.25,
  minStudyShare: 25 / 30,
  minRunwayWeeks: 4,
  settleDays: 42,
};

/** One forecast, under one new-card limit, as the advice reads it. */
export interface ForecastSummary {
  /** The daily new-card limit (Anki's "New cards/day") it was run with. */
  newPerDay: number;
  /** Reviews a day (calendar days, skipped ones included) over the next 30 days. */
  nextMonth: number;
  /** Reviews a day over the first year. */
  firstYear: number;
  /** Reviews a day over the forecast's last year: where the load settles. */
  settlesAt: number;
  /** The same, counted over the days studied only: what a day of study holds. */
  settlesPerStudyDay: number;
  /** New cards a day the session rules let in over the first year. */
  intakePerDay: number;
  /** Due reviews a day the daily review limit left for later, over the last year. */
  heldBackPerDay: number;
}

export interface AdviceInput {
  measured: LoadMeasurement;
  current: ForecastSummary;
  /** One more new card a day, or null when there is no forecast for it. */
  higher: ForecastSummary | null;
  /** One fewer, or null at a limit of 0. */
  lower: ForecastSummary | null;
  /** Days since the new-card limit last changed, or null when no change is on record. */
  settledDays: number | null;
  /** The daily review limit, for the held-back warning. */
  reviewsPerDay: number;
}

export type LoadVerdict = "raise" | "hold" | "ease";

export interface LoadAdvice {
  verdict: LoadVerdict;
  /** One sentence, shown as it is. */
  headline: string;
  /** What decided it, or what stands in the way, one clause each. */
  reasons: string[];
  /** The limit to set in Anki, or null to keep it. */
  suggestNewPerDay: number | null;
}

const r0 = (n: number): number => Math.round(n);
const r1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * Raise, hold or ease off the daily new-card limit, from the forecasts and
 * the last weeks. Pure: no database, no clock. It only advises: the limit is
 * Anki's ("New cards/day" in the deck options), which anki-sync mirrors, so
 * nothing here writes it.
 *
 * Ease when the current limit settles well past the target and one fewer
 * would bring it down. Raise when one more card a day still settles near the
 * target, actually lets more in, and nothing stands in the way: studying most
 * days and unseen cards to draw on. Either waits while a change of the limit
 * is still working its way into the load, so following the advice never
 * ratchets the limit a step a day. Otherwise hold, saying what stands in the
 * way.
 *
 * Calibration's verdict is not weighed: it judges /study's rubric (Hard counts
 * as a fail there), not whether the deck can take more cards, and reading it
 * as "too hard" advised easing off a deck settling under its target
 * (2026-12-09 review).
 */
export function adviseLoad(input: AdviceInput, rules: AdviceRules = DEFAULT_ADVICE_RULES): LoadAdvice {
  const { measured, current, higher, lower } = input;
  const target = rules.targetReviewsPerDay;
  const now = current.newPerDay;
  const settles = `New cards/day ${now} settles at about ${r0(current.settlesAt)} reviews a day`;
  const settling = input.settledDays != null && input.settledDays < rules.settleDays;
  const settlingReason = `the limit changed ${input.settledDays} days ago: its load shows over ${rules.settleDays} days`;
  const warnings: string[] = [];
  if (current.heldBackPerDay >= 1) {
    warnings.push(`the review limit (${input.reviewsPerDay} a day) leaves about ${r0(current.heldBackPerDay)} due reviews a day for later`);
  }

  if (current.settlesAt > target * rules.easeTolerance) {
    const reasons = [`${settles}, past your ${target}`];
    if (settling) return { verdict: "hold", headline: `Hold: ${settles}.`, reasons: [...reasons, settlingReason, ...warnings], suggestNewPerDay: null };
    if (lower != null && lower.settlesAt < current.settlesAt) {
      reasons.push(`${lower.newPerDay} a day would settle at about ${r0(lower.settlesAt)}`);
      return { verdict: "ease", headline: `Ease off: set New cards/day in Anki from ${now} to ${lower.newPerDay}.`, reasons: [...reasons, ...warnings], suggestNewPerDay: lower.newPerDay };
    }
    return { verdict: "ease", headline: "Ease off: add no new cards until the load comes down.", reasons: [...reasons, ...warnings], suggestNewPerDay: null };
  }

  const blockers: string[] = [];
  if (higher == null) {
    blockers.push(settles);
  } else if (higher.settlesAt > target * rules.raiseTolerance - rules.raiseMargin) {
    blockers.push(`${higher.newPerDay} a day would settle at about ${r0(higher.settlesAt)}, past your ${target}`);
  } else if (higher.intakePerDay - current.intakePerDay < rules.minIntakeGain) {
    blockers.push(`the backlog cap, not the limit, decides intake: ${higher.newPerDay} a day adds only ${r1(higher.intakePerDay - current.intakePerDay)} new cards a day`);
  }
  const minDays = Math.ceil(rules.minStudyShare * measured.plannedDays);
  if (measured.plannedDaysStudied < minDays) {
    blockers.push(`studied ${measured.plannedDaysStudied} of the last ${measured.plannedDays} study days: raise once it is ${minDays}`);
  }
  if (settling) blockers.push(settlingReason);
  const runwayWeeks = current.intakePerDay > 0 ? measured.unseenCards / current.intakePerDay / 7 : Infinity;
  if (runwayWeeks < rules.minRunwayWeeks) {
    const days = Math.max(0, Math.floor(runwayWeeks * 7));
    const lasts = days < 14 ? `${days} ${days === 1 ? "day" : "days"}` : `${Math.floor(runwayWeeks)} weeks`;
    const pool = measured.unseenCards === 1 ? "1 unseen card lasts" : `${measured.unseenCards} unseen cards last`;
    blockers.push(`${pool} about ${lasts}: write more first`);
  }

  if (blockers.length === 0 && higher != null) {
    return {
      verdict: "raise",
      headline: `Room to learn more: set New cards/day in Anki from ${now} to ${higher.newPerDay}.`,
      reasons: [`${higher.newPerDay} a day would settle at about ${r0(higher.settlesAt)} reviews a day, near your ${target}`, ...warnings],
      suggestNewPerDay: higher.newPerDay,
    };
  }
  return { verdict: "hold", headline: `Hold: ${settles}.`, reasons: [...blockers, ...warnings], suggestNewPerDay: null };
}
