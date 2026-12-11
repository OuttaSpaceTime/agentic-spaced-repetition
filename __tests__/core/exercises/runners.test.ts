import { describe, expect, it } from "vitest";
import { checkExercise, exerciseSides, exerciseTarget, exerciseView, revealExercise, runExercise, type Exercise } from "../../../src/core/exercises/exercises.js";
import { runnerFor } from "../../../src/core/exercises/runners.js";
import { runSandboxed } from "../../../src/core/exercises/sandbox.js";

/**
 * Each language's runner, for real, in the sandbox: one card of each kind of
 * check it has to get right. A language with no interpreter here fails these on
 * purpose: its cards could not be written or reviewed on this machine.
 */

const base = { brief: "Brief.", explain: "Because." };

const python: Exercise = {
  ...base,
  kind: "predict",
  lang: "python",
  source: "def add(x, items=[]):\n    items.append(x)\n    return items\n\nadd(1)",
  cases: [{ expr: "add(2)", goal: "[1, 2]" }],
};

const javascript: Exercise = {
  ...base,
  kind: "fill",
  lang: "javascript",
  source: "const double = (list) => list.{{c1::map}}((n) => n * 2);",
  cases: [{ expr: "double([1, 2])", goal: "[2, 4]" }],
};

const typescript: Exercise = {
  ...base,
  kind: "compose",
  lang: "typescript",
  source: "function first<T>(list: T[]): T | undefined {\n{{c1::  return list[0];\n}}}",
  cases: [{ expr: "first([3, 4])", goal: "3" }],
};

const postgres: Exercise = {
  ...base,
  kind: "fill",
  lang: "postgres",
  source:
    "CREATE TABLE t (n int);\nINSERT INTO t VALUES (1), (2), (3);\nCREATE VIEW big AS SELECT n FROM t {{c1::WHERE n > 1}};",
  cases: [{ expr: "SELECT n FROM big ORDER BY n", goal: "[[2], [3]]" }],
};

const html: Exercise = {
  ...base,
  kind: "fill",
  lang: "html",
  source:
    "<style>\n.row { display: flex; width: 300px; {{c1::justify-content: space-between}}; }\n.row div { width: 50px; height: 50px; background: teal; }\n</style>\n<div class=\"row\"><div></div><div></div><div id=\"c\"></div></div>",
  cases: [{ expr: "box('#c').x - box('.row').x", goal: "250" }],
};

describe("ruby", () => {
  // Cards require it; it lives in the Ruby mise.toml pins, not every Ruby.
  it("has ActiveSupport, in the pinned Ruby", async () => {
    const res = await runSandboxed({ lang: "ruby", source: 'require "active_support/all"', cases: [{ expr: "false.blank?", goal: "true" }] });
    expect(res.report).toMatchObject({ error: null, cases: [{ pass: true }] });
  });

  // Scope and association cards need real ActiveRecord: the SQL it writes is the
  // lesson. SQLite in memory, as the sandbox has no server and an empty /tmp.
  it("has ActiveRecord on SQLite in memory, in the pinned Ruby", async () => {
    const source = [
      'require "active_record"',
      'ActiveRecord::Base.establish_connection(adapter: "sqlite3", database: ":memory:")',
      "ActiveRecord::Schema.verbose = false",
      "ActiveRecord::Schema.define do",
      "  create_table(:authors) { |t| t.boolean :active }",
      "  create_table(:posts) { |t| t.references :author }",
      "end",
      "class Author < ActiveRecord::Base; has_many :posts; scope :active, -> { where(active: true) }; end",
      "class Post < ActiveRecord::Base; belongs_to :author; end",
      "a = Author.create!(active: true); Author.create!(active: false)",
      "2.times { a.posts.create! }",
    ].join("\n");
    const res = await runSandboxed({
      lang: "ruby",
      source,
      cases: [{ expr: "Author.joins(:posts).merge(Author.active).count", goal: "2" }],
    });
    expect(res.report).toMatchObject({ error: null, cases: [{ pass: true }] });
  });
});

