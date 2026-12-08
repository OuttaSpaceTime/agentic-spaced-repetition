/**
 * Reports: the overview, analytics and calibration, read-only pictures of the deck.
 *
 * The domain's only way in from outside it (__tests__/core/domains.test.ts):
 * files here can be renamed, split or merged without touching their callers.
 */
export * from "./analytics-service.js";
export * from "./calibration.js";
export * from "./overview.js";
