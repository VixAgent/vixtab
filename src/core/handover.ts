// What was handed over to the project's merge worker (src/core/batch.ts), for everybody who only reads it or adds to it: ticket
// merge, hand-over and finish, wait, status, the board commands. Light on purpose: it imports nothing of the merge or the tests.
//  - <home>/handover/<id>.json: one ticket handed over (HandOver): the commit, pinned by refs/vixtab/handover/<id>, and how its
//    tests run. It stays until the worker has decided about it, so a worker that was killed loses nothing.
//  - <home>/handover/<id>.result.json: what the worker decided (Outcome). A merged ticket's goes once its `ticket merge` has
//    read it; a returned one's stays until somebody takes the ticket up again (handed over anew, claimed, released, done).
//  - <home>/handover/<id>.tested: the commit that the worker has put in the ticket's own worktree (testedAt).
//  - <home>/handover/red-runs: the red runs that are not explained yet, with the tickets that were in them (redrun.ts), whoever takes a ticket up meanwhile.
//  - <home>/handover/push.json: written right before a push, removed when everything after it is done (PushNote): a worker
//    that finds one asks main whether that push arrived.
// Every write holds STATE_LOCK. The worker reads the records again under it when it writes the push note: whoever withdrew or
// changed a hand-over before that is not pushed, whoever comes later is told that it is being pushed.
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import { startLog } from "./bglog.ts";
import { inTheWay } from "./checkout.ts";
import { type Config, claimDir, mainRef } from "./config.ts";
import { configNow, requireConfig, waitsForConfig } from "./confignow.ts";
import { fmtDuration } from "./format.ts";
import { type Owner, gone } from "./locks.ts";
import { locksOf } from "./maingit.ts";
import { lackLine, lackNow } from "./room.ts";
import { type KnownRun, type RedUnit, type SameRun, idOf, runKey, unitsOfRun } from "./redrun.ts";
import { OBJECT_ID, git, gitBytes, gitOk, headBranch, refAt, refOk, refsBelow } from "./run.ts";
import { selfArgv } from "./self.ts";
import { nowIso, tidy, writeAtomic } from "./util.ts";
import { RUN_ENV } from "./verifystate.ts";

/** Held by the project's merge worker while it lives. */
export const WORKER_LOCK = "merge-worker";
const STATE_LOCK = "handover-state";

/**
 * How the tests of a hand-over run, as the command that handed it over was told (its options, its environment, the config): the command
 * after `--` (null: the project's own), the time limit, whether they wait for a heavy slot, --full. inside: the variables of the heavy slot
 * whoever waits runs in, which its tests run in too (then they wait for none).
 */
export type HowTested = { command: string[] | null; timeoutSec: number; heavy: boolean; full: boolean; inside: Record<string, string> | null };
type Process = Pick<Owner, "pid" | "host" | "started">;
export type HandOver = {
  v: 1;
  id: string;
  branch: string;
  worktree: string;
  /** The commit handed over: what is tested and pushed, whatever the branch does afterwards. */
  head: string;
  /** Its place: when the ticket was first handed over (epoch ms). */
  since: number;
  at: string;
  how: HowTested;
  /** The ticket merge or finish that waits for the outcome: without it nothing is pushed. null: ticket hand-over, nobody waits. */
  waiter: Process | null;
  /** What it came back with the last time (sameReturn), null: it did not. */
  before?: string | null;
};

