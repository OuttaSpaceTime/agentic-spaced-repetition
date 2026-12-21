import { getDb } from "../../db/client.js";
import { findUnresolvedLeeches, flagLeechOnServe, leechBlockError } from "../deck/index.js";
import {
  reviewCard,
  getRetrievability,
  toSchedulableCard,
  type ReviewResult,
  type SchedulableCard,
  type SchedulerParams,
} from "../scheduling/index.js";
import { dueReviewWhere, NEW_CARD_WHERE } from "../deck/index.js";
import { newCardAllowance } from "./new-allowance.js";
import { newBorrowedToday, planAhead, type AheadPlan } from "./study-ahead.js";
import { isRestDay, type DailyLimits } from "../scheduling/index.js";
import { MS_PER_DAY, startOfLocalDay } from "../scheduling/index.js";
import type { MasterConfig, SessionQueueItem, SessionAdjustment } from "../types.js";
import { Rating, State, type Grade, type Steps } from "ts-fsrs";
import type { Card as PrismaCard, Config, Prisma, StudySession } from "@prisma/client";

interface SessionState {
  queue: SessionQueueItem[];
  /** Index of the card being served: advanced by a review, a skip or a deleted card. */
  pointer: number;
  /** Reviews submitted, the denominator of `accuracy` (skips are not reviews). */
  reviewed: number;
  /** Reviews rated Good or Easy. */
  goodCount: number;
  /**
   * Queue slots passed over because their card was deleted before it was
   * served. They never count as a position, so `getQueuePosition` subtracts
   * them from both the position and the total.
   */
  dropped: number;
  /** Category filter the session was started with, for new-card top-ups. */
  category?: string;
  /** Deck filter (id) the session was started with, for new-card top-ups. */
  deckId?: string;
  /**
   * New cards the session may still take in to replace deleted cards: its new
   * allowance (the daily limit, a rest day's 0, a share's borrowings) less the
   * new cards it queued. A deleted new card gives its place back. Absent from a
   * state saved before it existed: top-ups as before.
   */
  newRoom?: number;
}

/** The cards a session draws from, given the filters it was started with. */
function scopeWhere(filters: { category?: string; deckId?: string }): Prisma.CardWhereInput {
  return {
    ...(filters.category !== undefined ? { category: filters.category } : {}),
    ...(filters.deckId !== undefined ? { deckId: filters.deckId } : {}),
  };
}

/**
 * Open sessions. The map is this process's cache; the truth is
 * `StudySession.queueState`, written on every change, so a session survives a
 * restart of the server driving it (the MCP server, or the Omvida app's) and
 * any process can pick it up. One process drives a session at a time: a cache
 * is not shared, so two processes advancing the same session would race.
 */
const sessions = new Map<string, SessionState>();

/**
 * What undoing one review puts back: the card's scheduling and leech fields, the
 * session's counters and queue, all as they were just before it; and the review
 * row to delete. Newest last, per session.
 *
 * In memory, unlike the queue: undo belongs to the run of the app that gave the
 * rating, and a saved copy would have to outlive `queueState`, which an ended or
 * exhausted session clears, since a slip on the last card is the likeliest one
 * to want back. Forgotten at the next `startSession`; a restarted process has
 * nothing to undo, and says so.
 */
interface ReviewUndo {
  reviewId: string;
  cardId: string;
  rating: Grade;
  card: Pick<
    PrismaCard,
    | "due"
    | "stability"
    | "difficulty"
    | "reps"
    | "lapses"
    | "state"
    | "lastReview"
    | "interval"
    | "learningStep"
    | "leechFlaggedAt"
    | "leechDeferredLapses"
  >;
  session: Pick<StudySession, "cardsReviewed" | "newCards" | "accuracy">;
  /** The queue state as JSON: `topUpNewCard` and a skip edit a live state in place. */
  state: string;
}
const reviewUndos = new Map<string, ReviewUndo[]>();

