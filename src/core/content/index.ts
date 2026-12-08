/**
 * Content: what a card's text may be (content rules) and cloze, checked on every write.
 *
 * The domain's only way in from outside it (__tests__/core/domains.test.ts):
 * files here can be renamed, split or merged without touching their callers.
 */
export * from "./cloze.js";
export * from "./content-rules.js";
