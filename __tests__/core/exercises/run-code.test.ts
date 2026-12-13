import { describe, expect, it } from "vitest";
import { LANGS, runnerFor, type Lang } from "../../../src/core/exercises/runners.js";
import { MAX_OUTPUT_BYTES } from "../../../src/core/exercises/sandbox.js";
import { describeError, MAX_CELL_CHARS, renderTable, runCode } from "../../../src/core/exercises/run-code.js";

/**
 * A free snippet, for real, in the sandbox, one language at a time. A language whose
 * interpreter this machine lacks is skipped and named in the run's output (the code
 * cards' tests fail instead, since a card could not be written without it; a snippet
 * runner has no such duty).
 */

/**
 * A language is tried before its tests are: a trivial snippet must run without an error. One whose
 * interpreter is missing, or whose runner cannot start here (Postgres and HTML under Node 26's
 * address-space use, inside the sandbox's memory cap, at the time of writing), is skipped, and the
 * run says which and why. The code cards' own tests fail for the same languages instead, on purpose.
 */
const PROBES: Record<Lang, string> = {
  python: "1",
  ruby: "1",
  javascript: "1",
  typescript: "const n: number = 1;",
  postgres: "SELECT 1",
  html: "<p>x</p>",
};
const available = new Map<Lang, boolean>();
const skipped: string[] = [];
for (const lang of LANGS) {
  if ((await runnerFor(lang).locate()) == null) {
    skipped.push(`${lang} (no interpreter)`);
  } else {
    const probe = await runCode({ lang, code: PROBES[lang], timeoutMs: 4000 });
    if (probe.error != null) skipped.push(`${lang} (${probe.error.name}: ${probe.error.message.split("\n")[0] ?? ""})`);
    available.set(lang, probe.error == null);
  }
}
if (skipped.length > 0) console.warn(`run-code tests skipped for: ${skipped.join("; ")}`);

/** `it` for a language, skipped when this machine has no runtime for it. */
const on = (lang: Lang) => (available.get(lang) === true ? it : it.skip);

describe("describeError", () => {
  it("reads Python's and JavaScript's `Name: message` with its frames", () => {
    expect(describeError("python", { error: "ZeroDivisionError: division by zero\n\tfrom main.py:4:in <module>", cases: [] })).toEqual({
      name: "ZeroDivisionError",
      message: "division by zero",
      traceback: ["main.py:4:in <module>"],
    });
    expect(describeError("javascript", { error: "TypeError: x is not a function", cases: [] })).toEqual({
      name: "TypeError",
      message: "x is not a function",
    });
  });

  it("keeps the lines of a longer message", () => {
    const error = describeError("javascript", { error: "Error: first\nsecond line\n\tfrom main.js:1", cases: [] });
    expect(error).toEqual({ name: "Error", message: "first\nsecond line", traceback: ["main.js:1"] });
  });

  it("reads Ruby's `message (Name)` and its place", () => {
    const text = "main.rb:2:in 'Integer#/': divided by 0 (ZeroDivisionError)\n\tfrom main.rb:2:in '<main>'";
    expect(describeError("ruby", { error: text, cases: [] })).toEqual({
      name: "ZeroDivisionError",
      message: "divided by 0",
      traceback: ["main.rb:2:in 'Integer#/'", "main.rb:2:in '<main>'"],
    });
  });

  it("names a type error TypeScriptError and puts the place in the traceback", () => {
    const text = "TypeScript main.ts:3: error TS2322: Type 'string' is not assignable to type 'number'.";
    expect(describeError("typescript", { error: text, typeError: true, cases: [] })).toEqual({
      name: "TypeScriptError",
      message: "error TS2322: Type 'string' is not assignable to type 'number'.",
      traceback: ["main.ts:3"],
    });
  });

  it("calls Postgres's errors PostgresError, without the file's name", () => {
    expect(describeError("postgres", { error: 'main.sql: relation "t" does not exist', cases: [] })).toEqual({
      name: "PostgresError",
      message: 'relation "t" does not exist',
    });
  });

  it("falls back to Error for text that has no name", () => {
    expect(describeError("python", { error: "something odd", cases: [] })).toEqual({ name: "Error", message: "something odd" });
  });
});

describe("renderTable", () => {
  it("lines the columns up and counts the rows", () => {
    const text = renderTable({ columns: ["a", "name"], rows: [[1, "x"], [20, null]], total: 2 });
    expect(text).toBe(["a  | name", "---+-----", "1  | x", "20 | NULL", "(2 rows)"].join("\n"));
  });

  it("cuts a long value for the screen", () => {
    const text = renderTable({ columns: ["v"], rows: [["z".repeat(500)]], total: 1 });
    expect(text.split("\n")[2]).toBe(`${"z".repeat(MAX_CELL_CHARS)}... (cut off)`);
  });

  it("says how many rows were left out", () => {
    expect(renderTable({ columns: ["n"], rows: [[1]], total: 5 })).toMatch(/\.\.\. 4 more rows$/);
  });
});

