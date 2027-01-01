// vixtab.config.json + defaults + VIXTAB_* environment overrides. The file is <repo>/vixtab.config.json when the project has one
// (committed on purpose by a team, or by older versions), else <home>/vixtab.config.json (what vixtab init writes: private).
import { existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CAP_MODES, type CapMode } from "../platform/memcap.ts";
import { DEFAULT_RETRY, type RetryConfig } from "./retry.ts";
import { machineCpus } from "./resources.ts";
import { checkHome } from "./home.ts";
import { checkoutOf, git } from "./run.ts";
import { type SelectConfig, relDir } from "./select.ts";
import { fail, isInside, jsonOf, longPath, norm, parseDurationSec, parseSizeMB } from "./util.ts";

export type Config = {
  /** Main checkout (worktrees share its .git). */
  repo: string;
  configFile: string | null;
  /** What was in it when this config was read (configSource). */
  configText: string;
  /** Legacy boards only: the board folder on the main branch, relative to the repo root (a private board is <home>/board). */
  board: string;
  prefix: string;
  digits: number;
  remote: string;
  branch: string;
  /** Where VixTab keeps the private board, its config, ticket worktrees, locks and logs (outside the repo). */
  home: string;
  locks: string;
  ports: { base: number };
  /** Extra lines for each ticket's .vixtab.env, also set for the verification of main; values may use {port} {n} {ticket} {worktree}. */
  env: Record<string, string>;
  /** Printed after claim (e.g. "bun install"). */
  setup: string;
  /** Default test command for `ticket merge` when none is given after `--`. */
  test: string;
  /**
   * Incremental tests (`vixtab test`, src/core/testcache.ts): steps run in order (consecutive steps of one group at the same
   * time), each unit skipped when it is already green on identical inputs. order: "config" (as written) or "fail-fast" (steps
   * that often fail for their run time first, within groups and `after`). testFiles: globs of the project's test files (a
   * file matching none of the steps' `files` is reported as in no step; absent: common test names, [] = no check). null = not configured: `vixtab test` runs the
   * `test` string as one step keyed on the whole tree.
   */
  tests: { steps: TestStep[]; order: TestOrder; testFiles?: string[] } | null;
  /** Files that many tickets touch: overlap there is expected, rebase carefully instead of queueing. */
  hotFiles: string[];
  /** maxRam: new sessions while RAM in use ≤ this share (minFreeRamMB is the rest); null when minFreeRamMB is set explicitly. */
  sessions: { max: number; minFreeRamMB: number; maxRam: number | null; maxSwapMB: number; maxCommit: number; maxCpu: number; reserveMB: number };
  /** Starts the tab label of every session of this project ("VE-T-001"), so a tab of another project never matches by name. */
  sessionPrefix: string;
  /**
   * Where ticket tabs go. Every Claude tab of ONE VS Code window runs in that window's single renderer thread: 14 visible columns
   * drove it to 102 % of a core and froze every session, and even hidden (stacked) tabs keep running — 7 of them reached 91 %.
   *   auto    : the orchestrator's own window first, until it holds `inWindowMax` Claude tabs (the orchestrator included):
   *             new columns up to `columnsMax`, then stacked in the last column; then ticket windows, a new one only when
   *             every existing ticket window is full
   *   windows : always ticket windows (separate VS Code windows = separate renderers), tabs stacked, `perWindowMax` each
   *   columns : always new columns in the orchestrator's window, up to `inWindowMax`
   * `inWindowMax` and `perWindowMax` are per-project overrides; null = each window's own setting vixtab.maxTabsPerWindow (6).
   */
  tabs: { mode: "auto" | "windows" | "columns"; inWindowMax: number | null; columnsMax: number; perWindowMax: number | null };
  /**
   * cap: how runs are memory-capped on Linux ("auto" = systemd scope, else a delegated cgroup v2, else prlimit; see memcap.ts).
   * cpus: the CPUs one heavy run of this project wants (its vixtab heavy runs, vixtab test steps and merge test runs),
   * counted against the machine's CPUs by the pool (src/core/heavy.ts) and told to the command in VIXTAB_HEAVY_CPUS; minCpus:
   * the fewest it starts with when fewer are free (default: cpus). null = not declared: a run weighs the machine's CPUs / slots
   * and gets no variable.
   */
  heavy: {
    slots: number; memMB: number; headroomMB: number; maxCpu: number; maxCommit: number; cap: CapMode; cpus: number | null; minCpus: number | null;
    /** Which of the memory limits a person has set: those hold for every run, the defaults only where nothing is measured (heavy.ts). */
    set: { commit: boolean; ram: boolean };
  };
  /**
   * Headless runs (`session open --headless`). memMB: memory cap of each run, with heavy.cap's mechanism; null = not capped.
   * max: at most this many alive at once (0 = no cap of their own). merge: who merges a headless ticket session's work —
   * "session" (it runs ticket merge and done itself, like a tab) or "runner" (it only commits and writes its Answer; the
   * program that started it runs ticket finish after it exits).
   */
  headless: { memMB: number | null; max: number; merge: "session" | "runner" };
  /**
   * Merges (src/core/batch.ts). testTimeoutSec: the test command is stopped (its whole process tree) after this long, the
   * merge exits 124; 0 = no limit. heavy: each test run waits for a heavy slot of the machine first (src/core/heavy.ts) and
   * holds it while it runs. memMB: memory cap of each test run, with heavy.cap's mechanism; null = not capped (low CPU
   * priority only). select: the selective gate (src/core/select.ts) — each test run runs what the change needs; null: the test
   * command in full. gateWorktree: tickets are tested in the gate worktree (<home>/wt-merge, src/core/gatewt.ts), as the project says
   * that all its merges run passes in a clean checkout; false: never; null: as its runs there have shown (src/core/checkout.ts).
   * gateKeep: globs of ignored folders its clean keeps between runs. final: a command run once per batch, right before the push, on
   * the commit that is pushed, and the steps whose work it needs in the same worktree; null: none. retry: a run red only on timeouts while the machine was under load runs its timed-out
   * tests once more (src/core/retry.ts; vixtab test too).
   */
  merge: {
    testTimeoutSec: number;
    heavy: boolean;
    memMB: number | null;
    select: SelectConfig | null;
    gateWorktree: boolean | null;
    gateKeep: string[];
    final: { run: string; after?: string[] } | null;
    retry: RetryConfig;
  };
  /**
   * Progress of long waits (src/core/progress.ts): intervalSec — while a phase of a merge, vixtab heavy, gate --full, a gate
   * or usage wait runs, one line on stderr this often (0 = only a line when each phase starts). VIXTAB_PROGRESS_SEC wins.
   */
  progress: { intervalSec: number };
  /** The whole test suite also runs on main after merges, in the background (src/core/verify.ts; default true). */
  verify: boolean;
  /** Settings of the config file that have no effect any more, each with why (doctor and gate --explain print them). */
  ignored: string[];
};

