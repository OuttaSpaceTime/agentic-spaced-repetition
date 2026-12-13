/**
 * The part of the SDK that runs code and nothing else. `index.ts` is the whole facade and loads the
 * database client with it; this file loads only the exercise runners, so the code-only app server
 * (src/app/code-server.ts) can use the sandbox without a database module in its import graph.
 */
export { runCode, RUN_TIMEOUT_RANGE, type RunCodeResult } from "../core/exercises/index.js";
