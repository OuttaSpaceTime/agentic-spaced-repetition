import { createHash } from "node:crypto";
import { getDb } from "../../db/client.js";
import { localDay, MS_PER_DAY, startOfLocalDay, toSchedulableCard } from "../scheduling/index.js";
import { currentStudySettings, type StudySettings } from "../study/index.js";
import { adviseLoad, DEFAULT_ADVICE_RULES, type AdviceRules, type ForecastSummary, type LoadAdvice } from "./advice.js";
import { averageOver, simulateLoad, type ForecastDay } from "./forecast.js";
import { measureHabits, type RatingHabits } from "./habits.js";
import { sessionIntake } from "./intake.js";
import { measureLoad, type LoadMeasurement } from "./measure.js";
import { measureRecall, type RecallCheck } from "./recall.js";

/**
 * Five years: the load still climbs after the second (22, 25, 27, 27, 28 a
 * day at a limit of 5 on the real deck, 2026-12-09 review), so "settles at"
 * is the last year's average, not the second's.
 */
export const FORECAST_DAYS = 1825;
/**
 * Runs averaged per limit. One is enough: the spread across seeds was about
 * ±0.4 reviews a day, and every limit runs the same seed, so their
 * differences are not noise.
 */
export const FORECAST_RUNS = 1;
/** Bump when the simulation changes, so a forecast cached today under the old one is run again. */
const FORECAST_VERSION = 2;

export interface LoadCheckReport {
  /** The local day it describes. */
  day: string;
  measured: LoadMeasurement;
  /** The developer's recall against the model's, and the factor the forecast scales forgetting by. */
  recall: RecallCheck;
  /** How many ratings each habit was measured from; under the minimum the defaults stand in. */
  habits: RatingHabits["sampled"];
  /** The settings the forecasts ran under, as Config mirrors them from Anki. */
  settings: { newPerDay: number; reviewsPerDay: number; requestRetention: number | null; sessionSize: number };
  /** One forecast per new-card limit weighed, fewest first; `current` is the one at the settings' limit. */
  forecasts: ForecastSummary[];
  current: ForecastSummary;
  forecastDays: number;
  /** The share of study days the forecast studies, as the window's study days were studied. */
  studyShare: number;
  /** The same for rest days (Easy Days at Minimum), which bring no new cards. */
  restDayShare: number;
  /** Days since the new-card limit last changed, null with no change on record. */
  settledDays: number | null;
  rules: AdviceRules;
  advice: LoadAdvice;
}

export interface LoadCheckOptions {
  now?: Date;
  /** Thresholds for the advice; the target is the one a caller usually sets. */
  rules?: Partial<AdviceRules>;
  /** Shorter runs for tests. */
  forecastDays?: number;
  forecastRuns?: number;
}

interface ForecastInputs {
  settings: StudySettings;
  habits: RatingHabits;
  recall: RecallCheck;
  studyShare: number;
  restDayShare: number;
}

