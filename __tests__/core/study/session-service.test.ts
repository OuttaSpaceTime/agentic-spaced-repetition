import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Grade } from "ts-fsrs";
import { getTestDb } from "../../setup.js";
import {
  startSession,
  getNextCard,
  getQueuePosition,
  submitReview,
  undoLastReview,
  adjustSession,
  skipCard,
  endSession,
  currentAheadPlan,
} from "../../../src/core/study/session-service.js";
import { deleteCard } from "../../../src/core/deck/card-service.js";
import { createDeck } from "../../../src/core/deck/deck-service.js";
import { getDb } from "../../../src/db/client.js";
import { previewSchedules } from "../../../src/core/study/session-service.js";
import { Rating, State } from "ts-fsrs";
import { MS_PER_DAY } from "../../../src/core/scheduling/days.js";

let deckId: string;

async function seedCards(
  count: number,
  overrides: Partial<{
    state: number;
    due: Date;
    type: string;
    stability: number;
    lastReview: Date;
  }> = {}
) {
  const db = getDb();
  const cards = [];
  for (let i = 0; i < count; i++) {
    const card = await db.card.create({
      data: {
        deckId,
        front: `Question ${i + 1}`,
        back: `Answer ${i + 1}`,
        state: overrides.state ?? State.New,
        due: overrides.due ?? new Date(),
        type: overrides.type ?? "guided",
        stability: overrides.stability ?? 0,
        lastReview: overrides.lastReview ?? null,
      },
    });
    cards.push(card);
  }
  return cards;
}

