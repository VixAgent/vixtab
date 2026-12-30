// Shared by the end-to-end tests that drive the CLI in throwaway repositories (merge-*, boardstore, finish): a temporary
// root removed after the file, a git configuration of its own, the environment of the processes they start, and git and
// the CLI run without blocking this process — so that the independent tests of one file run side by side
// (each in a project of its own, a few at a time: SIDE_BY_SIDE) while each waits on its processes.
import { afterAll, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive } from "../src/core/proc.ts";
import { gitError } from "./git.ts";
import { ready } from "./ready.ts";
import { LIMIT, stillWaits, until, waits } from "./wait.ts";

export { LIMIT };

export type Out = { code: number; out: string; err: string };

/** The CLI under test, run from source. */
export const cli = join(import.meta.dir, "..", "src", "cli.ts");

/**
 * The git configuration of the tests (GIT_CONFIG_GLOBAL; the system one is off): a user's identity, as on most machines (without
 * one: boardstore.test.ts), and no automatic maintenance — else git starts `git maintenance run --auto` after every commit, fetch
 * and push, one more process each time in tests that start git hundreds of times.
 */
const GITCONFIG = "[user]\n\tname = Somebody\n\temail = somebody@example.invalid\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";

/** The VIXTAB_* variables of a session (a ticket's worktree, a merge's test run) that may be running these tests. */
const SESSION_VARS = [
  "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_PORT", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE",
  "VIXTAB_PHASE", "VIXTAB_BASE", "VIXTAB_TESTED", "VIXTAB_CHANGED_FILES", "VIXTAB_SELECTION", "VIXTAB_MERGE_TEST_TIMEOUT", "VIXTAB_HEAVY_SLOT",
  "VIXTAB_LOCKED_ESTIMATE", "VIXTAB_FINAL", "VIXTAB_TRAIN", "VIXTAB_HEAVY_CPUS", "VIXTAB_AFFECTED_PACKAGES", "VIXTAB_AFFECTED_DIRS",
];

/** The knobs of a `vixtab test` run that may be running these tests (a batch size of 1 file, a forced CPU for retries). */
const RUN_VARS = ["VIXTAB_TEST_BATCH_CHARS", "VIXTAB_RETRY_CPU"];

/** The merge workers started under the root have ended (they outlive the command that started them), one that does not is stopped, and the root is removed. */
export async function cleanUp(root: string): Promise<void> {
  const workers = () => [...new Bun.Glob("**/locks/merge-worker.lock/owner.json").scanSync({ cwd: root, dot: true, onlyFiles: true })].flatMap((f) => {
    try {
      return [JSON.parse(readFileSync(join(root, f), "utf8")).pid as number];
    } catch {
      return []; // released just now
    }
  });
  await until("the merge workers end", () => !workers().some(alive), { pids: workers }, 20_000).catch(() => {
    for (const pid of workers()) try { process.kill(pid); } catch {}
  });
  for (const end = Date.now() + 5000; Date.now() < end; await Bun.sleep(100))
    try {
      return rmSync(root, { recursive: true, force: true });
    } catch {} // Windows: the last process in there has not ended yet. Else it goes with the folder of the run (temp.ts)
}

export type E2E = ReturnType<typeof e2e>;

/**
 * A test file's fixture: a temporary root (removed after the file) and the environment of every process it starts —
 * this process's, without a session's or a test run's VIXTAB_* variables and `drop`, with git, Claude Code and VixTab's
 * preferences isolated under the root, gates that measure the CPU sampling for 50 ms, no verification of main, then `set` (which may put back a
 * dropped variable, such as a stale value the tests must not see); `set` may be a function of the root. `shared: false`: no
 * preparation made by another file or run is copied (ready.ts).
 */
