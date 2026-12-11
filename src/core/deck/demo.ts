/**
 * A starter deck for someone trying the engine for the first time (`srs demo`):
 * two plain cards and two code cards, enough to see a session, a grade and a
 * card answered by running it. It is created once; a deck of that name with
 * cards in it is left alone.
 *
 * Four cards on purpose: five added in a day would already raise the intake
 * axis of the pressure check to warn on the first day.
 */

import type { Exercise } from "../exercises/index.js";
import { createCard, createCodeCard } from "./card-service.js";
import { ensureDeck } from "./deck-service.js";
import { getDb } from "../../db/client.js";

export const DEMO_DECK = "Demo";

const PLAIN: { front: string; back: string; tags: string[] }[] = [
  {
    front: "Two URLs differ only in their port. Under the same-origin policy, are they the same origin?",
    back: "No. An origin is scheme, host and port together, so a different port is a different origin.",
    tags: ["web", "security"],
  },
  {
    front: "A card you just recalled comes back in 12 days instead of 3. Why does the scheduler stretch the gap?",
    back: "A successful recall raises the memory's stability, so it takes longer to decay to the target recall.",
    tags: ["learning"],
  },
];

const CODE: Exercise[] = [
  {
    kind: "predict",
    lang: "python",
    brief: "What does the second call return?",
    source: "def add(item, bucket=[]):\n    bucket.append(item)\n    return bucket\n\nadd(1)",
    cases: [{ expr: "add(2)", goal: "[1, 2]" }],
    explain: "The default list is made once, when <code>def</code> runs, so every call shares it.",
  },
  {
    kind: "fill",
    lang: "javascript",
    brief: "Sort the numbers by value.",
    source: "const nums = [10, 1, 2];\nconst sorted = [...nums].sort({{c1::(a, b) => a - b}});",
    cases: [{ expr: "sorted", goal: "[1, 2, 10]" }],
    explain: "Without a compare function, <code>sort</code> compares strings, so 10 sorts before 2.",
  },
];

export interface DemoSeed {
  deckId: string;
  created: number;
  alreadySeeded: boolean;
  /** Code cards left out, with why: usually no sandbox (bubblewrap) on this machine. */
  skipped: { front: string; reason: string }[];
}

export async function seedDemoDeck(): Promise<DemoSeed> {
  const { deck } = await ensureDeck(DEMO_DECK, "A few cards to try the engine with");
  if ((await getDb().card.count({ where: { deckId: deck.id } })) > 0) {
    return { deckId: deck.id, created: 0, alreadySeeded: true, skipped: [] };
  }
  let created = 0;
  const skipped: DemoSeed["skipped"] = [];
  // The seed is asked for by name, so the pressure gate (which would refuse it at pause) is not its business.
  for (const card of PLAIN) {
    await createCard({ deckId: deck.id, ...card, skipPressureGate: true });
    created++;
  }
  for (const exercise of CODE) {
    try {
      await createCodeCard({ deckId: deck.id, exercise, tags: [exercise.lang], skipPressureGate: true });
      created++;
    } catch (err) {
      skipped.push({ front: exercise.brief, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { deckId: deck.id, created, alreadySeeded: false, skipped };
}