/** One step of `tests.steps` (see parseTests). */
export type TestStep = {
  name: string;
  /** Command line, run by bash with pipefail; {files} = the units to run, {report} = a JUnit XML file VixTab reads afterwards. */
  run: string;
  /** Globs of the files that are units of this step, each cached on its own; null = the step is one unit. */
  files: string[] | null;
  /** Globs of files whose contents are part of every key of the step; null = every tracked and untracked-not-ignored file
   *  for a step without files, none for a step with files. */
  inputs: string[] | null;
  /** Units matching `units` also depend on the files matching `globs` (and are then never "wide"). */
  deps: { units: string; globs: string[] }[];
  /** Consecutive steps with the same group run at the same time, sharing the run's CPUs (absent: alone). */
  group?: string;
  /**
   * The steps (all above this one, outside its group) that it builds on: they run before it, whatever the order. One without files whose
   * work is not in the worktree runs again for it, also when it is green (neededHere in testcache.ts). Absent: every one of them may be
   * a build that it needs. []: none is.
   */
  after?: string[];
  /**
   * A step with files: its units to run are dealt into at most this many parts by their last green times, run at the same
   * time like the steps of a group (2..32; absent: one run). SplitAuto ("auto", { max, cpusPerPart }): the number of parts is
   * chosen per run from the units' expected times and the CPUs (splitChoice in testcache.ts). Never with group.
   */
  split?: number | SplitAuto;
  /**
   * What a red test does to the runs beside it: true stops them at once, false lets them finish and record their green files
   * (the run is red either way). Default: true between the steps of a group; between the parts of a split step false, but true
   * in a merge's tests under the merge lock (main moved while it was tested). A runner that could not start or crashed stops them
   * always. Only with split or group.
   */
  stopOnRed?: boolean;
  /**
   * A step with files: key each unit on what it and the processes it starts really loaded and read (src/core/observe.ts);
   * experimental, only with true.
   * Absent, "auto" and false keep the static rules: a use the tracer misses would skip a test wrongly.
   */
  observe?: boolean | "auto";
};
/**
 * split "auto" or { "max": N, "cpusPerPart": C }: per run, as many parts as shorten the longest part (sum / slowest), at most
 * max (2..32), else the run's CPUs / cpusPerPart (null: not given, SPLIT_CPUS_PER_PART) capped at 32. Given, cpusPerPart is
 * also what the run holds for each part, instead of what the step's runs used (stepCpus in testcache.ts).
 */
export type SplitAuto = { max: number | null; cpusPerPart: number | null };
/** The CPUs per part that split "auto" chooses its number of parts by when cpusPerPart is not given. */
export const SPLIT_CPUS_PER_PART = 4;
/** tests.order: "config" runs the steps as written; "fail-fast" the ones with the highest recent failure rate per minute first. */
export type TestOrder = "config" | "fail-fast";
export const TEST_ORDERS: readonly TestOrder[] = ["config", "fail-fast"];

/** A step name (tests.steps[].name, vixtab cache run --name): it appears in progress lines, so no spaces. */
export const STEP_NAME = /^[A-Za-z0-9][\w.:@/+-]{0,63}$/;