describe("python", () => {
  it("evaluates a prediction by value, and is Good only once it is right", async () => {
    expect((await runExercise(python, ["[2]"])).status).toBe("wrong");
    const right = await runExercise(python, ["[1,2]"]);
    expect(right.status).toBe("pass");
    expect(right.cases[0].actual).toBe("[1, 2]");
  });

  it("does not take 1 for True", async () => {
    const res = await runSandboxed({ lang: "python", source: "", cases: [{ expr: "1 == 1", goal: "1" }] });
    expect(res.report?.cases[0].pass).toBe(false);
  });

  it("reports the line of an error in the source, and a syntax error as the run's own", async () => {
    const boom = await runSandboxed({ lang: "python", source: "x = 1\nraise ValueError('no')", cases: [] });
    expect(boom.report?.error).toMatch(/ValueError: no\n\tfrom main\.py:2/);
    const syntax = await runSandboxed({ lang: "python", source: "def (", cases: [] });
    expect(syntax.report?.error).toMatch(/SyntaxError/);
  });

  it("checks its own card for real", async () => {
    const check = await checkExercise(python);
    expect(check.problems).toEqual([]);
    expect(check.sides?.front).toContain("# =&gt; {{c1::[1, 2]}}");
  });
});

describe("javascript", () => {
  it("passes a fill by value: deep, strict, and an object literal is an object", async () => {
    expect((await runExercise(javascript, ["map"])).status).toBe("pass");
    expect((await runExercise(javascript, ["filter"])).status).toBe("wrong");
    const res = await runSandboxed({
      lang: "javascript",
      source: "",
      cases: [
        { expr: "{ a: [1, new Set([2])] }", goal: "{ a: [1, new Set([2])] }" },
        { expr: "[1]", goal: "['1']" },
        { expr: "Promise.resolve(5)", goal: "5" },
      ],
    });
    expect(res.report?.cases.map((c) => c.pass)).toEqual([true, false, true]);
  });

  it("keeps a source's let and class for every case, and runs an expression once", async () => {
    const res = await runSandboxed({
      lang: "javascript",
      source: "let n = 0; class A {}",
      cases: [{ expr: "++n", goal: "1" }, { expr: "(() => { throw new SyntaxError('mine') })()", goal: "0" }],
    });
    expect(res.report?.cases[0].pass).toBe(true);
    expect(res.report?.cases[1].error).toMatch(/SyntaxError: mine/);
  });

  it("shows a case's thrown error, with where", async () => {
    const res = await runSandboxed({ lang: "javascript", source: "", cases: [{ expr: "null.x", goal: "1" }] });
    expect(res.report?.cases[0].error).toMatch(/TypeError/);
    expect(res.report?.cases[0].error).toMatch(/from case 1:1/);
  });

  it("stops an endless loop", async () => {
    const res = await runSandboxed({ lang: "javascript", source: "while (true) {}", cases: [] });
    expect(res.status).toBe("timeout");
  }, 10_000);

  it("has no network and no environment", async () => {
    process.env.SECRET_FOR_TEST = "hunter2";
    const res = await runSandboxed({
      lang: "javascript",
      source: "",
      cases: [
        { expr: "Object.keys(process.env).sort()", goal: "[]" },
        { expr: "fetch('http://1.1.1.1').then(() => 'reached', () => 'refused')", goal: "'refused'" },
      ],
    });
    delete process.env.SECRET_FOR_TEST;
    expect(res.report?.cases[0].actual).toBe("[ 'LANG', 'PATH', 'PWD' ]");
    expect(res.report?.cases[1].pass).toBe(true);
  });
});

