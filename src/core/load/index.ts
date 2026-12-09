/**
 * The load check: how many reviews a day the deck asks now and will settle
 * at, and whether the daily new-card limit (Anki's) has room to rise.
 *
 * Each part can be replaced alone: `measure` reads the last weeks, `recall`
 * how well the developer remembers against FSRS's prediction, `habits`
 * how the developer rates, `intake` the session rules a forecast day follows,
 * `forecast` the simulation (pure), `advice` the verdict (pure), and
 * `load-check` puts them together and keeps the day's forecast. Ranked beside
 * reports (it reads none of them): read-only pictures, apart from the day's row.
 *
 * The domain's only way in from outside it (__tests__/core/domains.test.ts).
 */
export * from "./advice.js";
export * from "./forecast.js";
export * from "./habits.js";
export * from "./intake.js";
export * from "./load-check.js";
export * from "./measure.js";
export * from "./recall.js";
