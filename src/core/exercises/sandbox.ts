import { spawn } from "child_process";
import { rmSync } from "fs";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { runnerFor, type Lang, type Limits, type Runner } from "./runners.js";

/**
 * Runs a code card's code, with nothing to reach.
 *
 * Under bubblewrap: no network, a read-only system, an empty tmpfs and no
 * home, with a clean environment. That last one is not hygiene: this process
 * holds the Anthropic API key (Omvida's bin/omvida-deck hands it over), and the
 * prototype's runner passed its whole environment on to the code it ran. So
 * bubblewrap itself starts without it: its --clearenv cleans what it execs, not
 * its own process, which is PID 1 in there with /proc mounted. The code is the
 * developer's own typing, or a card Claude wrote, so this guards against a
 * mistake rather than an attacker, but `system("rm -rf ~")` should cost nothing
 * either way. The limits are for the same mistakes: a recursive fork, a file
 * written in a loop: per process and per file, and each place a file can go (/tmp,
 * /dev/shm) has a size of its own.
 *
 * A timeout kills the whole tree: bubblewrap's PID namespace dies with it. The
 * run's verdict comes back on a pipe of its own (fd 3), so nothing the code
 * prints can be mistaken for it, nor the other way round.
 *
 * One process per run, about 60 ms for Ruby, Python, JavaScript and TypeScript: fast
 * enough to run at every pause in the typing, and cheap enough not to keep an
 * interpreter around that one run could leave in a bad state. Postgres (WASM) and
 * HTML (Chromium) take about half a second. What differs per
 * language is in exercises/runners.ts.
 */

/** What is kept of each stream. More than this is a loop, not an answer. */
export const MAX_OUTPUT_BYTES = 64 * 1024;
/** Every shown value is cut in the harness; a page's picture is not, and noise compresses badly. */
const MAX_VERDICT_BYTES = 4 * 1024 * 1024;
/** A runner can loosen these for itself (Chromium can't start under them). */
const LIMITS: Limits = { memory: `--as=${2 * 1024 * 1024 * 1024}`, processes: 64, tmpfs: 16 * 1024 * 1024 };

export interface SandboxReport {
  error: string | null;
  /** TypeScript's compiler refused the source (runners.ts). */
  typeError?: boolean;
  cases: Array<{ pass: boolean; actual: string | null; goal: string | null; error: string | null; typeError?: boolean }>;
  /** The page, as a PNG in base64: only HTML has one. */
  picture?: string;
  /** What the source's own statements returned: only Postgres has them (runners.ts). */
  tables?: Array<{ columns: string[]; rows: unknown[][]; total: number }>;
}

export interface SandboxResult {
  status: "ran" | "timeout" | "unavailable";
  report: SandboxReport | null;
  stdout: string;
  stderr: string;
  /** Why there is no report, when there is none. */
  failure: string | null;
  durationMs: number;
  /** The signal stopped the run, as opposed to its own timeout (both are `status: "timeout"`). */
  cancelled: boolean;
  /** stdout or stderr passed MAX_OUTPUT_BYTES: the run was killed and what is kept is the start. */
  outputCut: boolean;
}

function bubblewrapArgv(runner: Runner, bin: string, extra: string[], workDir: string): string[] {
  const limits = { ...LIMITS, ...runner.limits };
  return [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--setenv", "PATH", "/usr/bin",
    "--setenv", "LANG", "C.UTF-8",
    "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/lib", "/lib",
    "--symlink", "usr/lib64", "/lib64",
    "--symlink", "usr/bin", "/bin",
    "--ro-bind-try", "/etc/ssl", "/etc/ssl",
    "--proc", "/proc",
    // /dev is bubblewrap's tmpfs, as large as half the RAM and writable, and /dev/shm
    // in it too: a loop writing there is no part of any quota. So /dev/shm gets a
    // size, and the rest of /dev, device nodes only, is read-only. Writing to
    // /dev/null still works on a read-only mount.
    "--dev", "/dev",
    "--size", String(limits.tmpfs), "--tmpfs", "/dev/shm",
    "--remount-ro", "/dev",
    "--size", String(limits.tmpfs), "--tmpfs", "/tmp",
    "--ro-bind", workDir, "/exercise",
    "--chdir", "/tmp",
    ...runner.binds(bin),
    ...extra,
    "/usr/bin/prlimit", limits.memory, `--nproc=${limits.processes}`, `--fsize=${limits.tmpfs}`, "--core=0",
    bin, ...runner.args,
  ];
}

/** Stops collecting at the cap, and says it stopped. */
class CappedOutput {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly cap: number = MAX_OUTPUT_BYTES) {}
  add(chunk: Buffer): void {
    if (this.size < this.cap) this.chunks.push(chunk);
    this.size += chunk.length;
  }
  /** More than the cap came: exactly the cap is an answer that fits, not a flood. */
  get full(): boolean {
    return this.size > this.cap;
  }
  text(): string {
    const all = Buffer.concat(this.chunks).subarray(0, this.cap).toString("utf8");
    return this.full ? `${all}\n... (output cut off)` : all;
  }
}

const STOPPED_EARLY = (started: number): SandboxResult => ({
  status: "timeout",
  report: null,
  stdout: "",
  stderr: "",
  failure: "stopped before it began",
  durationMs: Date.now() - started,
  cancelled: true,
  outputCut: false,
});

/**
 * The runs in flight: what a process that is ending must clean up. Each has its temp folder from
 * the moment it is made, and its sandbox's `kill` once that is spawned. bubblewrap runs with
 * --die-with-parent, so killing it ends everything in its PID namespace.
 */
const inflight = new Set<{ workDir: string; kill?: () => void }>();
let exitHookInstalled = false;

