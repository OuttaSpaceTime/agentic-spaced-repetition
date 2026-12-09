import { Rating, State, type Grade } from "ts-fsrs";
import {
  createNewFsrsCard,
  getRetrievability,
  isRestDay,
  reviewCard,
  startOfLocalDay,
  type ReviewResult,
  type SchedulableCard,
  type SchedulerParams,
} from "../scheduling/index.js";
import type { RatingHabits } from "./habits.js";

/**
 * What a simulated day lets in, from the deck's counts that morning: the
 * session rules (intake.ts) by default, any rule in a test or a what-if.
 */
export type IntakePolicy = (day: {
  day: Date;
  /** Review-state cards due today. */
  dueReviews: number;
  /** Every non-New card due at the session, learning steps included: the backlog pressure.ts counts (dueClause). */
  backlog: number;
}) => {
  /** New cards the day takes in. */
  newCards: number;
  /** Review-state cards the day may review (Anki's review limit); learning steps are never limited. */
  reviewBudget: number;
};

export interface ForecastInput {
  /** The deck as it stands: every unsuspended card past New (new cards come from `intake`). */
  cards: SchedulableCard[];
  /** The scheduler's inputs, as Config mirrors them from Anki. */
  params: SchedulerParams;
  habits: RatingHabits;
  intake: IntakePolicy;
  /** The first simulated day is the one holding `start`. */
  start: Date;
  days: number;
  seed: number;
  /** The local hour the day's session runs at: cards due later that day wait for its steps' loop. */
  sessionHour?: number;
  /**
   * The model's chance of forgetting is scaled by this (recall.ts): below 1
   * the developer forgets less than FSRS predicts, above 1 more. Default 1.
   */
  recallFactor?: number;
  /**
   * The share of study days studied (days that are not rest days, as measured).
   * A day is skipped with the rest's chance, from its own seeded draw, so every
   * limit compared skips the same days; a skipped day takes nothing in and
   * leaves what is due for the next. Default 1, every day.
   */
  studyShare?: number;
  /**
   * The same for rest days (Easy Days at Minimum, from `params.easyDays`): a
   * rest day brings no new cards whatever (intake.ts), and is studied, its
   * due reviews only, at this share. Default 1.
   */
  restDayShare?: number;
  /** The FSRS step and recall, injectable for tests; the deck's own by default. */
  review?: (card: SchedulableCard, rating: Grade, now: Date, params: SchedulerParams) => ReviewResult;
  recall?: (card: SchedulableCard, now: Date, params: SchedulerParams) => number;
}

export interface ForecastDay {
  /** Ratings given, learning steps included: what the Review table would hold. */
  reviews: number;
  newCards: number;
  /** Review-state cards due that the review limit left for later. */
  heldBack: number;
  /** A day not studied (studyShare, or restDayShare on a rest day). */
  skipped: boolean;
}

/**
 * Ratings a card may take in one day: past this, a card failing its steps
 * again and again (a draw the habits make unlikely, never impossible) stops
 * for the day instead of looping on.
 */
const MAX_RATINGS_A_DAY = 12;

/** Simulated days between yields to the event loop, so the app server keeps answering while a forecast runs. */
const DAYS_PER_YIELD = 7;

/** mulberry32: small, fast and seeded, so a forecast repeats exactly. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function draw(counts: Record<Grade, number>, rnd: () => number, from: Grade[]): Grade {
  const sum = from.reduce((s, g) => s + counts[g], 0);
  if (sum <= 0) return Rating.Good;
  let r = rnd() * sum;
  for (const g of from) {
    r -= counts[g];
    if (r < 0) return g;
  }
  return from[from.length - 1] as Grade;
}

const ALL: Grade[] = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];
const PASSES: Grade[] = [Rating.Hard, Rating.Good, Rating.Easy];

/**
 * Replays the deck day by day under the real scheduler: each morning the
 * intake rule says how many new cards come in and how many reviews the limit
 * allows; every card due by the day's end is rated (lowest recall first, as
 * `startSession` ranks them), its learning steps looped through the same day.
 * A Review card passes with the probability FSRS gives it (the model's own
 * forgetting curve, the one its intervals aim at the requested retention
 * with); every other rating is drawn from the developer's habits.
 *
 * Days are skipped at the measured rates (studyShare, restDayShare), so its
 * averages are per calendar day, like the measurement's. What it leaves out, on purpose:
 * studying ahead on rest days and what that borrows (rest days take no new
 * cards and review what is due), several sessions a day (one, at
 * `sessionHour`), and cards deleted, split or suspended later. Pure: no
 * database, no clock.
 */