/** merge.select as written in the config, checked: a wrong type stops with the key's name (exit 2). */
/** merge.final: a command, or one with the steps that it builds on (`after`, as that of a step; a plain `test` command is the step "tests"). */
function finalConfig(raw: unknown, tests: Config["tests"]): Config["merge"]["final"] {
  if (raw === undefined || raw === null) return null;
  const { run, after, ...more } = (typeof raw === "object" ? raw : { run: raw }) as Record<string, unknown>, names = typeof after === "string" ? [after] : after === undefined ? [] : after;
  if (typeof run !== "string" || !run.trim() || Object.keys(more).length || !Array.isArray(names)) fail(`merge.final must be a command (a non-empty string) or { "run": "<command>", "after": ["<step>"] }, got '${JSON.stringify(raw)}'`, 2);
  const steps = tests ? tests.steps.map((s) => s.name) : ["tests"], gone = (names as unknown[]).find((x) => !steps.includes(x as string));
  if (gone !== undefined) fail(`merge.final.after: ${JSON.stringify(gone)} is not a step of tests (${steps.join(", ")})`, 2);
  return { run: run as string, ...(after === undefined ? {} : { after: names as string[] }) };
}

function selectConfig(raw: unknown): SelectConfig | null {
  if (raw === undefined || raw === null) return null;
  const show = (v: unknown) => JSON.stringify(v) ?? String(v);
  const bad = (key: string, want: string, v: unknown): never => fail(`merge.select${key ? `.${key}` : ""} must be ${want}, got '${show(v)}'`, 2);
  if (typeof raw !== "object" || Array.isArray(raw)) bad("", "an object (ignore, docs, full, workspace, owners, affected)", raw);
  const s = raw as Record<string, unknown>;
  const isGlobs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x !== "");
  const globs = (k: string) => {
    const v = s[k] ?? [];
    return isGlobs(v) ? v : bad(k, "a list of globs (repo-relative strings)", v);
  };
  const command = (k: string) => {
    const v = s[k];
    if (v === undefined || v === null) return null;
    return typeof v === "string" && v.trim() ? v : bad(k, "a command (a non-empty string)", v);
  };
  let workspace: string | null = null;
  if (s.workspace !== undefined && s.workspace !== null) {
    if (typeof s.workspace !== "string" || !s.workspace.trim()) bad("workspace", `a folder relative to the repository ("." for its root)`, s.workspace);
    workspace = relDir((s.workspace as string).trim());
    if (/^([a-z]:|\/)/i.test(workspace) || workspace.split("/").includes("..")) bad("workspace", "a folder inside the repository, relative to its root", s.workspace);
  }
  const owners = s.owners ?? {};
  if (typeof owners !== "object" || Array.isArray(owners) || !Object.entries(owners).every(([g, v]) => g !== "" && isGlobs(v) && v.length))
    bad("owners", `an object of glob → list of package names ({ "content/**": ["a", "b"] })`, owners);
  if (Object.keys(owners).length && workspace === null) fail("merge.select.owners needs merge.select.workspace (the packages it names are the workspace's)", 2);
  return {
    ignore: globs("ignore"), docs: command("docs"), full: globs("full"), workspace, owners: owners as Record<string, string[]>,
    affected: command("affected"),
  };
}

const RETRY_KEYS = ["timeouts", "minCpu", "max", "whole", "timeoutPattern"] as const;
/** merge.retry as written in the config, checked like the other merge keys (exit 2 with the key's name); absent: the defaults. */
export function retryConfig(raw: unknown): RetryConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_RETRY };
  const show = (v: unknown) => JSON.stringify(v) ?? String(v);
  const bad = (key: string, want: string, v: unknown): never => fail(`merge.retry${key ? `.${key}` : ""} must be ${want}, got '${show(v)}'`, 2);
  if (typeof raw !== "object" || Array.isArray(raw)) bad("", `an object (${RETRY_KEYS.join(", ")})`, raw);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!(RETRY_KEYS as readonly string[]).includes(k)) fail(`merge.retry.${k}: unknown key (merge.retry has ${RETRY_KEYS.join(", ")})`, 2);
  const flag = (k: "timeouts" | "whole") => {
    const v = r[k] ?? DEFAULT_RETRY[k];
    return typeof v === "boolean" ? v : bad(k, "true or false", v);
  };
  const minCpu = r.minCpu ?? DEFAULT_RETRY.minCpu;
  if (typeof minCpu !== "number" || !Number.isFinite(minCpu) || minCpu < 0 || minCpu > 100) bad("minCpu", "a percentage of the machine's CPU, 0 to 100", minCpu);
  const max = r.max ?? DEFAULT_RETRY.max;
  if (max !== 1 && max !== 2) bad("max", "1 or 2 (retries per step and run)", max);
  const pattern = r.timeoutPattern ?? DEFAULT_RETRY.timeoutPattern;
  if (typeof pattern !== "string" || !pattern.trim()) bad("timeoutPattern", "a regular expression (a non-empty string)", pattern);
  try {
    new RegExp(pattern as string, "i");
  } catch (e) {
    bad("timeoutPattern", `a valid regular expression (${(e as Error).message})`, pattern);
  }
  return { timeouts: flag("timeouts"), minCpu: minCpu as number, max: max as number, whole: flag("whole"), timeoutPattern: pattern as string };
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** The main checkout that contains `cwd` (also when `cwd` is inside a linked worktree). Long form, as git prints it. */
export function findRepo(cwd = process.cwd()): string {
  if (process.env.VIXTAB_REPO) return norm(longPath(resolve(process.env.VIXTAB_REPO)));
  let common = checkoutOf(cwd)?.common;
  if (!common) {
    const r = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (r.code !== 0) fail(`not inside a git repository: ${cwd}\n(run vixtab from your project, or set VIXTAB_REPO)`, 2);
    common = norm(r.out.trim());
  }
  if (basename(common) !== ".git") fail(`${common} is a bare repository; run vixtab from a normal checkout`, 2);
  return norm(dirname(common));
}

