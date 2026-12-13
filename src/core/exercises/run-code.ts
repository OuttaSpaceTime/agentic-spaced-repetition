import { LANGS, type Lang } from "./runners.js";
import { MAX_OUTPUT_BYTES, runSandboxed, type SandboxReport, type SandboxResult } from "./sandbox.js";

/**
 * Runs a free snippet, not a card: the same sandbox and the same per-language
 * runners as a code card (sandbox.ts, runners.ts), with no cases. What omdialog's
 * code cells and Claude's `run_code` tool need is what the code printed and how it
 * ended, which is what a notebook cell shows too.
 *
 * Each runner's harness already evaluates the source in the language's own way,
 * prints to the real stdout and stderr, and reports a raised error on fd 3. So this
 * file adds nothing to the sandbox: it asks for a run without cases and reshapes
 * the answer into the shape of a notebook's outputs. The same limits hold as for a
 * card (memory, processes, file sizes, no network, a read-only system, 64 KiB kept of
 * each stream and the run stopped past it), and so does the runner's time limit, which
 * `timeoutMs` may move within RUN_TIMEOUT_RANGE.
 *
 * Not shown: the value of the last expression. A REPL-like "execute_result" would need
 * a parser per language to find that expression; what a snippet prints is the output,
 * as in a script. Postgres is the exception that proves it: its statements print
 * nothing, so the result sets of its SELECTs are the output (`displays`).
 */

/** What a snippet may be asked to wait for, in milliseconds: shorter than a blink is no run, longer is a loop. */
export const RUN_TIMEOUT_RANGE = { min: 100, max: 30_000 } as const;
/** Source text longer than this is refused outright: it is a paste gone wrong, not a snippet. */
export const MAX_CODE_BYTES = 1024 * 1024;

/**
 * A notebook's `display_data`: mime type to payload. `text/plain` for a table,
 * `image/png` (base64) for the page an HTML snippet drew.
 */
export type RunDisplay = Record<string, string>;

export interface RunCodeError {
  /** The error class as the language names it (`ZeroDivisionError`), or ours (`Timeout`, `OutputLimit`, `Unavailable`). */
  name: string;
  message: string;
  /** Where it was raised, one frame per entry, as the harness reported them. Absent when there are none. */
  traceback?: string[];
}

export interface RunCodeResult {
  stdout: string;
  stderr: string;
  /** Absent when the snippet drew nothing. */
  displays?: RunDisplay[];
  /** Absent when the code ran to its end. */
  error?: RunCodeError;
  durationMs: number;
  /** Stopped by the time limit. `error` then says `Timeout`. */
  timedOut: boolean;
  /** Stopped by the caller's signal (`stopRun`). `error` then says `Stopped`. */
  stopped: boolean;
  /** stdout or stderr passed the cap: the run was stopped and these are the start of what it printed. */
  outputCut: boolean;
}

export function isLang(name: string): name is Lang {
  return (LANGS as readonly string[]).includes(name);
}

/** The error a language names: `Name: message` first, with its frames after, or Ruby's `message (Name)`. */
export function describeError(lang: Lang, report: SandboxReport): RunCodeError {
  const text = (report.error ?? "").trimEnd();
  const [first = "", ...rest] = text.split("\n");
  const frames = rest.filter((line) => line.startsWith("\tfrom ")).map((line) => line.slice("\tfrom ".length));
  const more = rest.filter((line) => !line.startsWith("\tfrom ")).join("\n");
  const withFrames = (error: RunCodeError): RunCodeError => (frames.length > 0 ? { ...error, traceback: frames } : error);

  if (report.typeError === true) {
    // "TypeScript main.ts:3: error TS2322: Type ..."
    const found = /^TypeScript (\S+?):(\d+): (error TS\d+): ([^]*)$/.exec(text);
    if (found != null) return { name: "TypeScriptError", message: `${found[3]}: ${found[4]}`, traceback: [`${found[1]}:${found[2]}`] };
    return { name: "TypeScriptError", message: text };
  }
  if (lang === "ruby") {
    // detailed_message: "main.rb:3:in 'Integer#/': divided by 0 (ZeroDivisionError)", a longer message after it.
    const found = /^(?:(?<where>\S+:\d+:in [^:]*): )?(?<message>[^]*?) \((?<name>[A-Z][\w:]*)\)$/.exec(first)?.groups;
    if (found != null) {
      const message = more === "" ? found["message"]! : `${found["message"]!}\n${more}`;
      const where = found["where"] as string | undefined;
      return { name: found["name"]!, message, ...(where != null ? { traceback: [where, ...frames] } : frames.length > 0 ? { traceback: frames } : {}) };
    }
  }
  if (lang === "postgres") return { name: "PostgresError", message: first.replace(/^main\.sql: /, "") };
  // Python's, JavaScript's: "ZeroDivisionError: division by zero", "SyntaxError: ...".
  const found = /^(?<name>[A-Za-z_$][\w$.]*): (?<message>[^]*)$/.exec(first)?.groups;
  if (found != null) return withFrames({ name: found["name"]!, message: more === "" ? found["message"]! : `${found["message"]!}\n${more}` });
  return withFrames({ name: "Error", message: more === "" ? first : `${first}\n${more}` });
}