describe("session-service", () => {
  beforeEach(async () => {
    const deck = await createDeck("TestDeck");
    deckId = deck.id;
  });

  describe("startSession", () => {
    it("creates a session and returns queue info", async () => {
      await seedCards(3);

      const session = await startSession();
      expect(session.id).toBeDefined();
      expect(session.queue.length).toBe(3);
    });

    it("counts the new and review cards it queued", async () => {
      await seedCards(2);
      await seedCards(3, {
        state: State.Review,
        due: new Date(Date.now() - 24 * 60 * 60 * 1000),
        stability: 5,
        lastReview: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
      });

      const session = await startSession();
      expect(session.newCount).toBe(2);
      expect(session.reviewCount).toBe(3);
    });

    it("uses defaults when configOverrides contains undefined values", async () => {
      // Seed more cards than the default session size (30) to verify it applies,
      // with a daily new-card limit above it
      await getDb().config.upsert({ where: { id: "default" }, create: { id: "default", newPerDay: 100 }, update: { newPerDay: 100 } });
      await seedCards(35);

      // Simulates MCP call path where arg() returns undefined for unset params
      const session = await startSession({
        maxNewCardsPerSession: undefined,
        maxReviewCardsPerSession: undefined,
        practiceFirstMode: undefined,
      });
      expect(session.id).toBeDefined();
      // With nothing due, new cards fill the default session of 30, not all 35
      expect(session.queue.length).toBe(30);
      await getDb().config.delete({ where: { id: "default" } });
    });

    it("caps new cards at maxNewCardsPerSession", async () => {
      await seedCards(10); // 10 new cards

      const session = await startSession({ maxNewCardsPerSession: 5 });
      expect(session.queue.length).toBe(5);
    });

    it("caps review cards at maxReviewCardsPerSession", async () => {
      const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await seedCards(20, {
        state: State.Review,
        due: past,
        stability: 5,
        lastReview: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
      });

      const session = await startSession({ maxReviewCardsPerSession: 10 });
      expect(session.queue.length).toBeLessThanOrEqual(10);
    });

    describe("new cards fill the session", () => {
      const past = () => new Date(Date.now() - 24 * 60 * 60 * 1000);
      const dueReviews = (n: number) =>
        seedCards(n, { state: State.Review, due: past(), stability: 5, lastReview: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) });

      it("fills up to the session size when fewer reviews are due", async () => {
        await getDb().config.upsert({ where: { id: "default" }, create: { id: "default", newPerDay: 100 }, update: { newPerDay: 100 } });
        await dueReviews(8);
        await seedCards(30);
        const s = await startSession();
        expect([s.reviewCount, s.newCount]).toEqual([8, 22]);
        await getDb().config.delete({ where: { id: "default" } });
      });

      it("adds at least 3 new cards when reviews fill the session", async () => {
        await dueReviews(35);
        await seedCards(10);
        const s = await startSession();
        expect([s.reviewCount, s.newCount]).toEqual([30, 3]);
      });

      it("takes the session size from maxReviewCardsPerSession", async () => {
        await dueReviews(3);
        await seedCards(10);
        const s = await startSession({ maxReviewCardsPerSession: 6 });
        expect([s.reviewCount, s.newCount]).toEqual([3, 3]);
      });

      it("never goes past an explicit new-card cap, even below the floor", async () => {
        await dueReviews(25);
        await seedCards(10);
        expect((await startSession({ maxNewCardsPerSession: 0 })).newCount).toBe(0);
        expect((await startSession({ maxNewCardsPerSession: 1 })).newCount).toBe(1);
      });

      it("never goes past the day's new-card limit, even below the floor", async () => {
        await getDb().config.upsert({ where: { id: "default" }, create: { id: "default", newPerDay: 1 }, update: { newPerDay: 1 } });
        await dueReviews(25);
        await seedCards(10);
        expect((await startSession()).newCount).toBe(1);
        await getDb().config.delete({ where: { id: "default" } });
      });
    });

    it("prioritizes unguided cards in practice-first mode", async () => {
      await seedCards(3); // guided new cards
      await seedCards(2, { type: "unguided" }); // unguided new cards

      const session = await startSession({ practiceFirstMode: true });

      // Unguided cards should appear (might be at start)
      const unguidedCount = session.queue.filter(
        (item) => item.reason === "unguided_priority"
      ).length;
      expect(unguidedCount).toBe(2);
    });

    it("excludes suspended cards", async () => {
      const db = getDb();
      await seedCards(3);
      const cards = await db.card.findMany();
      await db.card.update({
        where: { id: cards[0].id },
        data: { suspended: true },
      });

      const session = await startSession();
      expect(session.queue.length).toBe(2);
    });
  });

  describe("getNextCard", () => {
    it("returns the next card from the queue", async () => {
      await seedCards(3);
      const session = await startSession();

      const card = await getNextCard(session.id);
      expect(card).not.toBeNull();
      expect(card!.front).toBeDefined();
      expect(card!.back).toBeDefined();
    });

    it("skips a card deleted mid-session and serves the next one", async () => {
      await seedCards(3);
      const session = await startSession();

      const card1 = await getNextCard(session.id);
      expect(card1).not.toBeNull();

      // Delete the in-progress card without rating or skipping it first.
      await deleteCard(card1!.id);

      // The session must not collapse: the remaining cards are still served.
      const card2 = await getNextCard(session.id);
      expect(card2).not.toBeNull();
      expect(card2!.id).not.toBe(card1!.id);
    });

    it("pulls in a replacement new card when one is deleted mid-session", async () => {
      const db = getDb();
      await seedCards(6); // one more than the default new-card cap of 5
      const session = await startSession({ maxNewCardsPerSession: 5 });
      expect(session.queue.length).toBe(5);

      const heldBackId = (await db.card.findMany()).find(
        (c) => !session.queue.some((item) => item.cardId === c.id)
      )!.id;

      const card1 = await getNextCard(session.id);
      await deleteCard(card1!.id);

      // Drain the session, collecting every card it serves.
      const served: string[] = [];
      let next = await getNextCard(session.id);
      while (next) {
        served.push(next.id);
        await submitReview(session.id, next.id, Rating.Easy);
        next = await getNextCard(session.id);
      }

      expect(served).toContain(heldBackId); // replacement was pulled in
      expect(served).not.toContain(card1!.id); // deleted card never served
      // 4 survivors of the original queue + 1 topped-up replacement.
      expect(new Set(served).size).toBe(5);
    });

    it("ends the session when every remaining card was deleted", async () => {
      await seedCards(2);
      const session = await startSession();

      const card1 = await getNextCard(session.id);
      const card2id = (await getDb().card.findMany()).find(
        (c) => c.id !== card1!.id
      )!.id;
      await deleteCard(card1!.id);
      await deleteCard(card2id);

      expect(await getNextCard(session.id)).toBeNull();
    });

    it("returns null when queue is exhausted", async () => {
      await seedCards(1);
      const session = await startSession();

      const first = await getNextCard(session.id);
      expect(first).not.toBeNull();

      // Easy graduates the new card past the intra-day learning steps
      await submitReview(session.id, first!.id, Rating.Easy);

      const second = await getNextCard(session.id);
      expect(second).toBeNull();
    });
  });

  describe("submitReview", () => {
    it("updates card scheduling and creates review record", async () => {
      await seedCards(1);
      const session = await startSession();
      const card = await getNextCard(session.id);

      await submitReview(session.id, card!.id, Rating.Good, 2000);

      const db = getDb();
      const updatedCard = await db.card.findUnique({
        where: { id: card!.id },
      });
      expect(updatedCard!.reps).toBe(1);
      expect(updatedCard!.stability).toBeGreaterThan(0);

      const reviews = await db.review.findMany({
        where: { cardId: card!.id },
      });
      expect(reviews.length).toBe(1);
      expect(reviews[0].rating).toBe(Rating.Good);
      expect(reviews[0].responseMs).toBe(2000);
    });

    it("returns the new schedule (due, interval, state) for the reviewed card", async () => {
      await seedCards(1);
      const session = await startSession();
      const card = await getNextCard(session.id);

      const schedule = await submitReview(session.id, card!.id, Rating.Good);

      const db = getDb();
      const updatedCard = await db.card.findUnique({ where: { id: card!.id } });
      expect(schedule.due).toBe(updatedCard!.due.toISOString());
      expect(schedule.interval).toBe(updatedCard!.interval);
      expect(schedule.state).toBe(updatedCard!.state);
      expect(typeof schedule.intraDay).toBe("boolean");
    });

    it("flags intra-day learning steps in the returned schedule", async () => {
      await seedCards(1);
      const session = await startSession();
      const card = await getNextCard(session.id);

      // A brand-new card rated Again lands on a sub-day learning step.
      const schedule = await submitReview(session.id, card!.id, Rating.Again);
      expect(schedule.intraDay).toBe(true);
      expect(schedule.interval).toBe(0);
    });

    it("increments session cardsReviewed count", async () => {
      await seedCards(2);
      const session = await startSession();
      const card = await getNextCard(session.id);

      await submitReview(session.id, card!.id, Rating.Good);

      const db = getDb();
      const updated = await db.studySession.findUnique({
        where: { id: session.id },
      });
      expect(updated!.cardsReviewed).toBe(1);
    });

    it("updates accuracy after each review, leaving the session open", async () => {
      await seedCards(2);
      const session = await startSession();
      const db = getDb();

      const card1 = await getNextCard(session.id);
      await submitReview(session.id, card1!.id, Rating.Good);

      const afterFirst = await db.studySession.findUnique({ where: { id: session.id } });
      expect(afterFirst!.endTime).toBeNull();
      expect(afterFirst!.accuracy).toBe(1.0); // 1 good / 1 total

      const card2 = await getNextCard(session.id);
      await submitReview(session.id, card2!.id, Rating.Again);

      const afterSecond = await db.studySession.findUnique({ where: { id: session.id } });
      expect(afterSecond!.accuracy).toBe(0.5); // 1 good / 2 total
    });

    it("counts Good and Easy as correct, Again and Hard as incorrect", async () => {
      await seedCards(4);
      const session = await startSession({ maxNewCardsPerSession: 4 });
      const db = getDb();

      for (const rating of [Rating.Easy, Rating.Hard, Rating.Good, Rating.Again] as const) {
        const card = await getNextCard(session.id);
        await submitReview(session.id, card!.id, rating);
      }

      const updated = await db.studySession.findUnique({ where: { id: session.id } });
      expect(updated!.accuracy).toBe(0.5); // Easy + Good = 2 correct / 4 total
    });

    // Regression: accuracy divided by the queue pointer, which skips and
    // deleted cards also advance, so a skip halved a perfect session.
    it("leaves skipped cards out of accuracy", async () => {
      await seedCards(2);
      const session = await startSession();

      await getNextCard(session.id);
      await skipCard(session.id);
      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Good);

      const row = await getDb().studySession.findUnique({ where: { id: session.id } });
      expect(row!.accuracy).toBe(1.0);
    });

    // Regression: a review on an ended session overwrote its accuracy with
    // that one review's 0 or 1, after writing the card and the review.
    it("refuses a review on an ended session and writes nothing", async () => {
      await seedCards(2);
      const session = await startSession();
      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Good);
      await endSession(session.id);
      const db = getDb();
      const before = await db.card.findUnique({ where: { id: card!.id } });

      await expect(submitReview(session.id, card!.id, Rating.Again)).rejects.toThrow(/not open/);

      const row = await db.studySession.findUnique({ where: { id: session.id } });
      expect(row!.accuracy).toBe(1.0);
      expect(row!.cardsReviewed).toBe(1);
      expect(await db.review.count()).toBe(1);
      expect(await db.card.findUnique({ where: { id: card!.id } })).toEqual(before);
    });

    it("refuses a review on an unknown session", async () => {
      const [card] = await seedCards(1);
      await expect(submitReview("no-such-session", card.id, Rating.Good)).rejects.toThrow(/not open/);
      expect(await getDb().review.count()).toBe(0);
    });

    it("refuses a second review of the same card and writes nothing", async () => {
      await seedCards(2);
      const session = await startSession();
      const first = await getNextCard(session.id);
      await submitReview(session.id, first!.id, Rating.Good);
      const db = getDb();
      const before = await db.card.findUnique({ where: { id: first!.id } });

      await expect(submitReview(session.id, first!.id, Rating.Good)).rejects.toThrow(/not the session's current card/);

      expect(await db.review.count()).toBe(1);
      expect(await db.card.findUnique({ where: { id: first!.id } })).toEqual(before);
      expect((await db.studySession.findUnique({ where: { id: session.id } }))!.cardsReviewed).toBe(1);
      // The next card was not passed over.
      expect((await getNextCard(session.id))!.id).not.toBe(first!.id);
      expect((await getQueuePosition(session.id))!.position).toBe(2);
    });

    it("refuses a card that is not the one at the pointer", async () => {
      const [, second] = await seedCards(2);
      const session = await startSession();
      await getNextCard(session.id);
      await expect(submitReview(session.id, second.id, Rating.Good)).rejects.toThrow(/current card/);
      expect(await getDb().review.count()).toBe(0);
    });

    it("schedules at the saved request retention", async () => {
      const reviewCardAt = async (requestRetention: number) => {
        await getDb().config.upsert({
          where: { id: "default" },
          create: { id: "default", requestRetention },
          update: { requestRetention },
        });
        const [card] = await seedCards(1, {
          state: State.Review,
          due: new Date(Date.now() - 24 * 60 * 60 * 1000),
          stability: 10,
          lastReview: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
        });
        const session = await startSession();
        await getNextCard(session.id);
        return (await submitReview(session.id, card.id, Rating.Good)).interval;
      };

      const strict = await reviewCardAt(0.95);
      await getDb().card.deleteMany();
      const lax = await reviewCardAt(0.8);
      expect(strict).toBeLessThan(lax);
    });
  });

  describe("getNextCard queue cleanup", () => {
    it("returns null repeatedly after queue exhausts", async () => {
      await seedCards(1);
      const session = await startSession();

      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Easy);

      // First call after exhaustion
      expect(await getNextCard(session.id)).toBeNull();
      // Subsequent calls don't throw
      expect(await getNextCard(session.id)).toBeNull();
    });
  });

  describe("skipCard", () => {
    it("advances to the next card without creating a review", async () => {
      await seedCards(3);
      const session = await startSession();

      const card1 = await getNextCard(session.id);
      expect(card1).not.toBeNull();

      const skipped = await skipCard(session.id);
      expect(skipped).toBe(true);

      const card2 = await getNextCard(session.id);
      expect(card2).not.toBeNull();
      expect(card2!.id).not.toBe(card1!.id);

      // No review record should exist for the skipped card
      const db = getDb();
      const reviews = await db.review.findMany({
        where: { cardId: card1!.id },
      });
      expect(reviews.length).toBe(0);
    });

    it("returns false for unknown session", async () => {
      expect(await skipCard("nonexistent")).toBe(false);
    });

    it("allows exhausting the queue via skips", async () => {
      await seedCards(2);
      const session = await startSession();

      await skipCard(session.id);
      await skipCard(session.id);

      const card = await getNextCard(session.id);
      expect(card).toBeNull();
    });
  });

  describe("intra-day learning-step re-queue", () => {
    function seedReviewCard() {
      return seedCards(1, {
        state: State.Review,
        due: new Date(Date.now() - 24 * 60 * 60 * 1000),
        stability: 5,
        lastReview: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
      });
    }

    it("re-serves a review card rated Again in the same session", async () => {
      await seedReviewCard();
      const session = await startSession();

      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Again);

      const repeat = await getNextCard(session.id);
      expect(repeat).not.toBeNull();
      expect(repeat!.id).toBe(card!.id);
    });

    it("re-serves a new card rated Good (10-minute learning step)", async () => {
      await seedCards(1);
      const session = await startSession();

      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Good);

      const repeat = await getNextCard(session.id);
      expect(repeat).not.toBeNull();
      expect(repeat!.id).toBe(card!.id);
    });

    it("does not re-queue a card whose next interval is a day or more", async () => {
      await seedReviewCard();
      const session = await startSession();

      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Good);

      expect(await getNextCard(session.id)).toBeNull();
    });

    it("repeats until the card graduates out of intra-day steps", async () => {
      await seedReviewCard();
      const session = await startSession();

      // Again → relearning (minutes) → repeat served
      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Again);

      const repeat = await getNextCard(session.id);
      expect(repeat!.id).toBe(card!.id);

      // Good on the repeat graduates back to Review (≥ 1 day) → queue ends
      await submitReview(session.id, repeat!.id, Rating.Good);
      expect(await getNextCard(session.id)).toBeNull();
    });

    async function answer(sessionId: string, rating: Grade) {
      const card = await getNextCard(sessionId);
      await submitReview(sessionId, card!.id, rating);
      return card!.id;
    }

    it("repeats a review card before the new cards, and a new card at the end", async () => {
      const [first] = await seedReviewCard();
      const [second] = await seedReviewCard();
      const [fresh, other] = await seedCards(2);
      const session = await startSession();

      const lapsed = await answer(session.id, Rating.Again);
      const passed = await answer(session.id, Rating.Good);
      expect([lapsed, passed].sort()).toEqual([first.id, second.id].sort());
      expect(await answer(session.id, Rating.Good)).toBe(lapsed);
      expect(await answer(session.id, Rating.Good)).toBe(fresh.id);
      expect(await answer(session.id, Rating.Easy)).toBe(other.id);
      expect(await answer(session.id, Rating.Easy)).toBe(fresh.id);
      expect(await getNextCard(session.id)).toBeNull();
    });

    it("takes in the steps due later today, ahead of the new cards", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date(2026, 9, 7, 9, 0));
        const [review] = await seedReviewCard();
        const [fresh] = await seedCards(1);
        const [step] = await seedCards(1, { state: State.Learning, due: new Date(2026, 9, 7, 9, 5), stability: 1 });
        await seedCards(1, { state: State.Learning, due: new Date(2026, 9, 8, 0, 5), stability: 1 });

        const session = await startSession();

        expect(session.queue.map((item) => item.cardId)).toEqual([review.id, step.id, fresh.id]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("marks the re-queued item with the learning_repeat reason", async () => {
      await seedReviewCard();
      const session = await startSession();

      const card = await getNextCard(session.id);
      await submitReview(session.id, card!.id, Rating.Again);

      const { queue } = await adjustSession(session.id, {});
      expect(queue).toEqual([
        { cardId: card!.id, reason: "learning_repeat" },
      ]);
    });
  });

  describe("getQueuePosition", () => {
    function seedReviewCards(count: number) {
      return seedCards(count, {
        state: State.Review,
        due: new Date(Date.now() - 24 * 60 * 60 * 1000),
        stability: 5,
        lastReview: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
      });
    }

    it("reports a plain serve's 1-based position and the queue length", async () => {
      await seedReviewCards(3);
      const session = await startSession();

      await getNextCard(session.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 1, total: 3, repeat: false });

      const card = await getNextCard(session.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 1, total: 3, repeat: false });

      await submitReview(session.id, card!.id, Rating.Good);
      await getNextCard(session.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 2, total: 3, repeat: false });
    });

    it("raises the total by one on the serve after an Again re-queues", async () => {
      await seedReviewCards(3);
      const session = await startSession();

      const card = await getNextCard(session.id);
      const schedule = await submitReview(session.id, card!.id, Rating.Again);
      expect(schedule.intraDay).toBe(true);

      await getNextCard(session.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 2, total: 4, repeat: false });
    });

    it("flags the re-served learning repeat", async () => {
      await seedReviewCards(2);
      const session = await startSession();

      const first = await getNextCard(session.id);
      await submitReview(session.id, first!.id, Rating.Again);
      const second = await getNextCard(session.id);
      await submitReview(session.id, second!.id, Rating.Good);

      const repeat = await getNextCard(session.id);
      expect(repeat!.id).toBe(first!.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 3, total: 3, repeat: true });
    });

    it("counts a skipped card as a position without changing the total", async () => {
      await seedReviewCards(3);
      const session = await startSession();

      await getNextCard(session.id);
      await skipCard(session.id);
      await getNextCard(session.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 2, total: 3, repeat: false });
    });

    it("keeps position and total steady when a deleted card is topped up", async () => {
      await seedReviewCards(3);
      // Room for new cards, none there yet: the one seeded after is the top-up.
      const session = await startSession();
      await seedCards(1);

      const card1 = await getNextCard(session.id);
      await submitReview(session.id, card1!.id, Rating.Good);
      await deleteCard(session.queue[1].cardId);

      await getNextCard(session.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 2, total: 3, repeat: false });
    });

    it("drops the total by one when a deleted card has no replacement", async () => {
      await seedReviewCards(3);
      const session = await startSession();

      const card1 = await getNextCard(session.id);
      await submitReview(session.id, card1!.id, Rating.Good);
      await deleteCard(session.queue[1].cardId);

      await getNextCard(session.id);
      expect(await getQueuePosition(session.id)).toEqual({ position: 2, total: 2, repeat: false });
    });

    it("returns null for an unknown session", async () => {
      expect(await getQueuePosition("nope")).toBeNull();
    });
  });

  describe("adjustSession", () => {
    it("reduces queue size mid-session", async () => {
      await seedCards(5);
      const session = await startSession();

      const adjusted = await adjustSession(session.id, { maxCards: 2 });
      expect(adjusted.queue.length).toBeLessThanOrEqual(2);
    });

    it("narrows queue to a focus category", async () => {
      const db = getDb();
      await seedCards(2);
      const cards = await db.card.findMany();
      await db.card.update({ where: { id: cards[0].id }, data: { category: "work" } });
      await db.card.update({ where: { id: cards[1].id }, data: { category: "personal" } });

      const session = await startSession();
      expect(session.queue.length).toBe(2);

      const adjusted = await adjustSession(session.id, { focusCategory: "work" });
      expect(adjusted.queue.length).toBe(1);
      const remaining = await db.card.findUnique({ where: { id: adjusted.queue[0].cardId } });
      expect(remaining!.category).toBe("work");
    });
  });

  describe("startSession category filter", () => {
    it("only includes cards matching the requested category", async () => {
      const db = getDb();
      await seedCards(3);
      const cards = await db.card.findMany();
      await db.card.update({ where: { id: cards[0].id }, data: { category: "work" } });
      await db.card.update({ where: { id: cards[1].id }, data: { category: "personal" } });

      const session = await startSession({ category: "work" });
      expect(session.queue.length).toBe(1);
      const queued = await db.card.findUnique({ where: { id: session.queue[0].cardId } });
      expect(queued!.category).toBe("work");
    });

    it("includes all cards when no category filter given", async () => {
      const db = getDb();
      await seedCards(3);
      const cards = await db.card.findMany();
      await db.card.update({ where: { id: cards[0].id }, data: { category: "work" } });
      await db.card.update({ where: { id: cards[1].id }, data: { category: "personal" } });

      const session = await startSession();
      expect(session.queue.length).toBe(3);
    });
  });
  describe("session lifecycle", () => {
    describe("submitReview", () => {
      it("does not stamp endTime — a review is activity, not an ending", async () => {
        await seedCards(1);
        const session = await startSession();
        const card = await getNextCard(session.id);
        await submitReview(session.id, card!.id, Rating.Good);

        const row = await getDb().studySession.findUnique({ where: { id: session.id } });
        expect(row!.endTime).toBeNull();
        expect(row!.cardsReviewed).toBe(1);
      });
    });

    describe("endSession", () => {
      it("stamps endTime and returns the finalized summary", async () => {
        await seedCards(1);
        const session = await startSession();
        const card = await getNextCard(session.id);
        await submitReview(session.id, card!.id, Rating.Good);

        const ended = await endSession(session.id);
        expect(ended!.endTime).not.toBeNull();
        expect(ended!.cardsReviewed).toBe(1);
        expect(ended!.accuracy).toBe(1);
      });

      it("returns null for an unknown session", async () => {
        expect(await endSession("does-not-exist")).toBeNull();
      });

      it("is idempotent — a second call does not move endTime", async () => {
        await seedCards(1);
        const session = await startSession();
        const first = await endSession(session.id);
        const second = await endSession(session.id);
        expect(second!.endTime).toBe(first!.endTime);
      });

      it("stops the queue so no further card is served", async () => {
        await seedCards(2);
        const session = await startSession();
        await endSession(session.id);
        expect(await getNextCard(session.id)).toBeNull();
      });
    });

    describe("startSession discards empty sessions", () => {
      it("deletes an abandoned session that reviewed nothing", async () => {
        await seedCards(1);
        const abandoned = await startSession();

        await startSession();

        const row = await getDb().studySession.findUnique({ where: { id: abandoned.id } });
        expect(row).toBeNull();
      });

      it("keeps an abandoned session that did review cards, still open", async () => {
        await seedCards(2);
        const abandoned = await startSession();
        const card = await getNextCard(abandoned.id);
        await submitReview(abandoned.id, card!.id, Rating.Good);

        await startSession();

        const row = await getDb().studySession.findUnique({ where: { id: abandoned.id } });
        expect(row).not.toBeNull();
        expect(row!.cardsReviewed).toBe(1);
        expect(row!.endTime).toBeNull();
      });

      it("leaves an already-ended session alone", async () => {
        await seedCards(1);
        const done = await startSession();
        const card = await getNextCard(done.id);
        await submitReview(done.id, card!.id, Rating.Good);
        const ended = await endSession(done.id);

        await startSession();

        const row = await getDb().studySession.findUnique({ where: { id: done.id } });
        expect(row!.endTime!.toISOString()).toBe(ended!.endTime);
      });
    });
  });
});

