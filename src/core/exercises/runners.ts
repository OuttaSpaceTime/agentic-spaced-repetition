import { execFile } from "child_process";
import { existsSync } from "fs";
import { access, mkdir, readFile, realpath, rename } from "fs/promises";
import { createRequire } from "module";
import { homedir } from "os";
import { delimiter, dirname, join } from "path";
import { promisify } from "util";
import { ROOT } from "../../root.js";

/**
 * What differs between the languages a code card can be in: the interpreter, the
 * harness that evaluates the source and each case, and a few words of the card's
 * own text. The sandbox around them (exercises/sandbox.ts) is the same for all.
 *
 * Every harness does the same: evaluate the setup (hidden code that runs first, in
 * the same scope; an error there is the card's, said as `setup: ...`), then the source, then each case's expression
 * and goal, compare them as values the language's own way, and write
 * `{error, cases: [{pass, actual, goal, error}]}` to fd 3. A syntax or type error
 * in the source is `error`, which stops before any case. A case's `actual` is null
 * exactly when its expression raised; an error beside a value is the goal's. A case
 * whose goal is null has only its expression evaluated: a prediction answered
 * "error" or "type error" has no value to compare (exercises.ts). TypeScript's marks
 * what its compiler refused `typeError: true`, the whole report's when it is in the
 * source, a case's when it is in that case's expression, which then doesn't run.
 * HTML's adds `picture`, the page as a PNG in base64.
 */

export const LANGS = ["ruby", "python", "javascript", "typescript", "postgres", "html"] as const;
export type Lang = (typeof LANGS)[number];

export interface Runner {
  /** The harness's file name in /exercise: its extension tells the interpreter what it is. */
  file: string;
  harness: string;
  /** The interpreter, or null when this machine has none. */
  locate(): Promise<string | null>;
  /** Said when `locate` finds none. */
  missing: string;
  /** What a run needs besides the interpreter, read-only. */
  binds(bin: string): string[];
  /** More binds that take some work to have ready, once (Postgres's snapshot). */
  prepare?(): Promise<string[]>;
  /** The interpreter's arguments, the harness and its input last. */
  args: string[];
  timeoutMs: number;
  /** Starts a comment: the card shows each case's goal after it. */
  comment: string;
  /** What a blank holds when nothing is typed: a card passing with it asks nothing. */
  nothing: string;
  /** Whether a compiler checks types before the run, so a prediction can be "type error". */
  typeChecks: boolean;
  /** Its own limits, where the sandbox's would stop it from starting at all. */
  limits?: Partial<Limits>;
}

/** What a run may use. `memory` is prlimit's own option, as what to cap differs. */
export interface Limits {
  memory: string;
  processes: number;
  tmpfs: number;
}

// ---- finding an interpreter -----------------------------------------------------

/** An interpreter outside /usr brings its install directory with it. */
function prefixBinds(bin: string): string[] {
  if (bin.startsWith("/usr/")) return [];
  const prefix = dirname(dirname(bin));
  return ["--ro-bind", prefix, prefix];
}

/**
 * The newest `name` this machine has: mise's when it has one, else the first on
 * the PATH. Not through mise's shims: a shim needs mise and its config, which the
 * sandbox hides. Asked in this repo, so its mise.toml's pin (Ruby's) holds for the
 * MCP server too, which runs in the study repo.
 */
async function findOnMachine(name: string, envVar: string): Promise<string | null> {
  const given = process.env[envVar];
  if (given != null && given !== "") return realpath(given).catch(() => null);
  try {
    const cwd = ROOT;
    const { stdout } = await promisify(execFile)("mise", ["which", name], { timeout: 5000, cwd });
    if (stdout.trim() !== "") return await realpath(stdout.trim());
  } catch {
    // No mise, or it pins none: the PATH's, below.
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "" || dir.includes("mise/shims")) continue;
    try {
      return await realpath(join(dir, name));
    } catch {
      continue;
    }
  }
  return null;
}

/** Cached: a machine's interpreters don't move while the server runs. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | null = null;
  return () => (cached ??= make());
}

/**
 * The Node that runs this server. Not looked up: it is the one already running,
 * and it runs TypeScript and SQL's WASM Postgres as well as JavaScript.
 */
const locateNode = once(() => {
  const given = process.env.FLASHCARD_NODE;
  return realpath(given != null && given !== "" ? given : process.execPath).catch(() => null);
});

/** An npm package's directory, found the way this server finds its own dependencies. */
function packageDir(name: string): string {
  const entry = createRequire(import.meta.url).resolve(name);
  const marker = `node_modules/${name}`;
  return entry.slice(0, entry.indexOf(marker) + marker.length);
}

/**
 * Where TypeScript 7's native compiler is, or "" when npm installed none. Its
 * platform package, not `typescript` itself under an alias: that one brings a second
 * `tsc`, which an `npm install` links over the 5.9 that eslint and the build need.
 */