// The deck's cards are left out on purpose: every session that studies a new
// card changes them, and the forecast is a day's picture, not a session's.
function fingerprint(inputs: ForecastInputs, days: number, runs: number): string {
  const key = JSON.stringify({ v: FORECAST_VERSION, ...inputs, days, runs });
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function summarize(newPerDay: number, runs: ForecastDay[][]): ForecastSummary {
  const len = runs[0]?.length ?? 0;
  const year = Math.min(365, len);
  const lastFrom = Math.max(0, len - 365);
  const mean = (from: number, to: number, pick: (d: ForecastDay) => number): number => {
    const per = runs.map((days) => averageOver(days, from, Math.min(to, days.length), pick) ?? 0);
    return per.reduce((s, v) => s + v, 0) / Math.max(1, per.length);
  };
  let reviews = 0;
  let studied = 0;
  for (const days of runs) {
    for (const d of days.slice(lastFrom)) {
      if (d.skipped) continue;
      reviews += d.reviews;
      studied++;
    }
  }
  return {
    newPerDay,
    nextMonth: mean(0, 30, (d) => d.reviews),
    firstYear: mean(0, year, (d) => d.reviews),
    settlesAt: mean(lastFrom, len, (d) => d.reviews),
    settlesPerStudyDay: studied === 0 ? 0 : reviews / studied,
    intakePerDay: mean(0, year, (d) => d.newCards),
    heldBackPerDay: mean(lastFrom, len, (d) => (d.skipped ? 0 : d.heldBack)),
  };
}

async function runForecasts(inputs: ForecastInputs, now: Date, days: number, runs: number): Promise<ForecastSummary[]> {
  const { settings } = inputs;
  const rows = await getDb().card.findMany({
    where: { suspended: false, state: { not: 0 } },
    select: { due: true, stability: true, difficulty: true, reps: true, lapses: true, state: true, lastReview: true, interval: true, learningStep: true },
  });
  const cards = rows.map((c) => toSchedulableCard(c));
  const limit = settings.limits.newPerDay;
  const limits = [...new Set([Math.max(0, limit - 1), limit, limit + 1])];
  const out: ForecastSummary[] = [];
  for (const newPerDay of limits) {
    const results: ForecastDay[][] = [];
    for (let seed = 1; seed <= runs; seed++) {
      results.push(
        await simulateLoad({
          cards,
          params: settings.params,
          habits: inputs.habits,
          intake: sessionIntake(settings, newPerDay),
          start: now,
          days,
          seed,
          recallFactor: inputs.recall.factor,
          studyShare: inputs.studyShare,
          restDayShare: inputs.restDayShare,
        }),
      );
    }
    out.push(summarize(newPerDay, results));
  }
  return out;
}

/**
 * Days since the new-card limit changed to `newPerDay`, from the stored days,
 * or null if no stored day had another. Counted from the first stored day
 * with the current limit after the last with another: the change came on that
 * day at the latest, so the count never overstates how long it has settled.
 * A row keeps the whole settings (StudySettings), which also leaves a record
 * of what Anki held each day; a row from before that kept `{newPerDay}` alone.
 */
async function settledDays(today: string, newPerDay: number): Promise<number | null> {
  const rows = await getDb().loadForecast.findMany({ where: { day: { lt: today } }, orderBy: { day: "desc" }, select: { day: true, settings: true } });
  let since = today;
  for (const row of rows) {
    const saved = JSON.parse(row.settings) as { limits?: { newPerDay?: number }; newPerDay?: number };
    const was = saved.limits?.newPerDay ?? saved.newPerDay;
    if (was !== newPerDay) {
      return Math.round((Date.parse(`${today}T12:00:00`) - Date.parse(`${since}T12:00:00`)) / MS_PER_DAY);
    }
    since = row.day;
  }
  return null;
}

const running = new Map<string, Promise<ForecastSummary[]>>();

/**
 * The forecasts for today, from the day's stored row when it was run on the
 * same inputs, else run now and stored. A tuned FSRS weight, retention or
 * limit synced from Anki changes the fingerprint, so the next check runs
 * again. Two checks at once share one promise, claimed before anything is
 * awaited: a check whose read of the row raced another's write would
 * otherwise start a second run (2026-12-09 review). It starts tomorrow: the
 * measurement ends yesterday and today is already under way, its new cards
 * among the deck's.
 */
function forecastsFor(day: string, inputs: ForecastInputs, now: Date, days: number, runs: number): Promise<ForecastSummary[]> {
  const print = fingerprint(inputs, days, runs);
  const key = `${day}:${print}`;
  const pending = running.get(key);
  if (pending != null) return pending;
  const work = (async () => {
    const db = getDb();
    const stored = await db.loadForecast.findUnique({ where: { day } });
    if (stored?.fingerprint === print) return JSON.parse(stored.forecasts) as ForecastSummary[];
    const forecasts = await runForecasts(inputs, startOfLocalDay(now, -1), days, runs);
    const row = { fingerprint: print, settings: JSON.stringify(inputs.settings), forecasts: JSON.stringify(forecasts), ranAt: new Date() };
    await db.loadForecast.upsert({ where: { day }, create: { day, ...row }, update: row });
    return forecasts;
  })().finally(() => running.delete(key));
  running.set(key, work);
  return work;
}

/**
 * The load check: the last weeks measured, the next five years forecast
 * under the settings Anki holds (and one card a day either side), at the
 * measured shares of days studied and the measured recall, and the advice
 * from both. It writes only the day's forecast row (and Config's defaults on
 * a deck that has none yet, as every reader of Config creates them).
 *
 * `settledDays` knows only the days checked: on the first check, a limit
 * changed in Anki the day before reads as no change on record.
 */
export async function checkLoad(options: LoadCheckOptions = {}): Promise<LoadCheckReport> {
  const now = options.now ?? new Date();
  const rules = { ...DEFAULT_ADVICE_RULES, ...options.rules };
  const days = options.forecastDays ?? FORECAST_DAYS;
  const runs = options.forecastRuns ?? FORECAST_RUNS;
  const day = localDay(now);
  const settings = await currentStudySettings();
  const settled = await settledDays(day, settings.limits.newPerDay);
  const [measured, habits, recall] = await Promise.all([
    measureLoad(now, settings.params.easyDays),
    measureHabits(now),
    measureRecall(settings.params, now),
  ]);
  // No day studied yet (a new deck) is no reason to forecast nothing: study every day.
  const fresh = measured.studyDays === 0;
  const studyShare = fresh || measured.plannedDays === 0 ? 1 : measured.plannedDaysStudied / measured.plannedDays;
  const restDayShare = fresh || measured.restDays === 0 ? 1 : measured.restDaysStudied / measured.restDays;
  const forecasts = await forecastsFor(day, { settings, habits, recall, studyShare, restDayShare }, now, days, runs);
  const limit = settings.limits.newPerDay;
  const find = (n: number): ForecastSummary | null => forecasts.find((f) => f.newPerDay === n) ?? null;
  const current = find(limit) as ForecastSummary;
  const advice = adviseLoad(
    {
      measured,
      current,
      higher: find(limit + 1),
      lower: limit > 0 ? find(limit - 1) : null,
      settledDays: settled,
      reviewsPerDay: settings.limits.reviewsPerDay,
    },
    rules,
  );
  return {
    day,
    measured,
    recall,
    habits: habits.sampled,
    settings: {
      newPerDay: limit,
      reviewsPerDay: settings.limits.reviewsPerDay,
      requestRetention: settings.params.requestRetention ?? null,
      sessionSize: settings.sessionSize,
    },
    forecasts,
    current,
    forecastDays: days,
    studyShare,
    restDayShare,
    settledDays: settled,
    rules,
    advice,
  };
}