export type ReturnReason = "conflict" | "tests-failed" | "timeout" | "out-of-memory" | "no-room" | "error";
export type Outcome = { v: 1; id: string; head: string; at: string } & (
  /**
   * start..end: its commits as they are on main; said: what its tests said of themselves, last the timings; note: what is left to do in its worktree; log: the output of a
   * test command (not of `tests` steps), for the merge that waits.
   */
  | { result: "merged"; start: string; end: string; batch: string[]; said: string[]; note?: string; log?: string | null }
  | {
      result: "returned"; reason: ReturnReason; code: number; message: string;
      /** conflict: the files; tests-failed: the red test files. */
      files?: string[];
      /** What it conflicts with, or was red on top of. */
      with?: { commit: string; ticket: string | null }[];
      log?: string | null;
      timings?: string;
    }
);
export type Returned = Extract<Outcome, { result: "returned" }>;
/** Two returns with the same text are for the same reason. */
export const returnKey = (o: Pick<Returned, "reason" | "files">) => [o.reason, ...(o.files ?? [])].join(" ");

/** One push of the worker: main before and after it, and the tickets in it with their commits as pushed. */
export type PushNote = { v: 1; at: string; from: string; to: string; tickets: { id: string; head: string; start: string; end: string }[] };

type Home = Pick<Config, "home">;
export const handoverDir = (c: Home) => join(c.home, "handover");
const fileOf = (c: Home, id: string) => join(handoverDir(c), `${id}.json`);
/** What the last run about ticket `id` printed. */
export const outputOf = (c: Home, id: string) => join(handoverDir(c), `${id}.log`);
const outcomeOf = (c: Home, id: string) => join(handoverDir(c), `${id}.result.json`);
const runsFile = (c: Home) => join(handoverDir(c), "red-runs");
const pushFile = (c: Home) => join(handoverDir(c), "push.json");
export const pinOf = (id: string) => `refs/vixtab/handover/${id}`;

function readJson<T extends { v: number }>(file: string): T | null {
  try {
    const x = JSON.parse(readFileSync(file, "utf8"));
    return x && x.v === 1 ? (x as T) : null;
  } catch {
    return null;
  }
}
const writeJson = (c: Home, file: string, x: unknown) => {
  mkdirSync(handoverDir(c), { recursive: true });
  writeAtomic(file, JSON.stringify(x, null, 1));
};
async function locked<T>(c: Config, fn: () => T): Promise<T> {
  const release = await locksOf(c).take(STATE_LOCK, Infinity, "writing what was handed over");
  try {
    return fn();
  } finally {
    release();
  }
}
const names = (c: Home) => (existsSync(handoverDir(c)) ? readdirSync(handoverDir(c)) : []);

/** The hand-over of ticket `id` that the worker has not decided about yet. */
export const readHandOver = (c: Home, id: string) => readJson<HandOver>(fileOf(c, id));
export const readPush = (c: Home) => readJson<PushNote>(pushFile(c));
/** Ticket `id` as it is handed over is in a push whose end is not settled. Not one the worker has decided about: the note goes when it is done with all of them. */
const onItsWay = (c: Home, id: string) => !!readPush(c)?.tickets.some((t) => t.id === id && t.head === readHandOver(c, id)?.head);
export const readOutcome = (c: Home, id: string) => readJson<Outcome>(outcomeOf(c, id));
export const readRuns = (c: Home): KnownRun[] => readJson<{ v: 1; runs: KnownRun[] }>(runsFile(c))?.runs ?? [];
const writeRuns = (c: Home, runs: KnownRun[]) => void (runs.length ? writeJson(c, runsFile(c), { v: 1, runs }) : tidy(runsFile(c)));
/** That run (absent: every run) without these tickets in `of`; one without any ticket is gone. */
const without = (runs: KnownRun[], tickets: string[], key?: string, of: ("tickets" | "blamed" | "hid")[] = ["tickets", "blamed", "hid"]) =>
  runs.map((r) => (!key || runKey(r.run) === key ? { ...r, ...Object.fromEntries(of.map((k) => [k, r[k]?.filter((t) => !tickets.includes(t))])) } : r)).filter((r) => r.tickets.length || r.hid?.length);