/** The session's state from the cache, or from its row; undefined once ended. */
async function loadState(sessionId: string): Promise<SessionState | undefined> {
  const cached = sessions.get(sessionId);
  if (cached) return cached;
  const row = await getDb().studySession.findUnique({
    where: { id: sessionId },
    select: { queueState: true, endTime: true, cardsReviewed: true },
  });
  if (row?.queueState == null || row.endTime != null) return undefined;
  const saved = JSON.parse(row.queueState) as Omit<SessionState, "reviewed"> & { reviewed?: number };
  // A state saved before `reviewed` existed: the row counts the same reviews.
  const state: SessionState = { ...saved, reviewed: saved.reviewed ?? row.cardsReviewed };
  sessions.set(sessionId, state);
  return state;
}

async function saveState(sessionId: string, state: SessionState): Promise<void> {
  sessions.set(sessionId, state);
  await getDb().studySession.update({
    where: { id: sessionId },
    data: { queueState: JSON.stringify(state) },
  });
}

/** The queue is used up or the session ended: nothing left to resume. */
async function dropState(sessionId: string): Promise<void> {
  sessions.delete(sessionId);
  await getDb().studySession.updateMany({ where: { id: sessionId }, data: { queueState: null } });
}

/** The lengths ts-fsrs takes; any other throws. FSRS-4.5, 5 and 6. */
const FSRS_WEIGHT_COUNTS = [17, 19, 21];

/** Comma-separated steps, or undefined (the library's) when one isn't a step ts-fsrs reads. */
function parseSteps(text: string): Steps | undefined {
  const steps = text.split(",").map((x) => x.trim()).filter(Boolean);
  return steps.every((s) => /^\d+(\.\d+)?[mhd]$/.test(s)) ? (steps as Steps) : undefined;
}

/** A JSON array of finite numbers that `fits`, or undefined for "", bad JSON or anything else. */
function parseNumbers(text: string, fits: (xs: number[]) => boolean): number[] | undefined {
  try {
    const parsed: unknown = text === "" ? undefined : JSON.parse(text);
    const numbers = Array.isArray(parsed) && parsed.every((x) => typeof x === "number" && Number.isFinite(x));
    return numbers && fits(parsed as number[]) ? (parsed as number[]) : undefined;
  } catch {
    return undefined;
  }
}

const parseWeights = (text: string) => parseNumbers(text, (xs) => FSRS_WEIGHT_COUNTS.includes(xs.length));

/** Seven loads between 0 and 1, Monday first; all normal (Anki's feature off) is none. */
const parseEasyDays = (text: string) =>
  parseNumbers(text, (xs) => xs.length === 7 && xs.every((x) => x >= 0 && x <= 1) && xs.some((x) => x < 1));

/**
 * The scheduler's inputs from the saved settings: retention, the steps and the
 * FSRS weights anki-sync mirrored from the Anki deck options. Unreadable values
 * (a hand-edited row, a sync from a newer Anki) fall back to the library's, never
 * to a throw, as a preview runs for every card served.
 */
function schedulerParams(config: Config): SchedulerParams {
  return {
    requestRetention: config.requestRetention,
    learningSteps: parseSteps(config.learningSteps),
    relearningSteps: parseSteps(config.relearningSteps),
    weights: parseWeights(config.fsrsWeights),
    easyDays: parseEasyDays(config.easyDays),
  };
}

/** The scheduler's inputs right now, for whatever else computes with its memory model. */
export async function currentSchedulerParams(): Promise<SchedulerParams> {
  return schedulerParams(await readConfig());
}

/**
 * What decides a day's workload, as Config mirrors it from Anki: the scheduler's
 * inputs, the daily limits and the session caps. The load forecast (core/load)
 * replays the deck under exactly these, so tuning FSRS or a limit in Anki moves
 * the forecast with the next sync.
 */
export interface StudySettings {
  params: SchedulerParams;
  limits: DailyLimits;
  sessionSize: number;
  sessionMaxNew: number;
}

export async function currentStudySettings(): Promise<StudySettings> {
  const saved = await readConfig();
  return {
    params: schedulerParams(saved),
    limits: dailyLimits(saved),
    sessionSize: saved.maxReviewCardsPerSession,
    sessionMaxNew: saved.maxNewCardsPerSession,
  };
}