/** The home when the config does not set one: VIXTAB_HOME, else <parent>/<repo>.vixtab. Its vixtab.config.json is found here. */
export const defaultHome = (repo: string) => {
  const h = process.env.VIXTAB_HOME;
  return norm(h ? (isAbsolute(h) ? h : resolve(repo, h)) : join(dirname(repo), `${basename(repo)}.vixtab`));
};

/** The config file of a repository, its own before the one in the home, and what is in it now; null and "": it has none. */
export function configSource(repo: string): { file: string | null; text: string } {
  const file = [repo, defaultHome(repo)].map((d) => join(d, "vixtab.config.json")).find((f) => existsSync(f));
  return file ? { file: norm(file), text: readFileSync(file, "utf8") } : { file: null, text: "" };
}

/**
 * A name as git allows it for a branch or a remote (git check-ref-format --branch), and nothing else that git reads in the same place of its command line:
 * no option, no refspec (+from:to), no address, no path, not HEAD or its short form @. The config that names them may have come with the repository.
 */
export const isGitName = (v: unknown): v is string =>
  typeof v === "string" && v !== "HEAD" && v !== "@" && !/^[-+]|[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\.$/.test(v) && v.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"));

export function loadConfig(cwd = process.cwd()): Config {
  const repo = findRepo(cwd), { file: configFile, text: configText } = configSource(repo);
  const parse = (text: string, where: string) => {
    try {
      return jsonOf(text);
    } catch (e) {
      fail(`${where}: invalid JSON (${(e as Error).message})`, 2);
    }
  };
  const raw: any = configFile ? parse(configText, configFile) : {};
  const env = process.env;
  const totalMB = Math.round(totalmem() / 1048576);
  const s = raw.sessions ?? {}, h = raw.heavy ?? {}, t = raw.tabs ?? {}, hl = raw.headless ?? {}, mg = raw.merge ?? {};
  const gitName = (key: "remote" | "branch", d: string): string => {
    const v = raw[key] ?? d;
    return isGitName(v) ? v : fail(`${key} must be the name of a git ${key}, got ${JSON.stringify(v)}`, 2);
  };
  const remote = gitName("remote", "origin"), branch = gitName("branch", "main");
  // git takes a name that is none of its remotes for a folder, and runs the hooks in it on a push. It is asked only when there is one.
  const folder = [remote, `${remote}.git`].find((f) => existsSync(join(repo, f)));
  if (folder && !git(repo, "remote").out.split(/\r?\n/).includes(remote)) fail(`remote must be the name of a git remote, got ${JSON.stringify(remote)}: git has none of that name here and would take ${folder} in the repository for it`, 2);
  const prefix = raw.ticketPrefix ?? "T-"; // of ids, which name files, folders and branches
  if (typeof prefix !== "string" || !isGitName(`${prefix}1`) || /[/"<>|]/.test(prefix)) fail(`ticketPrefix must be the start of a name (T-), got ${JSON.stringify(prefix)}`, 2);
  // "home" counts only in the project's own config: a config found in the home cannot move it. Long form, like the repo:
  // worktree paths, `board path` and the process matching of `procs` all start from it.
  const named = env.VIXTAB_HOME ? null : (configFile === norm(join(repo, "vixtab.config.json")) && raw.home) || null;
  if (named !== null && typeof named !== "string") fail(`home must be a folder, got '${JSON.stringify(named)}'`, 2);
  const homeAt = resolve(repo, named ?? defaultHome(repo));
  checkHome(repo, homeAt, env.VIXTAB_HOME ? "person" : named === null ? "default" : "config", named);
  const home = norm(longPath(homeAt));
  // The folder of a board on main: read and written below a worktree.
  const board = raw.board ?? "tickets";
  if (typeof board !== "string" || !/^[^-]/.test(board) || resolve(repo, board) === resolve(repo) || !isInside(resolve(repo, board), repo)) fail(`board must be a folder inside the repository, got '${JSON.stringify(board)}'`, 2);
  const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);
  // Unset (or not a positive number) = null: the caller falls back to something outside the config.
  const optNum = (v: string | undefined, d: unknown) => {
    const x = num(v, typeof d === "number" ? d : NaN);
    return x > 0 ? x : null;
  };
  const fixedFree = optNum(env.VIXTAB_MIN_FREE_RAM_MB, s.minFreeRamMB);
  /** A share of the machine: 0.85 or 85 (more than 1 is a percentage). */
  const share = (v: string | undefined, d: number) => {
    const x = num(v, d);
    return x > 1 ? x / 100 : x;
  };
  const maxRam = share(env.VIXTAB_MAX_RAM, s.maxRam ?? 0.92);
  const sessionPrefix = env.VIXTAB_SESSION_PREFIX || raw.sessionPrefix || folderPrefix(basename(repo));
  if (!/^[A-Za-z0-9]{1,8}$/.test(sessionPrefix)) fail(`sessionPrefix must be 1 to 8 letters or digits, got '${sessionPrefix}'`, 2);
  const cap = String(env.VIXTAB_HEAVY_CAP || h.cap || "auto");
  if (!(CAP_MODES as readonly string[]).includes(cap)) fail(`heavy.cap must be one of ${CAP_MODES.join(", ")}, got '${cap}'`, 2);
  const headlessMem = env.VIXTAB_HEADLESS_MEM || hl.mem;
  const headlessMerge = String(env.VIXTAB_HEADLESS_MERGE || hl.merge || "session");
  if (headlessMerge !== "session" && headlessMerge !== "runner") fail(`headless.merge must be session or runner, got '${headlessMerge}'`, 2);
  const timeoutRaw = env.VIXTAB_MERGE_TEST_TIMEOUT || (mg.testTimeout ?? "30m");
  const testTimeoutSec = parseDurationSec(timeoutRaw);
  if (testTimeoutSec === null) fail(`merge.testTimeout must be a duration such as 45m, 2h, 900s or a number of seconds (0 = none), got '${timeoutRaw}'`, 2);
  const mergeHeavyRaw = env.VIXTAB_MERGE_HEAVY ?? "";
  const mergeHeavy = /^(0|false|no|off)$/i.test(mergeHeavyRaw) ? false : /^(1|true|yes|on)$/i.test(mergeHeavyRaw) ? true : mg.heavy !== false;
  const mergeMemRaw = env.VIXTAB_MERGE_MEM || mg.mem;
  const mergeMemMB = mergeMemRaw ? parseSizeMB(String(mergeMemRaw), 0) : null;
  if (mergeMemRaw && !mergeMemMB) fail(`merge.mem must be a size such as 8G or 4096M, got '${mergeMemRaw}'`, 2);
  // The CPUs of a heavy run: only from the config file. Not from an environment variable: VIXTAB_HEAVY_CPUS is what a run
  // tells its command, and a vixtab started inside it would read its parent's grant as a declaration.
  const cpuCount = (v: unknown, key: string): number | null => {
    if (v === undefined || v === null) return null;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) fail(`${key} must be a whole number of CPUs above 0, got '${v}'`, 2);
    return v;
  };
  const heavyCpus = cpuCount(h.cpus, "heavy.cpus"), heavyMinCpus = cpuCount(h.minCpus, "heavy.minCpus");
  if (heavyMinCpus !== null && heavyCpus === null) fail("heavy.minCpus needs heavy.cpus (the CPUs a heavy run wants)", 2);
  const select = selectConfig(mg.select);
  const gateWorktree = mg.gateWorktree ?? null;
  if (gateWorktree !== null && typeof gateWorktree !== "boolean") fail(`merge.gateWorktree must be true or false, got '${JSON.stringify(mg.gateWorktree)}'`, 2);
  const gateKeep = mg.gateKeep ?? ["target", "node_modules"];
  if (!Array.isArray(gateKeep) || !gateKeep.every((g) => typeof g === "string" && g.trim() && !/^([a-z]:|[\\/])/i.test(g.trim()) && !g.split(/[\\/]/).includes("..")))
    fail(`merge.gateKeep must be a list of globs of ignored folders inside the repository (["target", "node_modules"]), got '${JSON.stringify(mg.gateKeep)}'`, 2);
  const tests = parseTests(raw.tests), final = finalConfig(mg.final, tests);
  const retry = retryConfig(mg.retry);
  const gone = ["pre", "shortFirst", "aging", "watchConflicts", "lockedSlot", "lockedPriority", "train", "preJustInTime"].filter((k) => mg[k] !== undefined).map((k) => `merge.${k}`);
  const ignored = [
    ...(mg.select?.fullAfterHours === undefined ? [] : ["merge.select.fullAfterHours has no effect any more: the whole suite runs on main in the background after merges (vixtab verify) — remove it"]),
    ...(gone.length ? [`${gone.join(", ")} ${gone.length > 1 ? "have" : "has"} no effect any more: one worker tests everything that was handed over as one batch, without the merge lock — remove ${gone.length > 1 ? "them" : "it"}`] : []),
  ];
  const verify = raw.verify ?? true;
  if (typeof verify !== "boolean") fail(`verify must be true or false (the verification of main in the background), got '${JSON.stringify(raw.verify)}'`, 2);
  const pg = raw.progress ?? {};
  if (typeof pg !== "object" || Array.isArray(pg)) fail(`progress must be an object ({ "intervalSec": 30 }), got '${JSON.stringify(pg)}'`, 2);
  const progressSec = pg.intervalSec ?? 30;
  if (typeof progressSec !== "number" || !Number.isFinite(progressSec) || progressSec < 0) fail(`progress.intervalSec must be a number of seconds, 0 or more (0 = no periodic lines), got '${JSON.stringify(pg.intervalSec)}'`, 2);
  return {
    repo,
    configFile,
    configText,
    board: norm(board),
    prefix,
    digits: raw.ticketDigits ?? 3,
    remote,
    branch,
    home,
    locks: norm(env.VIXTAB_LOCKS ?? join(home, "locks")),
    ports: { base: raw.ports?.base ?? 4000 },
    env: raw.env ?? {},
    setup: raw.setup ?? "",
    test: raw.test ?? "",
    tests,
    hotFiles: raw.hotFiles ?? [],
    sessionPrefix,
    sessions: {
      // 0 = no fixed cap: the resource gate decides how many sessions run.
      max: num(env.VIXTAB_MAX_SESSIONS, s.max ?? 0),
      minFreeRamMB: fixedFree ?? Math.round(totalMB * (1 - maxRam)),
      maxRam: fixedFree ? null : maxRam,
      maxSwapMB: num(env.VIXTAB_MAX_SWAP_MB, s.maxSwapMB ?? clamp(Math.round(totalMB / 4), 4096, 16384)),
      maxCommit: share(env.VIXTAB_MAX_COMMIT, s.maxCommit ?? 0.85),
      maxCpu: share(env.VIXTAB_MAX_CPU, s.maxCpu ?? 0.85),
      // RAM a just-opened session will soon use (it has not grown yet when the next gate check runs).
      reserveMB: num(env.VIXTAB_SESSION_RESERVE_MB, s.reserveMB ?? 1024),
    },
    tabs: {
      mode: (["auto", "windows", "columns"].includes(env.VIXTAB_TAB_MODE ?? "") ? env.VIXTAB_TAB_MODE : t.mode ?? "auto") as Config["tabs"]["mode"],
      inWindowMax: optNum(env.VIXTAB_TABS_IN_WINDOW, t.inWindowMax),
      columnsMax: num(env.VIXTAB_COLUMNS_MAX, t.columnsMax ?? 3),
      perWindowMax: optNum(env.VIXTAB_TABS_PER_WINDOW, t.perWindowMax),
    },
    heavy: {
      slots: num(env.VIXTAB_HEAVY_SLOTS, h.slots ?? Math.max(2, Math.floor(machineCpus() / 4))),
      memMB: parseSizeMB(env.VIXTAB_HEAVY_MEM ?? h.mem, 6144),
      headroomMB: num(env.VIXTAB_HEAVY_HEADROOM_MB, h.headroomMB ?? 4096),
      maxCpu: share(env.VIXTAB_MAX_CPU, h.maxCpu ?? 0.85),
      maxCommit: share(env.VIXTAB_MAX_COMMIT, h.maxCommit ?? 0.85),
      cap: cap as CapMode,
      cpus: heavyCpus,
      minCpus: heavyMinCpus,
      set: { commit: !!env.VIXTAB_MAX_COMMIT || h.maxCommit !== undefined, ram: !!env.VIXTAB_HEAVY_HEADROOM_MB || h.headroomMB !== undefined },
    },
    headless: { memMB: headlessMem ? parseSizeMB(String(headlessMem), 0) || null : null, max: num(env.VIXTAB_HEADLESS_MAX, hl.max ?? 2), merge: headlessMerge },
    merge: {
      testTimeoutSec,
      heavy: mergeHeavy,
      memMB: mergeMemMB,
      select,
      gateWorktree,
      gateKeep: (gateKeep as string[]).map((g) => g.trim()),
      final,
      retry,
    },
    progress: { intervalSec: num(env.VIXTAB_PROGRESS_SEC, progressSec) },
    verify,
    ignored,
  };
}

/**
 * `tests` of vixtab.config.json, validated (a wrong key or type stops with exit 2 and the key's name):
 *   "tests": { "steps": [ { "name": "types", "run": "bun run typecheck", "inputs": ["src/**", "tsconfig.json"] },
 *                         { "name": "unit", "run": "bun test {files}", "files": "test/**\/*.test.ts", "deps": { "test/**": ["src/**"] } } ] }
 * `files` and `inputs` take one glob or an array of globs; `deps` maps a unit glob to globs. `group`: consecutive steps
 * with the same group run at the same time (a group's steps must be consecutive). `after`: one step or an array of steps,
 * each above this one and outside its group; [] = it needs none of them. `split`: on a step with files and no group, 2..32 parts that run its units at
 * the same time, or "auto" / { "max": N, "cpusPerPart": C } (the number of parts chosen per run). `stopOnRed`: on a step with
 * split (default false, true in a merge's tests under the merge lock) or group (default true), whether its red test stops the parts or
 * steps that run beside it. `order`: "config" (default) or "fail-fast". `observe`: true (experimental: observed dependencies),
 * false or "auto" (default); only true turns it on.
 */
export function parseTests(raw: unknown): Config["tests"] {
  if (raw === undefined || raw === null) return null;
  const bad = (key: string, want: string, got: unknown): never => fail(`${key} must be ${want}, got ${JSON.stringify(got)}`, 2);
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const globList = (key: string, v: unknown, allowEmpty: boolean): string[] => {
    if (typeof v === "string" && v.trim()) return [v.trim()];
    if (Array.isArray(v) && (allowEmpty || v.length) && v.every((g) => typeof g === "string" && g.trim())) return v.map((g: string) => g.trim());
    return bad(key, allowEmpty ? "a glob or an array of globs" : "a glob or a non-empty array of globs", v);
  };
  if (!isObj(raw)) return bad("tests", 'an object with "steps"', raw);
  for (const k of Object.keys(raw)) if (k !== "steps" && k !== "order" && k !== "testFiles") fail(`tests.${k}: unknown key (tests has "steps", "order" and "testFiles")`, 2);
  const testFiles = raw.testFiles === undefined ? undefined : globList("tests.testFiles", raw.testFiles, true);
  const order = raw.order === undefined ? "config" : raw.order;
  if (!TEST_ORDERS.includes(order as TestOrder)) bad("tests.order", TEST_ORDERS.map((o) => `"${o}"`).join(" or "), raw.order);
  if (!Array.isArray(raw.steps) || !raw.steps.length) bad("tests.steps", "a non-empty array of steps", raw.steps);
  const seen = new Set<string>(), groupOf = new Map<string, string | undefined>(), closed = new Set<string>();
  let prevGroup: string | undefined;
  const steps = (raw.steps as unknown[]).map((s, i): TestStep => {
    const k = `tests.steps[${i}]`;
    if (!isObj(s)) return bad(k, "an object with name and run", s);
    for (const key of Object.keys(s)) if (!["name", "run", "files", "inputs", "deps", "group", "after", "split", "stopOnRed", "observe"].includes(key)) fail(`${k}.${key}: unknown key (a step has name, run, files, inputs, deps, group, after, split, stopOnRed, observe)`, 2);
    const name = s.name;
    if (typeof name !== "string" || !STEP_NAME.test(name)) return bad(`${k}.name`, "a name of letters, digits and . _ : @ / + - (no spaces, at most 64)", name);
    if (seen.has(name)) fail(`${k}.name: another step is also named '${name}'`, 2);
    if (typeof s.run !== "string" || !s.run.trim()) return bad(`${k}.run`, "a command line", s.run);
    const files = s.files === undefined ? null : globList(`${k}.files`, s.files, false);
    if (files && !s.run.includes("{files}")) fail(`${k}.run must contain {files}: the step has "files", and VixTab passes the units to run there`, 2);
    if (!files && s.run.includes("{files}")) fail(`${k}.run uses {files} but the step has no "files" glob`, 2);
    const inputs = s.inputs === undefined ? null : globList(`${k}.inputs`, s.inputs, true);
    const deps: TestStep["deps"] = [];
    if (s.deps !== undefined) {
      if (!isObj(s.deps)) return bad(`${k}.deps`, 'an object such as { "test/**": ["src/**"] }', s.deps);
      if (!files) fail(`${k}.deps needs "files": only the units of a step with files have dependencies`, 2);
      for (const [units, globs] of Object.entries(s.deps)) deps.push({ units, globs: globList(`${k}.deps["${units}"]`, globs, false) });
    }
    const group = s.group === undefined ? undefined : s.group;
    if (group !== undefined && (typeof group !== "string" || !STEP_NAME.test(group))) return bad(`${k}.group`, "a name of letters, digits and . _ : @ / + - (no spaces, at most 64)", group);
    if (prevGroup !== undefined && prevGroup !== group) closed.add(prevGroup);
    if (group !== undefined && closed.has(group)) fail(`${k}.group: the steps of group '${group}' must be consecutive (they run at the same time)`, 2);
    prevGroup = group;
    let split: number | SplitAuto | undefined;
    if (s.split !== undefined) {
      if (!files) fail(`${k}.split needs "files": it deals the step's files into parts that run at the same time`, 2);
      split = splitOf(`${k}.split`, s.split, bad);
      if (group !== undefined) fail(`${k}.split: a step with split cannot be in a group (its parts already run at the same time, as a group of their own)`, 2);
    }
    const observe = s.observe;
    if (observe !== undefined && observe !== true && observe !== false && observe !== "auto") bad(`${k}.observe`, 'true, false or "auto"', observe);
    let after: string[] | undefined;
    if (s.after !== undefined) {
      const list = typeof s.after === "string" ? [s.after] : s.after;
      if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) return bad(`${k}.after`, "a step name or an array of step names", s.after);
      after = [...new Set(list as string[])];
      for (const a of after) {
        if (!seen.has(a)) fail(`${k}.after: '${a}' is not a step above this one (after names earlier steps)`, 2);
        if (group !== undefined && groupOf.get(a) === group) fail(`${k}.after: '${a}' is in the same group '${group}' (the steps of a group run at the same time)`, 2);
      }
    }
    seen.add(name);
    if (s.stopOnRed !== undefined) {
      if (typeof s.stopOnRed !== "boolean") bad(`${k}.stopOnRed`, "true or false", s.stopOnRed);
      if (split === undefined && group === undefined) fail(`${k}.stopOnRed needs "split" or "group": it says whether a red test stops what runs beside it`, 2);
    }
    groupOf.set(name, group);
    return { name, run: s.run, files, inputs, deps, ...(group !== undefined ? { group } : {}), ...(after ? { after } : {}), ...(split !== undefined ? { split } : {}), ...(s.stopOnRed !== undefined ? { stopOnRed: s.stopOnRed as boolean } : {}), ...(observe !== undefined ? { observe: observe as boolean | "auto" } : {}) };
  });
  return { steps, order: order as TestOrder, ...(testFiles ? { testFiles } : {}) };
}

