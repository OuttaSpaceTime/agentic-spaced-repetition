import { describe, it, expect } from "vitest";
import { seedDemoDeck, DEMO_DECK } from "../../../src/core/deck/demo.js";
import { getDb } from "../../../src/db/client.js";

describe("seedDemoDeck", () => {
  it("fills the demo deck with plain and code cards, and a second run adds nothing", async () => {
    const first = await seedDemoDeck();
    expect(first.created).toBe(4);
    expect(first.skipped).toEqual([]);

    const deck = await getDb().deck.findUniqueOrThrow({ where: { name: DEMO_DECK }, include: { cards: true } });
    expect(deck.cards).toHaveLength(4);
    expect(deck.cards.filter((c) => c.exercise != null)).toHaveLength(2);

    const second = await seedDemoDeck();
    expect(second).toMatchObject({ created: 0, alreadySeeded: true });
  });
});