describe("session persistence", () => {
  // A fresh module instance is a fresh process: an empty cache over the same
  // database. The session must carry on from its row.
  async function restartedService() {
    vi.resetModules();
    const client = await import("../../../src/db/client.js");
    client.setDb(getTestDb());
    return import("../../../src/core/study/session-service.js");
  }

  it("survives a restart: same position, same remaining queue", async () => {
    const deck = await createDeck("Persist");
    const db = getDb();
    for (let i = 0; i < 3; i++) {
      await db.card.create({ data: { deckId: deck.id, front: `Q${i}`, back: `A${i}` } });
    }
    const session = await startSession();
    const first = await getNextCard(session.id);
    await submitReview(session.id, first!.id, Rating.Easy as Grade);
    const before = await getNextCard(session.id);
    const positionBefore = await getQueuePosition(session.id);

    const fresh = await restartedService();
    const after = await fresh.getNextCard(session.id);
    expect(after?.id).toBe(before?.id);
    expect(await fresh.getQueuePosition(session.id)).toEqual(positionBefore);

    await fresh.endSession(session.id);
    const row = await db.studySession.findUnique({ where: { id: session.id } });
    expect(row?.queueState).toBeNull();
    expect(await (await restartedService()).getNextCard(session.id)).toBeNull();
  });

});