describe("typescript", () => {
  it("runs a body written into its blank, after type-checking", async () => {
    expect((await runExercise(typescript, ["  return list[0];\n"])).status).toBe("pass");
  });

  it("stops at a type error before any case, and says which", async () => {
    const res = await runSandboxed({
      lang: "typescript",
      source: "const n: number = 'x';",
      cases: [{ expr: "1", goal: "1" }],
    });
    expect(res.report?.error).toMatch(/main\.ts:1: error TS2322/);
    expect(res.report?.cases).toEqual([]);
  }, 15_000);

  it("type-checks a case's expression too, as that case's error alone", async () => {
    const res = await runSandboxed({
      lang: "typescript",
      source: "function f(n: number) { return n; }",
      cases: [{ expr: "f('a')", goal: "1" }, { expr: "f(2)", goal: "2" }],
    });
    expect(res.report?.error).toBeNull();
    expect(res.report?.cases[0]).toMatchObject({ pass: false, actual: null, typeError: true });
    expect(res.report?.cases[0].error).toMatch(/case 1: error TS2345/);
    expect(res.report?.cases[1]).toMatchObject({ pass: true, error: null });
  }, 15_000);

  it("marks a refused source as a type error, and a runtime error as none", async () => {
    const refused = await runSandboxed({ lang: "typescript", source: "const n: number = 'x';", cases: [{ expr: "n", goal: null }] });
    expect(refused.report?.typeError).toBe(true);
    const thrown = await runSandboxed({ lang: "typescript", source: "", cases: [{ expr: "JSON.parse('x')", goal: null }] });
    expect(thrown.report?.cases[0]).toMatchObject({ actual: null });
    expect(thrown.report?.cases[0].typeError).toBeUndefined();
    expect(thrown.report?.cases[0].error).toMatch(/SyntaxError/);
  }, 15_000);

  it("reports a syntax error, a message's further lines, and ten errors at most", async () => {
    const syntax = await runSandboxed({ lang: "typescript", source: "const a = ;", cases: [] });
    expect(syntax.report?.error).toBe("TypeScript main.ts:1: error TS1109: Expression expected.");
    const long = await runSandboxed({
      lang: "typescript",
      source: "let f: (a: { p: string }) => void = () => {};\nconst g = (a: { p: number }) => {};\nf = g;\n" + "nope;\n".repeat(12),
      cases: [],
    });
    expect(long.report?.error).toMatch(/^TypeScript main\.ts:3: error TS2322: .*\n {2}Types of parameters .*\n {4}Type /);
    expect(long.report?.error?.match(/error TS/g)).toHaveLength(10);
  }, 15_000);

  // What only the compiler can turn into JavaScript, and a const enum from the case's own file.
  it("compiles enums, namespaces and parameter properties", async () => {
    const res = await runSandboxed({
      lang: "typescript",
      source: "enum E { A = 5 }\nconst enum K { B = 3 }\nnamespace N { export const c = 1; }\nclass P { constructor(readonly x: number) {} }",
      cases: [
        { expr: "E[5]", goal: "'A'" },
        { expr: "K.B", goal: "K.B" },
        { expr: "N.c", goal: "1" },
        { expr: "{ x: new P(2).x }", goal: "{ x: 2 }" },
      ],
    });
    expect(res.report?.cases.map((c) => c.pass)).toEqual([true, true, true, true]);
  }, 15_000);

  // The compiler writes "use strict" on every script: the runner takes it off again.
  it("is strict at run time only where the source says so", async () => {
    const source = "function kind(this: unknown) { return typeof this; }";
    const sloppy = await runSandboxed({ lang: "typescript", source, cases: [{ expr: "kind()", goal: "'object'" }] });
    expect(sloppy.report?.cases[0].pass).toBe(true);
    const strict = await runSandboxed({ lang: "typescript", source: `"use strict";\n${source}`, cases: [{ expr: "kind()", goal: "'undefined'" }] });
    expect(strict.report?.cases[0].pass).toBe(true);
  }, 15_000);

  it("says so when the compiler can't run, not a type error", async () => {
    const runner = runnerFor("typescript");
    const { harness } = runner;
    try {
      runner.harness = harness.replace("/lib/tsc", "/lib/nothing");
      const res = await runSandboxed({ lang: "typescript", source: "", cases: [] });
      expect(res.report?.error).toMatch(/^could not type-check: .*ENOENT/);
    } finally {
      runner.harness = harness;
    }
  }, 15_000);

  it("checks its own card for real", async () => {
    const check = await checkExercise(typescript);
    expect(check.problems).toEqual([]);
  }, 15_000);

  it("does not pass a wrong answer when the sandbox has no room to compile it", async () => {
    const cases = Array.from({ length: 1000 }, (_, i) => ({ expr: `f(${i})`, goal: `${i + 5000}` }));
    const res = await runSandboxed({ lang: "typescript", source: "const f = (x: number) => x;", cases });
    expect(res.report?.cases.some((c) => c.pass)).toBe(false);
    expect(res.report?.error).toMatch(/could not type-check/);
  }, 15_000);

  it("lets no reference reach the other compilation's files", async () => {
    const res = await runSandboxed({ lang: "typescript", source: "/// <reference path='ts/2.ts' />\nconst a = 1;", cases: [{ expr: "a", goal: "1" }] });
    expect(res.report).toMatchObject({ error: null, cases: [{ pass: true }] });
  });
});