export function e2e(prefix: string, o: { set?: Record<string, string> | ((root: string) => Record<string, string>); drop?: string[]; shared?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  afterAll(() => cleanUp(root), 60_000);
  writeFileSync(join(root, "test.gitconfig"), GITCONFIG);
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const k of [...SESSION_VARS, ...RUN_VARS, ...(o.drop ?? [])]) delete env[k];
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: join(root, "test.gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    VIXTAB_PREFS: join(root, "prefs", "config.json"),
    VIXTAB_CPU_SAMPLE_MS: "50",
    VIXTAB_VERIFY: "0", // a merge starts no verification of main in the background (test/verify.test.ts turns it on)
    ...(typeof o.set === "function" ? o.set(root) : o.set),
  });

  const { step, did } = ready([typeof o.set === "function" ? String(o.set) : o.set, o.drop], o.shared);
  /** Run `cmd` in `cwd` to its end; `more` adds to the environment, `stdin` is its input, `onErr` gets its stderr as it comes. */
  const sh = async (cmd: string[], cwd: string, more: Record<string, string> = {}, stdin?: Uint8Array, onErr?: (text: string) => void): Promise<Out> => {
    const p = Bun.spawn(cmd, { cwd, env: { ...env, ...more }, stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
    const stderr = async () => {
      let all = "";
      for await (const x of p.stderr.pipeThrough(new TextDecoderStream())) (all += x), onErr?.(x);
      return all;
    };
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), stderr(), p.exited]);
    return { code, out, err };
  };
  /** git in `cwd`: its stdout; a failure throws with its stderr. */
  const git = async (cwd: string, ...a: string[]): Promise<string> => {
    const from = Date.now(), r = await sh(["git", ...a], cwd);
    if (r.code !== 0) throw gitError(a, { ...r, ms: Date.now() - from });
    return r.out;
  };
  /** The CLI in `cwd`. */
  const vt = (cwd: string, ...a: string[]): Promise<Out> => sh([process.execPath, cli, ...a], cwd);

  /**
   * <dir>/origin.git (bare) and <dir>/project, a clone of it on main with one commit ("initial") holding `files` (path →
   * text), pushed; the identity "Test" in the clone. Returns the project's folder.
   */
  const repo = async (dir: string, files: Record<string, string>): Promise<string> => {
    const P = join(dir, "project");
    await step("repo", dir, { key: files }, async () => {
      await step("clone", dir, { key: null }, async () => {
        await git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
        await git(dir, "clone", "-q", "origin.git", "project");
        await git(P, "checkout", "-q", "-B", "main");
        await git(P, "config", "user.name", "Test");
        await git(P, "config", "user.email", "test@example.invalid");
      });
      for (const [p, t] of Object.entries(files)) {
        mkdirSync(join(P, p, ".."), { recursive: true });
        writeFileSync(join(P, p), t);
      }
      await git(P, "add", "-A");
      await git(P, "commit", "-q", "-m", "initial");
      await git(P, "push", "-q", "-u", "origin", "main");
    });
    return P;
  };

  return { root, env, sh, git, vt, repo, step, did };
}

/**
 * How many end-to-end tests of one file run at the same time: a quarter of the CPUs of the test run's heavy slot
 * (VIXTAB_HEAVY_CPUS, the part's share when a split step runs its parts beside each other), 1 to 4; 2 without a slot. Each
 * test starts many git and CLI processes: more of them side by side than the slot has CPUs only stretches every test, until
 * tests hit their limits.
 */
export const SIDE_BY_SIDE = ((cpus: number) => (cpus > 0 ? Math.max(1, Math.min(4, Math.floor(cpus / 4))) : 2))(Number(process.env.VIXTAB_HEAVY_CPUS));

let running = 0;
const waiting: (() => void)[] = [];

/** Take a place among the SIDE_BY_SIDE tests that run (first come, first served); the function gives it back. */
async function place(): Promise<() => void> {
  if (running < SIDE_BY_SIDE) running++;
  else await new Promise<void>((r) => waiting.push(r)); // the test that leaves hands its place over
  let given = false;
  return () => {
    if (given) return;
    given = true;
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
}

/**
 * Bun's limit of a test that waits for a place: never reached, as every test that holds a place ends or fails within its
 * own limit and gives the place back; it only bounds a wait that could not end.
 */
const WAIT_BACKSTOP = 3_600_000;

/** Run `fn` once it has a place, failing when it takes longer than `ms` from then (the wait for the place does not count). */
async function inPlace(fn: () => Promise<void> | void, ms: number): Promise<void> {
  const leave = await place(), waiting = new Set<() => string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      waits.run(waiting, async () => fn()),
      new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error(`timed out after ${ms} ms (its own limit, from the start of its run)${stillWaits(waiting)}`)), ms))),
    ]);
  } finally {
    clearTimeout(timer);
    leave();
  }
}

/**
 * An end-to-end test that runs beside the file's others (test.concurrent), at most SIDE_BY_SIDE at once: it waits for a
 * place, and for `after` first when it reads what other tests leave (so that it holds no place while it waits for them).
 * `ms` is its own time limit, counted from the start of its run.
 */
export function concurrent(name: string, fn: () => Promise<void> | void, ms = LIMIT, after?: () => Promise<unknown>): void {
  test.concurrent(
    name,
    async () => {
      await after?.();
      await inPlace(fn, ms);
    },
    ms + WAIT_BACKSTOP,
  );
}

/**
 * Tests that build on each other (one project, its state carried from one test to the next) declared as concurrent tests
 * that still run in their order: each starts once the one before it has ended, passed or not, while the file's other
 * concurrent tests run beside them. Each takes a place among the SIDE_BY_SIDE tests that run only once the one before it
 * has ended; its time limit is its own, counted from the start of its run.
 */
export function inOrder(): (name: string, fn: () => Promise<void> | void, timeout?: number) => void {
  let last: Promise<void> = Promise.resolve();
  return (name, fn, timeout = LIMIT) => {
    const before = last;
    let ended!: () => void;
    last = new Promise<void>((r) => (ended = r));
    concurrent(
      name,
      async () => {
        try {
          await fn();
        } finally {
          ended();
        }
      },
      timeout,
      () => before,
    );
  };
}

/** A path with forward slashes. */
export const slash = (p: string) => p.replace(/\\/g, "/");
/** A path quoted for a command line run by bash. */
export const q = (p: string) => `'${slash(p)}'`;
