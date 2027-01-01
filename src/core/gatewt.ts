// The gate worktree: one fixed worktree per project, <home>/wt-merge, where the merge worker (batch.ts) builds and tests its
// batches. Its path never changes and only the files that differ are rewritten, so build folders keyed on the worktree's path (a
// Rust target, incremental caches) stay warm: the previous run already built the current main there, the delta is only what the
// batch changes. One worker per project uses it, so one gate worktree is enough. Each use (prepareGateWorktree):
//  - creates it on first use (git worktree add --detach), or again when git no longer knows it as a worktree;
//  - after a run that did not end (its worker died): stops what it left running inside;
//  - `git checkout --detach --force <commit>` (the batch: same repository, the commit is there), then
//    `git clean -ffdx` except merge.gateKeep (globs of ignored build and cache folders kept between runs);
//  - runs the project's setup on first use, when the setup command or a file of the commit is another one than at its last green setup
//    there (it may read any of them), and when something that setup made is gone: cleaned, as merge.gateKeep does not name it. It starts from
//    what a green setup left whole, or from nothing, without merge.gateKeep: after one that failed or did not end, half a folder looks like
//    a whole one. Red on what an earlier one left, it runs once more from nothing before it counts as red: a `mkdir` or a `git clone` cannot do
//    its work twice (runSetup). The files that git holds are put back afterwards: the tests see the commit's.
// Its state (last setup, last use, a run under way, what its runs have shown: checkout.ts) lives in the worktree's own git folder: removing the worktree forgets it.
// `vixtab worktree prune` never removes it; `worktree list` and `doctor` show it.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Shown } from "./checkout.ts";
import type { Config } from "./config.ts";
import { processesInside, stopPids } from "./proc.ts";
import type { Progress } from "./progress.ts";
import { deleteTree, stayedWarning } from "./rmtree.ts";
import { unlockHalfMade } from "./gitleft.ts";
import { commandKey, git, gitDirs, gitOk, runBounded, shellCommand, treeOf } from "./run.ts";
import { forgetRan } from "./ran.ts";
import { NoRoomError, readTook, writesTo } from "./room.ts";
import { changedFiles, isWorktree } from "./ticketwt.ts";
import { IS_WIN, VixError, native, nowIso, writeAtomic } from "./util.ts";

/** The gate worktree's folder name in <home>: not a ticket id, so no ticket worktree ever has it. */
export const GATE_WORKTREE = "wt-merge";
/**
 * That of VixTab 1.0, whose merges test in it one at a time, holding the merge lock. Merges of it still run after an update, and the
 * worker tests without that lock: it has a worktree of its own. Not the old one under a new name: what a setup made in there
 * (junctions, a virtual environment) may hold its path.
 */
export const OLD_GATE_WORKTREE = "wt-gate";
export const gateWorktreeOf = (c: Config) => `${c.home}/${GATE_WORKTREE}`;
/** Lockfiles, by file name, anywhere in the tree: what is installed changes with them. */
export const LOCKFILES = [
  "bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "deno.lock", "Cargo.lock", "go.sum",
  "poetry.lock", "uv.lock", "Pipfile.lock", "pdm.lock", "requirements.txt", "Gemfile.lock", "composer.lock", "mix.lock", "pubspec.lock",
  "Podfile.lock", "packages.lock.json", "gradle.lockfile", "flake.lock",
];

export type GateState = {
  /** The last setup there, a green one: its command, the tree of its commit, what it made (a folder as one name), when, how long. None while one runs, and after a red that nobody explains. VixTab ≤ 1.1.0 noted neither tree nor made. */
  setup?: { command: string; tree?: string; made?: string[]; at: string; ms: number };
  /**
   * The setup `command` was red on what an earlier one had made, and green from nothing: it starts from nothing `left` times more, then it is
   * tried once on that again, as it may have been red for another reason; `runs`: how often before that try, twice as often after each red one.
   */
  anew?: { command: string; runs: number; left: number };
  /** The last use: when, at which commit, by which merge. */
  used?: { at: string; sha: string; by: string };
  /** A run under way (cleared when it ends): still there at the next use ⇒ the run died and may have left processes inside. */
  busy?: { pid: number; at: string };
  /** What the runs there have shown of each kind of tests (checkout.ts). */
  shown?: Record<string, Shown>;
};