describe("postgres", () => {
  it("runs the filled blank against a real Postgres", async () => {
    expect((await runExercise(postgres, ["WHERE n > 1"])).status).toBe("pass");
    const wrong = await runExercise(postgres, ["WHERE n > 2"]);
    expect(wrong.status).toBe("wrong");
    expect(wrong.cases[0].actual).toBe("[[3]]");
  }, 15_000);

  it("reports SQL's own error, and a failing setup as the run's", async () => {
    const res = await runSandboxed({
      lang: "postgres",
      source: "CREATE TABLE t (n int);",
      cases: [{ expr: "SELECT * FROM nope", goal: "[]" }],
    });
    expect(res.report?.cases[0].error).toMatch(/relation "nope" does not exist/);
    const setup = await runSandboxed({ lang: "postgres", source: "CREATE TABL t", cases: [] });
    expect(setup.report?.error).toMatch(/main\.sql: .*syntax error/);
  }, 20_000);

  it("rolls each case back, and gives a bigint as a number", async () => {
    const res = await runSandboxed({
      lang: "postgres",
      source: "CREATE TABLE t (n int); INSERT INTO t VALUES (1);",
      cases: [
        { expr: "DELETE FROM t RETURNING n", goal: "[[1]]" },
        { expr: "SELECT count(*) FROM t", goal: "[[1]]" },
      ],
    });
    expect(res.report?.cases.map((c) => c.pass)).toEqual([true, true]);
  }, 15_000);

  it("checks its own card for real, and writes SQL comments on its sides", async () => {
    const check = await checkExercise(postgres);
    expect(check.problems).toEqual([]);
    expect(exerciseSides(postgres).front).toContain("-- =&gt; [[2], [3]]");
  }, 20_000);
});

describe("postgres, further", () => {
  it("takes a jsonb object whatever order its keys are typed in", async () => {
    const res = await runSandboxed({
      lang: "postgres",
      source: `CREATE TABLE t (j jsonb); INSERT INTO t VALUES ('{"name": "x", "id": 1}');`,
      cases: [{ expr: "SELECT j FROM t", goal: '[[{"name": "x", "id": 1}]]' }],
    });
    expect(res.report?.cases[0].pass).toBe(true);
  }, 15_000);

  // A speed claim about a real machine: a shared CI runner takes several times as long.
  it.skipIf(process.env.CI != null)("starts from a ready-made empty database: a run is well under a fresh PGlite's 1.6 s", async () => {
    await runSandboxed({ lang: "postgres", source: "", cases: [] }); // makes the snapshot, if it isn't there
    const res = await runSandboxed({ lang: "postgres", source: "", cases: [{ expr: "SELECT 1", goal: "[[1]]" }] });
    expect(res.report?.cases[0].pass).toBe(true);
    expect(res.durationMs).toBeLessThan(1400);
  }, 90_000);
});

describe("a blank left empty must fail the card", () => {
  const passing = (lang: Exercise["lang"], source: string, expr: string, goal: string): Exercise => ({
    ...base,
    kind: "fill",
    lang,
    source,
    cases: [{ expr, goal }],
  });

  it.each([
    ["python", passing("python", "value = {{c1::None}}", "value", "None")],
    ["javascript", passing("javascript", "const value = {{c1::null}};", "value", "null")],
    ["typescript", passing("typescript", "const value: null = {{c1::null}};", "value", "null")],
    ["postgres", passing("postgres", "CREATE VIEW v AS SELECT {{c1::NULL}} AS n;", "SELECT n FROM v", "[[null]]")],
  ])("%s", async (_, ex) => {
    const check = await checkExercise(ex);
    expect(check.problems.join()).toMatch(/passes with every blank empty/);
  }, 30_000);
});

it("a card with a language this server doesn't have is unavailable, not a crash", async () => {
  const res = await runSandboxed({ lang: "angular" as never, source: "", cases: [] });
  expect(res.status).toBe("unavailable");
  expect(res.failure).toMatch(/no runner for the language "angular"/);
});

it("a card without a lang runs as Ruby, as the first code cards did", async () => {
  const res = await runSandboxed({ source: "", cases: [{ expr: "[1, 2].sum", goal: "3" }] });
  expect(res.report?.cases[0].pass).toBe(true);
});