/** `run` was red with these tickets, in `reds`; blamed: they come back because of it. Not one of a single file: what is red by itself is never recorded green. */
export const keepRun = (c: Config, run: SameRun, tickets: string[], reds: RedUnit[], blamed = false): Promise<void> => put(c, run, { tickets, blamed: blamed ? tickets : [] }, reds);
/** These files, red by themselves, hid what those tickets may leave for them in `run`. */
export const hidIn = (c: Config, run: SameRun, tickets: string[], reds: RedUnit[]): Promise<void> => put(c, run, { hid: tickets }, unitsOfRun(run).filter((u) => u.unit).length > 1 ? reds.filter((u) => u.unit) : []);
const put = (c: Config, run: SameRun, now: Partial<Record<"tickets" | "blamed" | "hid", string[]>>, reds: RedUnit[]): Promise<void> =>
  locked(c, () => {
    if (!reds.length || unitsOfRun(run).length < 2) return;
    const all = readRuns(c), was = all.find((r) => runKey(r.run) === runKey(run)), of = [...(was?.reds ?? []), ...reds.map(({ step, unit, tests }) => ({ step, unit, tests }))];
    const [tickets, blamed, hid] = (["tickets", "blamed", "hid"] as const).map((k) => [...new Set([...(was?.[k] ?? []), ...(now[k] ?? [])])]);
    writeRuns(c, [...all.filter((r) => r !== was), { run, tickets, ...(blamed.length ? { blamed } : {}), ...(hid.length ? { hid } : {}), reds: of.filter((u, i) => of.findIndex((x) => idOf(x) === idOf(u) && String(x.tests) === String(u.tests)) === i) }]);
  });
/** What was red in it with these tickets is explained. */
export const dropRun = (c: Config, run: SameRun, tickets: string[]): Promise<void> => locked(c, () => writeRuns(c, without(readRuns(c), tickets, runKey(run), ["tickets", "blamed"])));
/** Main is red like that too: nothing was hidden for these tickets. */
export const notHidIn = (c: Config, run: SameRun, tickets: string[]): Promise<void> => locked(c, () => writeRuns(c, without(readRuns(c), tickets, runKey(run), ["hid"])));
/** The runs (runKey) that a ticket still has to have explained: one that somebody holds. */
export const waitedFor = (c: Config): Set<string> => new Set(readRuns(c).filter((r) => r.tickets.some((id) => existsSync(claimDir(c, id)))).map((r) => runKey(r.run)));
/** The ticket came back from the worker and nobody has taken it up since. */
export function returnedOf(c: Home, id: string): Returned | null {
  const o = readOutcome(c, id);
  return o?.result === "returned" ? o : null;
}
export const allReturned = (c: Home): Returned[] =>
  names(c).filter((f) => f.endsWith(".result.json")).flatMap((f) => returnedOf(c, f.slice(0, -".result.json".length)) ?? []).sort((a, b) => (a.at < b.at ? -1 : 1));