const longpaths = IS_WIN ? ["-c", "core.longpaths=true"] : [];
const gitPath = (G: string, p: string) => join(gitDirs(G).dir, p);
const stateFile = (G: string) => gitPath(G, "vixtab/gate.json");

/** Is it there, as a worktree git knows? */
export const isGateWorktree = (c: Config, G = gateWorktreeOf(c)): boolean => isWorktree(c, G);

function readState(G: string): GateState {
  try {
    const s = JSON.parse(readFileSync(stateFile(G), "utf8"));
    return s && typeof s === "object" ? (s as GateState) : {};
  } catch {
    return {};
  }
}
function writeState(G: string, s: GateState): void {
  try {
    const f = stateFile(G);
    mkdirSync(dirname(f), { recursive: true });
    writeAtomic(f, JSON.stringify(s));
  } catch {} // lost: the next use runs the setup again and checks for processes
}

/** The gate worktree's state; null when it is not there (or not a worktree git knows). */
export const readGateState = (c: Config): GateState | null => (isGateWorktree(c) ? readState(gateWorktreeOf(c)) : null);

/** The state for whoever only asks what the runs there have shown: {} when it is not there. */
export function gateStateOf(c: Config, G = gateWorktreeOf(c)): GateState {
  try {
    return existsSync(join(G, ".git")) ? readState(G) : {};
  } catch {
    return {}; // half deleted
  }
}
/** Change the state of G; nothing when it is not there. Only the merge worker does. */
export function changeGateState(G: string, change: (s: GateState) => void): void {
  if (!existsSync(join(G, ".git"))) return;
  const s = readState(G);
  change(s);
  writeState(G, s);
}

/** The files of the last commits asked for: path → blob id. */
const trees = new Map<string, Map<string, string>>();
/** The files of commit `sha` in repository `repo`: path → blob id. */
export function filesAt(repo: string, sha: string): Map<string, string> {
  const was = trees.get(sha);
  if (was) return was;
  const out = new Map<string, string>();
  for (const entry of gitOk(repo, "ls-tree", "-r", "-z", "--full-tree", sha).split("\0")) {
    const tab = entry.indexOf("\t"), [, type, id] = entry.slice(0, tab).split(" ");
    if (tab > 0 && type === "blob") out.set(entry.slice(tab + 1), id);
  }
  // Main and what stands on it: a worker that lives long keeps no more.
  for (const old of [...trees.keys()].slice(0, -3)) trees.delete(old);
  trees.set(sha, out);
  return out;
}

/** Why the setup runs again for the files `tree`, or "": what the last green one made of them is all there. */
function setupDue(c: Config, G: string, last: GateState["setup"], tree: string): string {
  if (!last) return "no green setup recorded";
  if (last.command !== commandKey(c.setup)) return "the setup command changed";
  if (last.tree !== tree || !last.made) return "the last one was for other files";
  const gone = last.made.find((p) => !existsSync(join(G, p)));
  return gone ? `${gone} is not kept between runs` : "";
}

/** Stop what runs inside G (a dead run's tests, servers): they would hold files and disturb the next run. */
async function stopInside(G: string): Promise<void> {
  const ps = processesInside(G);
  if (!ps.length) return;
  console.log(`   stopping ${ps.length} process(es) left running in the gate worktree: ${ps.map((p) => `${p.pid} ${p.name}`).join(", ").slice(0, 200)}`);
  await stopPids(ps.map((p) => p.pid));
}