describe("undoLastReview", () => {
  beforeEach(async () => {
    deckId = (await createDeck("Undo")).id;
  });

  const schedule = (c: { due: Date; stability: number; reps: number; lapses: number; state: number }) => ({
    due: c.due.getTime(),
    stability: c.stability,
    reps: c.reps,
    lapses: c.lapses,
    state: c.state,
  });
  const row = (id: string) => getDb().studySession.findUniqueOrThrow({ where: { id } });

  it("puts back the card, the review and the session, and serves the card again", async () => {
    await seedCards(2);
    const session = await startSession();
    const served = await getNextCard(session.id);
    await submitReview(session.id, served!.id, Rating.Again);

    expect(await undoLastReview(session.id)).toEqual({ cardId: served!.id, rating: Rating.Again });

    const card = await getDb().card.findUniqueOrThrow({ where: { id: served!.id } });
    expect(schedule(card)).toEqual(schedule(served!));
    expect(card.updatedAt.getTime()).toBe(served!.updatedAt.getTime());
    expect(await getDb().review.count()).toBe(0);
    const s = await row(session.id);
    expect([s.cardsReviewed, s.newCards, s.accuracy]).toEqual([0, 0, 0]);
    expect((await getNextCard(session.id))!.id).toBe(served!.id);
    expect((await getQueuePosition(session.id))!.position).toBe(1);
    // The Again's learning repeat went with it.
    expect((await getQueuePosition(session.id))!.total).toBe(2);
  });

  it("keeps the record when its transaction fails, so a second undo works", async () => {
    await seedCards(1);
    const session = await startSession();
    const c = await getNextCard(session.id);
    await submitReview(session.id, c!.id, Rating.Again);
    // Fail the next transaction only (a Prisma client's methods can't be spied and restored).
    const db = getDb() as unknown as { $transaction: unknown };
    const real = db.$transaction;
    db.$transaction = () => Promise.reject(new Error("database is busy"));

    try {
      await expect(undoLastReview(session.id)).rejects.toThrow(/busy/);
    } finally {
      db.$transaction = real;
    }
    expect(await getDb().review.count()).toBe(1);

    expect((await undoLastReview(session.id))!.cardId).toBe(c!.id);
    expect(await getDb().review.count()).toBe(0);
  });

  it("goes back several reviews, newest first, then has none left", async () => {
    await seedCards(3);
    const session = await startSession();
    const rated: string[] = [];
    for (const rating of [Rating.Good, Rating.Easy, Rating.Easy] as Grade[]) {
      const c = await getNextCard(session.id);
      rated.push(c!.id);
      await submitReview(session.id, c!.id, rating);
    }
    expect((await undoLastReview(session.id))!.cardId).toBe(rated[2]);
    expect((await undoLastReview(session.id))!.cardId).toBe(rated[1]);
    expect((await undoLastReview(session.id))!.cardId).toBe(rated[0]);
    expect(await undoLastReview(session.id)).toBeNull();
    expect(await getDb().review.count()).toBe(0);
    expect((await getNextCard(session.id))!.id).toBe(rated[0]);
  });

  it("reopens a session that ended, or ran out of cards", async () => {
    await seedCards(1);
    const session = await startSession();
    const c = await getNextCard(session.id);
    await submitReview(session.id, c!.id, Rating.Easy);
    expect(await getNextCard(session.id)).toBeNull();
    await endSession(session.id);
    expect((await row(session.id)).endTime).not.toBeNull();

    await undoLastReview(session.id);

    expect((await row(session.id)).endTime).toBeNull();
    expect((await getNextCard(session.id))!.id).toBe(c!.id);
    await submitReview(session.id, c!.id, Rating.Hard);
    expect((await row(session.id)).cardsReviewed).toBe(1);
  });

  it("undoes a skip made since the review", async () => {
    await seedCards(3);
    const session = await startSession();
    const first = await getNextCard(session.id);
    await submitReview(session.id, first!.id, Rating.Easy);
    await skipCard(session.id);
    await undoLastReview(session.id);
    expect((await getNextCard(session.id))!.id).toBe(first!.id);
  });

  it("passes over a review whose card has been deleted", async () => {
    await seedCards(3);
    const session = await startSession();
    const first = await getNextCard(session.id);
    await submitReview(session.id, first!.id, Rating.Easy);
    const second = await getNextCard(session.id);
    await submitReview(session.id, second!.id, Rating.Easy);
    await deleteCard(second!.id);

    expect((await undoLastReview(session.id))!.cardId).toBe(first!.id);
    expect((await getNextCard(session.id))!.id).toBe(first!.id);
  });

  it("keeps the card's content as it now is", async () => {
    await seedCards(1);
    const session = await startSession();
    const c = await getNextCard(session.id);
    await submitReview(session.id, c!.id, Rating.Easy);
    await getDb().card.update({ where: { id: c!.id }, data: { front: "Rewritten" } });
    await undoLastReview(session.id);
    expect((await getDb().card.findUniqueOrThrow({ where: { id: c!.id } })).front).toBe("Rewritten");
  });

  // The next card was flagged on its serve, and must not block the card
  // given back; it is flagged again when it comes up.
  it("lifts the flag of a leech still to come, which serving it stamps again", async () => {
    const db = getDb();
    const [a, b] = await seedCards(2);
    await db.card.update({ where: { id: b.id }, data: { lapses: 6 } });
    const session = await startSession();
    expect((await getNextCard(session.id))!.id).toBe(a.id);
    await submitReview(session.id, a.id, Rating.Easy);
    const served = await getNextCard(session.id);
    expect(served!.id).toBe(b.id);
    expect(served!.leechFlaggedAt).not.toBeNull();

    await undoLastReview(session.id);

    expect((await getNextCard(session.id))!.id).toBe(a.id);
    await submitReview(session.id, a.id, Rating.Easy);
    expect((await getNextCard(session.id))!.leechFlaggedAt).not.toBeNull();
  });

  it("forgets it all at the next session", async () => {
    await seedCards(2);
    const session = await startSession();
    const c = await getNextCard(session.id);
    await submitReview(session.id, c!.id, Rating.Easy);
    await endSession(session.id);
    await startSession();
    expect(await undoLastReview(session.id)).toBeNull();
    expect(await getDb().review.count()).toBe(1);
  });
});