// ── Commits made in a ticket's worktree while it is tested there ─────────────────────────────────────────────────────────
// Without batches a ticket is tested in its own worktree, its HEAD on no branch meanwhile. A commit its session makes then would be lost
// with the next checkout: it gets a ref, until an outcome of the ticket says where it is.
const testedFile = (c: Home, id: string) => join(handoverDir(c), `${id}.tested`), madeRefs = (id: string) => `refs/vixtab/made/${id}/`;
/** Delete those of these refs that are there, all in 1 go; git does that for all or none: when 1 of them cannot be (its lock was left), each by itself. */
function dropRefs(c: Config, refs: string[]): void {
  const there = refs.filter((r) => refAt(c.repo, r));
  if (!there.length || gitBytes(c.repo, ["update-ref", "--stdin"], Buffer.from(there.map((r) => `delete ${r}\n`).join(""))).exitCode === 0) return;
  for (const r of there) git(c.repo, "update-ref", "-d", r);
}
/** The ref in which an older vixtab notes what testedAt writes. */
const testedRef = (id: string) => `refs/vixtab/tested/${id}`;
/** The commits noted as put there by the worker, the last one first. The ref goes when the file is written: one that is there was written later, by an older vixtab in the same project. */
function testedOf(c: Config, id: string): string[] {
  let file = "";
  try {
    file = readFileSync(testedFile(c, id), "utf8");
  } catch {}
  return [refAt(c.repo, testedRef(id)), file].filter((sha) => OBJECT_ID.test(sha)); // zero bytes, after a power cut, say nothing
}
/** The worker has put commit `sha` in the ticket's own worktree. A file and no ref: that worktree's HEAD, and what git remembers of it, hold the commit for as long as anybody asks. */
export function testedAt(c: Config, id: string, sha: string): void {
  if (testedOf(c, id)[0] === sha) return;
  mkdirSync(handoverDir(c), { recursive: true });
  writeAtomic(testedFile(c, id), sha);
  dropRefs(c, [testedRef(id)]);
}
/**
 * Before HEAD moves in worktree W of ticket `id`, handed over at `head`: keep what was committed there since the worker put a commit in it.
 * Not what is safe elsewhere: commits of a branch or of main that its session looks at, and the ticket's own ones (by their changes), which
 * a worker that was killed has rebased.
 */
export function keepCommits(c: Config, { id, head, worktree: W }: Pick<HandOver, "id" | "head" | "worktree">): void {
  if (headBranch(W)) return;
  const at = refOk(W, "HEAD"), noted = testedOf(c, id);
  let was = noted[0] ?? head;
  if (at === was || noted.includes(at)) return;
  const { code } = git(W, "merge-base", "--is-ancestor", at, was);
  if (code === 0) return;
  if (code !== 1) was = head; // the noted commit is gone: the worktree was made again, and git has cleaned up
  const loose = new Set(gitOk(W, "rev-list", at, "--not", was, "--branches", "--remotes", "--tags").split("\n").filter(Boolean));
  if (!loose.size) return;
  const made = gitOk(W, "cherry", head, at, mainRef(c)).split("\n").find((l) => l.startsWith("+ ") && loose.has(l.slice(2).trim()));
  if (made) git(c.repo, "update-ref", `${madeRefs(id)}${gitOk(W, "rev-parse", `${made.slice(2).trim()}^`).slice(0, 12)}-${at.slice(0, 12)}`, at);
}
/** Worktree W of ticket `id` is at the commit the worker has put in it: one that was killed has left it there. */
export const leftThere = (c: Config, { id, worktree: W }: Pick<HandOver, "id" | "worktree">): boolean =>
  !headBranch(W) && testedOf(c, id).includes(refAt(W, "HEAD"));
const madeOf = (c: Config, id: string) => refsBelow(c.repo, madeRefs(id).slice(0, -1));
/** Where they are, for the ticket's outcome; "": there are none. */
export const madeText = (c: Config, id: string): string =>
  madeOf(c, id).map((r) => `\nCommitted in it while it was tested, and on no branch now: git cherry-pick ${r.slice(madeRefs(id).length).replace("-", "..")}`).join("");

/** Nobody waits for it any more (its ticket merge was stopped or killed): it is not merged. */
export const abandoned = (h: HandOver) => !!h.waiter && gone(h.waiter as Owner);
/** What waits for the worker, first handed over first. */
export const pending = (c: Home): HandOver[] =>
  names(c).filter((f) => f.endsWith(".json") && !f.endsWith(".result.json") && f !== "push.json")
    .flatMap((f) => readJson<HandOver>(join(handoverDir(c), f)) ?? [])
    .filter((h) => !abandoned(h))
    .sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1));

export const thisProcess = (): Process => ({ pid: process.pid, host: hostname(), started: platform.startKey(process.pid) });
/** The same commit, waited for by the same process: the record the worker built its batch from. */
export const sameHandOver = (a: HandOver, b: HandOver | null) => !!b && a.head === b.head && a.at === b.at && a.waiter?.pid === b.waiter?.pid;

