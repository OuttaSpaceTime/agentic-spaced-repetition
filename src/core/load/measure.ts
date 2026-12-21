import { getDb } from "../../db/client.js";
import { NEW_CARD_WHERE } from "../deck/index.js";
import { isRestDay, localDay, startOfLocalDay } from "../scheduling/index.js";
import { introducedIn } from "../study/index.js";

/** The days the measurement looks back over, ending yesterday: today is still under way. */
export const MEASURE_WINDOW_DAYS = 30;

/**
 * A review's answer time counts toward the time spent only up to this: a
 * card left open over lunch would otherwise make a day look an hour long.
 */
export const MAX_COUNTED_RESPONSE_MS = 5 * 60_000;

/** What the last MEASURE_WINDOW_DAYS days held, ending yesterday. */
export interface LoadMeasurement {
  windowDays: number;
  /** Local days, YYYY-MM-DD, first and last of the window. */
  from: string;
  to: string;
  /** Ratings given, learning steps included (Review rows). */
  reviews: number;
  /** `reviews` over every day of the window, studied or not. */
  reviewsPerDay: number;
  /** Days of the window with at least one review, rest days included. */
  studyDays: number;
  /**
   * Days of the window that are not rest days (Easy Days at Minimum in Anki),
   * and how many of those were studied: the habit a higher load needs. Rest
   * days are counted apart, since they bring no new cards and studying on
   * one is a choice, not a lapse in the habit (2026-12-09 review: counted
   * together, a deck with two rest days a week could never reach 25 of 30).
   */
  plannedDays: number;
  plannedDaysStudied: number;
  restDays: number;
  restDaysStudied: number;
  /** Mean answer time of the reviews that carry one (capped at MAX_COUNTED_RESPONSE_MS), or null with none. */
  secondsPerReview: number | null;
  /** `reviewsPerDay` at `secondsPerReview`, or null without a time. */
  minutesPerDay: number | null;
  /** New cards first studied in the window, a day, splits left out: new material. */
  newPerDay: number;
  /**
   * Splits of older cards (Card.inheritedFrom) first studied in the window, a
   * day: they enter as new cards but carry what their parent held. Half of
   * November's first reviews were splits (2026-12-09 review).
   */
  splitsPerDay: number;
  /** Unsuspended New cards: the pool a session's new cards come from (pressure.ts's NEW_CARD_WHERE). */
  unseenCards: number;
}

/** `easyDays` is Anki's Easy Days, as Config mirrors it: which days of the window are rest days. */
export async function measureLoad(now: Date = new Date(), easyDays?: readonly number[]): Promise<LoadMeasurement> {
  const db = getDb();
  const to = startOfLocalDay(now);
  const from = startOfLocalDay(now, MEASURE_WINDOW_DAYS);
  const rows = await db.review.findMany({
    where: { reviewedAt: { gte: from, lt: to } },
    select: { cardId: true, responseMs: true, reviewedAt: true, state: true },
    orderBy: { reviewedAt: "asc" },
  });
  const days = new Set(rows.map((r) => localDay(r.reviewedAt)));
  let plannedDays = 0;
  let plannedDaysStudied = 0;
  let restDaysStudied = 0;
  for (let back = MEASURE_WINDOW_DAYS; back >= 1; back--) {
    // Noon, so the weekday is the local day's whatever the time zone does.
    const day = startOfLocalDay(now, back);
    const noon = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12);
    const studied = days.has(localDay(noon));
    if (isRestDay(easyDays, noon)) {
      if (studied) restDaysStudied++;
    } else {
      plannedDays++;
      if (studied) plannedDaysStudied++;
    }
  }
  const timed = rows.filter((r) => r.responseMs != null && r.responseMs > 0);
  const secondsPerReview =
    timed.length === 0 ? null : timed.reduce((s, r) => s + Math.min(r.responseMs as number, MAX_COUNTED_RESPONSE_MS), 0) / timed.length / 1000;
  const reviewsPerDay = rows.length / MEASURE_WINDOW_DAYS;

  // A card is new in the window when its first review ever falls in it, and it
  // was new then (`introducedIn`).
  const ids = introducedIn(rows);
  const before = new Set(
    (
      await db.review.findMany({
        where: { cardId: { in: ids }, reviewedAt: { lt: from } },
        select: { cardId: true },
        distinct: ["cardId"],
      })
    ).map((r) => r.cardId),
  );
  const firsts = ids.filter((id) => !before.has(id));
  const splits = await db.card.count({ where: { id: { in: firsts }, inheritedFrom: { not: null } } });
  const unseenCards = await db.card.count({ where: NEW_CARD_WHERE });

  return {
    windowDays: MEASURE_WINDOW_DAYS,
    from: localDay(from),
    to: localDay(new Date(to.getTime() - 1)),
    reviews: rows.length,
    reviewsPerDay,
    studyDays: days.size,
    plannedDays,
    plannedDaysStudied,
    restDays: MEASURE_WINDOW_DAYS - plannedDays,
    restDaysStudied,
    secondsPerReview,
    minutesPerDay: secondsPerReview == null ? null : (reviewsPerDay * secondsPerReview) / 60,
    newPerDay: (firsts.length - splits) / MEASURE_WINDOW_DAYS,
    splitsPerDay: splits / MEASURE_WINDOW_DAYS,
    unseenCards,
  };
}