function nativeTypescriptDir(): string {
  try {
    return dirname(createRequire(import.meta.url).resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`));
  } catch {
    return "";
  }
}

// ---- Ruby ---------------------------------------------------------------------------

/**
 * All in the methods of a nameless module: a local of this file would be visible
 * through TOPLEVEL_BINDING to the code it runs, and a named module could collide
 * with a card's own `class Exercise`, or be reopened by it and pass a wrong answer.
 * Backtraces are cut to the frames in that code: the runner's own are noise to
 * someone reading their mistake. ARGV is emptied, or `gets` in a card would read
 * the input file, solutions and all.
 */
const RUBY_HARNESS = String.raw`
require "json"

Module.new do
  def self.describe(e)
    frames = e.backtrace.to_a.select { |line| line.match?(/\A(setup\.rb|main\.rb|case \d+|goal \d+)/) }
    ([e.detailed_message(highlight: false)] + frames.map { |line| "\tfrom #{line}" }).join("\n").scrub
  end

  def self.attempt(code, file)
    [eval(code, TOPLEVEL_BINDING, file, 1), nil]
  rescue Exception => e
    [nil, describe(e)]
  end

  def self.shown(value)
    text = value.inspect.scrub
    text.length > 16_384 ? "#{text[0, 16_384]}... (cut off)" : text
  rescue Exception => e
    "(could not inspect: #{e.class})"
  end

  # ran: the expression gave a value, so an error raised after it (a == that raises)
  # keeps that value beside it, and doesn't read as the case raising.
  def self.judge(item, index)
    ran = false
    actual, error = attempt(item["expr"], "case #{index + 1}")
    return { pass: false, actual: nil, goal: nil, error: error } if error
    ran = true
    return { pass: false, actual: shown(actual), goal: nil, error: nil } if item["goal"].nil?
    goal, error = attempt(item["goal"], "goal #{index + 1}")
    return { pass: false, actual: shown(actual), goal: nil, error: error } if error
    { pass: actual == goal, actual: shown(actual), goal: shown(goal), error: nil }
  rescue Exception => e
    { pass: false, actual: ran ? shown(actual) : nil, goal: nil, error: describe(e) }
  end

  def self.run(input)
    unless input["setup"].to_s.empty?
      _, error = attempt(input["setup"], "setup.rb")
      return { error: "setup: #{error}", cases: [] } if error
    end
    _, error = attempt(input["source"], "main.rb")
    return { error: error, cases: [] } if error
    { error: nil, cases: input["cases"].each_with_index.map { |item, i| judge(item, i) } }
  end

  def self.main
    $stdout.sync = true
    report = run(JSON.parse(File.read(ARGV.shift)))
    verdict = IO.new(3, "w")
    verdict.write(JSON.generate(report))
    verdict.close
  end
end.main
`;

// ---- Python -------------------------------------------------------------------------

/**
 * `==`, but a bool is not the int it equals: `True` answers `True`, not `1`. Cases
 * are expressions (compiled in "eval" mode), so a statement there is a syntax error.
 */
const PYTHON_HARNESS = String.raw`
import json, os, re, sys, traceback

def describe(e):
    if isinstance(e, SyntaxError):
        return f"SyntaxError: {e.msg}\n\tfrom {e.filename}:{e.lineno}"
    mine = re.compile(r"(setup\.py|main\.py|case \d+|goal \d+)\Z")
    frames = [f for f in traceback.extract_tb(e.__traceback__) if mine.match(f.filename)]
    head = f"{type(e).__name__}: {e}"
    return "\n".join([head] + [f"\tfrom {f.filename}:{f.lineno}:in {f.name}" for f in frames])

def shown(value):
    try:
        text = repr(value)
    except BaseException as e:
        return f"(could not repr: {type(e).__name__})"
    return text if len(text) <= 16384 else text[:16384] + "... (cut off)"

def same(a, b):
    if isinstance(a, bool) != isinstance(b, bool):
        return False
    return a == b

def attempt(code, name, mode, ns):
    try:
        return eval(compile(code, name, mode), ns), None
    except BaseException as e:
        return None, describe(e)

# ran: as Ruby's, a value the expression gave stays beside an error raised after it.
def judge(item, i, ns):
    ran = False
    actual = None
    try:
        actual, error = attempt(item["expr"], f"case {i + 1}", "eval", ns)
        if error: return {"pass": False, "actual": None, "goal": None, "error": error}
        ran = True
        if item["goal"] is None: return {"pass": False, "actual": shown(actual), "goal": None, "error": None}
        goal, error = attempt(item["goal"], f"goal {i + 1}", "eval", ns)
        if error: return {"pass": False, "actual": shown(actual), "goal": None, "error": error}
        return {"pass": bool(same(actual, goal)), "actual": shown(actual), "goal": shown(goal), "error": None}
    except BaseException as e:
        return {"pass": False, "actual": shown(actual) if ran else None, "goal": None, "error": describe(e)}

def run(data):
    ns = {"__name__": "__main__"}
    if data.get("setup"):
        _, error = attempt(data["setup"], "setup.py", "exec", ns)
        if error: return {"error": "setup: " + error, "cases": []}
    _, error = attempt(data["source"], "main.py", "exec", ns)
    if error: return {"error": error, "cases": []}
    return {"error": None, "cases": [judge(c, i, ns) for i, c in enumerate(data["cases"])]}

path = sys.argv[1]
sys.argv = [sys.argv[0]]
with open(path) as f:
    data = json.load(f)
report = run(data)
sys.stdout.flush()
with os.fdopen(3, "w") as verdict:
    verdict.write(json.dumps(report))
`;

// ---- JavaScript and TypeScript -------------------------------------------------------

/**
 * One evaluator for both: `prepare` turns a snippet into JavaScript (TypeScript's
 * is the compiler's). Everything runs as scripts in the global scope, so a
 * top-level let, const or class of the source is there for each case. An
 * expression is tried in parentheses first, which is what lets \`{ a: 1 }\` be an
 * object and not a block. Values are compared deeply and strictly, Map, Set and
 * NaN included; a promise is awaited. The harness's own names are in a function,
 * out of the card's reach.
 */
const JS_CORE = String.raw`
const vm = require("node:vm");
const util = require("node:util");
const fs = require("node:fs");

// Never empty: \`throw ""\` is still a throw, and "" would read as none.
function describe(e) {
  if (!(e instanceof Error)) return String(e) || "(threw " + util.inspect(e) + ")";
  const mine = /(?:\(|at )(setup\.js|main\.js|case \d+|goal \d+):(\d+)/;
  const frames = String(e.stack).split("\n").map((l) => l.match(mine)).filter(Boolean);
  const where = e.name === "SyntaxError" ? String(e.stack).split("\n")[0].match(/^(setup\.js|main\.js|case \d+|goal \d+):(\d+)/) : null;
  const lines = frames.map((m) => "\tfrom " + m[1] + ":" + m[2]);
  if (where) lines.unshift("\tfrom " + where[1] + ":" + where[2]);
  return [e.name + ": " + e.message, ...lines].join("\n");
}

function shown(value) {
  const text = util.inspect(value, { depth: null, breakLength: Infinity, maxArrayLength: 1000, maxStringLength: 16384 });
  return text.length > 16384 ? text.slice(0, 16384) + "... (cut off)" : text;
}

// Compiled before it runs, so that only a compile error sends an expression to its
// second try: a SyntaxError the code raises itself must not run it twice.
function evaluate(prepare, code, file, parenthesised) {
  let script;
  if (parenthesised) {
    try { script = new vm.Script(prepare(code, true), { filename: file }); } catch (e) { script = null; }
  }
  return (script ?? new vm.Script(prepare(code, false), { filename: file })).runInThisContext();
}

async function attempt(prepare, code, file, parenthesised) {
  try {
    let value = evaluate(prepare, code, file, parenthesised);
    if (value && typeof value.then === "function") value = await value;
    return [value, null];
  } catch (e) {
    return [undefined, describe(e)];
  }
}

async function judge(prepare, item, i) {
  const [actual, error] = await attempt(prepare, item.expr, "case " + (i + 1), true);
  if (error != null) return { pass: false, actual: null, goal: null, error };
  if (item.goal == null) return { pass: false, actual: shown(actual), goal: null, error: null };
  const [goal, goalError] = await attempt(prepare, item.goal, "goal " + (i + 1), true);
  if (goalError != null) return { pass: false, actual: shown(actual), goal: null, error: goalError };
  return { pass: util.isDeepStrictEqual(actual, goal), actual: shown(actual), goal: shown(goal), error: null };
}

// refused: what TypeScript's compiler refused, null for JavaScript. In the source, it
// stops everything; in a case's expression, only that case, which doesn't run. In the
// setup it is the card's mistake, not an answer: no typeError, so a prediction of
// "type error" can't pass on it.
async function run(prepare, input, refused) {
  if (refused?.setup) return { error: "setup: " + refused.setup, cases: [] };
  if (refused?.source) return { error: refused.source, typeError: true, cases: [] };
  if (input.setup) {
    const [, setupError] = await attempt(prepare, input.setup, "setup.js", false);
    if (setupError != null) return { error: "setup: " + setupError, cases: [] };
  }
  const [, error] = await attempt(prepare, input.source, "main.js", false);
  if (error != null) return { error, cases: [] };
  const cases = [];
  for (let i = 0; i < input.cases.length; i++) {
    const own = refused?.cases[i];
    cases.push(own ? { pass: false, actual: null, goal: null, error: own, typeError: true } : await judge(prepare, input.cases[i], i));
  }
  return { error: null, cases };
}

function report(result) {
  const text = Buffer.from(JSON.stringify(result));
  for (let at = 0; at < text.length; ) at += fs.writeSync(3, text, at);
}
`;

const JAVASCRIPT_HARNESS = String.raw`
${JS_CORE}
const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.argv.length = 2;
// A snippet is its own JavaScript; the second try is the snippet bare.
run((code, wrap) => (wrap ? "(" + code + "\n)" : code), input, null).then((r) => { report(r); process.exit(0); });
`;

/**
 * Type-checked first, with `tsc --strict`: a card about what the compiler rejects is
 * the reason to use TypeScript. The source and every case's expression are one file,
 * so a case sees the source's types. An error in the source stops every case; one in
 * a case's expression is that case's, by its line, and the other cases still run, so
 * one card can ask which of its calls the compiler refuses. Each snippet is also a
 * file of its own, compiled to JavaScript without a check, and that is what runs. The
 * two compilations go side by side, before any case. The compiler is TypeScript 7's native one, a process
 * rather than a library: loading the JavaScript one and its lib took 0.4 s of every
 * run. The files go in /tmp, which is the one place the sandbox lets a run write; lib
 * is beside the binary, mounted read-only. Only `console` is declared: there is no
 * @types/node in here, nor the DOM.
 */
const TYPESCRIPT_HARNESS = (tscPath: string): string => String.raw`
${JS_CORE}
const { execFile } = require("node:child_process");
const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.argv.length = 2;

// What it printed. Errors in the code and a crash of its own both exit with 2, so a
// compiler that failed is known by its stderr, otherwise empty, or by naming no error.
// GOMAXPROCS: a thread per core, twice, could pass the sandbox's limit on processes.
// noResolve: a reference or import could reach the other compilation's files, half written.
function tsc(args) {
  const all = ["--target", "es2023", "--noResolve", ...args];
  return new Promise((resolve, reject) => {
    execFile(${JSON.stringify(tscPath)}, all, { cwd: "/tmp", env: { GOMAXPROCS: "4" }, maxBuffer: Infinity }, (e, stdout, stderr) => {
      if (stderr !== "" || (e && (e.signal || stdout === ""))) reject(new Error(stderr.split("\n")[0] || e.message));
      else resolve(stdout);
    });
  });
}

async function typeErrors() {
  const caseLines = input.cases.map((c) => "void (" + c.expr + "\n);");
  // The setup first, in the same file, so the source sees its types.
  const setup = input.setup ? input.setup + "\n" : "";
  const setupLines = input.setup ? input.setup.split("\n").length : 0;
  const text = setup + input.source + "\n" + caseLines.join("\n") + "\n";
  fs.writeFileSync("/tmp/main.ts", text);
  fs.writeFileSync("/tmp/env.d.ts", "declare const console: { log(...a: unknown[]): void; error(...a: unknown[]): void; warn(...a: unknown[]): void };\n");
  const printed = await tsc(["--strict", "--noEmit", "--skipLibCheck", "--lib", "es2023", "--module", "es2015", "--moduleDetection", "force", "env.d.ts", "main.ts"]);
  if (printed === "") return { setup: null, source: null, cases: [] };
  // One error each, the lines of a longer message with it. One without a place is the
  // code's too when it is about types (TS2318, for a "using" that this lib has no type
  // for) and stands at line 1; any other is the compiler's own, its options or its files.
  const errors = printed.trimEnd().split(/\n(?=(?:\S+\(\d+,\d+\): )?error TS\d+: )/);
  const own = errors.find((d) => /^error TS(?!2)/.test(d));
  if (own) throw new Error(own);
  const found = errors.map((d) => d.match(/^(?:main\.ts\((\d+),\d+\): )?(error [^]*)$/));
  const sourceLines = setupLines + input.source.split("\n").length;
  const setupErrors = [];
  const source = [];
  const cases = input.cases.map(() => []);
  for (const d of found) {
    // One without a place stands at the source's first line, never the setup's: it is
    // about types the code uses, and the setup only holds plumbing.
    const line = d[1] == null ? setupLines + 1 : Number(d[1]);
    if (line <= setupLines) { setupErrors.push("TypeScript setup.ts:" + line + ": " + d[2]); continue; }
    if (line <= sourceLines) { source.push("TypeScript main.ts:" + (line - setupLines) + ": " + d[2]); continue; }
    // Past the source are the cases: line sourceLines + 1 is the first one.
    let n = 0, upTo = sourceLines;
    for (const c of input.cases) { upTo += c.expr.split("\n").length + 1; n++; if (line <= upTo) break; }
    cases[n - 1].push("TypeScript case " + n + ": " + d[2]);
  }
  const said = (list) => (list.length === 0 ? null : list.slice(0, 10).join("\n"));
  return { setup: said(setupErrors), source: said(source), cases: cases.map(said) };
}

const snippet = (code, wrap) => (wrap ? "(" + code + "\n)" : code);

// Every snippet's JavaScript, by its TypeScript: its types come off, nothing else
// changes. Each is compiled on its own (isolatedModules). Its errors are the check's to
// say, but a /tmp too full for a file leaves it empty, and an empty case is undefined.
async function compiled() {
  const codes = input.cases.flatMap((c) => (c.goal == null ? [c.expr] : [c.expr, c.goal]));
  const texts = [...new Set([...(input.setup ? [input.setup] : []), input.source, ...codes.flatMap((code) => [snippet(code, true), code])])];
  fs.mkdirSync("/tmp/ts");
  texts.forEach((text, i) => fs.writeFileSync("/tmp/ts/" + i + ".ts", text));
  const printed = await tsc(["--noCheck", "--noLib", "--isolatedModules", "--module", "commonjs", "--outDir", "js", ...texts.map((_, i) => "ts/" + i + ".ts")]);
  const unwritten = printed.match(/^error TS5033: .*/m);
  if (unwritten) throw new Error(unwritten[0]);
  return new Map(texts.map((text, i) => {
    const js = fs.readFileSync("/tmp/js/" + i + ".js", "utf8");
    // TypeScript 7 makes every script strict and can't be told not to; one that says so itself stays.
    return [text, /^\s*(["'])use strict\1/.test(text) ? js : js.replace(/^"use strict";\n/, "")];
  }));
}

Promise.all([typeErrors(), compiled()])
  .then(
    ([refused, js]) => run((code, wrap) => js.get(snippet(code, wrap)), input, refused),
    (e) => ({ error: "could not type-check: " + describe(e), cases: [] }),
  )
  .then((r) => { report(r); process.exit(0); });
`;

// ---- Postgres -----------------------------------------------------------------------

/**
 * PGlite: Postgres itself, compiled to WASM, in memory and empty on every run. The
 * source is SQL that sets up (it can be many statements); a case's expr is one query
 * and its goal the rows it returns, as an array of rows, each an array of values:
 * \`[[1, "ada"], [2, "bob"]]\`. Rows are compared as they come, so a card whose
 * order matters says ORDER BY. Each case runs in a transaction rolled back after, so
 * an UPDATE in one doesn't change the next. A bigint comes as a number when it fits,
 * a date as its ISO text, and a numeric as the text Postgres prints, which is what
 * the goal has to be. The source's own result sets (a SELECT in it) come back as `tables`,
 * for a snippet run as a snippet; a card ignores them.
 */
const POSTGRES_HARNESS = (pglitePath: string): string => String.raw`
import { PGlite } from ${JSON.stringify(pglitePath)};
import fs from "node:fs";
import util from "node:util";
import vm from "node:vm";

const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.argv.length = 2;

const plain = (value) => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? (Number.isSafeInteger(Number(v)) ? Number(v) : String(v)) : v)));
const shown = (value) => { const t = JSON.stringify(value); return t.length > 16384 ? t.slice(0, 16384) + "... (cut off)" : t; };
const message = (e) => String(e && e.message ? e.message : e);
// Deep, so a jsonb object's keys are in Postgres's order, not the order the goal was typed in.
const same = (a, b) => util.isDeepStrictEqual(a, b);

// What the source's own statements returned, for a snippet run for its output (run-code.ts):
// every statement that gave columns, a screenful of rows each. A card ignores it. Each value is
// cut like \`shown()\` cuts one (16 KiB), and the lot is held to a budget of characters, so a
// SELECT of a huge value or of a hundred big rows cannot grow the verdict (4 MiB) past what the
// run can send: rows past the budget are left out, and \`total\` still says how many there were.
const TABLE_BUDGET = 256 * 1024;
function cellText(value) {
  if (typeof value === "string") return value.length > 16384 ? value.slice(0, 16384) + "... (cut off)" : value;
  const text = JSON.stringify(value);
  return text !== undefined && text.length > 16384 ? text.slice(0, 16384) + "... (cut off)" : value;
}
function tablesOf(results) {
  let left = TABLE_BUDGET;
  return results
    .filter((r) => r.fields.length > 0)
    .slice(0, 20)
    .map((r) => {
      const rows = [];
      for (const row of plain(r.rows.slice(0, 200))) {
        const cells = row.map(cellText);
        left -= cells.reduce((sum, c) => sum + (typeof c === "string" ? c.length : String(c).length) + 2, 0);
        if (left < 0) break;
        rows.push(cells);
      }
      return { columns: r.fields.map((f) => f.name), rows, total: r.rows.length };
    });
}

function parseGoal(text) {
  return plain(vm.runInNewContext("(" + text + "\n)", {}, { timeout: 1000 }));
}

async function judge(db, item, i) {
  let actual;
  try {
    await db.exec("BEGIN");
    const result = await db.query(item.expr, [], { rowMode: "array" });
    actual = plain(result.rows);
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => {});
    return { pass: false, actual: null, goal: null, error: "case " + (i + 1) + ": " + message(e) };
  }
  await db.exec("ROLLBACK").catch(() => {});
  if (item.goal == null) return { pass: false, actual: shown(actual), goal: null, error: null };
  let goal;
  try { goal = parseGoal(item.goal); }
  catch (e) { return { pass: false, actual: shown(actual), goal: null, error: "goal " + (i + 1) + ": " + message(e) }; }
  return { pass: same(actual, goal), actual: shown(actual), goal: shown(goal), error: null };
}

async function run() {
  // The snapshot is a database already made: the empty one's start-up (its initdb)
  // is most of a run, 1.6 s of 1.7, and loading it takes 0.4.
  const db = new PGlite(fs.existsSync("/snapshot.tar") ? { loadDataDir: new Blob([fs.readFileSync("/snapshot.tar")]) } : {});
  if (input.setup) {
    try { await db.exec(input.setup); }
    catch (e) { return { error: "setup: " + message(e), cases: [] }; }
  }
  let tables = [];
  try { tables = tablesOf(await db.exec(input.source, { rowMode: "array" })); }
  catch (e) { return { error: "main.sql: " + message(e), cases: [] }; }
  const cases = [];
  for (let i = 0; i < input.cases.length; i++) cases.push(await judge(db, input.cases[i], i));
  return { error: null, cases, tables };
}

const result = await run();
const text = Buffer.from(JSON.stringify(result));
for (let at = 0; at < text.length; ) at += fs.writeSync(3, text, at);
process.exit(0);
`;

// ---- HTML and CSS --------------------------------------------------------------------

/** The page's size in CSS pixels: every card's picture is the same, so two can be compared by eye. */
export const PAGE = { width: 400, height: 240 };

/**
 * Where a Chromium may be: Arch's chromium package, then Google Chrome (which
 * replaced it on the developer's machine on 2026-12-07; its new headless mode
 * runs the harness unchanged). Each is the browser's own binary, not
 * /usr/bin/chromium or google-chrome-stable: those are shell scripts that read
 * the user's flags, and the sandbox has no home to read them from.
 */
const CHROMIUM_PATHS = ["/usr/lib/chromium/chromium", "/opt/google/chrome/chrome"];

/** `FLASHCARD_CHROMIUM` if set, else the first of CHROMIUM_PATHS this machine has. */
function chromiumPath(): string {
  const given = process.env.FLASHCARD_CHROMIUM;
  if (given != null && given !== "") return given;
  return CHROMIUM_PATHS.find((p) => existsSync(p)) ?? CHROMIUM_PATHS[0];
}

/**
 * A page in a real browser: the source is HTML, its CSS in a <style>, and a case's
 * expr and goal are JavaScript evaluated in the page once it has loaded. Two helpers
 * are there for what CSS cards ask: `box(selector)` is where an element ended up
 * ({x, y, width, height}, whole pixels), `css(selector, property)` the computed
 * value. The layout is what is compared, so any CSS that gets there passes. Pictures
 * are for looking at and never compared: a font or a Chromium update moves pixels.
 *
 * Driven over the debugging pipe, not --dump-dom: the cases stay out of the page
 * (which could read them), an error in one is that case's, and the values and the
 * picture come from one run. Only plain values are compared. A DOM element, a DOMRect
 * or a Map copies out of the page as {}, and every one would equal every other.
 *
 * Chromium's own sandbox is off because it can't nest in bubblewrap's, which holds
 * the page instead: no network, no home.
 */
const HTML_HARNESS = (chromium: string): string => String.raw`
${JS_CORE}
const { spawn } = require("node:child_process");
const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));

const browser = spawn(${JSON.stringify(chromium)}, [
  "--headless", "--no-sandbox", "--disable-gpu", "--no-first-run", "--hide-scrollbars",
  "--js-flags=--max-old-space-size=256", "--user-data-dir=/tmp/profile", "--remote-debugging-pipe", "about:blank",
], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: { PATH: "/usr/bin", LANG: "C.UTF-8", HOME: "/tmp" } });