/**
 * Hand ticket `id` over at commit `head`; handed over anew before the worker has decided, it keeps its place. false: the worker is
 * pushing the commit handed over before.
 */
export const handOver = (c: Config, x: Pick<HandOver, "id" | "branch" | "worktree" | "head" | "how" | "waiter">): Promise<HandOver | false> =>
  locked(c, () => {
    requireConfig(c); // its worker would have none
    if (onItsWay(c, x.id)) return false;
    const old = readHandOver(c, x.id), was = returnedOf(c, x.id);
    const h: HandOver = { v: 1, ...x, since: old?.since ?? Date.now(), at: new Date().toISOString(), before: was ? returnKey(was) : (old?.before ?? null) };
    gitOk(c.repo, "update-ref", pinOf(x.id), x.head);
    writeJson(c, fileOf(c, x.id), h);
    tidy(outcomeOf(c, x.id));
    tidy(outputOf(c, x.id));
    return h;
  });

/**
 * Take ticket `id` back from the worker, and forget a return that nobody took up: "withdrawn"; "none": nothing was handed over;
 * "pushing": too late, its commits are on their way to main.
 */
export const withdraw = (c: Config, id: string): Promise<"withdrawn" | "none" | "pushing"> =>
  locked(c, () => {
    if (onItsWay(c, id)) return "pushing";
    const had = existsSync(fileOf(c, id));
    drop(c, id);
    tidy(outcomeOf(c, id));
    return had ? "withdrawn" : "none";
  });
/** more: other refs that go with it. */
function drop(c: Config, id: string, more: string[] = []): void {
  tidy(fileOf(c, id));
  dropRefs(c, [pinOf(id), ...more]);
}

/**
 * The worker, right before it pushes `note`: written only while every ticket in it is still handed over as it was built
 * (`built`). Returns the ones that are not; the note is then not written and nothing may be pushed.
 */
export const announcePush = (c: Config, note: Omit<PushNote, "v" | "at">, built: HandOver[]): Promise<HandOver[]> =>
  locked(c, () => {
    const changed = built.filter((h) => abandoned(h) || !sameHandOver(h, readHandOver(c, h.id)));
    if (!changed.length) writeJson(c, pushFile(c), { v: 1, at: nowIso(), ...note } satisfies PushNote);
    return changed;
  });
/** The push of the note did not arrive, or everything after it is done. */
export const clearPush = (c: Config): Promise<void> => locked(c, () => void tidy(pushFile(c)));

/** Drop the records of merges nobody waits for any more. */
export const sweep = (c: Config): Promise<void> =>
  locked(c, () => {
    if (readPush(c)) return; // one of them may be on its way to main
    for (const f of names(c)) {
      const h = f.endsWith(".result.json") || f === "push.json" || !f.endsWith(".json") ? null : readJson<HandOver>(join(handoverDir(c), f));
      if (h && abandoned(h)) drop(c, h.id);
    }
  });

/** The worker's decision about the hand-over `h`; nothing when it was withdrawn or handed over anew meanwhile (false). */
export const decide = (c: Config, h: Pick<HandOver, "id" | "head">, o: Outcome): Promise<boolean> =>
  locked(c, () => {
    if (readHandOver(c, h.id)?.head !== h.head) return false;
    writeJson(c, outcomeOf(c, h.id), o);
    if (o.result === "merged") writeRuns(c, without(readRuns(c), [h.id]));
    drop(c, h.id, [testedRef(h.id), ...madeOf(c, h.id)]); // the outcome says where they are
    tidy(testedFile(c, h.id));
    return true;
  });
/** The outcome was read by whom it was for, or the ticket is done. */
export const forget = (c: Config, id: string): Promise<void> => locked(c, () => void tidy(outcomeOf(c, id)));
/** Ticket `id` is done: nothing of it is asked again. */
export const forgetAll = (c: Config, id: string): Promise<void> => locked(c, () => (tidy(outcomeOf(c, id)), writeRuns(c, without(readRuns(c), [id]))));

