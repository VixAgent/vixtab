// vixtab.config.json + defaults + VIXTAB_* environment overrides. The file is <repo>/vixtab.config.json when the project has one
// (committed on purpose by a team, or by older versions), else <home>/vixtab.config.json (what vixtab init writes: private).
import { existsSync, readFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CAP_MODES, type CapMode } from "../platform/memcap.ts";
import { git } from "./run.ts";
import { fail, longPath, norm, parseDurationSec, parseSizeMB } from "./util.ts";

export type Config = {
  /** Main checkout (worktrees share its .git). */
  repo: string;
  configFile: string | null;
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
  /** Extra lines for each ticket's .vixtab.env; values may use {port} {n} {ticket} {worktree}. */
  env: Record<string, string>;
  /** Printed after claim (e.g. "bun install"). */
  setup: string;
  /** Default test command for `ticket merge` when none is given after `--`. */
  test: string;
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
  /** cap: how runs are memory-capped on Linux ("auto" = systemd scope, else a delegated cgroup v2, else prlimit; see memcap.ts). */
  heavy: { slots: number; memMB: number; headroomMB: number; maxCpu: number; maxCommit: number; cap: CapMode };
  /**
   * Headless runs (`session open --headless`). memMB: memory cap of each run, with heavy.cap's mechanism; null = not capped.
   * max: at most this many alive at once (0 = no cap of their own). merge: who merges a headless ticket session's work —
   * "session" (it runs ticket merge and done itself, like a tab) or "runner" (it only commits and writes its Answer; the
   * program that started it runs ticket finish after it exits).
   */
  headless: { memMB: number | null; max: number; merge: "session" | "runner" };
  /**
   * ticket merge / finish. pre: run the test command first without the "merge-main" lock, then only re-test under it when main
   * or the branch moved meanwhile (false: one locked phase, as before). testTimeoutSec: the test command is stopped (its whole
   * process tree) after this long, the merge exits 124; 0 = no limit. heavy: each test run waits for a heavy slot of the
   * machine first (src/core/heavy.ts) and holds it while it runs. memMB: memory cap of each test run, with heavy.cap's
   * mechanism; null = not capped (low CPU priority only).
   * The line for "merge-main" (src/core/mergequeue.ts): shortFirst — shortest expected locked run first (false: arrival
   * order); aging — a merge that has waited longer than aging × the recent median locked run is no longer overtaken;
   * watchConflicts — while waiting, check the branch against main each time main moves (or every 60 s) and leave the line on
   * a conflict. The locked phase: lockedSlot — its tests take a reserved heavy slot outside the shared ones, at once (false:
   * a shared slot, waited for holding the lock); lockedPriority — "normal" (default) or "low" CPU priority for its tests.
   */
  merge: {
    pre: boolean;
    testTimeoutSec: number;
    heavy: boolean;
    memMB: number | null;
    shortFirst: boolean;
    aging: number;
    watchConflicts: boolean;
    lockedSlot: boolean;
    lockedPriority: "normal" | "low";
  };
};

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** The main checkout that contains `cwd` (also when `cwd` is inside a linked worktree). Long form, as git prints it. */
export function findRepo(cwd = process.cwd()): string {
  if (process.env.VIXTAB_REPO) return norm(longPath(resolve(process.env.VIXTAB_REPO)));
  const r = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (r.code !== 0) fail(`not inside a git repository: ${cwd}\n(run vixtab from your project, or set VIXTAB_REPO)`, 2);
  const common = norm(r.out.trim());
  if (basename(common) !== ".git") fail(`${common} is a bare repository; run vixtab from a normal checkout`, 2);
  return norm(dirname(common));
}

/** The home when the config does not set one: VIXTAB_HOME, else <parent>/<repo>.vixtab. Its vixtab.config.json is found here. */
export const defaultHome = (repo: string) => {
  const h = process.env.VIXTAB_HOME;
  return norm(h ? (isAbsolute(h) ? h : resolve(repo, h)) : join(dirname(repo), `${basename(repo)}.vixtab`));
};