/** The saved settings, created with the schema's defaults the first time. */
async function readConfig(): Promise<Config> {
  const db = getDb();
  const saved = await db.config.findUnique({ where: { id: "default" } });
  return saved ?? db.config.upsert({ where: { id: "default" }, create: { id: "default" }, update: {} });
}

/** Anki's daily limits, as Config mirrors them. */
function dailyLimits(saved: Pick<Config, "newPerDay" | "reviewsPerDay" | "newCardsIgnoreReviewLimit">): DailyLimits {
  return { newPerDay: saved.newPerDay, reviewsPerDay: saved.reviewsPerDay, newCardsIgnoreReviewLimit: saved.newCardsIgnoreReviewLimit };
}

/**
 * Cards studied since local midnight, as Anki's limits count them: each card
 * once, new if today holds its first review ever, a review otherwise.
 * shortcut: one count over every deck, which is Anki's per-deck limit while all
 * cards live in one deck; scope it by deck if they ever spread out.
 */
async function studiedToday(now: Date): Promise<{ newCards: number; reviews: number }> {
  const db = getDb();
  const midnight = startOfLocalDay(now);
  const ids = (
    await db.review.findMany({ where: { reviewedAt: { gte: midnight } }, select: { cardId: true }, distinct: ["cardId"] })
  ).map((r) => r.cardId);
  const reviews = (
    await db.review.findMany({
      where: { cardId: { in: ids }, reviewedAt: { lt: midnight } },
      select: { cardId: true },
      distinct: ["cardId"],
    })
  ).length;
  return { newCards: ids.length - reviews, reviews };
}

export interface StartSessionResult {
  id: string;
  queue: SessionQueueItem[];
  /** New cards queued (`new_card` and `unguided_priority` items). */
  newCount: number;
  /** Due review cards queued (`due_review` items). */
  reviewCount: number;
  /** Due Review cards the daily review limit keeps out until tomorrow (not the session cap's). */
  reviewsHeldBack: number;
}

/**
 * A rest day's share, as it stands now (study-ahead.ts), or null on a study
 * day. `maxNew` caps its new cards, as a session's override does.
 */
export async function currentAheadPlan(now: Date = new Date(), maxNew?: number): Promise<AheadPlan | null> {
  const saved = await readConfig();
  const ahead = await planAhead({ params: schedulerParams(saved), limits: dailyLimits(saved), newToday: (await studiedToday(now)).newCards, maxNew }, now);
  return ahead?.plan ?? null;
}

/**
 * A session. With `ahead`, a rest day's share instead (study-ahead.ts): the
 * learning steps due, the reviews ahead and the borrowed new cards it holds,
 * with no session caps (the share is the cap) and no category or deck; it
 * throws on a study day, where there is nothing to be ahead of.
 */