describe("html", () => {
  const PNG = /^iVBORw0KGgo/;

  it("compares where things end up, so any CSS that gets there passes", async () => {
    const right = await runExercise(html, ["justify-content: space-between"]);
    expect(right.status).toBe("pass");
    expect(right.picture).toMatch(PNG);
    expect((await runExercise(html, ["gap: 75px"])).status).toBe("pass");
    const wrong = await runExercise(html, ["justify-content: center"]);
    expect(wrong.status).toBe("wrong");
    expect(wrong.cases[0].actual).toBe("175");
  }, 20_000);

  it("draws what was typed, and the solution as the target", async () => {
    expect(exerciseView(html).pictured).toBe(true);
    const target = await exerciseTarget(html);
    expect(target).toMatch(PNG);
    expect((await runExercise(html, ["justify-content: space-between"])).picture).toBe(target);
    expect((await runExercise(html, ["color: red"])).picture).not.toBe(target);
    expect((await revealExercise(html)).result.picture).toBe(target);
  }, 20_000);

  it("a prediction has no target, and no picture until it is right", async () => {
    const predict: Exercise = { ...html, kind: "predict", source: "<p style='width: 10px'>", cases: [{ expr: "box('p').width", goal: "10" }] };
    expect(await exerciseTarget(predict)).toBeNull();
    expect((await runExercise(predict, ["11"])).picture).toBeNull();
    expect((await runExercise(predict, ["5 + 5"])).picture).toMatch(PNG);
  }, 20_000);

  it("only HTML draws", async () => {
    expect(exerciseView(javascript).pictured).toBe(false);
    expect(await exerciseTarget(javascript)).toBeNull();
    expect((await runExercise(javascript, ["map"])).picture).toBeNull();
  });

  it("renders in standards mode at its own size, with the computed values", async () => {
    const res = await runSandboxed({
      lang: "html",
      source: "<style>p { color: red }</style><p>é</p>",
      cases: [
        { expr: "document.compatMode", goal: "'CSS1Compat'" },
        { expr: "[innerWidth, innerHeight]", goal: "[400, 240]" },
        { expr: "css('p', 'color')", goal: "'rgb(255, 0, 0)'" },
        { expr: "document.querySelector('p').textContent", goal: "'é'" },
        { expr: "{ a: 1 }", goal: "{ a: 1 }" },
      ],
    });
    expect(res.report?.cases.map((c) => c.pass)).toEqual([true, true, true, true, true]);
  }, 20_000);

  // They copy out of the page as {}, so any two would have been equal.
  it("refuses to compare what isn't a plain value, and names a selector that finds nothing", async () => {
    const res = await runSandboxed({
      lang: "html",
      source: "<p></p><b></b>",
      cases: [
        { expr: "document.querySelector('p')", goal: "document.querySelector('b')" },
        { expr: "document.querySelector('p').getBoundingClientRect()", goal: "1" },
        { expr: "box('i')", goal: "1" },
        { expr: "[document.querySelector('p')]", goal: "[document.querySelector('b')]" },
        { expr: "[NaN]", goal: "[null]" },
        { expr: "[1n]", goal: "[1n]" },
        { expr: "[{ a: [1, 'x', null] }]", goal: "[{ a: [1, 'x', null] }]" },
      ],
    });
    expect(res.report?.cases.map((c) => c.pass)).toEqual([false, false, false, false, false, false, true]);
    expect(res.report?.cases[0].error).toMatch(/HTMLParagraphElement can't be compared/);
    expect(res.report?.cases[1].error).toMatch(/DOMRect can't be compared/);
    expect(res.report?.cases[2].error).toMatch(/nothing matches i/);
  }, 20_000);

  it("reports a script's error as the run's, and stops an endless one", async () => {
    const boom = await runSandboxed({ lang: "html", source: "<script>console.log('hi'); nope()</script>", cases: [] });
    expect(boom.report?.error).toMatch(/nope is not defined/);
    expect(boom.stdout).toBe("hi\n");
    const stuck = await runSandboxed({ lang: "html", source: "<script>while (true) {}</script>", cases: [] });
    expect(stuck.status).toBe("timeout");
  }, 30_000);

  it("survives a dialog, a detailed picture, a -0 and a thrown string, and caps memory", async () => {
    const noise = "<svg width='400' height='240'><filter id='n'><feTurbulence baseFrequency='0.9' numOctaves='5'/></filter><rect width='400' height='240' filter='url(#n)'/></svg>";
    const res = await runSandboxed({
      lang: "html",
      source: `<script>alert('hi')</script>${noise}<p style='position: absolute; left: -0.3px'>x</p>`,
      cases: [
        { expr: "box('p').x", goal: "0" },
        { expr: "(() => { throw 'boom' })()", goal: "0" },
        { expr: "Array.from({ length: 12 }, () => new Uint8Array(256 * 1024 * 1024).fill(1)).length", goal: "12" },
      ],
    });
    expect(res.report?.picture).toMatch(PNG);
    expect(res.report?.cases[0].pass).toBe(true);
    expect(res.report?.cases[1].error).toBe("case 2: boom");
    expect(res.report?.cases[2].error).toMatch(/allocation failed/);
  }, 20_000);

  it("has no network, and can't read the exercise with its answers", async () => {
    const res = await runSandboxed({
      lang: "html",
      source: "<p></p>",
      cases: [
        { expr: "fetch('http://1.1.1.1').then(() => 'reached', () => 'refused')", goal: "'refused'" },
        { expr: "fetch('file:///exercise/input.json').then(() => 'reached', () => 'refused')", goal: "'refused'" },
      ],
    });
    expect(res.report?.cases.map((c) => c.actual)).toEqual(["'refused'", "'refused'"]);
  }, 20_000);

  it("checks its own card for real, and refuses one whose blank changes nothing", async () => {
    const check = await checkExercise(html);
    expect(check.problems).toEqual([]);
    expect(check.sides?.front).toContain("// =&gt; 250");
    const idle = await checkExercise({ ...html, source: html.source.replace("justify-content: space-between", "color: red"), cases: [{ expr: "box('#c').width", goal: "50" }] });
    expect(idle.problems.join()).toMatch(/every blank empty, so it asks nothing/);
  }, 30_000);
});

/**
 * A prediction can answer "error" or "type error" instead of a value (exercises.ts,
 * OUTCOMES). The same in every language: "error" is the case raising, which each
 * harness reports alike; "type error" only TypeScript's compiler gives.
 */
describe("predicting an outcome", () => {
  const raises: Array<[Exercise["lang"], string, string]> = [
    ["ruby", "def f = raise('no')", "f"],
    ["python", "def f():\n    raise ValueError('no')", "f()"],
    ["javascript", "const f = () => null.x;", "f()"],
    ["typescript", "const f = (): number => JSON.parse('x');", "f()"],
    ["postgres", "CREATE TABLE t (n int);", "SELECT 1 / 0"],
    ["html", "<p>hi</p>", "document.querySelector('nope').x"],
  ];
  it.each(raises)("%s: error passes on a case that raises, and the error shows once it has", async (lang, source, expr) => {
    const ex: Exercise = { ...base, kind: "predict", lang, source, cases: [{ expr, goal: "error" }] };
    const pass = await runExercise(ex, ["Error "]);
    expect(pass.status).toBe("pass");
    expect(pass.cases[0].error).not.toBeNull();
    const wrong = await runExercise(ex, ["1"]);
    expect(wrong.status).toBe("wrong");
    expect(wrong.cases[0]).toMatchObject({ actual: null, error: null, goal: "1" });
    expect((await runExercise(ex, ["type error"])).status).toBe("wrong");
    expect((await checkExercise(ex)).problems).toEqual([]);
  }, 20_000);

  it.each(raises)("%s: error is wrong on a case that gives a value", async (lang, source) => {
    const expr = lang === "postgres" ? "SELECT 1" : "1";
    const ex: Exercise = { ...base, kind: "predict", lang, source, cases: [{ expr, goal: lang === "postgres" ? "[[1]]" : "1" }] };
    const res = await runExercise(ex, ["error"]);
    expect(res.status).toBe("wrong");
    expect(res.cases[0]).toMatchObject({ actual: null, goal: "error" });
  }, 20_000);

  const ts = (source: string, cases: Exercise["cases"]): Exercise => ({ ...base, kind: "predict", lang: "typescript", source, cases });

  it("type error passes on a refused source, for every case, and its message shows once it has", async () => {
    const ex = ts("const n: number = 'x';", [{ expr: "n", goal: "type error" }]);
    const wrong = await runExercise(ex, ["'x'"]);
    expect(wrong).toMatchObject({ status: "wrong", error: null });
    expect(wrong.cases[0]).toMatchObject({ actual: null, error: null, goal: "'x'" });
    expect((await runExercise(ex, ["error"])).status).toBe("wrong");
    const pass = await runExercise(ex, ["Type  Error"]);
    expect(pass).toMatchObject({ status: "pass", error: null, rating: 3 });
    expect(pass.cases[0].error).toMatch(/main\.ts:1: error TS2322/);
    expect((await checkExercise(ex)).problems).toEqual([]);
  }, 20_000);

  it("tells a value, a raise and a refused case apart on one card", async () => {
    const ex = ts("const at = (xs: number[], i: number) => xs[i].toFixed(0);", [
      { expr: "at([1.4], 0)", goal: "'1'" },
      { expr: "at([], 0)", goal: "error" },
      { expr: "at(['1'], 0)", goal: "type error" },
    ]);
    expect((await checkExercise(ex)).problems).toEqual([]);
    expect((await runExercise(ex, ["'1'", "error", "type error"])).status).toBe("pass");
    const mixed = await runExercise(ex, ["'1'", "type error", "error"]);
    expect(mixed.status).toBe("wrong");
    expect(mixed.cases.map((c) => c.pass)).toEqual([true, false, false]);
    expect(mixed.cases.every((c) => c.error == null && c.actual == null)).toBe(true);
    const reveal = await revealExercise(ex);
    expect(reveal.answers).toEqual(["'1'", "error", "type error"]);
    expect(reveal.result.status).toBe("pass");
  }, 20_000);

  it("TypeError is JavaScript's runtime class, not the answer type error", async () => {
    const ex = ts("", [{ expr: "(null as any).x", goal: "error" }]);
    expect((await runExercise(ex, ["TypeError"])).status).not.toBe("pass");
    expect((await runExercise(ex, ["error"])).status).toBe("pass");
  }, 20_000);

  it("an empty throw is still a raise", async () => {
    const ex: Exercise = { ...base, kind: "predict", lang: "javascript", source: "", cases: [{ expr: "(() => { throw ''; })()", goal: "error" }] };
    expect((await checkExercise(ex)).problems).toEqual([]);
  }, 20_000);

  it("a comparison that raises is not the case raising", async () => {
    const source = "class Odd:\n    def __eq__(self, other):\n        raise ValueError('no')";
    const ex: Exercise = { ...base, kind: "predict", lang: "python", source, cases: [{ expr: "Odd()", goal: "error" }] };
    expect((await runExercise(ex, ["error"])).status).toBe("wrong");
    const typo = await runExercise(ex, ["1"]);
    expect(typo.status).toBe("error");
    expect(typo.cases[0].error).toMatch(/ValueError/);
  }, 20_000);

  it("html: a value the page can't hand out is no raise", async () => {
    const ex: Exercise = { ...base, kind: "predict", lang: "html", source: "<p>hi</p>", cases: [{ expr: "new Map()", goal: "error" }] };
    const res = await runExercise(ex, ["error"]);
    expect(res.status).toBe("error");
    expect(res.cases[0].error).toMatch(/can't be compared/);
    expect((await checkExercise(ex)).ok).toBe(false);
  }, 20_000);

  it("a fill card's goals stay values: a variable named error is just that", async () => {
    const ex: Exercise = { ...base, kind: "fill", lang: "javascript", source: "const error = {{c1::3}};", cases: [{ expr: "error", goal: "error" }] };
    expect((await runExercise(ex, ["4"])).status).toBe("pass");
  }, 20_000);
});

describe("a hidden setup", () => {
  // What the setup defines, the source uses: one scope, the setup first.
  const shared: Array<[Exercise["lang"], string, string, string, string]> = [
    ["ruby", "def two = 2", "x = two + 1", "x", "3"],
    ["python", "def two():\n    return 2", "x = two() + 1", "x", "3"],
    ["javascript", "const two = () => 2;", "const x = two() + 1;", "x", "3"],
    ["typescript", "const two = (): number => 2;", "const x: number = two() + 1;", "x", "3"],
    ["postgres", "CREATE TABLE t (n int);", "INSERT INTO t VALUES (3);", "SELECT n FROM t", "[[3]]"],
    ["html", "<style>p { width: 30px; }</style>", '<p id="p">hi</p>', "box('#p').width", "30"],
  ];
  it.each(shared)("%s: runs before the source, in the same scope", async (lang, setup, source, expr, goal) => {
    const ex: Exercise = { ...base, kind: "predict", lang, setup, source, cases: [{ expr, goal }] };
    expect((await runExercise(ex, [goal])).status).toBe("pass");
    expect((await checkExercise(ex)).problems).toEqual([]);
  }, 20_000);

  // A broken setup is the card's mistake: said as the setup's, and never an answer.
  const broken: Array<[Exercise["lang"], string]> = [
    ["ruby", "raise 'broken'"],
    ["python", "raise ValueError('broken')"],
    ["javascript", "null.x;"],
    ["typescript", "const n: number = 'x';"],
    ["postgres", "CREATE TABLE;"],
  ];
  it.each(broken)("%s: an error in it is the setup's, and no prediction passes on it", async (lang, setup) => {
    const expr = lang === "postgres" ? "SELECT 1" : "1";
    const ex: Exercise = { ...base, kind: "predict", lang, setup, source: "", cases: [{ expr, goal: "error" }] };
    const res = await runExercise(ex, ["error"]);
    expect(res.status).toBe("error");
    expect(res.error).toMatch(/^setup: /);
    if (lang === "typescript") expect((await runExercise(ex, ["type error"])).status).toBe("error");
    expect((await checkExercise(ex)).ok).toBe(false);
  }, 20_000);

  it("typescript: a source's type error keeps its own line number past the setup", async () => {
    const ex: Exercise = { ...base, kind: "predict", lang: "typescript", setup: "const a = 1;\nconst b = 2;", source: "let n: number = 'x';", cases: [{ expr: "n", goal: "type error" }] };
    const res = await runExercise(ex, ["type error"]);
    expect(res.status).toBe("pass");
    expect(res.cases[0].error).toMatch(/main\.ts:1: /);
  }, 20_000);

  it("typescript: an error with no line is the source's, not the setup's", async () => {
    // TS2318 has no place: "using" needs a type this lib doesn't have.
    const ex: Exercise = { ...base, kind: "predict", lang: "typescript", setup: "const a = 1;", source: "{ using x = { [Symbol.dispose]() {} }; }", cases: [{ expr: "1", goal: "type error" }] };
    const res = await runExercise(ex, ["type error"]);
    expect(res.status).toBe("pass");
    expect(res.cases[0].error).toMatch(/main\.ts:1: error TS2318/);
  }, 20_000);

  it("a fill card's empty blank still fails with the setup in place", async () => {
    const ex: Exercise = { ...base, kind: "fill", lang: "ruby", setup: "LIST = [1, 2, 3]", source: "def big = LIST.{{c1::select}} { |n| n > 1 }", cases: [{ expr: "big", goal: "[2, 3]" }] };
    expect((await checkExercise(ex)).problems).toEqual([]);
    expect((await runExercise(ex, ["reject"])).status).toBe("wrong");
  }, 20_000);

  // What it is for: the plumbing hidden, the rows a card reads in plain sight.
  it("hides an ActiveRecord card's plumbing", async () => {
    const setup = [
      'require "active_record"',
      'ActiveRecord::Base.establish_connection(adapter: "sqlite3", database: ":memory:")',
      "db = ActiveRecord::Base.connection",
      "db.create_table(:authors) { |t| t.string :name }",
      "db.create_table(:posts) { |t| t.references :author }",
      "class Post < ActiveRecord::Base; end",
    ].join("\n");
    const source = [
      "class Author < ActiveRecord::Base; has_many :posts; end",
      "ada, bob = %w[ada bob].map { |name| Author.create!(name: name) }",
      "2.times { Post.create!(author_id: ada.id) }",
    ].join("\n");
    const ex: Exercise = { ...base, kind: "predict", lang: "ruby", setup, source, cases: [{ expr: "Author.joins(:posts).pluck(:name)", goal: '["ada", "ada"]' }] };
    expect((await checkExercise(ex)).problems).toEqual([]);
  }, 20_000);
});
