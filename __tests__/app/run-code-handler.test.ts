import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { createInterface } from "readline";
import { tmpdir } from "os";
import { join } from "path";
import { createCodeHandlers, createHandlers, MAX_CONCURRENT_RUNS } from "../../src/app/handlers.js";
import { dispatch } from "../../src/app/server.js";
import { runnerFor } from "../../src/core/exercises/runners.js";
import type { RunCodeResult } from "../../src/core/exercises/run-code.js";

const havePython = (await runnerFor("python").locate()) != null;
const itPython = havePython ? it : it.skip;

async function call(handlers: ReturnType<typeof createCodeHandlers>, method: string, params: unknown, id = 1) {
  const line = await dispatch(handlers, JSON.stringify({ id, method, params }));
  return JSON.parse(line ?? "null") as { id: number; result?: Partial<RunCodeResult & { stopped: boolean }>; error?: { message: string } };
}

const sleeper = (seconds: number) => `import time\ntime.sleep(${seconds})`;

describe("runCode and stopRun, in the app server's protocol", () => {
  itPython("answers a snippet's output", async () => {
    const res = await call(createCodeHandlers(), "runCode", { lang: "python", code: "print(6 * 7)" });
    expect(res.result).toMatchObject({ stdout: "42\n", stderr: "", timedOut: false, stopped: false });
    expect(res.result?.error).toBeUndefined();
  }, 20_000);

  it("is among the full app server's methods too", () => {
    const handlers = createHandlers();
    expect(Object.keys(handlers)).toEqual(expect.arrayContaining(["runCode", "stopRun", "runExercise"]));
  });

  it("answers a bad request with an error message, not a crash", async () => {
    const handlers = createCodeHandlers();
    expect((await call(handlers, "runCode", { lang: "cobol", code: "" })).error?.message).toMatch(/unknown language "cobol"/);
    expect((await call(handlers, "runCode", { code: "1" })).error?.message).toMatch(/missing parameter: lang/);
    expect((await call(handlers, "runCode", { lang: "python" })).error?.message).toMatch(/missing parameter: code/);
    expect((await call(handlers, "runCode", { lang: "python", code: "1", timeoutMs: "soon" })).error?.message).toMatch(/timeoutMs must be a number/);
    expect((await call(handlers, "runCode", { lang: "python", code: "1", timeoutMs: 1 })).error?.message).toMatch(/between/);
  });

  itPython("stops a run by its runId, and tells which runs it stopped", async () => {
    const handlers = createCodeHandlers();
    const running = call(handlers, "runCode", { lang: "python", code: sleeper(30), runId: "a" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await call(handlers, "stopRun", { runId: "a" }, 2)).result).toEqual({ stopped: true });
    const res = await running;
    expect(res.result).toMatchObject({ stopped: true, error: { name: "Stopped" } });
    expect((await call(handlers, "stopRun", { runId: "a" }, 3)).result).toEqual({ stopped: false });
    expect((await call(handlers, "stopRun", { runId: "never" }, 4)).result).toEqual({ stopped: false });
  }, 20_000);

  itPython("runs several at once, up to a limit, and refuses the next", async () => {
    const handlers = createCodeHandlers();
    const runs = Array.from({ length: MAX_CONCURRENT_RUNS }, (_, i) =>
      call(handlers, "runCode", { lang: "python", code: sleeper(30), runId: `r${i}` }, i)
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const extra = await call(handlers, "runCode", { lang: "python", code: "print(1)", runId: "extra" }, 99);
    expect(extra.error?.message).toMatch(/too many code runs at once/);
    const same = await call(handlers, "runCode", { lang: "python", code: "print(1)", runId: "r0" }, 98);
    expect(same.error?.message).toMatch(/already going/);
    for (let i = 0; i < MAX_CONCURRENT_RUNS; i++) await call(handlers, "stopRun", { runId: `r${i}` }, 100 + i);
    for (const run of await Promise.all(runs)) expect(run.result).toMatchObject({ stopped: true });
    // A slot is free again once the runs are over.
    expect((await call(handlers, "runCode", { lang: "python", code: "print(1)" }, 200)).result?.stdout).toBe("1\n");
  }, 30_000);

  itPython("does not stop another run, unlike runExercise, which stops the run before it", async () => {
    const handlers = createCodeHandlers();
    const first = call(handlers, "runCode", { lang: "python", code: "import time\ntime.sleep(1)\nprint('first')", runId: "one" });
    const second = await call(handlers, "runCode", { lang: "python", code: "print('second')", runId: "two" }, 2);
    expect(second.result?.stdout).toBe("second\n");
    expect((await first).result).toMatchObject({ stdout: "first\n", stopped: false });
  }, 20_000);
});

describe("the code-only server (src/app/code-server.ts)", () => {
  let child: ChildProcessWithoutNullStreams | null = null;
  let dir = "";
  afterEach(() => {
    child?.kill();
    child = null;
    if (dir !== "") rmSync(dir, { recursive: true, force: true });
  });

  itPython("starts, runs a snippet and ends with its stdin, and opens no database", async () => {
    dir = mkdtempSync(join(tmpdir(), "code-server-test-"));
    const database = join(dir, "must-not-exist.db");
    child = spawn("node_modules/.bin/tsx", ["src/app/code-server.ts"], {
      env: { ...process.env, DATABASE_URL: `file:${database}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    expect(JSON.parse((await lines.next()).value as string)).toEqual({ ready: true });
    child.stdin.write(JSON.stringify({ id: 1, method: "runCode", params: { lang: "python", code: "print('hello')" } }) + "\n");
    const answer = JSON.parse((await lines.next()).value as string) as { id: number; result: { stdout: string } };
    expect(answer).toMatchObject({ id: 1, result: { stdout: "hello\n" } });
    // The deck's methods are not there to be called.
    child.stdin.write(JSON.stringify({ id: 2, method: "overview", params: {} }) + "\n");
    expect(JSON.parse((await lines.next()).value as string)).toEqual({ id: 2, error: { message: "unknown method: overview" } });
    const exited = new Promise<number | null>((resolve) => child?.on("exit", resolve));
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(existsSync(database)).toBe(false);
  }, 30_000);

  const holds = (file: string, text: string): boolean => {
    try {
      return readFileSync(file, "utf-8").includes(text);
    } catch {
      return false; // the folder is another run's, and gone, or not written yet
    }
  };

  itPython("ending with a run in flight removes its folder and ends its sandbox", async () => {
    // Other suites make these folders at the same time: mine is the one whose input has this marker.
    const marker = `shutdown-test-${process.pid}-${Date.now()}`;
    child = spawn("node_modules/.bin/tsx", ["src/app/code-server.ts"], { stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    await lines.next(); // ready
    const request = { id: 1, method: "runCode", params: { lang: "python", code: `# ${marker}\nimport time\ntime.sleep(60)`, runId: "long" } };
    child.stdin.write(JSON.stringify(request) + "\n");
    let mine: string[] = [];
    for (let i = 0; i < 100 && mine.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      mine = readdirSync(tmpdir()).filter((f) => f.startsWith("flashcard-exercise-") && holds(join(tmpdir(), f, "input.json"), marker));
    }
    expect(mine).toHaveLength(1);
    const folder = mine[0] as string;
    const processes = (): string => execFileSync("ps", ["-eo", "args"], { encoding: "utf-8" });
    expect(processes()).toContain(folder); // the sandbox is running, with that folder bound in
    const exited = new Promise<number | null>((resolve) => child?.on("exit", resolve));
    child.stdin.end(); // the app going away
    expect(await exited).toBe(0);
    expect(existsSync(join(tmpdir(), folder))).toBe(false);
    for (let i = 0; i < 30 && processes().includes(folder); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(processes()).not.toContain(folder);
  }, 30_000);
});