export async function startSession(
  configOverrides?: Partial<MasterConfig> & { category?: string; deckId?: string; ahead?: boolean },
  now: Date = new Date(),
): Promise<StartSessionResult> {
  const db = getDb();
  await discardEmptySessions();
  reviewUndos.clear();

  const { category, deckId, ahead, ...overrides } = configOverrides ?? {};
  if (ahead === true) return startAheadSession(overrides.maxNewCardsPerSession, now);
  const filters = {
    category: category != null && category !== "" ? category : undefined,
    deckId: deckId != null && deckId !== "" ? deckId : undefined,
  };
  const scope = scopeWhere(filters);

  const saved = await readConfig();
  const params = schedulerParams(saved);
  const config: MasterConfig = {
    maxNewCardsPerSession: overrides.maxNewCardsPerSession ?? saved.maxNewCardsPerSession,
    maxReviewCardsPerSession: overrides.maxReviewCardsPerSession ?? saved.maxReviewCardsPerSession,
    practiceFirstMode: overrides.practiceFirstMode ?? saved.practiceFirstMode,
  };

  const dueReviewCards = await db.card.findMany({
    where: { ...dueReviewWhere(now), ...scope },
    orderBy: { due: "asc" },
  });

  const rankedReviews = dueReviewCards
    .map((card) => ({
      card,
      retrievability: getRetrievability(toSchedulableCard(card), now, params),
    }))
    .sort((a, b) => a.retrievability - b.retrievability);

  // Anki's daily limits (deck options, mirrored by anki-sync) on top of the
  // session's own caps, so several sessions in a day stop where Anki would.
  const today = await studiedToday(now);
  const reviewBudget = Math.max(0, saved.reviewsPerDay - today.reviews - (saved.newCardsIgnoreReviewLimit ? 0 : today.newCards));
  // Learning steps are minutes, intraday in Anki, which never limits those.
  const dueReviews = rankedReviews.filter((r) => r.card.state === State.Review).length;
  let reviewsLeft = reviewBudget;
  const reviewQueue: SessionQueueItem[] = [];
  for (const { card } of rankedReviews) {
    if (reviewQueue.length >= config.maxReviewCardsPerSession) break;
    if (card.state === State.Review) {
      if (reviewsLeft === 0) continue;
      reviewsLeft--;
    }
    reviewQueue.push({ cardId: card.id, reason: "due_review" });
  }

  // Learning steps later today come in too, after the due reviews and ahead of
  // the new cards, uncapped like the due ones. A session that ended with repeats
  // still queued would otherwise finish, and have them fall due one by one in
  // the minutes after it. Anki learns ahead by 20 minutes; the rest of the day
  // here, so that one sitting is the end of them.
  const pendingSteps = await db.card.findMany({
    where: {
      suspended: false,
      state: { in: [State.Learning, State.Relearning] },
      due: { gt: now, lt: startOfLocalDay(now, -1) },
      ...scope,
    },
    orderBy: { due: "asc" },
    select: { id: true },
  });
  for (const card of pendingSteps) reviewQueue.push({ cardId: card.id, reason: "due_review" });

  // New cards fill the session up to its size (the review cap), and never fewer
  // than MIN_NEW_PER_SESSION, so a full queue of reviews still brings a few
  // in: 30 due make 30 + 3, 8 due make 8 + 22. The day's limit caps both.
  // A rest day brings no new cards (study ahead borrows them instead), and the
  // study days after it give up what it borrowed (rest-days.ts).
  // The arithmetic is newCardAllowance's (new-allowance.ts), which the load
  // forecast runs too.
  const restDay = isRestDay(params.easyDays, now);
  const maxNew = newCardAllowance({
    restDay,
    limits: dailyLimits(saved),
    newToday: today.newCards,
    borrowed: restDay ? 0 : await newBorrowedToday(params, saved.newPerDay, now),
    sessionSize: config.maxReviewCardsPerSession,
    sessionMaxNew: config.maxNewCardsPerSession,
    reviewsQueued: reviewQueue.length,
    dueReviews,
    reviewBudget,
  });

  const newCards = await db.card.findMany({
    where: { ...NEW_CARD_WHERE, ...scope },
    orderBy: { createdAt: "asc" },
    take: maxNew,
  });

  const unguidedQueue: SessionQueueItem[] = [];
  const guidedNewQueue: SessionQueueItem[] = [];
  for (const card of newCards) {
    if (config.practiceFirstMode && card.type === "unguided") {
      unguidedQueue.push({ cardId: card.id, reason: "unguided_priority" });
    } else {
      guidedNewQueue.push({ cardId: card.id, reason: "new_card" });
    }
  }

  const queue = [...unguidedQueue, ...reviewQueue, ...guidedNewQueue];
  const state: SessionState = {
    queue,
    pointer: 0,
    reviewed: 0,
    goodCount: 0,
    dropped: 0,
    newRoom: Math.max(0, maxNew - newCards.length),
    ...filters,
  };
  const session = await db.studySession.create({ data: { queueState: JSON.stringify(state) } });
  sessions.set(session.id, state);

  return {
    id: session.id,
    queue,
    newCount: newCards.length,
    reviewCount: reviewQueue.length,
    reviewsHeldBack: Math.max(0, dueReviews - reviewBudget),
  };
}