/** A step's `split` as written: 2..32, "auto", or { "max": 2..32, "cpusPerPart": 1..1024 } (both optional). */
function splitOf(key: string, v: unknown, bad: (key: string, want: string, got: unknown) => never): number | SplitAuto {
  const want = 'a whole number of parts from 2 to 32, "auto" or { "max": N, "cpusPerPart": C }';
  const whole = (x: unknown, lo: number, hi: number) => typeof x === "number" && Number.isInteger(x) && x >= lo && x <= hi;
  if (whole(v, 2, 32)) return v as number;
  if (v === "auto") return { max: null, cpusPerPart: null };
  if (!v || typeof v !== "object" || Array.isArray(v)) return bad(key, want, v);
  const o = v as Record<string, unknown>;
  for (const x of Object.keys(o)) if (x !== "max" && x !== "cpusPerPart") fail(`${key}.${x}: unknown key (split "auto" as an object has "max" and "cpusPerPart")`, 2);
  if (o.max !== undefined && !whole(o.max, 2, 32)) bad(`${key}.max`, "a whole number of parts from 2 to 32", o.max);
  if (o.cpusPerPart !== undefined && !whole(o.cpusPerPart, 1, 1024)) bad(`${key}.cpusPerPart`, "a whole number of CPUs from 1 to 1024", o.cpusPerPart);
  return { max: (o.max as number | undefined) ?? null, cpusPerPart: (o.cpusPerPart as number | undefined) ?? null };
}

