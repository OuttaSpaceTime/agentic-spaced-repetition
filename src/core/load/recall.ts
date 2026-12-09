import { State } from "ts-fsrs";
import { getDb } from "../../db/client.js";
import { getRetrievability, localDay, startOfLocalDay, type SchedulerParams } from "../scheduling/index.js";

/** How far back recall is compared with the model: recent enough to follow the weights Anki last fitted. */
export const RECALL_LOOKBACK_DAYS = 90;
/** Below this many reviews the factor stays 1: the model is taken as it is. */
export const MIN_RECALL_REVIEWS = 50;
/** The factor's bounds: a measurement can tilt the model, never overturn it. */
export const RECALL_FACTOR_MIN = 0.5;
export const RECALL_FACTOR_MAX = 2;

/**
 * How the developer's recall compares with what FSRS predicts for them: the
 * forecast scales the model's chance of forgetting by `factor`
 * (p = 1 − factor·(1 − R)), so a deck forgotten less than predicted asks
 * fewer relearning steps. A pass is Hard, Good or Easy, as FSRS and Anki
 * count recall. Calibration's true retention (reports/calibration.ts) counts
 * Hard as a fail, deliberately, for /study's rubric; read as recall it says
 * 73% where FSRS's own measure says 93%, and a forecast built on it doubled
 * the relearning (2026-12-09 review).
 */
export interface RecallCheck {
  reviews: number;
  /** Mean recall FSRS predicted at those reviews. */
  predicted: number | null;
  /** The share passed (Hard or better). */
  observed: number | null;
  factor: number;
}

export interface RecallReview {
  cardId: string;
  rating: number;
  /** The card's stability after the review, as the Review row keeps it. */
  stability: number;
  /** Whole days since the card's previous review. */
  elapsedDays: number;
  state: number | null;
  reviewedAt: Date;
}

/**
 * Compares, for each Review-state review from `since` to before `until`, at least a day after
 * the card's last (one a card a local day, as calibration counts), the recall
 * FSRS predicted from the stability the previous review left with whether it
 * passed. A row with no state counts as a review once its card has a previous
 * one: rows older than the state column cannot say more.
 */
export function recallFrom(rows: RecallReview[], params: SchedulerParams, since: Date, until: Date = new Date(8.64e15)): RecallCheck {
  const sorted = [...rows].sort((a, b) => a.reviewedAt.getTime() - b.reviewedAt.getTime());
  const prev = new Map<string, RecallReview>();
  const seen = new Set<string>();
  let n = 0;
  let predicted = 0;
  let passed = 0;
  for (const r of sorted) {
    const p = prev.get(r.cardId);
    const key = `${r.cardId}:${localDay(r.reviewedAt)}`;
    const isReview = r.state == null || r.state === State.Review;
    const inWindow = r.reviewedAt >= since && r.reviewedAt < until;
    if (p != null && p.stability > 0 && r.elapsedDays >= 1 && isReview && inWindow && !seen.has(key)) {
      const card = { state: State.Review, stability: p.stability, difficulty: 5, reps: 1, lapses: 0, due: r.reviewedAt, lastReview: p.reviewedAt, interval: 1, learningStep: 0 };
      const R = getRetrievability(card, r.reviewedAt, params);
      if (Number.isFinite(R)) {
        n++;
        predicted += R;
        if (r.rating >= 2) passed++;
      }
    }
    seen.add(key);
    prev.set(r.cardId, r);
  }
  if (n < MIN_RECALL_REVIEWS) {
    return { reviews: n, predicted: n === 0 ? null : predicted / n, observed: n === 0 ? null : passed / n, factor: 1 };
  }
  const meanPredicted = predicted / n;
  const observed = passed / n;
  const raw = meanPredicted >= 1 ? 1 : (1 - observed) / (1 - meanPredicted);
  return { reviews: n, predicted: meanPredicted, observed, factor: Math.min(RECALL_FACTOR_MAX, Math.max(RECALL_FACTOR_MIN, raw)) };
}

/** Over the RECALL_LOOKBACK_DAYS local days before today: today is left out, as for the habits (habits.ts says why). */
export async function measureRecall(params: SchedulerParams, now: Date = new Date()): Promise<RecallCheck> {
  const rows = await getDb().review.findMany({
    select: { cardId: true, rating: true, stability: true, elapsedDays: true, state: true, reviewedAt: true },
  });
  return recallFrom(rows, params, startOfLocalDay(now, RECALL_LOOKBACK_DAYS), startOfLocalDay(now));
}
