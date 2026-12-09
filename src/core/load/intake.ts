import { backlogNewCap } from "../deck/index.js";
import { isRestDay } from "../scheduling/index.js";
import { newCardAllowance, type StudySettings } from "../study/index.js";
import type { IntakePolicy } from "./forecast.js";

/**
 * The day's intake as a study session decides it, for the forecast: the
 * backlog's cap (`backlogNewCap`, as the app's `startSession` applies it),
 * then `newCardAllowance`, the very arithmetic `startSession` runs, with one
 * session a day and nothing studied yet that morning. Nothing here restates a
 * threshold, so a change to either rule moves the forecast with it.
 *
 * `newPerDay` overrides the daily limit, for the what-ifs the advice weighs
 * (one more, one fewer); the rest stays the settings'.
 */
export function sessionIntake(settings: StudySettings, newPerDay: number = settings.limits.newPerDay): IntakePolicy {
  const limits = { ...settings.limits, newPerDay };
  return ({ day, dueReviews, backlog }) => {
    const reviewBudget = Math.max(0, limits.reviewsPerDay);
    const sessionMaxNew = backlogNewCap({ flashcardsDue: backlog }) ?? settings.sessionMaxNew;
    const newCards = newCardAllowance({
      restDay: isRestDay(settings.params.easyDays, day),
      limits,
      newToday: 0,
      borrowed: 0,
      sessionSize: settings.sessionSize,
      sessionMaxNew,
      // As startSession queues them: learning steps always, Review cards up to the review limit.
      reviewsQueued: Math.min(settings.sessionSize, backlog - dueReviews + Math.min(dueReviews, reviewBudget)),
      dueReviews,
      reviewBudget,
    });
    return { newCards, reviewBudget };
  };
}