/**
 * Default session prefix: the initials of the words of the project folder's name (Vixtab-extension → VE, my-web-app → MWA), or
 * the first 3 letters of a one-word name (recipes → REC). Accents are dropped.
 */
export function folderPrefix(folder: string): string {
  const words = folder.normalize("NFD").replace(/\p{M}/gu, "").replace(/\u0111/gi, "d").split(/[^A-Za-z0-9]+/).filter(Boolean);
  const p = words.length > 1 ? words.map((w) => w[0]).join("").slice(0, 4) : (words[0] ?? "").slice(0, 3);
  return p.toUpperCase() || "VT";
}
/** The tab label of a session: the project's prefix, "-", the name. A name that already starts with the prefix is kept. */
export function sessionLabel(c: Config, name: string): string {
  const p = `${c.sessionPrefix}-`;
  return name.startsWith(p) && !isId(c, name) ? name : p + name;
}
/** The name inside a tab label of this project (T-001 for VE-T-001); other labels as they are. */
export const labelName = (c: Config, label: string) => (label.startsWith(`${c.sessionPrefix}-`) && label.length > c.sessionPrefix.length + 1 ? label.slice(c.sessionPrefix.length + 1) : label);

/**
 * Ticket ids: the board's own, numbered by `ticket new` (prefix + at least `digits` digits: T-001), or an id kept from an outside
 * system (`ticket new --id`): a capital letter, capitals or digits, "-", a number (JOB-12).
 */
