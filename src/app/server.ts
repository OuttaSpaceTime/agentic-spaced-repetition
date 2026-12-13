#!/usr/bin/env node
import { openDeck } from "../sdk/index.js";
import { createHandlers } from "./handlers.js";
import { dispatch, serve } from "./jsonlines.js";

export { dispatch };

/**
 * The Omvida app's connection to the deck: newline-delimited JSON over stdio.
 *
 *   -> {"id": 1, "method": "nextCard", "params": {"sessionId": "..."}}
 *   <- {"id": 1, "result": {...}}            or {"id": 1, "error": {"message": "..."}}
 *
 * plus one unsolicited line at start, {"ready": true}, once the database is
 * open. The app runs this as a QML Process for as long as it is open.
 *
 * Not MCP, which would also work over stdio: an MCP client in QML means
 * implementing the initialize handshake and tool-result envelopes by hand, for
 * nothing the app needs. Not the CLI per call either: each start costs about
 * a second of tsx, and the session cache lives here (session-service.ts).
 *
 * Requests run concurrently, so a three-second grade never holds up anything
 * else; the app orders the calls that depend on each other. stdout is the
 * protocol, so anything else that would print goes to stderr.
 */

/** Opens the deck and serves on stdio until stdin closes; `srs app` calls it. */
export async function runAppServer(): Promise<void> {
  console.log = (...args: unknown[]) => console.error(...args);
  await openDeck();
  serve(createHandlers());
}

const isMain = /src[/\\]app[/\\]server\.[jt]s$|build[/\\]app[/\\]server\.js$/.test(process.argv[1]);
if (isMain) {
  runAppServer().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
