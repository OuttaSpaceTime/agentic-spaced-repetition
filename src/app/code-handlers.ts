import { runCode } from "../sdk/code.js";
import type { Handler } from "./jsonlines.js";
import { optNum, optString, str } from "./params.js";

/** Free snippets running at once; the next is refused, not queued: a client that wants more waits for one. */
export const MAX_CONCURRENT_RUNS = 4;

/**
 * `runCode {lang, code, timeoutMs?, runId?}` and `stopRun {runId}`: a free snippet in the
 * code cards' sandbox (core/exercises/run-code.ts), for programs that run code that is not a
 * card (omdialog's code cells). Unlike `runExercise`, which stops the run before it because
 * the app sends one per pause in the typing and only the newest matters, these runs are
 * independent requests: up to MAX_CONCURRENT_RUNS go at once, and one is stopped only by name.
 * `runId` is the caller's own name for the run (any string; one in use is refused), what
 * `stopRun` takes; without it the run cannot be stopped, only waited for. Separate from
 * `createHandlers` because a caller that wants only this (code-server.ts) opens no deck.
 */
export function createCodeHandlers(): Record<string, Handler> {
  const running = new Map<string, AbortController>();
  let anonymous = 0;
  return {
    runCode: async (p) => {
      const lang = str(p, "lang");
      if (typeof p.code !== "string") throw new Error("missing parameter: code");
      const timeoutMs = optNum(p, "timeoutMs");
      const runId = optString(p, "runId") ?? `anonymous-${++anonymous}`;
      if (running.has(runId)) throw new Error(`a run named "${runId}" is already going`);
      if (running.size >= MAX_CONCURRENT_RUNS) throw new Error(`too many code runs at once (${MAX_CONCURRENT_RUNS}): wait for one to finish`);
      const run = new AbortController();
      running.set(runId, run);
      try {
        return await runCode({ lang, code: p.code, ...(timeoutMs != null ? { timeoutMs } : {}) }, run.signal);
      } finally {
        running.delete(runId);
      }
    },
    stopRun: async (p) => {
      const run = running.get(str(p, "runId"));
      run?.abort();
      return { stopped: run != null };
    },
  };
}