const waiting = new Map();
const listeners = new Map();
let lastId = 0;
let unread = "";
browser.stdio[4].setEncoding("utf8");
browser.stdio[4].on("data", (chunk) => {
  const messages = (unread + chunk).split("\0");
  unread = messages.pop();
  for (const text of messages) {
    const m = JSON.parse(text);
    if (m.id === undefined) { (listeners.get(m.method) ?? (() => {}))(m.params); continue; }
    const { resolve, reject } = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
  }
});
// Nothing to report then: the run ends without a verdict, and the sandbox says so.
browser.on("error", (e) => { console.error("could not start Chromium: " + e.message); process.exit(1); });
browser.on("exit", () => { console.error("Chromium ended early"); process.exit(1); });
browser.stdio[3].on("error", () => {});

let sessionId;
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++lastId;
    waiting.set(id, { resolve, reject });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
}

// The message without its stack; a thrown string has no description.
const thrown = ({ exception, text }) =>
  exception?.description?.split("\n    at ")[0] ?? (exception?.value !== undefined ? String(exception.value) || text : text);

// Runs in the page, on an object about to be copied out of it.
const plainOrThrow = ${JSON.stringify(`function () {
  const check = (v) => {
    if (v === null || ["string", "boolean"].includes(typeof v) || Number.isFinite(v)) return;
    const kind = Object.prototype.toString.call(v).slice(8, -1);
    if (!["Object", "Array"].includes(kind)) throw new TypeError("a " + kind + " can't be compared: ask for numbers, strings, plain objects or arrays");
    Object.values(v).forEach(check);
  };
  check(this);
  return this;
}`)};

