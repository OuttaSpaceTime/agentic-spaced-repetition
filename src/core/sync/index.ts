/**
 * Sync: anki-sync's one writer (syncApply) and the change stamps clients poll.
 *
 * The domain's only way in from outside it (__tests__/core/domains.test.ts):
 * files here can be renamed, split or merged without touching their callers.
 */
export * from "./change-tokens.js";
export * from "./sync-apply.js";