async function startAheadSession(maxNew: number | undefined, now: Date): Promise<StartSessionResult> {
  const saved = await readConfig();
  const ahead = await planAhead({ params: schedulerParams(saved), limits: dailyLimits(saved), newToday: (await studiedToday(now)).newCards, maxNew }, now);
  if (ahead == null) throw new Error("Studying ahead is for rest days: Easy Days at Minimum in the Anki deck options");
  // A share's new cards are its borrowings: a deleted one may be replaced, no more.
  const state: SessionState = { queue: ahead.queue, pointer: 0, reviewed: 0, goodCount: 0, dropped: 0, newRoom: 0 };
  const session = await getDb().studySession.create({ data: { queueState: JSON.stringify(state) } });
  sessions.set(session.id, state);
  return {
    id: session.id,
    queue: ahead.queue,
    newCount: ahead.plan.newCards,
    reviewCount: ahead.plan.learning + ahead.plan.reviews,
    reviewsHeldBack: 0,
  };
}

/**
 * The next card, a leech block, or null when the session is over (or unknown).
 * `blocked` holds every card whose leech flag is unanswered, oldest flag first.
 */
export type NextCard = { card: PrismaCard } | { blocked: PrismaCard[] } | null;

/**
 * `getNextCard` with the leech block returned as data rather than thrown: a GUI
 * needs the blocking card itself, to show it with the ways out.
 */
export async function getNextCardOrBlock(sessionId: string): Promise<NextCard> {
  // A leech flagged on the previous serve blocks the whole loop, not just this
  // session: the card has to be rewritten, split, dropped, or explicitly kept
  // before any more studying happens.
  const unresolved = await findUnresolvedLeeches();
  if (unresolved.length > 0) return { blocked: unresolved };

  const state = await loadState(sessionId);
  if (!state) return null;

  const db = getDb();

  // Skip over queue items whose card no longer exists (e.g. deleted
  // mid-session). Without this, a deleted card at the pointer makes
  // findUnique return null, ending the session and stranding the
  // cards queued behind it. For each deleted card, pull in one
  // replacement new card so the session keeps its intended size.
  let skippedDeleted = false;
  while (state.pointer < state.queue.length) {
    const item = state.queue[state.pointer];
    const card = await db.card.findUnique({ where: { id: item.cardId } });
    if (card) {
      if (skippedDeleted) await saveState(sessionId, state);
      return { card: await flagLeechOnServe(card) };
    }
    state.pointer += 1;
    state.dropped += 1;
    skippedDeleted = true;
    if (state.newRoom !== undefined && introducesCard(item)) state.newRoom += 1;
    await topUpNewCard(state);
  }

  await dropState(sessionId);
  return null;
}

/** The next card, or null when the session is over; throws on a leech block. */
export async function getNextCard(sessionId: string): Promise<PrismaCard | null> {
  const next = await getNextCardOrBlock(sessionId);
  if (next == null) return null;
  if ("blocked" in next) throw leechBlockError(next.blocked);
  return next.card;
}

export interface QueuePosition {
  /** 1-based position of the card currently served. */
  position: number;
  /** Current session size: grows by one per intra-day re-queue. */
  total: number;
  /** True when the served card is an intra-day learning repeat. */
  repeat: boolean;
}

/**
 * Where the card most recently returned by `getNextCard` sits in the session.
 * Re-queued learning repeats raise the total; a skipped card keeps its
 * position; a deleted card's slot counts for neither (its top-up replacement
 * takes its place, so the total only drops when no new card is left).
 * Returns null for an unknown or exhausted session.
 */
export async function getQueuePosition(sessionId: string): Promise<QueuePosition | null> {
  const state = await loadState(sessionId);
  if (!state || state.pointer >= state.queue.length) return null;
  return {
    position: state.pointer + 1 - state.dropped,
    total: state.queue.length - state.dropped,
    repeat: state.queue[state.pointer].reason === "learning_repeat",
  };
}

/**
 * Append one fresh new card to a session's queue, replacing a card that was
 * deleted mid-session. Picks the oldest unqueued New card, respecting the
 * session's category and deck filters; does nothing when none is available,
 * or when the session's new allowance is used up (`newRoom`): a delete must not
 * bring a new card on a rest day, or past what the weekend borrowed.
 */