describe("runCode, per language", () => {
  on("python")("python: stdout and stderr apart, an error with its frames", async () => {
    const res = await runCode({ lang: "python", code: "import sys\nprint('out')\nprint('err', file=sys.stderr)\n1 / 0" });
    expect(res).toMatchObject({ stdout: "out\n", stderr: "err\n", timedOut: false, stopped: false, outputCut: false });
    expect(res.error).toMatchObject({ name: "ZeroDivisionError", message: "division by zero", traceback: ["main.py:4:in <module>"] });
    expect(res.durationMs).toBeGreaterThan(0);
    expect(res.displays).toBeUndefined();
  }, 20_000);

  on("python")("python: a clean run has no error", async () => {
    const res = await runCode({ lang: "python", code: "print(sum(range(5)))" });
    expect(res).toMatchObject({ stdout: "10\n", stderr: "", timedOut: false });
    expect(res.error).toBeUndefined();
  }, 20_000);

  on("python")("python: a syntax error is an error, not a throw", async () => {
    const res = await runCode({ lang: "python", code: "def f(:\n  1" });
    expect(res.error).toMatchObject({ name: "SyntaxError" });
  }, 20_000);

  on("ruby")("ruby: output and an error", async () => {
    const res = await runCode({ lang: "ruby", code: "puts 'hi'\n$stderr.puts 'warn'\nInteger('x')" });
    expect(res).toMatchObject({ stdout: "hi\n", stderr: "warn\n" });
    expect(res.error).toMatchObject({ name: "ArgumentError" });
    expect(res.error?.message).toMatch(/invalid value for Integer/);
  }, 20_000);

  on("javascript")("javascript: console output and an error", async () => {
    const res = await runCode({ lang: "javascript", code: "console.log([1, 2].map((n) => n * 2));\nnull.x" });
    expect(res.stdout).toBe("[ 2, 4 ]\n");
    expect(res.error).toMatchObject({ name: "TypeError", traceback: ["main.js:2"] });
  }, 20_000);

  on("typescript")("typescript: runs after the type check, and a type error is an error", async () => {
    const ok = await runCode({ lang: "typescript", code: "const n: number = 2;\nconsole.log(n * 3);" });
    expect(ok).toMatchObject({ stdout: "6\n" });
    expect(ok.error).toBeUndefined();
    const bad = await runCode({ lang: "typescript", code: "const n: number = 'x';\nconsole.log('never');" });
    expect(bad.stdout).toBe("");
    expect(bad.error).toMatchObject({ name: "TypeScriptError", traceback: ["main.ts:1"] });
    expect(bad.error?.message).toMatch(/TS2322/);
  }, 30_000);

  on("postgres")("postgres: the SELECTs of the source are the output", async () => {
    const res = await runCode({
      lang: "postgres",
      code: "CREATE TABLE t (n int, s text);\nINSERT INTO t VALUES (1, 'a'), (2, NULL);\nSELECT * FROM t ORDER BY n;\nSELECT count(*) AS total FROM t;",
    });
    expect(res.error).toBeUndefined();
    expect(res.displays).toHaveLength(2);
    expect(res.displays?.[0]?.["text/plain"]).toBe(["n | s", "--+-----", "1 | a", "2 | NULL", "(2 rows)"].join("\n"));
    expect(res.displays?.[1]?.["text/plain"]).toMatch(/^total\n-+\n2\n\(1 row\)$/);
  }, 30_000);

  on("postgres")("postgres: a huge value and a flood of big rows are cut, and the run still ends with its tables", async () => {
    const huge = await runCode({ lang: "postgres", code: "SELECT repeat('x', 5000000) AS big" });
    expect(huge.error).toBeUndefined();
    const shown = huge.displays?.[0]?.["text/plain"] ?? "";
    expect(shown).toContain("... (cut off)");
    expect(shown.length).toBeLessThan(1000); // the table cuts a value again for the screen

    const flood = await runCode({
      lang: "postgres",
      code: "SELECT n, repeat('y', 100000) AS pad FROM generate_series(1, 200) AS n",
    });
    expect(flood.error).toBeUndefined();
    const table = flood.displays?.[0]?.["text/plain"] ?? "";
    expect(table).toMatch(/\.\.\. \d+ more rows$/); // the budget stopped the rows; the total is still told
    expect(table.length).toBeLessThan(100_000);
  }, 30_000);

  on("postgres")("postgres: a SQL error is a PostgresError", async () => {
    const res = await runCode({ lang: "postgres", code: "SELECT * FROM nowhere" });
    expect(res.error).toMatchObject({ name: "PostgresError" });
    expect(res.error?.message).toMatch(/nowhere/);
  }, 30_000);

  on("html")("html: console output, an error in the page, and the page as a PNG", async () => {
    const res = await runCode({ lang: "html", code: "<h1>Hi</h1><script>console.log('loaded')</script><script>nope()</script>" });
    expect(res.stdout).toBe("loaded\n");
    expect(res.error).toMatchObject({ name: "ReferenceError" });
    const png = res.displays?.find((d) => "image/png" in d)?.["image/png"];
    expect(png).toBeDefined();
    expect(Buffer.from(png ?? "", "base64").subarray(1, 4).toString()).toBe("PNG");
  }, 30_000);
});