export const ownIdPattern = (c: Config) => `${c.prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\d{${c.digits},}`;
export const OUTSIDE_ID = "[A-Z][A-Z0-9]*-[0-9]+";
export const idPattern = (c: Config) => `(?:${ownIdPattern(c)}|${OUTSIDE_ID})`;
export const isId = (c: Config, s: string | undefined) => !!s && new RegExp(`^${idPattern(c)}$`).test(s);
/** An id of the board's own numbering (T-001), not one kept from an outside system. */
export const isOwnId = (c: Config, s: string | undefined) => !!s && new RegExp(`^${ownIdPattern(c)}$`).test(s);
export function requireId(c: Config, s: string | undefined): string {
  if (!isId(c, s)) fail(`ticket id must look like ${c.prefix}${"0".repeat(c.digits - 1)}1 (or an outside id such as JOB-12), got '${s ?? ""}'`, 2);
  return s!;
}
/** The number of an own id (T-012 → 12); NaN for an outside id. */
export const idNumber = (c: Config, id: string) => (isOwnId(c, id) ? Number(id.slice(c.prefix.length)) : NaN);
/**
 * A ticket's number for its port (ports.base + n) and {n} in the config's env: an own id's number, or for an outside id a stable
 * number from 1000 to 9999 taken from its name, clear of a board's own numbers.
 */