async function topUpNewCard(state: SessionState): Promise<void> {
  if (state.newRoom === 0) return;
  const replacement = await getDb().card.findFirst({
    where: {
      ...NEW_CARD_WHERE,
      id: { notIn: state.queue.map((item) => item.cardId) },
      ...scopeWhere(state),
    },
    orderBy: { createdAt: "asc" },
  });
  if (replacement) {
    state.queue.push({ cardId: replacement.id, reason: "new_card" });
    if (state.newRoom !== undefined) state.newRoom -= 1;
  }
}

/**
 * The queue with the current card's repeat in it, however many minutes its step
 * is. A card the session brought in as new repeats at the end. Any other
 * repeats once the reviews are through, before the next new card: what is
 * being relearned is settled before more is taken on.
 */
function withRepeat(state: SessionState, cardId: string): SessionQueueItem[] {
  const served = state.queue.slice(0, state.pointer + 1);
  const isNew = served.some((item) => item.cardId === cardId && introducesCard(item));
  const nextNew = isNew ? -1 : state.queue.findIndex((item, i) => i > state.pointer && item.reason === "new_card");
  const at = nextNew === -1 ? state.queue.length : nextNew;
  return [...state.queue.slice(0, at), { cardId, reason: "learning_repeat" }, ...state.queue.slice(at)];
}

/** A queue item that brings a New card into the session. */
function introducesCard(item: SessionQueueItem): boolean {
  return item.reason === "new_card" || item.reason === "unguided_priority";
}

export type ReviewSchedule = {
  /** ISO timestamp the card is next due. */
  due: string;
  /** Scheduled interval in days (0 for intra-day learning steps). */
  interval: number;
  /** FSRS state of the card after the review. */
  state: number;
  /** True when the card resurfaces in under a day (a learning step). */
  intraDay: boolean;
};

function toReviewSchedule(result: ReviewResult, now: Date): ReviewSchedule {
  return {
    due: result.card.due.toISOString(),
    interval: result.card.interval,
    state: result.card.state,
    // A card resurfacing in under a day is an intra-day learning step.
    intraDay: result.card.due.getTime() - now.getTime() < MS_PER_DAY,
  };
}

/**
 * What each rating would schedule for a card, without writing anything: the
 * app shows it on the rating keys. It runs the same FSRS step (at the saved
 * request retention) and the same intra-day rule as `submitReview`, so a
 * rating lands where its key said, up to the minutes that pass between the
 * preview and the review.
 */
export async function previewSchedules(
  card: SchedulableCard,
  now: Date = new Date()
): Promise<Record<Grade, ReviewSchedule>> {
  const params = schedulerParams(await readConfig());
  const schedulable = toSchedulableCard(card);
  const at = (rating: Grade) => toReviewSchedule(reviewCard(schedulable, rating, now, params), now);
  return { 1: at(1), 2: at(2), 3: at(3), 4: at(4) };
}

/**
 * Record a rating: reschedule the card, log the review, advance the session.
 * Refused unless the session is open (an ended, exhausted or unknown session
 * has no queue to advance and no accuracy to keep) and unless `cardId` is the
 * card at the queue's pointer: a retried submit would otherwise schedule the card
 * twice and pass the next one over unseen. Undo restores the pointer, so a redo
 * passes. The three writes are one transaction, so a failure leaves none of them
 * behind.
 */
