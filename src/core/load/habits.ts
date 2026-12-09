import { Rating, State, type Grade } from "ts-fsrs";
import { getDb } from "../../db/client.js";
import { startOfLocalDay } from "../scheduling/index.js";

/**
 * How the developer rates, by the card's state at the review: what the
 * forecast draws its ratings from. Counts, not shares, so a reader sees what
 * they rest on. A Review card's pass or fail is not drawn from here: FSRS's
 * recall probability decides it (forecast.ts), and `pass` only splits a pass
 * into Hard, Good and Easy.
 */
export interface RatingHabits {
  /** A new card's first rating, Again to Easy. */
  first: Record<Grade, number>;
  /** A rating in the learning or relearning steps, Again to Easy. */
  steps: Record<Grade, number>;
  /** A passed Review card's rating: Hard, Good or Easy (Again is a fail, never drawn). */
  pass: Record<Grade, number>;
  /** The reviews each kind was measured from; a kind under MIN_HABIT_REVIEWS uses the default's counts instead. */
  sampled: { first: number; steps: number; pass: number };
}

/**
 * Below this many reviews of a kind, its habit is the default's: a handful of
 * ratings would make the forecast swing on noise.
 */
export const MIN_HABIT_REVIEWS = 30;

/** How far back the habits look: long enough to fill, short enough to follow a change in how one rates. */
export const HABIT_LOOKBACK_DAYS = 365;

/**
 * Used for a kind with too few reviews: a first rating spread over all four,
 * steps mostly passed, a pass mostly Good. Roughly what a new FSRS user's
 * revlog shows; this deck's own counts replace each as soon as they fill.
 */
export const DEFAULT_HABITS: RatingHabits = {
  first: { [Rating.Again]: 20, [Rating.Hard]: 20, [Rating.Good]: 45, [Rating.Easy]: 15 },
  steps: { [Rating.Again]: 10, [Rating.Hard]: 5, [Rating.Good]: 70, [Rating.Easy]: 15 },
  pass: { [Rating.Again]: 0, [Rating.Hard]: 15, [Rating.Good]: 70, [Rating.Easy]: 15 },
  sampled: { first: 0, steps: 0, pass: 0 },
};

export interface HabitReview {
  cardId: string;
  rating: number;
  /** The card's state before the review (Review.state); null on rows older than the column. */
  state: number | null;
  reviewedAt: Date;
}

function empty(): Record<Grade, number> {
  return { [Rating.Again]: 0, [Rating.Hard]: 0, [Rating.Good]: 0, [Rating.Easy]: 0 };
}

function total(counts: Record<Grade, number>): number {
  return counts[Rating.Again] + counts[Rating.Hard] + counts[Rating.Good] + counts[Rating.Easy];
}

/**
 * The habits in `reviews` (any order) from `since` to before `until`, each kind from the rows
 * that carry the card's state before the review (Review.state): a first
 * rating is a review of a New card, a step one of a Learning or Relearning
 * card, a pass a Review card's Hard, Good or Easy. Rows older than the state
 * column are left out of all three alike, so the three come from one window
 * (the 2026-12-09 review found first ratings drawn from a year and the others
 * from two weeks).
 */
export function habitsFrom(reviews: HabitReview[], since: Date, until: Date = new Date(8.64e15)): RatingHabits {
  const first = empty();
  const steps = empty();
  const pass = empty();
  for (const r of reviews) {
    if (r.reviewedAt < since || r.reviewedAt >= until || r.state == null || r.rating < 1 || r.rating > 4) continue;
    const g = r.rating as Grade;
    if (r.state === State.New) first[g]++;
    else if (r.state === State.Learning || r.state === State.Relearning) steps[g]++;
    else if (r.state === State.Review && g !== Rating.Again) pass[g]++;
  }
  const sampled = { first: total(first), steps: total(steps), pass: total(pass) };
  return {
    first: sampled.first >= MIN_HABIT_REVIEWS ? first : DEFAULT_HABITS.first,
    steps: sampled.steps >= MIN_HABIT_REVIEWS ? steps : DEFAULT_HABITS.steps,
    pass: sampled.pass >= MIN_HABIT_REVIEWS ? pass : DEFAULT_HABITS.pass,
    sampled,
  };
}

/**
 * The deck's habits over the HABIT_LOOKBACK_DAYS local days before today.
 * Today is left out, as the measurement leaves it out: a review today would
 * otherwise change the habits, the forecast's fingerprint with them, and rerun
 * the day's forecast after every session (2026-12-09 review).
 */
export async function measureHabits(now: Date = new Date()): Promise<RatingHabits> {
  const rows = await getDb().review.findMany({ select: { cardId: true, rating: true, state: true, reviewedAt: true } });
  return habitsFrom(rows, startOfLocalDay(now, HABIT_LOOKBACK_DAYS), startOfLocalDay(now));
}