// In parentheses first, so that { a: 1 } is an object and not a block.
async function valueOf(code) {
  const compiled = await send("Runtime.compileScript", { expression: "(" + code + "\n)", sourceURL: "", persistScript: false });
  const expression = compiled.exceptionDetails ? code : "(" + code + "\n)";
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true });
  if (exceptionDetails) return { error: thrown(exceptionDetails) };
  if (result.type === "undefined") return { value: undefined };
  if (result.unserializableValue !== undefined) {
    const text = result.unserializableValue;
    return { value: text.endsWith("n") ? BigInt(text.slice(0, -1)) : Number(text) };
  }
  if (result.objectId === undefined) return { value: result.value };
  const copy = await send("Runtime.callFunctionOn", { objectId: result.objectId, functionDeclaration: plainOrThrow, returnByValue: true });
  // Not the code raising, but the harness unable to compare what it gave.
  return copy.exceptionDetails ? { error: thrown(copy.exceptionDetails), uncopyable: true } : { value: copy.result.value };
}

async function judgeInPage(item, i) {
  const actual = await valueOf(item.expr);
  // A value that can't be copied out still means the case ran: a prediction of "error" is wrong.
  if (actual.error && !actual.uncopyable) return { pass: false, actual: null, goal: null, error: "case " + (i + 1) + ": " + actual.error };
  if (actual.error) return { pass: false, actual: "(a value that can't be compared)", goal: null, error: "case " + (i + 1) + ": " + actual.error };
  if (item.goal == null) return { pass: false, actual: shown(actual.value), goal: null, error: null };
  const goal = await valueOf(item.goal);
  if (goal.error) return { pass: false, actual: shown(actual.value), goal: null, error: "goal " + (i + 1) + ": " + goal.error };
  return { pass: util.isDeepStrictEqual(actual.value, goal.value), actual: shown(actual.value), goal: shown(goal.value), error: null };
}