export async function submitReview(
  sessionId: string,
  cardId: string,
  rating: Grade,
  responseMs?: number
): Promise<ReviewSchedule> {
  const state = await loadState(sessionId);
  if (state === undefined) {
    throw new Error(`Session ${sessionId} is not open: it was ended, ran out of cards, or does not exist`);
  }
  if (state.queue[state.pointer]?.cardId !== cardId) {
    throw new Error(`Card ${cardId} is not the session's current card: it was already reviewed, or is not next in the queue`);
  }

  const db = getDb();
  const [card, row] = await Promise.all([
    db.card.findUnique({ where: { id: cardId } }),
    db.studySession.findUnique({
      where: { id: sessionId },
      select: { cardsReviewed: true, newCards: true, accuracy: true },
    }),
  ]);
  if (!card) throw new Error(`Card not found: ${cardId}`);
  if (!row) throw new Error(`Session ${sessionId} does not exist`);

  const params = schedulerParams(await readConfig());
  const now = new Date();
  const result = reviewCard(toSchedulableCard(card), rating, now, params);
  const schedule = toReviewSchedule(result, now);

  const isGood = rating === Rating.Good || rating === Rating.Easy;
  const next: SessionState = {
    ...state,
    pointer: state.pointer + 1,
    reviewed: state.reviewed + 1,
    goodCount: state.goodCount + (isGood ? 1 : 0),
    // An intra-day learning step repeats the card later this session.
    queue: schedule.intraDay ? withRepeat(state, cardId) : state.queue,
  };

  const [, review] = await db.$transaction([
    // updatedAt stays: it means the card's content changed (the app's stamp,
    // handlers.ts), and a review is not that.
    db.card.update({
      where: { id: cardId },
      data: {
        updatedAt: card.updatedAt,
        due: result.card.due,
        stability: result.card.stability,
        difficulty: result.card.difficulty,
        reps: result.card.reps,
        lapses: result.card.lapses,
        state: result.card.state,
        lastReview: result.card.lastReview,
        interval: result.card.interval,
        learningStep: result.card.learningStep ?? 0,
      },
    }),
    db.review.create({
      data: {
        cardId,
        rating,
        responseMs: responseMs ?? null,
        stability: result.card.stability,
        difficulty: result.card.difficulty,
        elapsedDays: result.elapsedDays,
        state: card.state,
      },
    }),
    db.studySession.update({
      where: { id: sessionId },
      data: {
        cardsReviewed: { increment: 1 },
        accuracy: next.goodCount / next.reviewed,
        ...(card.state === State.New ? { newCards: { increment: 1 } } : {}),
        queueState: JSON.stringify(next),
      },
    }),
  ]);
  sessions.set(sessionId, next);

  const undos = reviewUndos.get(sessionId) ?? [];
  undos.push({
    reviewId: review.id,
    cardId,
    rating,
    card: {
      due: card.due,
      stability: card.stability,
      difficulty: card.difficulty,
      reps: card.reps,
      lapses: card.lapses,
      state: card.state,
      lastReview: card.lastReview,
      interval: card.interval,
      learningStep: card.learningStep,
      leechFlaggedAt: card.leechFlaggedAt,
      leechDeferredLapses: card.leechDeferredLapses,
    },
    session: row,
    state: JSON.stringify(state),
  });
  reviewUndos.set(sessionId, undos);

  return schedule;
}

/**
 * Take back the session's newest review, and with it everything since: the card
 * gets its scheduling back and the review row goes, and the session its counters
 * and queue, so the same card is the next one served. Call it again for the one
 * before. Returns the card and the rating undone, or null when nothing is left.
 *
 * It reopens a session that ended or ran out of cards. A skip since the review
 * is undone with it (the position goes back), and the card's content is left as
 * it now is. A review whose card has since been deleted went with the card, so
 * it is passed over.
 *
 * A leech's flag is stamped when the card is served, so a card waiting at the
 * restored position may already be flagged, and that would block the very card
 * being given back. Such a flag is lifted here: serving the card stamps it again,
 * with whatever lapses it has by then.
 */
export async function undoLastReview(
  sessionId: string
): Promise<{ cardId: string; rating: Grade } | null> {
  const db = getDb();
  const undos = reviewUndos.get(sessionId) ?? [];
  for (let undo = undos.pop(); undo !== undefined; undo = undos.pop()) {
    // Popped up front so two undos at once take two records; a failure puts it back,
    // since a busy database must leave the rating undoable by a second try.
    try {
      const card = await db.card.findUnique({ where: { id: undo.cardId }, select: { updatedAt: true } });
      if (card == null) continue;

      await db.$transaction([
        db.card.update({ where: { id: undo.cardId }, data: { ...undo.card, updatedAt: card.updatedAt } }),
        db.review.deleteMany({ where: { id: undo.reviewId } }),
        db.studySession.update({
          where: { id: sessionId },
          data: { ...undo.session, endTime: null, queueState: undo.state },
        }),
      ]);
    } catch (e) {
      undos.push(undo);
      throw e;
    }
    const state = JSON.parse(undo.state) as SessionState;
    sessions.set(sessionId, state);

    const waiting = new Set(state.queue.slice(state.pointer).map((item) => item.cardId));
    for (const flagged of await findUnresolvedLeeches()) {
      if (!waiting.has(flagged.id)) continue;
      await db.card.update({
        where: { id: flagged.id },
        data: { leechFlaggedAt: null, updatedAt: flagged.updatedAt },
      });
    }
    return { cardId: undo.cardId, rating: undo.rating };
  }
  return null;
}

