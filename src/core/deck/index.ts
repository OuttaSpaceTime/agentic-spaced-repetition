/**
 * The deck: cards, decks, notes, leeches, the pressure gate and duplicate detection.
 *
 * The domain's only way in from outside it (__tests__/core/domains.test.ts):
 * files here can be renamed, split or merged without touching their callers.
 */
export * from "./card-notes.js";
export * from "./card-records.js";
export * from "./card-service.js";
export * from "./deck-overview.js";
export * from "./deck-service.js";
export * from "./embeddings.js";
export * from "./leeches.js";
export * from "./pressure.js";
export * from "./demo.js";