const HELPERS = ${JSON.stringify(`
  (() => {
    const find = (selector) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error("nothing matches " + selector);
      return el;
    };
    // + 0: Math.round(-0.3) is -0, which is not 0 to a strict comparison.
    globalThis.box = (selector) => {
      const r = find(selector).getBoundingClientRect();
      return { x: Math.round(r.x) + 0, y: Math.round(r.y) + 0, width: Math.round(r.width), height: Math.round(r.height) };
    };
    globalThis.css = (selector, property) => getComputedStyle(find(selector)).getPropertyValue(property);
  })()`)};

async function main() {
  const { targetInfos } = await send("Target.getTargets");
  const page = targetInfos.find((t) => t.type === "page");
  const { targetId } = page ?? (await send("Target.createTarget", { url: "about:blank" }));
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));

  let error = null;
  listeners.set("Runtime.exceptionThrown", (p) => { error ??= thrown(p.exceptionDetails); });
  listeners.set("Runtime.consoleAPICalled", (p) => {
    console.log(p.args.map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? a.type))).join(" "));
  });
  // A dialog holds the page until it is answered, and nobody is there to.
  listeners.set("Page.javascriptDialogOpening", () => send("Page.handleJavaScriptDialog", { accept: true }));
  listeners.set("Inspector.targetCrashed", () => { console.error("the page crashed: out of memory?"); process.exit(1); });
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Inspector.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: ${PAGE.width}, height: ${PAGE.height}, deviceScaleFactor: 2, mobile: false });

  // Standards mode, whatever the card left out: quirks mode is not what CSS is learned for.
  // The setup is the page's hidden start: a reset, a font, markup the card doesn't ask about.
  const html = (input.setup ?? "") + input.source;
  const doctype = /^\s*<!doctype/i.test(html) ? "" : "<!doctype html>";
  fs.writeFileSync("/tmp/page.html", String.fromCharCode(0xfeff) + doctype + html);
  const loaded = new Promise((resolve) => listeners.set("Page.loadEventFired", resolve));
  await send("Page.navigate", { url: "file:///tmp/page.html" });
  await loaded;

  // Before the cases: one may change the page, and the picture is of what was written.
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  const cases = [];
  if (error === null) {
    await send("Runtime.evaluate", { expression: HELPERS });
    for (let i = 0; i < input.cases.length; i++) cases.push(await judgeInPage(input.cases[i], i));
  }
  return { error, cases, picture: data };
}