/** A session as `endSession` reports it, dates as ISO strings. */
export interface SessionSummary {
  id: string;
  startTime: string;
  endTime: string;
  cardsReviewed: number;
  newCards: number;
  /** Share of the session's reviews rated Good or Easy. */
  accuracy: number;
}

function toSessionSummary(session: StudySession & { endTime: Date }): SessionSummary {
  return {
    id: session.id,
    startTime: session.startTime.toISOString(),
    endTime: session.endTime.toISOString(),
    cardsReviewed: session.cardsReviewed,
    newCards: session.newCards,
    accuracy: session.accuracy,
  };
}

/**
 * Close a session. `endTime` means "this session was ended", nothing else —
 * reviews no longer touch it, so a row with a null `endTime` is genuinely still
 * open rather than merely idle.
 *
 * Idempotent: an already-closed session keeps its original `endTime`. Returns
 * null for an unknown session.
 */
export async function endSession(sessionId: string): Promise<SessionSummary | null> {
  const db = getDb();
  const session = await db.studySession.findUnique({ where: { id: sessionId } });
  if (session == null) return null;

  sessions.delete(sessionId);
  if (session.endTime != null) return toSessionSummary({ ...session, endTime: session.endTime });

  const endTime = new Date();
  const ended = await db.studySession.update({
    where: { id: sessionId },
    data: { endTime, queueState: null },
  });
  return toSessionSummary({ ...ended, endTime });
}

/**
 * Discard sessions that were started but never reviewed anything. A row with no
 * reviews carries no information, and these accumulate whenever a session is
 * opened and walked away from.
 *
 * Sessions that did review cards are left alone even when still open: we do not
 * know when they ended, and stamping them with the current time would invent a
 * duration. A null `endTime` on a session with reviews is the true statement
 * that it was never closed.
 */
async function discardEmptySessions(): Promise<void> {
  await getDb().studySession.deleteMany({ where: { endTime: null, cardsReviewed: 0 } });
}

export async function skipCard(sessionId: string): Promise<boolean> {
  const state = await loadState(sessionId);
  if (!state) return false;
  state.pointer += 1;
  await saveState(sessionId, state);
  return true;
}

export async function adjustSession(
  sessionId: string,
  adjustment: SessionAdjustment
): Promise<{ queue: SessionQueueItem[] }> {
  const state = await loadState(sessionId);
  const queue = state?.queue ?? [];
  const pointer = state?.pointer ?? 0;

  let remaining = queue.slice(pointer);

  if (adjustment.maxCards !== undefined) {
    remaining = remaining.slice(0, adjustment.maxCards);
  }

  const cardFilter: Prisma.CardWhereInput = {};
  if (adjustment.focusDeck != null && adjustment.focusDeck !== "") {
    cardFilter.deckId = adjustment.focusDeck;
  }
  if (adjustment.focusCategory != null && adjustment.focusCategory !== "") {
    cardFilter.category = adjustment.focusCategory;
  }

  if (Object.keys(cardFilter).length > 0 && remaining.length > 0) {
    const matches = await getDb().card.findMany({
      where: { ...cardFilter, id: { in: remaining.map((item) => item.cardId) } },
      select: { id: true },
    });
    const matchIds = new Set(matches.map((c) => c.id));
    remaining = remaining.filter((item) => matchIds.has(item.cardId));
  }

  if (state) {
    state.queue = [...queue.slice(0, pointer), ...remaining];
    await saveState(sessionId, state);
  }

  return { queue: remaining };
}
