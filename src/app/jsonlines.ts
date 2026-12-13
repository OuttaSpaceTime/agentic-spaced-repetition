import { createInterface } from "node:readline";

/**
 * The JSON-lines loop the app servers share: newline-delimited JSON over stdio,
 * `{id, method, params}` in and `{id, result | error}` out, one `{"ready": true}` line
 * at start. Imports nothing of the deck (not even the SDK), so the code-only server
 * (code-server.ts) is made of this and the code handlers alone, and no database
 * module is in its import graph (__tests__/app/code-server-graph.test.ts).
 */

export type Handler = (params: Record<string, unknown>) => Promise<unknown>;

export async function dispatch(
  handlers: Record<string, Handler>,
  line: string
): Promise<string | null> {
  if (line.trim() === "") return null;
  let req: { id?: unknown; method?: unknown; params?: unknown };
  try {
    req = JSON.parse(line) as typeof req;
  } catch {
    return JSON.stringify({ id: null, error: { message: "request is not JSON" } });
  }
  const id = typeof req.id === "number" || typeof req.id === "string" ? req.id : null;
  const method = typeof req.method === "string" ? req.method : "";
  const handler = Object.prototype.hasOwnProperty.call(handlers, method) ? handlers[method] : undefined;
  if (handler === undefined) {
    return JSON.stringify({ id, error: { message: `unknown method: ${method}` } });
  }
  const params =
    req.params != null && typeof req.params === "object" && !Array.isArray(req.params)
      ? (req.params as Record<string, unknown>)
      : {};
  try {
    const result = await handler(params);
    return JSON.stringify({ id, result: result ?? null });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({ id, error: { message } });
  }
}

/**
 * Serves `handlers` on stdio until stdin closes. The server's whole life, whatever it serves.
 * Ending ends the sandboxes still running and removes their folders (the `exit` hook in
 * exercises/sandbox.ts does it; SIGTERM and SIGINT only have to exit for it to run).
 */
export function serve(handlers: Record<string, Handler>): void {
  const write = (s: string): void => {
    process.stdout.write(s + "\n");
  };
  write(JSON.stringify({ ready: true }));

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    void dispatch(handlers, line).then((out) => {
      if (out != null) write(out);
    });
  });
  // The app quitting closes stdin; that is the whole shutdown protocol.
  rl.on("close", () => process.exit(0));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
}