/** Longest a value is shown in a table: the harness already cut it at 16 KiB, which no table row can use. */
export const MAX_CELL_CHARS = 200;

/** A query's rows as a plain-text table: what a terminal shows of a result set. */
export function renderTable(table: { columns: string[]; rows: unknown[][]; total: number }): string {
  const text = (value: unknown): string => (value === null ? "NULL" : typeof value === "string" ? value : JSON.stringify(value));
  const cell = (value: unknown): string => {
    const shown = text(value);
    return shown.length > MAX_CELL_CHARS ? `${shown.slice(0, MAX_CELL_CHARS)}... (cut off)` : shown;
  };
  const rows = table.rows.map((row) => row.map(cell));
  const widths = table.columns.map((name, i) => Math.max(name.length, ...rows.map((row) => (row[i] ?? "").length)));
  const line = (values: string[]): string => values.map((v, i) => v.padEnd(widths[i] ?? 0)).join(" | ").trimEnd();
  const out = [line(table.columns), widths.map((w) => "-".repeat(w)).join("-+-"), ...rows.map(line)];
  if (table.total > rows.length) out.push(`... ${table.total - rows.length} more rows`);
  else out.push(`(${table.total} ${table.total === 1 ? "row" : "rows"})`);
  return out.join("\n");
}

function displaysOf(report: SandboxReport | null): RunDisplay[] | undefined {
  if (report == null) return undefined;
  const found: RunDisplay[] = [];
  for (const table of report.tables ?? []) found.push({ "text/plain": renderTable(table) });
  if (report.picture != null && report.picture !== "") found.push({ "image/png": report.picture });
  return found.length > 0 ? found : undefined;
}

function shape(lang: Lang, run: SandboxResult): RunCodeResult {
  const base = { stdout: run.stdout, stderr: run.stderr, durationMs: run.durationMs, outputCut: run.outputCut };
  const outcome = { timedOut: false, stopped: false };
  if (run.cancelled) return { ...base, timedOut: false, stopped: true, error: { name: "Stopped", message: "the run was stopped" } };
  if (run.status === "timeout") {
    return { ...base, ...outcome, timedOut: true, error: { name: "Timeout", message: run.failure ?? "the time limit passed" } };
  }
  if (run.status === "unavailable") {
    return { ...base, ...outcome, error: { name: "Unavailable", message: run.failure ?? `no runner for ${lang}` } };
  }
  const displays = displaysOf(run.report);
  const withDisplays = displays === undefined ? base : { ...base, displays };
  // Past the cap the run was killed, and whether it had reported by then is a race: a
  // `print` of one huge string finishes before the kill lands. So the cap is the error
  // either way, and what is kept is the start of the output.
  if (run.outputCut) {
    const message = `the output passed ${MAX_OUTPUT_BYTES / 1024} KiB: what is kept is its start, and the run was stopped`;
    return { ...withDisplays, ...outcome, error: { name: "OutputLimit", message } };
  }
  if (run.report == null) {
    // It ended without reporting: `exit!`, a crash.
    return { ...withDisplays, ...outcome, error: { name: "RunError", message: run.failure ?? "the code ended before finishing" } };
  }
  if (run.report.error != null) return { ...withDisplays, ...outcome, error: describeError(lang, run.report) };
  return { ...withDisplays, ...outcome };
}

/**
 * Runs `code` in `lang`. `signal` stops it (the result says `stopped`). Throws for a
 * language the runners don't have or code that is not text, so a caller that sent
 * nonsense hears so; anything the code itself does is a result, never a throw.
 */
export async function runCode(
  input: { lang: string; code: string; timeoutMs?: number },
  signal?: AbortSignal
): Promise<RunCodeResult> {
  if (!isLang(input.lang)) throw new Error(`unknown language "${input.lang}" (the runners have ${LANGS.join(", ")})`);
  if (typeof input.code !== "string") throw new Error("code must be a string");
  if (Buffer.byteLength(input.code) > MAX_CODE_BYTES) throw new Error(`the code is longer than ${MAX_CODE_BYTES / 1024} KiB`);
  const { min, max } = RUN_TIMEOUT_RANGE;
  if (input.timeoutMs != null && (!Number.isFinite(input.timeoutMs) || input.timeoutMs < min || input.timeoutMs > max)) {
    throw new Error(`timeoutMs must be between ${min} and ${max}`);
  }
  const run = await runSandboxed(
    { lang: input.lang, source: input.code, cases: [], ...(input.timeoutMs != null ? { timeoutMs: input.timeoutMs } : {}) },
    signal
  );
  return shape(input.lang, run);
}
