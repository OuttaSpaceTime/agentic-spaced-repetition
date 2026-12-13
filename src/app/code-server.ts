#!/usr/bin/env node
import { createCodeHandlers } from "./code-handlers.js";
import { serve } from "./jsonlines.js";

/**
 * The code-only app server: `runCode` and `stopRun` on newline-delimited JSON over stdio,
 * the same protocol as server.ts, and no deck. Its import graph has no database module
 * (the SDK facade's `code.ts`, `jsonlines.ts` and the code handlers; checked by
 * __tests__/app/code-server-graph.test.ts), so it cannot read or write master.db whatever
 * its environment says. omdialog starts it for its code cells.
 */
export function runCodeServer(): void {
  console.log = (...args: unknown[]) => console.error(...args);
  serve(createCodeHandlers());
}

const isMain = /src[/\\]app[/\\]code-server\.[jt]s$|build[/\\]app[/\\]code-server\.js$/.test(process.argv[1] ?? "");
if (isMain) runCodeServer();
