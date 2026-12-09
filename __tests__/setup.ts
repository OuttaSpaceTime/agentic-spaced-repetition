import { afterAll, beforeAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createClient, setDb } from "../src/db/client.js";
import { syncSchema } from "../src/db/schema-sync.js";
import type { PrismaClient } from "@prisma/client";

let tempDir: string;
let testPrisma: PrismaClient;

// No test needs the embedding model, and loading it in every worker and every
// CLI child (which inherits this) filled the machine's memory (embeddings.ts).
process.env["FLASHCARD_EMBEDDINGS"] = "off";
beforeEach(async () => {
  const db = testPrisma;
  await db.cardNote.deleteMany();
  await db.studySession.deleteMany();
  await db.review.deleteMany();
  await db.card.deleteMany();
  await db.deletedCard.deleteMany();
  await db.deck.deleteMany();
  await db.config.deleteMany();
  await db.loadForecast.deleteMany();
});

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "agentic-spaced-repetition-test-"));
  // Built the way every start builds the real database (src/db/prepare.ts).
  testPrisma = createClient(`file:${join(tempDir, "test.db")}`);
  await syncSchema(testPrisma);
  setDb(testPrisma);
});

afterAll(async () => {
  await testPrisma.$disconnect();
  rmSync(tempDir, { recursive: true, force: true });
});

export function getTestDb(): PrismaClient {
  return testPrisma;
}