/** The output of the worker that holds WORKER_LOCK; of the one before it: merge.1.log (bglog.ts). */
export const workerLog = (c: Home) => join(c.home, "logs", "merge.log");
/** Start the project's merge worker, a process that outlives this one, with these variables too; returns its pid. A second one ends at once, no log touched. */
export function startWorker(c: Config, more: Record<string, string> = {}): number {
  const env: Record<string, string | undefined> = { ...process.env, ...more };
  // Nor what the command that starts it was told about its own tests: that is in its hand-over.
  for (const k of [...RUN_ENV, "VIXTAB_MERGE_HEAVY", "VIXTAB_MERGE_TEST_TIMEOUT"]) delete env[k];
  const out = startLog(workerLog(c), env);
  // From the main checkout, never a worktree: Windows cannot delete a folder that is a process's current folder.
  return platform.startBackground([...selfArgv(), "ticket", "merge", "--background"], { cwd: c.repo, env: out.env, stdout: out.file, stderr: out.file });
}
/** Whatever command notices that something waits and no worker lives starts one, when there is a config that it can work with. */
export function ensureWorker(c: Config): void {
  if (workWaits(c) && !workerLives(c) && !configNow(c).not) startWorker(c);
}

const workerOf = (c: Config) => locksOf(c).held(WORKER_LOCK).find((h) => h.name === WORKER_LOCK)?.owner;
export const workerLives = (c: Config) => !!workerOf(c);
export const workerPid = (c: Config) => workerOf(c)?.pid ?? null;
/** Something waits for a worker: a hand-over, or a push whose end nobody has seen. */
export const workWaits = (c: Home) => !!readPush(c) || pending(c).length > 0;
/** What the merges wait for (lackNow), while anything is handed over: a worker that was stopped has left that. */
export const lackHere = (c: Home) => (workWaits(c) ? lackNow(c) : null);

/** A returned ticket for people: "T-003 returned 5m ago (tests-failed): Tests failed …". */
export const returnedLine = (o: Returned, now = Date.now()) => `${o.id} returned ${fmtDuration(now - Date.parse(o.at))} ago (${o.reason}): ${o.message.split("\n")[0]}`;
/**
 * The merges of a project for people: the worker (what it does now: its progress record), what is handed over, what came back and waits for its
 * session, and what keeps tickets from being tested together. [] when there is nothing of that.
 */
export function handoverLines(c: Config, now = Date.now()): string[] {
  const w = workerOf(c), hs = pending(c), back = allReturned(c), push = readPush(c), out: string[] = [], waits = hs.length > 0 || !!push;
  const not = w || waits ? configNow(c).not : "";
  if (w) out.push(`merge worker: pid ${w.pid} for ${fmtDuration(now - Date.parse(w.at))}${not && `, with the config that it was started with: ${not}`}`);
  else if (waits && not) out.push(`merge worker: none runs, ${waitsForConfig(not)}`);
  else if (waits) out.push("merge worker: none runs (any vixtab ticket merge, ticket hand-over, ticket list, wait or status starts one)");
  if (hs.length) out.push(`handed over: ${hs.map((h) => `${h.id} (${fmtDuration(now - h.since)}${h.waiter ? ", its ticket merge waits" : ""})`).join(", ")}`);
  const lack = lackHere(c);
  if (lack) out.push(lackLine(lack));
  // Said also while nothing waits when somebody can do something about it.
  for (const v of inTheWay(c, hs.map((h) => h.how.command))) if (v.fix || hs.length > 1) out.push(`${v.of && `${v.of}: `}${v.state === "own" ? "merged one at a time, each tested in its own worktree: " : ""}${v.why}${v.fix && ` — ${v.fix}`}`);
  return [...out, ...back.map((o) => returnedLine(o, now))];
}