export async function simulateLoad(input: ForecastInput): Promise<ForecastDay[]> {
  const review = input.review ?? ((c, g, now, p) => reviewCard(c, g, now, p));
  const recall = input.recall ?? ((c, now, p) => getRetrievability(c, now, p));
  const factor = input.recallFactor ?? 1;
  const passChance = (c: SchedulableCard, now: Date): number => 1 - factor * (1 - recall(c, now, input.params));
  const rnd = seededRandom(input.seed);
  // Its own stream, so the days skipped do not depend on how many ratings came before.
  const skipRnd = seededRandom(input.seed ^ 0x9e3779b9);
  const clampShare = (x: number | undefined): number => Math.min(1, Math.max(0, x ?? 1));
  const studyShare = clampShare(input.studyShare);
  const restDayShare = clampShare(input.restDayShare);
  const hour = input.sessionHour ?? 8;
  const cards: SchedulableCard[] = input.cards.map((c) => ({ ...c }));
  const out: ForecastDay[] = [];

  for (let d = 0; d < input.days; d++) {
    if (d > 0 && d % DAYS_PER_YIELD === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const dayStart = startOfLocalDay(input.start, -d);
    const dayEnd = new Date(startOfLocalDay(input.start, -(d + 1)).getTime() - 1);
    const session = new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate(), hour);

    const due: number[] = [];
    let dueReviews = 0;
    let backlog = 0;
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i] as SchedulableCard;
      if (c.state === State.New || c.due > dayEnd) continue;
      due.push(i);
      if (c.state === State.Review) dueReviews++;
      // As dueClause: a Review card due any time today, a step only once its time has come.
      if (c.state === State.Review || c.due <= session) backlog++;
    }
    if (skipRnd() >= (isRestDay(input.params.easyDays, session) ? restDayShare : studyShare)) {
      out.push({ reviews: 0, newCards: 0, heldBack: dueReviews, skipped: true });
      continue;
    }
    const { newCards, reviewBudget } = input.intake({ day: session, dueReviews, backlog });

    // Lowest recall first, so a limit holds back the cards that lose least by waiting.
    const ranked = due
      .map((i) => ({ i, r: recall(cards[i] as SchedulableCard, session, input.params) }))
      .sort((a, b) => a.r - b.r);
    let budget = Math.max(0, reviewBudget);
    let heldBack = 0;
    let reviews = 0;
    const study = (i: number): void => {
      let c = cards[i] as SchedulableCard;
      let now = c.due > session ? c.due : session;
      for (let n = 0; n < MAX_RATINGS_A_DAY && c.due <= dayEnd; n++) {
        let rating: Grade;
        if (c.state === State.New) rating = draw(input.habits.first, rnd, ALL);
        else if (c.state === State.Review) {
          rating = rnd() < passChance(c, now) ? draw(input.habits.pass, rnd, PASSES) : Rating.Again;
        } else rating = draw(input.habits.steps, rnd, ALL);
        c = review(c, rating, now, input.params).card;
        reviews++;
        if (c.due > now) now = c.due;
      }
      cards[i] = c;
    };
    for (const { i } of ranked) {
      if ((cards[i] as SchedulableCard).state === State.Review) {
        if (budget === 0) {
          heldBack++;
          continue;
        }
        budget--;
      }
      study(i);
    }
    const taken = Math.max(0, Math.floor(newCards));
    for (let k = 0; k < taken; k++) {
      cards.push(createNewFsrsCard(session));
      study(cards.length - 1);
    }
    out.push({ reviews, newCards: taken, heldBack, skipped: false });
  }
  return out;
}

/** The average of a forecast's days `from` (inclusive) to `to` (exclusive), or null past its end. */
export function averageOver(days: ForecastDay[], from: number, to: number, pick: (d: ForecastDay) => number): number | null {
  if (to > days.length || to <= from) return null;
  let sum = 0;
  for (let d = from; d < to; d++) sum += pick(days[d] as ForecastDay);
  return sum / (to - from);
}
