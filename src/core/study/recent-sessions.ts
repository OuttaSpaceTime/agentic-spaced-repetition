import { getDb } from "../../db/client.js";
import { State } from "ts-fsrs";
import { CARD_STATE_NAMES, parseTags } from "../types.js";

/**
 * The app's Home lists recent study sessions with what each exposed: the cards
 * that lapsed (below) and the cards noted during it (card-notes.ts), so
 * a fix session can be started from there.
 *
 * A lapse is an Again on a card that was in Review, the one rating FSRS counts
 * in Card.lapses: an Again on a new or learning card is part of learning it,
 * and one on a relearning card is the same lapse still being relearned. A
 * review row from before its state was kept (state null) still counts, as
 * every Again did then, rather than hiding what it may have been.
 *
 * Each session also carries its reviews, oldest first, with the card's state
 * before each, so the app can show a past session's summary the way it shows
 * one just finished.
 *
 * Reviews carry no session id, so a session's reviews are the ones in its
 * window: from its start to its end, or, for one never closed (endTime stays
 * null until end_session), to the next session's start. One session is driven
 * at a time, so the windows do not overlap. Sessions that reviewed nothing are
 * left out: they carry nothing to show.
 */

export interface SessionFlaws {
  id: string;
  startTime: string;
  endTime: string | null;
  cardsReviewed: number;
  /** Cards first seen in the session (New before their review), the session's own count: undo takes one back. */
  newCards: number;
  accuracy: number;
  /** Each lapsed card once, in the order it first lapsed. Cards since deleted are gone with their reviews. */
  lapses: { cardId: string; front: string }[];
  /** Cards whose open note was written during the session. */
  noted: string[];
  /** Every review in the session's window, oldest first; `state` is the card's before it, null on old rows. */
  reviews: { cardId: string; front: string; tags: string[]; rating: number; state: string | null; reviewedAt: string }[];
}

export async function recentSessions(limit = 5): Promise<SessionFlaws[]> {
  const db = getDb();
  const sessions = await db.studySession.findMany({
    where: { cardsReviewed: { gt: 0 } },
    orderBy: { startTime: "desc" },
    take: limit,
  });
  if (sessions.length === 0) return [];

  const ends = sessions.map((s, i) => s.endTime ?? (i > 0 ? sessions[i - 1].startTime : new Date()));
  const from = sessions[sessions.length - 1].startTime;
  const to = new Date(Math.max(...ends.map((d) => d.getTime())));

  const [reviews, notes] = await Promise.all([
    db.review.findMany({
      where: { reviewedAt: { gte: from, lte: to } },
      select: { cardId: true, rating: true, state: true, reviewedAt: true, card: { select: { front: true, tags: true } } },
      orderBy: { reviewedAt: "asc" },
    }),
    notesIn(from, to),
  ]);

  return sessions.map((s, i) => {
    const inside = (d: Date) => d >= s.startTime && d <= ends[i];
    const seen = new Set<string>();
    const lapsed: SessionFlaws["lapses"] = [];
    const mine = reviews.filter((r) => inside(r.reviewedAt));
    for (const r of mine) {
      if (!isLapse(r) || seen.has(r.cardId)) continue;
      seen.add(r.cardId);
      lapsed.push({ cardId: r.cardId, front: r.card.front });
    }
    return {
      id: s.id,
      startTime: s.startTime.toISOString(),
      endTime: s.endTime?.toISOString() ?? null,
      cardsReviewed: s.cardsReviewed,
      newCards: s.newCards,
      accuracy: s.accuracy,
      lapses: lapsed,
      noted: notes.filter((n) => inside(n.createdAt)).map((n) => n.cardId),
      reviews: mine.map((r) => ({
        cardId: r.cardId,
        front: r.card.front,
        tags: parseTags(r.card.tags),
        rating: r.rating,
        state: r.state === null ? null : (CARD_STATE_NAMES[r.state] ?? null),
        reviewedAt: r.reviewedAt.toISOString(),
      })),
    };
  });
}

function isLapse(r: { rating: number; state: number | null }): boolean {
  return r.rating === 1 && (r.state === null || r.state === State.Review);
}

/** Notes written in a time window. */
async function notesIn(from: Date, to: Date): Promise<{ cardId: string; createdAt: Date }[]> {
  return getDb().cardNote.findMany({
    where: { createdAt: { gte: from, lte: to } },
    select: { cardId: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
}
