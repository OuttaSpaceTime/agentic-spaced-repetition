import { MIN_NEW_PER_SESSION } from "../deck/index.js";
import type { DailyLimits } from "../scheduling/index.js";

/**
 * What decides how many new cards a session may queue. Every count is the
 * caller's: `startSession` reads them from the deck, the load forecast
 * (core/load) from its simulated day, so both follow the one rule below.
 */
export interface NewAllowanceInput {
  /** A rest day (Easy Days at Minimum) brings no new cards: study ahead borrows them instead. */
  restDay: boolean;
  limits: DailyLimits;
  /** New cards studied today, as Anki counts them (today holds their first review). */
  newToday: number;
  /** New cards the rest days before today borrowed and today gives back (`newBorrowedToday`). */
  borrowed: number;
  /** The session's size: due reviews fill it first (`maxReviewCardsPerSession`). */
  sessionSize: number;
  /** The session's own cap on new cards (`maxNewCardsPerSession`, or the backlog's cap from pressure.ts). */
  sessionMaxNew: number;
  /** Cards already in the session's review queue (learning steps included). */
  reviewsQueued: number;
  /** Review-state cards due now, all of them, not only those queued. */
  dueReviews: number;
  /** Reviews the day's review limit still allows (`reviewsPerDay` less today's, as Anki counts them). */
  reviewBudget: number;
}

/**
 * The new cards a session may queue: they fill the session up to its size and
 * never fewer than MIN_NEW_PER_SESSION, so 30 due make 30 + 3 and 8 due make
 * 8 + 22. The day's limit caps both, floor included, and the session's own cap
 * (the backlog's, at warn or pause) caps that. With
 * `newCardsIgnoreReviewLimit` off (Anki's default), new cards count toward the
 * review limit and get only what every due review leaves, so a backlog keeps
 * them out.
 *
 * Moved out of `startSession` (2026-12-09) so the load forecast simulates the
 * very rule sessions apply, not a copy that drifts from it.
 */
export function newCardAllowance(input: NewAllowanceInput): number {
  const dailyNewLeft = input.restDay ? 0 : Math.max(0, input.limits.newPerDay - input.newToday - input.borrowed);
  const fill = Math.max(MIN_NEW_PER_SESSION, input.sessionSize - input.reviewsQueued);
  let maxNew = Math.min(input.sessionMaxNew, fill, dailyNewLeft);
  if (!input.limits.newCardsIgnoreReviewLimit) maxNew = Math.min(maxNew, Math.max(0, input.reviewBudget - input.dueReviews));
  return Math.max(0, maxNew);
}