/** What a git command that broke off has left in G: the index locked, a rebase half done. Nothing else uses this worktree. */
export function unstick(G: string): void {
  rmSync(gitPath(G, "index.lock"), { force: true });
  if (["rebase-merge", "rebase-apply"].some((p) => existsSync(gitPath(G, p)))) git(G, "rebase", "--quit");
}
/** Commit `sha` in G: every file that git holds as it has it. `hooks` false: without the project's git hooks, which may change them again. */
async function checkout(G: string, sha: string, hooks = true): Promise<void> {
  const args = [...(hooks ? [] : ["-c", "core.hooksPath=/dev/null"]), "checkout", "-q", "--detach", "--force", sha];
  if (git(G, ...longpaths, ...args).code === 0) return;
  await stopInside(G); // a file still held open by something running inside
  gitOk(G, ...longpaths, ...args);
}
/** `git clean` of G: all that git does not hold but `keep` (.gitignore patterns). */
async function clean(G: string, keep: string[]): Promise<void> {
  forgetRan(G);
  // -ff: also a repository of its own that a test run left inside.
  const args = ["clean", "-q", "-ffdx", ...keep.flatMap((g) => ["-e", g])];
  if (git(G, ...longpaths, ...args).code === 0) return;
  await stopInside(G); // a file still held open by something running inside
  gitOk(G, ...longpaths, ...args);
}
/** What G holds beside git's files, ignored or not; a folder of them as one name. */
const others = (G: string) => gitOk(G, "ls-files", "--others", "--directory", "-z").split("\0").filter(Boolean);

/**
 * The project's setup in G, on what the last green one left whole, or from nothing: when none is recorded, when it is known to work only so (GateState.anew),
 * and once more when it is red on that, or green and leaves out what the last one had made (it skips its work when a kept folder is there). One that met a full drive
 * says nothing (NoRoomError): what the last one had made stays. main: see the top of room.ts.
 */
async function runSetup(c: Config, G: string, tree: string, o: { timeoutSec: number; main?: boolean; toStderr?: boolean; env?: Record<string, string | undefined> }): Promise<{ ms: number; code: number; timedOut: boolean; fresh: boolean; last: string[] }> {
  const { setup: was, anew: known, ...rest } = readState(G), anew = known?.command === commandKey(c.setup) ? known : undefined, state = { ...rest, ...(anew ? { anew } : {}) }, t0 = Date.now(), left = () => was?.made?.find((p) => !existsSync(join(G, p)));
  let had: string[] = [];
  const run = async (whole: boolean) => {
    if (!whole) await clean(G, []);
    had = others(G);
    writeState(G, state); // not green until it has ended
    const out: string[] = [], env = { ...process.env, ...o.env, VIXTAB_WORKTREE: G };
    const r = await runBounded(shellCommand(c.setup), G, env, !!o.toStderr, o.timeoutSec * 1000, {}, undefined, { capture: (l) => void (out.push(l), out.splice(0, out.length - 20)), room: { paths: writesTo(c, G, env), took: readTook(c), main: o.main } });
    if (r.noRoom) {
      if (whole && was) writeState(G, { ...state, setup: { ...was, tree: "" } }); // it is due, and goes on from there
      throw new NoRoomError(r.noRoom, c.setup, r.code, "The setup did not finish");
    }
    return { code: r.code, timedOut: r.timedOut, last: out };
  };
  const green = (x: { code: number; timedOut: boolean }) => x.code === 0 && !x.timedOut;
  const kept = !!was?.made && !anew?.left;
  if (was?.made && !kept) console.log("   from nothing: on what an earlier one had made it was red");
  let r = await run(kept), skipped = green(r) ? left() : undefined;
  const red = kept && !green(r);
  if (red || (kept && skipped)) {
    console.log(`   the setup ${red ? `${r.timedOut ? "timed out" : `failed (exit ${r.code})`} on what the last one had made: once more, from nothing (faster: one that can run again on that)` : `did not make ${skipped} again: once more, from nothing (faster: name in merge.gateKeep all that it makes)`}`);
    r = await run(false);
    skipped = green(r) ? left() : undefined;
  }
  const ms = Date.now() - t0;
  if (green(r)) {
    const runs = (anew?.runs ?? 0) * 2 || 1;
    if (red) state.anew = { command: commandKey(c.setup), runs, left: runs };
    else if (kept) delete state.anew;
    else if (was?.made && anew) state.anew = { ...anew, left: anew.left - 1 };
    let made = others(G).filter((p) => !had.includes(p) || was?.made?.includes(p));
    // Not made again from nothing on the same inputs: a name that is another one each time.
    if (skipped && was!.command === commandKey(c.setup) && was!.tree === tree) made = made.filter((p) => was!.made!.includes(p));
    writeState(G, { ...state, setup: { command: commandKey(c.setup), tree, made, at: nowIso(), ms } });
  }
  return { ms, fresh: !was?.made || red, ...r };
}