main().then(
  (r) => { report(r); process.exit(0); },
  (e) => { report({ error: "the browser failed: " + e.message, cases: [] }); process.exit(0); },
);
`;

// ---- the table ---------------------------------------------------------------------------

/** Node ends up with room for the WASM, and no more. */
const NODE_ARGS = ["--no-warnings", "--max-old-space-size=1024"];

/**
 * An empty Postgres, made once per PGlite version and kept in the user's cache: the
 * data directory a fresh PGlite builds on every start. Made by the same PGlite, in a
 * node with no environment (this process holds the API key), and moved into place
 * whole, so a server killed half way, or two at once, never leave a torn file.
 * Without it (no cache dir, say) a run just starts fresh, slower.
 */
const postgresSnapshot = once(async (): Promise<string[]> => {
  try {
    const dir = packageDir("@electric-sql/pglite");
    const { version } = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { version: string };
    const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "agentic-spaced-repetition");
    const file = join(cache, `pglite-${version}.tar`);
    const mount = ["--ro-bind", file, "/snapshot.tar"];
    if (await access(file).then(() => true, () => false)) return mount;
    const node = await locateNode();
    if (node == null) return [];
    await mkdir(cache, { recursive: true });
    const partial = `${file}.${process.pid}`;
    const script = `import(process.argv[1]).then(async ({ PGlite }) => {
      const db = new PGlite();
      const dump = await db.dumpDataDir("none");
      require("fs").writeFileSync(process.argv[2], Buffer.from(await dump.arrayBuffer()));
      process.exit(0);
    })`;
    await promisify(execFile)(node, ["--no-warnings", "-e", script, join(dir, "dist", "index.js"), partial], {
      env: {},
      timeout: 60_000,
    });
    await rename(partial, file);
    return mount;
  } catch {
    return [];
  }
});

const runners = new Map<Lang, Runner>();

/** One runner per language for the life of the server: each keeps what it has found. */
export function runnerFor(lang: Lang): Runner {
  let runner = runners.get(lang);
  if (runner == null) {
    runner = makeRunner(lang);
    runners.set(lang, runner);
  }
  return runner;
}

function makeRunner(lang: Lang): Runner {
  switch (lang) {
    case "ruby":
      return {
        file: "harness.rb",
        harness: RUBY_HARNESS,
        locate: once(() => findOnMachine("ruby", "FLASHCARD_RUBY")),
        missing: "no ruby found: install one with mise",
        binds: prefixBinds,
        args: ["/exercise/harness.rb", "/exercise/input.json"],
        timeoutMs: 5000,
        comment: "#",
        nothing: "nil",
        typeChecks: false,
      };
    case "python":
      return {
        file: "harness.py",
        harness: PYTHON_HARNESS,
        locate: once(() => findOnMachine("python3", "FLASHCARD_PYTHON")),
        missing: "no python found: install one with mise or pacman",
        binds: prefixBinds,
        // -I: no PYTHON* variables and no user site; -B: no bytecode to write.
        args: ["-I", "-B", "-u", "/exercise/harness.py", "/exercise/input.json"],
        timeoutMs: 5000,
        comment: "#",
        nothing: "None",
        typeChecks: false,
      };
    case "javascript":
      return {
        file: "harness.cjs",
        harness: JAVASCRIPT_HARNESS,
        locate: locateNode,
        missing: "no node found",
        binds: prefixBinds,
        args: [...NODE_ARGS, "/exercise/harness.cjs", "/exercise/input.json"],
        timeoutMs: 5000,
        comment: "//",
        nothing: "null",
        typeChecks: false,
      };
    case "typescript": {
      const dir = nativeTypescriptDir();
      return {
        file: "harness.cjs",
        harness: TYPESCRIPT_HARNESS(join(dir, "lib", "tsc")),
        locate: dir === "" ? () => Promise.resolve(null) : locateNode,
        missing: "no TypeScript 7 compiler or no node found: run npm install",
        binds: (bin) => [...prefixBinds(bin), "--ro-bind", dir, dir],
        args: [...NODE_ARGS, "/exercise/harness.cjs", "/exercise/input.json"],
        // The check comes before the first case, and an involved type can take it seconds.
        timeoutMs: 10_000,
        comment: "//",
        nothing: "null",
        typeChecks: true,
      };
    }
    case "postgres": {
      const dir = packageDir("@electric-sql/pglite");
      return {
        file: "harness.mjs",
        harness: POSTGRES_HARNESS(join(dir, "dist", "index.js")),
        locate: locateNode,
        missing: "no node found",
        binds: (bin) => [...prefixBinds(bin), "--ro-bind", dir, dir],
        prepare: postgresSnapshot,
        args: [...NODE_ARGS, "/exercise/harness.mjs", "/exercise/input.json"],
        // Capped on data, not address space: before Node 26 a WASM memory reserves
        // many gigabytes it never touches, and Postgres aborted (exit 134) under
        // 2 GB of address space. Node 26 needs more than 1 GB of data to start it.
        limits: { memory: `--data=${2 * 1024 * 1024 * 1024}` },
        timeoutMs: 10_000,
        comment: "--",
        nothing: "NULL",
        typeChecks: false,
      };
    }
    case "html":
      return {
        file: "harness.cjs",
        harness: HTML_HARNESS(chromiumPath()),
        // Node drives it; without Chromium there is nothing to drive.
        locate: () => access(chromiumPath()).then(locateNode, () => null),
        missing: "no Chromium found: install chromium or google-chrome, or set FLASHCARD_CHROMIUM to its binary",
        binds: (bin) => [...prefixBinds(bin), ...prefixBinds(chromiumPath()), "--ro-bind-try", "/etc/fonts", "/etc/fonts", "--ro-bind-try", "/var/cache/fontconfig", "/var/cache/fontconfig"],
        args: [...NODE_ARGS, "/exercise/harness.cjs", "/exercise/input.json"],
        timeoutMs: 10_000,
        // The cases are JavaScript.
        comment: "//",
        // A missing declaration, or missing markup: neither language has a nil.
        nothing: "",
        // Chromium reserves far more address space than it uses and dies under a cap
        // on that, so what each process writes to is capped. It starts more threads than 64.
        typeChecks: false,
        limits: { memory: `--data=${1024 * 1024 * 1024}`, processes: 256, tmpfs: 128 * 1024 * 1024 },
      };
    default:
      // A card from a newer machine, or edited by hand: said as a runner that isn't there.
      return {
        file: "",
        harness: "",
        locate: () => Promise.resolve(null),
        missing: `no runner for the language "${String(lang)}" (it has ${LANGS.join(", ")})`,
        binds: () => [],
        args: [],
        timeoutMs: 0,
        comment: "#",
        nothing: "nil",
        typeChecks: false,
      };
  }
}