export function ticketNumber(c: Config, id: string): number {
  if (isOwnId(c, id)) return idNumber(c, id);
  let h = 0x811c9dc5;
  for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return 1000 + (h % 9000);
}
/** Board order: own ids by number, then outside ids by name and number (JOB-2 before JOB-10). */
export function compareIds(c: Config, x: string, y: string): number {
  const ox = isOwnId(c, x), oy = isOwnId(c, y);
  if (ox && oy) return idNumber(c, x) - idNumber(c, y);
  if (ox !== oy) return ox ? -1 : 1;
  return x.localeCompare(y, "en", { numeric: true });
}
export const formatId = (c: Config, n: number) => `${c.prefix}${String(n).padStart(c.digits, "0")}`;
export const worktreeOf = (c: Config, id: string) => `${c.home}/wt-${id}`;
/** Where a claim lives: <locks>/tickets/<id>/claim.json (session, time, host, branch). */
export const claimDir = (c: Config, id: string) => join(c.locks, "tickets", id);
/** The branch a ticket's worktree gets when claim is not given --branch. */
export const defaultBranch = (id: string) => `vixtab/${id}`;
/** A ticket's branch: the one its claim recorded (claim --branch job/abc-12), else vixtab/<id>. */
export function branchOf(c: Config, id: string): string {
  try {
    const b = JSON.parse(readFileSync(join(claimDir(c, id), "claim.json"), "utf8")).branch;
    if (typeof b === "string" && b) return b;
  } catch {}
  return defaultBranch(id);
}
export const mainRef = (c: Config) => `${c.remote}/${c.branch}`;