describe("scheduling settings that can't be used", () => {
  it("previews with the library's, never a throw", async () => {
    await getDb().config.upsert({
      where: { id: "default" },
      create: { id: "default", learningSteps: "abc", relearningSteps: "30s", fsrsWeights: "[1,2,3]" },
      update: { learningSteps: "abc", relearningSteps: "30s", fsrsWeights: "[1,2,3]" },
    });
    const card = { due: new Date(), stability: 0, difficulty: 0, reps: 0, lapses: 0, state: State.New as number, lastReview: null, interval: 0 };
    const schedules = await previewSchedules(card);
    expect(schedules[3].state).toBeDefined();
    await getDb().config.delete({ where: { id: "default" } });
  });
});

describe("Easy Days from the saved settings", () => {
  it("keeps a previewed review off the minimum days", async () => {
    await getDb().config.upsert({
      where: { id: "default" },
      create: { id: "default", easyDays: "[1,1,1,1,1,0,0]" },
      update: { easyDays: "[1,1,1,1,1,0,0]" },
    });
    const now = new Date(2026, 10, 16, 9);
    const card = { due: now, stability: 30, difficulty: 5, reps: 5, lapses: 0, state: State.Review as number, lastReview: new Date(2026, 9, 17, 9), interval: 30 };
    const schedules = await previewSchedules(card, now);
    for (const rating of [2, 3, 4] as const) expect([0, 6]).not.toContain(new Date(schedules[rating].due).getDay());
    await getDb().config.delete({ where: { id: "default" } });
  });
});