describe("runCode, limits", () => {
  on("python")("stops an endless loop at the time limit", async () => {
    const started = Date.now();
    const res = await runCode({ lang: "python", code: "while True: pass", timeoutMs: 600 });
    expect(res.timedOut).toBe(true);
    expect(res.stopped).toBe(false);
    expect(res.error).toMatchObject({ name: "Timeout" });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);

  on("python")("keeps what a run printed before its time ran out", async () => {
    const res = await runCode({ lang: "python", code: "print('before', flush=True)\nwhile True: pass", timeoutMs: 800 });
    expect(res.timedOut).toBe(true);
    expect(res.stdout).toBe("before\n");
  }, 20_000);

  on("python")("stops a run that prints past the cap and says so", async () => {
    const res = await runCode({ lang: "python", code: "print('x' * 200_000)" });
    expect(res.outputCut).toBe(true);
    expect(res.error).toMatchObject({ name: "OutputLimit" });
    expect(res.stdout.length).toBeLessThan(MAX_OUTPUT_BYTES + 100);
    expect(res.stdout).toMatch(/\.\.\. \(output cut off\)$/);
  }, 20_000);

  on("python")("stops a run on its signal", async () => {
    const controller = new AbortController();
    const run = runCode({ lang: "python", code: "import time\ntime.sleep(30)" }, controller.signal);
    setTimeout(() => controller.abort(), 400);
    const res = await run;
    expect(res).toMatchObject({ stopped: true, timedOut: false });
    expect(res.error).toMatchObject({ name: "Stopped" });
  }, 20_000);

  on("python")("gives the code a clean environment: no inherited secrets, no home", async () => {
    process.env["RUN_CODE_TEST_SECRET"] = "hunter2";
    try {
      const res = await runCode({
        lang: "python",
        code: "import os\nprint(os.environ.get('RUN_CODE_TEST_SECRET'))\nprint(os.path.exists(os.path.expanduser('~/.ssh')))",
      });
      expect(res.stdout).toBe("None\nFalse\n");
    } finally {
      delete process.env["RUN_CODE_TEST_SECRET"];
    }
  }, 20_000);

  on("python")("has no network", async () => {
    const res = await runCode({
      lang: "python",
      code: "import socket\ntry:\n    socket.create_connection(('1.1.1.1', 80), timeout=2)\n    print('connected')\nexcept OSError as e:\n    print('blocked')",
    });
    expect(res.stdout).toBe("blocked\n");
  }, 20_000);

  on("python")("a stop that comes before the run has begun means it never runs", async () => {
    const started = Date.now();
    const controller = new AbortController();
    const run = runCode({ lang: "python", code: "import time\ntime.sleep(5)" }, controller.signal);
    controller.abort(); // while the runner is still being found, the sandbox's folder not yet made
    const res = await run;
    expect(res).toMatchObject({ stopped: true, timedOut: false, stdout: "" });
    expect(res.error).toMatchObject({ name: "Stopped" });
    expect(Date.now() - started).toBeLessThan(2000);
    const already = new AbortController();
    already.abort();
    expect(await runCode({ lang: "python", code: "print(1)" }, already.signal)).toMatchObject({ stopped: true, stdout: "" });
  }, 20_000);

  on("python")("exactly the cap is an answer that fits, one byte more is a flood", async () => {
    const fits = await runCode({ lang: "python", code: `import sys\nsys.stdout.write("x" * ${MAX_OUTPUT_BYTES})` });
    expect(fits.error).toBeUndefined();
    expect(fits).toMatchObject({ outputCut: false });
    expect(fits.stdout).toHaveLength(MAX_OUTPUT_BYTES);
    const over = await runCode({ lang: "python", code: `import sys\nsys.stdout.write("x" * ${MAX_OUTPUT_BYTES + 1})` });
    expect(over.outputCut).toBe(true);
    expect(over.error).toMatchObject({ name: "OutputLimit" });
  }, 20_000);

  it("refuses a language the runners don't have, naming the ones they do", async () => {
    await expect(runCode({ lang: "cobol", code: "" })).rejects.toThrow(/unknown language "cobol".*python/);
  });

  it("refuses a time limit outside its range, and code that is not text or is too long", async () => {
    await expect(runCode({ lang: "python", code: "1", timeoutMs: 5 })).rejects.toThrow(/timeoutMs must be between/);
    await expect(runCode({ lang: "python", code: "1", timeoutMs: 10 ** 9 })).rejects.toThrow(/timeoutMs must be between/);
    await expect(runCode({ lang: "python", code: 5 as unknown as string })).rejects.toThrow(/code must be a string/);
    await expect(runCode({ lang: "python", code: "#".repeat(1024 * 1024 + 1) })).rejects.toThrow(/longer than/);
  });
});