export function loadConfig(cwd = process.cwd()): Config {
  const repo = findRepo(cwd);
  const inRepo = join(repo, "vixtab.config.json"), inHome = join(defaultHome(repo), "vixtab.config.json");
  const file = existsSync(inRepo) ? inRepo : existsSync(inHome) ? inHome : null;
  let raw: any = {};
  let configFile: string | null = null;
  const parse = (text: string, where: string) => {
    try {
      return JSON.parse(text);
    } catch (e) {
      fail(`${where}: invalid JSON (${(e as Error).message})`, 2);
    }
  };
  if (file) {
    raw = parse(readFileSync(file, "utf8"), file);
    configFile = norm(file);
  }
  const env = process.env;
  const totalMB = Math.round(totalmem() / 1048576);
  const s = raw.sessions ?? {}, h = raw.heavy ?? {}, t = raw.tabs ?? {}, hl = raw.headless ?? {}, mg = raw.merge ?? {};
  const remote = raw.remote ?? "origin";
  // "home" counts only in the project's own config: a config found in the home cannot move it. Long form, like the repo:
  // worktree paths, `board path` and the process matching of `procs` all start from it.
  const homeRaw = env.VIXTAB_HOME ?? (file === inRepo ? raw.home : undefined);
  const home = norm(longPath(homeRaw ? (isAbsolute(homeRaw) ? homeRaw : resolve(repo, homeRaw)) : defaultHome(repo)));
  const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);
  // Unset (or not a positive number) = null: the caller falls back to something outside the config.
  const optNum = (v: string | undefined, d: unknown) => {
    const x = num(v, typeof d === "number" ? d : NaN);
    return x > 0 ? x : null;
  };
  const fixedFree = optNum(env.VIXTAB_MIN_FREE_RAM_MB, s.minFreeRamMB);
  const ram = num(env.VIXTAB_MAX_RAM, s.maxRam ?? 0.92), maxRam = ram > 1 ? ram / 100 : ram; // 0.92 or 92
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
  const aging = mg.aging ?? 2;
  if (typeof aging !== "number" || !(aging > 0)) fail(`merge.aging must be a number above 0 (times the recent median locked run), got '${mg.aging}'`, 2);
  const lockedPriority = mg.lockedPriority ?? "normal";
  if (lockedPriority !== "normal" && lockedPriority !== "low") fail(`merge.lockedPriority must be normal or low, got '${lockedPriority}'`, 2);
  return {
    repo,
    configFile,
    board: norm(raw.board ?? "tickets"),
    prefix: raw.ticketPrefix ?? "T-",
    digits: raw.ticketDigits ?? 3,
    remote,
    branch: raw.branch ?? "main",
    home,
    locks: norm(env.VIXTAB_LOCKS ?? join(home, "locks")),
    ports: { base: raw.ports?.base ?? 4000 },
    env: raw.env ?? {},
    setup: raw.setup ?? "",
    test: raw.test ?? "",
    hotFiles: raw.hotFiles ?? [],
    sessionPrefix,
    sessions: {
      // 0 = no fixed cap: the resource gate decides how many sessions run.
      max: num(env.VIXTAB_MAX_SESSIONS, s.max ?? 0),
      minFreeRamMB: fixedFree ?? Math.round(totalMB * (1 - maxRam)),
      maxRam: fixedFree ? null : maxRam,
      maxSwapMB: num(env.VIXTAB_MAX_SWAP_MB, s.maxSwapMB ?? clamp(Math.round(totalMB / 4), 4096, 16384)),
      maxCommit: num(env.VIXTAB_MAX_COMMIT, s.maxCommit ?? 0.85),
      maxCpu: num(env.VIXTAB_MAX_CPU, s.maxCpu ?? 0.85),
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
      slots: num(env.VIXTAB_HEAVY_SLOTS, h.slots ?? Math.max(2, Math.floor(cpus().length / 4))),
      memMB: parseSizeMB(env.VIXTAB_HEAVY_MEM ?? h.mem, 6144),
      headroomMB: num(env.VIXTAB_HEAVY_HEADROOM_MB, h.headroomMB ?? 4096),
      maxCpu: num(env.VIXTAB_MAX_CPU, h.maxCpu ?? 0.85),
      maxCommit: num(env.VIXTAB_MAX_COMMIT, h.maxCommit ?? 0.85),
      cap: cap as CapMode,
    },
    headless: { memMB: headlessMem ? parseSizeMB(String(headlessMem), 0) || null : null, max: num(env.VIXTAB_HEADLESS_MAX, hl.max ?? 2), merge: headlessMerge },
    merge: {
      pre: mg.pre !== false,
      testTimeoutSec,
      heavy: mergeHeavy,
      memMB: mergeMemMB,
      shortFirst: mg.shortFirst !== false,
      aging,
      watchConflicts: mg.watchConflicts !== false,
      lockedSlot: mg.lockedSlot !== false,
      lockedPriority,
    },
  };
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