describe("Anki's daily limits", () => {
  beforeEach(async () => {
    deckId = (await createDeck("TestDeck")).id;
  });

  async function limits(newPerDay: number, reviewsPerDay: number, newCardsIgnoreReviewLimit = false) {
    const data = { newPerDay, reviewsPerDay, newCardsIgnoreReviewLimit };
    await getDb().config.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
  }
  /** A review row today; with `before`, also one yesterday, so the card counts as a review, not new. */
  async function studied(cardId: string, before = false) {
    const row = { cardId, rating: 3, stability: 1, difficulty: 5, elapsedDays: 0 };
    await getDb().review.create({ data: { ...row, reviewedAt: new Date() } });
    if (before) await getDb().review.create({ data: { ...row, reviewedAt: new Date(Date.now() - 2 * MS_PER_DAY) } });
  }
  const dueReviews = (n: number) =>
    seedCards(n, { state: State.Review, due: new Date(Date.now() - MS_PER_DAY), stability: 5, lastReview: new Date(Date.now() - 7 * MS_PER_DAY) });

  it("queues only the new cards today has left", async () => {
    await limits(2, 200);
    const [done] = await seedCards(1, { state: State.Learning, due: new Date(Date.now() + MS_PER_DAY) });
    await studied(done.id);
    await seedCards(5);
    expect((await startSession()).newCount).toBe(1);
    await getDb().config.delete({ where: { id: "default" } });
  });

  it("counts new cards toward the review limit unless they ignore it", async () => {
    await limits(10, 4);
    for (const c of await seedCards(2, { state: State.Learning, due: new Date(Date.now() + MS_PER_DAY) })) await studied(c.id);
    const [old] = await seedCards(1, { state: State.Review, due: new Date(Date.now() + 5 * MS_PER_DAY), stability: 5 });
    await studied(old.id, true);
    await dueReviews(3);
    await seedCards(3);
    // 4 - 1 review - 2 new studied = 1 left: one review, no new card.
    let s = await startSession();
    expect([s.reviewCount, s.newCount]).toEqual([1, 0]);

    await limits(10, 4, true);
    s = await startSession();
    // 4 - 1 review = 3 left for reviews; new cards only by their own limit, 10 - 2.
    expect([s.reviewCount, s.newCount]).toEqual([3, 3]);
    await getDb().config.delete({ where: { id: "default" } });
  });

  it("keeps new cards out while due reviews beyond this session still need the limit", async () => {
    await limits(10, 4);
    await dueReviews(3);
    await seedCards(3);
    // The session takes 2 reviews, but all 3 due count: 4 - 3 = 1 new card, not 2.
    const s = await startSession({ maxReviewCardsPerSession: 2 });
    expect([s.reviewCount, s.newCount, s.reviewsHeldBack]).toEqual([2, 1, 0]);
    await getDb().config.delete({ where: { id: "default" } });
  });

  it("does not count a learned card without history as new", async () => {
    for (const card of await seedCards(5, { state: State.Review, due: new Date(Date.now() + MS_PER_DAY), stability: 5 })) {
      await getDb().review.create({ data: { cardId: card.id, rating: 3, stability: 5, difficulty: 5, elapsedDays: 1, state: State.Review } });
    }
    await seedCards(10);
    await getDb().config.upsert({ where: { id: "default" }, create: { id: "default", newPerDay: 5 }, update: { newPerDay: 5 } });

    expect((await startSession()).newCount).toBe(5);
  });

  it("says how many due reviews the limit holds back, and never holds back learning steps", async () => {
    await limits(10, 0);
    await dueReviews(3);
    await seedCards(1, { state: State.Learning, due: new Date(Date.now() - 60_000) });
    const s = await startSession();
    expect([s.reviewCount, s.newCount, s.reviewsHeldBack]).toEqual([1, 0, 3]);
    await getDb().config.delete({ where: { id: "default" } });
  });
});