/**
 * Ends every sandbox still running and removes their folders, synchronously: the one thing a process
 * that is exiting (the app server's stdin closing, a signal) can still do. Without it a run in flight
 * leaves its `flashcard-exercise-*` folder in /tmp for good, and its sandbox to bubblewrap's
 * --die-with-parent. Installed as an `exit` hook by the first run; callable on its own.
 */
export function shutdownSandboxes(): void {
  for (const run of inflight) {
    run.kill?.();
    try {
      rmSync(run.workDir, { recursive: true, force: true });
    } catch {
      // Nothing more to be done at exit.
    }
  }
  inflight.clear();
}

const UNAVAILABLE = (failure: string, started: number): SandboxResult => ({
  status: "unavailable",
  report: null,
  stdout: "",
  stderr: "",
  failure,
  durationMs: Date.now() - started,
  cancelled: false,
  outputCut: false,
});

/**
 * `signal` stops the run early: its result is a timeout, which nobody is waiting for
 * (`cancelled` tells it from a real one). No `lang` is Ruby, which is what the first
 * code cards were. `setup` runs before the source, in the same scope, and is never
 * shown (exercises.ts says why). `timeoutMs` replaces the runner's own time limit
 * (run-code.ts, for a free snippet); every other limit stays the runner's.
 */
export async function runSandboxed(
  input: { lang?: Lang; setup?: string; source: string; cases: unknown[]; timeoutMs?: number },
  signal?: AbortSignal
): Promise<SandboxResult> {
  const started = Date.now();
  const runner = runnerFor(input.lang ?? "ruby");
  const stopped = (): boolean => signal?.aborted === true;
  // Looked at after every wait: a run stopped before it began (a `stopRun` that beat the setup) never runs.
  if (stopped()) return STOPPED_EARLY(started);
  const bin = await runner.locate();
  if (bin == null) return UNAVAILABLE(runner.missing, started);
  if (stopped()) return STOPPED_EARLY(started);
  const extra = (await runner.prepare?.()) ?? [];
  if (stopped()) return STOPPED_EARLY(started);
  const workDir = await mkdtemp(join(tmpdir(), "flashcard-exercise-"));
  const entry: { workDir: string; kill?: () => void } = { workDir };
  inflight.add(entry);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", shutdownSandboxes);
  }
  try {
    if (stopped()) return STOPPED_EARLY(started);
    await writeFile(join(workDir, runner.file), runner.harness);
    await writeFile(join(workDir, "input.json"), JSON.stringify({ setup: input.setup ?? "", source: input.source, cases: input.cases }));
    if (stopped()) return STOPPED_EARLY(started);
    return await spawnBubblewrap(
      bubblewrapArgv(runner, bin, extra, workDir),
      input.timeoutMs ?? runner.timeoutMs,
      started,
      signal,
      (kill) => {
        entry.kill = kill;
      }
    );
  } finally {
    inflight.delete(entry);
    await rm(workDir, { recursive: true, force: true });
  }
}

function spawnBubblewrap(
  argv: string[],
  timeoutMs: number,
  started: number,
  signal: AbortSignal | undefined,
  onSpawn: (kill: () => void) => void
): Promise<SandboxResult> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(STOPPED_EARLY(started));
      return;
    }
    // PATH alone, to find bwrap: see the top of this file.
    const child = spawn("bwrap", argv, { stdio: ["ignore", "pipe", "pipe", "pipe"], env: { PATH: process.env.PATH } });
    const stdout = new CappedOutput();
    const stderr = new CappedOutput();
    const verdict = new CappedOutput(MAX_VERDICT_BYTES);
    let timedOut = false;
    let cancelled = false;
    const kill = (): void => {
      child.kill("SIGKILL");
    };
    onSpawn(kill);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const cancel = (): void => {
      cancelled = true;
      kill();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const collect = (into: CappedOutput) => (chunk: Buffer): void => {
      into.add(chunk);
      // A program printing forever is stopped now, not at the timeout.
      if (into.full) kill();
    };
    child.stdout!.on("data", collect(stdout));
    child.stderr!.on("data", collect(stderr));
    (child.stdio[3] as NodeJS.ReadableStream).on("data", collect(verdict));
    const finished = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    child.on("error", (e) => {
      finished();
      resolve(UNAVAILABLE(`could not start the sandbox (${e.message}): is bubblewrap installed?`, started));
    });
    child.on("close", (code) => {
      finished();
      const durationMs = Date.now() - started;
      if (timedOut || cancelled) {
        resolve({
          status: "timeout",
          report: null,
          stdout: stdout.text(),
          stderr: stderr.text(),
          failure: cancelled ? "stopped: a newer run took its place" : `stopped after ${timeoutMs / 1000} seconds: an endless loop?`,
          durationMs,
          cancelled,
          outputCut: stdout.full || stderr.full,
        });
        return;
      }
      let report: SandboxReport | null = null;
      try {
        report = JSON.parse(verdict.text()) as SandboxReport;
      } catch {
        // It ended before reporting: `exit!`, a crash, the output cap.
      }
      // Bubblewrap couldn't set up, so the code never ran (no user namespaces,
      // say). That is the machine's fault, not an error in the answer.
      if (report == null && stderr.text().startsWith("bwrap: ")) {
        resolve(UNAVAILABLE(`could not start the sandbox (${stderr.text().trim()})`, started));
        return;
      }
      resolve({
        status: "ran",
        report,
        stdout: stdout.text(),
        stderr: stderr.text(),
        failure: report == null ? `the code ended before finishing (exit ${code ?? "killed"})` : null,
        durationMs,
        cancelled: false,
        outputCut: stdout.full || stderr.full,
      });
    });
  });
}