/** What prepareGateWorktree did. setup: null when it did not run; code / timedOut: its result (a red setup is not recorded); fresh: no earlier one had left anything, or it was red on that; last: the last lines it printed. */
export type GatePrep = { dir: string; sha: string; created: boolean; setup: { ms: number; code: number; timedOut: boolean; why: string; fresh: boolean; last: string[] } | null };

/**
 * Make the gate worktree commit `sha`, clean except merge.gateKeep, set up (see the top of this file). A git step that fails
 * throws (nothing is pushed); a red or timed-out setup is returned for the caller to stop on. `by`: who uses it (the tickets), for doctor. `env`: the environment of the setup.
 * `dir`: another worktree than the gate worktree (the verification's), `what` it is called; `setup`: "always", also when it is not due;
 * false: only the checkout and clean (it then runs at the next use that allows it), else tests come next: git's files are the commit's then, whatever a
 * git hook or the setup made of them.
 */
export async function prepareGateWorktree(
  c: Config,
  sha: string,
  o: { timeoutSec: number; by: string; main?: boolean; toStderr?: boolean; progress?: Progress; env?: Record<string, string | undefined>; dir?: string; what?: string; setup?: boolean | "always" },
): Promise<GatePrep> {
  const G = o.dir ?? gateWorktreeOf(c), what = o.what ?? "gate worktree";
  let created = false;
  if (!isGateWorktree(c, G)) {
    if (existsSync(G)) {
      console.log(`   ${native(G)} is not a worktree git knows: removing it for a new one`);
      await stopInside(G);
      const left = await deleteTree(G);
      if (!left.gone) throw new VixError(stayedWarning(G, left, "Close what holds them, then run the merge again."));
    }
    unlockHalfMade(c.repo, G);
    git(c.repo, "worktree", "prune");
    mkdirSync(dirname(G), { recursive: true });
    gitOk(c.repo, ...longpaths, "worktree", "add", "-q", "--detach", G, sha);
    created = true;
  }
  const state = readState(G);
  if (!created && state.busy && state.busy.pid !== process.pid) await stopInside(G);
  writeState(G, { ...state, busy: { pid: process.pid, at: nowIso() }, used: { at: nowIso(), sha, by: o.by } });
  if (!created) {
    unstick(G);
    await checkout(G, sha);
    await clean(G, c.merge.gateKeep);
  }
  const kept = c.merge.gateKeep.length ? `kept: ${c.merge.gateKeep.join(", ")}` : "nothing kept";
  console.log(`== ${what[0].toUpperCase()}${what.slice(1)} ${native(G)}: ${created ? "created at" : "checked out and cleaned at"} ${sha.slice(0, 10)}${created ? "" : ` (${kept})`}`);

  let setup: GatePrep["setup"] = null;
  if (c.setup && o.setup !== false) {
    const tree = treeOf(c.repo, sha);
    const why = created ? "first use" : setupDue(c, G, state.setup, tree) || (o.setup === "always" ? "asked once more" : "");
    if (why) {
      o.progress?.phase("setup", { detail: what });
      console.log(`== Setup in the ${what} (${why}): ${c.setup}`);
      setup = { ...(await runSetup(c, G, tree, o)), why };
    }
  }
  const changed = o.setup === false ? [] : changedFiles(G, sha);
  if (changed.length) {
    console.log(`   ${setup ? "the setup" : "a git hook"} changed files that git holds: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ` (+${changed.length - 5} more)` : ""} — put back, as the tests run on the commit's`);
    await checkout(G, sha, false);
  }
  return { dir: G, sha, created, setup };
}

/** The run in the gate worktree ended (green, red or thrown): the next use need not look for processes it left. */
export function gateRunEnded(c: Config, G = gateWorktreeOf(c)): void {
  if (!existsSync(G)) return;
  const s = readState(G);
  if (s.busy?.pid !== process.pid) return;
  delete s.busy;
  writeState(G, s);
}