describe("rest days", () => {
  // Weekends off; 2026-11-21 is a Saturday.
  const saturday = new Date(2026, 10, 21, 10);
  const monday = new Date(2026, 10, 23, 10);
  const daysFrom = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours());

  beforeEach(async () => {
    deckId = (await createDeck("TestDeck")).id;
    // 5 a day: the share is a study day's worth, the daily review limit.
    const data = { easyDays: "[1,1,1,1,1,0,0]", newPerDay: 5, reviewsPerDay: 5 };
    await getDb().config.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
  });
  afterEach(async () => {
    await getDb().config.deleteMany();
  });

  /** A review of each card at `at`, of a card in `state`: by default a first review, new cards studied then. */
  async function studiedAt(cards: { id: string }[], at: Date, state: number = State.New) {
    for (const c of cards)
      await getDb().review.create({ data: { cardId: c.id, rating: 3, stability: 1, difficulty: 5, elapsedDays: 0, reviewedAt: at, state } });
  }
  const firstStudied = (cards: { id: string }[], at: Date) => studiedAt(cards, at);

  /** Two reviews overdue since Friday, 26 due Monday on a 30-day interval, five new cards. */
  async function week() {
    const overdue = await seedCards(2, { state: State.Review, due: daysFrom(saturday, -1), stability: 5, lastReview: daysFrom(saturday, -7) });
    const mondays = await seedCards(26, { state: State.Review, due: monday, stability: 30, lastReview: daysFrom(monday, -30) });
    await seedCards(5);
    return { overdue, mondays };
  }

  it("a rest day's share takes a study day's worth of the week in its mix, lowest retrievability first", async () => {
    const { overdue } = await week();
    const [step] = await seedCards(1, { state: State.Learning, due: daysFrom(saturday, 0) });
    // 28 reviews and 5 new, 5 a day: 5 cards, 1 of them new; the learning step comes on top.
    const plan = await currentAheadPlan(saturday);
    expect(plan).toMatchObject({ learning: 1, reviews: 4, dueNow: 2, newCards: 1, newPerDay: 5, nextDayNew: 4 });
    expect(plan?.days[0]).toEqual({ day: "2026-11-23", label: "Mo", due: 26, after: 24 });
    expect(plan?.days.map((d) => d.label)).toEqual(["Mo", "Tu", "We", "Th", "Fr"]);

    const s = await startSession({ ahead: true }, saturday);
    expect([s.reviewCount, s.newCount]).toEqual([5, 1]);
    expect(s.queue[0]).toEqual({ cardId: step.id, reason: "due_review" });
    expect(new Set(s.queue.slice(1, 3).map((q) => q.cardId))).toEqual(new Set(overdue.map((c) => c.id)));
    expect(s.queue.map((q) => q.reason)).toEqual(["due_review", "due_review", "due_review", "review_ahead", "review_ahead", "new_card"]);
  });

  it("is fixed for the day: once studied, nothing more is offered", async () => {
    const { overdue, mondays } = await week();
    const midnight = new Date(2026, 10, 21);
    const done = [...overdue, ...mondays.slice(0, 2)];
    // Reviews today of cards studied before, and one new card's first review.
    await firstStudied(done, daysFrom(saturday, -30));
    await studiedAt(done, new Date(midnight.getTime() + 3600_000), State.Review);
    // Two leave the week; two land on Wednesday, still inside it, and count once.
    for (const [i, c] of done.entries())
      await getDb().card.update({ where: { id: c.id }, data: { due: daysFrom(saturday, i < 2 ? 40 : 4), lastReview: daysFrom(saturday, 0) } });
    const [fresh] = await getDb().card.findMany({ where: { state: State.New } });
    await firstStudied([fresh], new Date(midnight.getTime() + 7200_000));
    await getDb().card.update({ where: { id: fresh.id }, data: { state: State.Learning, due: daysFrom(saturday, 1) } });

    expect(await currentAheadPlan(saturday)).toMatchObject({ reviews: 0, newCards: 0, nextDayNew: 4 });
  });

  it("caps the share's new cards as the backlog says, in the plan as in the session", async () => {
    await week();
    expect(await currentAheadPlan(saturday, 0)).toMatchObject({ reviews: 4, newCards: 0, nextDayNew: 5 });
    expect((await startSession({ ahead: true, maxNewCardsPerSession: 0 }, saturday)).newCount).toBe(0);
  });

  it("never counts learning steps studied today against the share", async () => {
    await week();
    // Lapsed on Friday, their relearning steps carried into Saturday.
    const lapsed = await seedCards(3, { state: State.Relearning, due: daysFrom(saturday, 1) });
    await studiedAt(lapsed, daysFrom(saturday, -1), State.Review);
    await studiedAt(lapsed, daysFrom(saturday, 0), State.Relearning);
    expect(await currentAheadPlan(saturday)).toMatchObject({ reviews: 4, newCards: 1 });
  });

  it("has no share when every day is a rest day", async () => {
    await getDb().config.update({ where: { id: "default" }, data: { easyDays: "[0,0,0,0,0,0,0]" } });
    await week();
    expect(await currentAheadPlan(saturday)).toBeNull();
  });

  it("replaces a deleted card with a new one only while the session's new allowance lasts", async () => {
    await week();
    const s = await startSession({}, saturday);
    const first = s.queue[0].cardId;
    await deleteCard(first);
    // A rest day brings no new cards, and a delete must not bring one either.
    const served = await getNextCard(s.id);
    expect(served?.id).toBe(s.queue[1].cardId);
    expect((await getQueuePosition(s.id))?.total).toBe(1);
  });

  it("refuses to study ahead on a study day, and has no plan there", async () => {
    await week();
    await expect(startSession({ ahead: true }, monday)).rejects.toThrow(/rest days/);
    expect(await currentAheadPlan(monday)).toBeNull();
  });

  it("a plain session on a rest day brings the due reviews, no new cards", async () => {
    await week();
    const s = await startSession({}, saturday);
    expect([s.reviewCount, s.newCount]).toEqual([2, 0]);
  });

  it("new cards studied on rest days come off the study days after them", async () => {
    const fresh = await seedCards(12);
    // Saturday and Sunday took 7: Monday gives up its 5, Tuesday 2, Wednesday none.
    await firstStudied(fresh.slice(0, 4), saturday);
    await firstStudied(fresh.slice(4, 7), daysFrom(saturday, 1));
    for (const c of fresh.slice(0, 7)) await getDb().card.update({ where: { id: c.id }, data: { state: State.Review, due: daysFrom(saturday, 30) } });
    expect((await startSession({}, monday)).newCount).toBe(0);
    expect((await startSession({}, daysFrom(monday, 1))).newCount).toBe(3);
    expect((await startSession({}, daysFrom(monday, 2))).newCount).toBe(5);
  });
});
