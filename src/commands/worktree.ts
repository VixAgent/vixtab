// vixtab worktree list | prune — the ticket worktrees in <home> (wt-<id>): what each one holds and its size, and removing the
// leftovers (finished tickets, merged branches nobody holds, folders git no longer knows) and their build folders. The merge
// gate worktree (<home>/wt-merge) is listed too and never removed, nor its build folders.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Options, has, parseArgs, specOf } from "../core/args.ts";
import { readBoard } from "../core/boardstore.ts";
import { isDone, readClaim, unmergedCommits } from "../core/claims.ts";
import { type Config, branchOf, claimDir, compareIds, isId, loadConfig, mainRef } from "../core/config.ts";
import type { Check } from "../core/headless.ts";
import { GATE_WORKTREE, OLD_GATE_WORKTREE, gateWorktreeOf, readGateState } from "../core/gatewt.ts";
import { VERIFY_WORKTREE } from "../core/verifystate.ts";
import { MERGE_LOCK, fetchMain, locksOf } from "../core/maingit.ts";
import { errorLine } from "../core/progress.ts";
import { processesInside } from "../core/proc.ts";
import { type Cleared, clearTree, deleteTree, stayedWarning } from "../core/rmtree.ts";
import { lackHere } from "../core/handover.ts";
import { FREES, roomNow } from "../core/room.ts";
import { git, refAt } from "../core/run.ts";
import { fmtDuration } from "../core/format.ts";
import { LEFTOVER_FIX, type Leftover, removeWorktree } from "../core/ticketwt.ts";
import { fail, fmtBytes, native, nowIso, realKey, writeAtomic } from "../core/util.ts";

export const HELP = `vixtab worktree — the ticket worktrees in <home> (wt-<id>): their sizes, and removing the leftovers

  worktree list [--json]       every wt-* folder: ticket, board status, branch merged or not, uncommitted changes, size,
                               the space removing it frees, and its build folders (node_modules, target, .next, dist, build,
                               .turbo, coverage — at the top and one folder down); then the total.
                               Sizes count each file once (hard links by file id). FREES leaves out the files that also
                               have a link outside the worktree (packages hardlinked from bun's or pnpm's cache): that is
                               the space removing the worktree gives back
  worktree prune [--dry-run] [--build]
                               remove the leftovers: worktrees of tickets ✅ DONE, of tickets nobody claims whose every
                               commit is on main, and wt-* folders git does not know as worktrees. Never a ticket ⏳ DOING
                               or ❓ ASK, nor a worktree with uncommitted changes or commits that are not on main. Links
                               and junctions are unlinked, never followed; locked files are tried again a few times;
                               what still stays is listed with each path's error (EBUSY, EPERM, ENAMETOOLONG…).
                               A folder git does not know keeps its other files unless its ticket is ✅ DONE.
                               --build: also delete the build folders of the worktrees that stay (not ⏳ DOING or ❓ ASK;
                               only folders git ignores entirely; skipped while a process runs inside).
                               --dry-run: print what would go and the space it frees, delete nothing
The gate worktree (wt-merge, where the merge worker tests what was handed over) is listed with its size and never removed by
prune, nor its build folders (they are what keeps it warm); wt-gate, that of VixTab 1.0, is a leftover while no merge runs. The same goes for the worktree of the verification of main
(wt-verify, vixtab verify): with "verify": false, remove it with git worktree remove --force <home>/wt-verify.
`;

export const BUILD_FOLDERS = ["node_modules", "target", ".next", "dist", "build", ".turbo", "coverage"];

export type Worktree = {
  folder: string;
  /** wt-<x> */
  name: string;
  /** The ticket id, or null when the folder's name holds none. */
  id: string | null;
  /** The ticket's Status cell on the board ("" when it is not on the board). */
  board: string;
  /** The session that holds the ticket (a claim without a done marker), or null. */
  holder: string | null;
  /** git knows the folder as one of the repository's worktrees. */
  known: boolean;
  branch: string | null;
  /** Commits of its HEAD that are not on main; null: not checked, or git could not tell. */
  unmerged: number | null;
  /** Uncommitted changes (untracked files included); null: not checked, or git could not tell. */
  changes: boolean | null;
  /** prune removes it. */
  leftover: boolean;
  /** Why it goes or stays. */
  why: string;
};

type State = "doing" | "ask" | "done" | "todo" | "none";
const stateOf = (cell: string): State =>
  cell.startsWith("⏳") ? "doing" : cell.startsWith("❓") ? "ask" : cell.startsWith("✅") ? "done" : cell.startsWith("☐") ? "todo" : "none";
const label = (w: Worktree) => w.id ?? w.name;
const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).trim().split("\n")[0];

/** The repository's worktrees as git lists them: path key → checked-out branch, and whether git calls it prunable. */
function gitWorktrees(c: Config): Map<string, { branch: string | null; prunable: boolean }> {
  const out = new Map<string, { branch: string | null; prunable: boolean }>();
  for (const block of git(c.repo, "worktree", "list", "--porcelain").out.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const at = lines.find((l) => l.startsWith("worktree "));
    if (!at) continue;
    const br = lines.find((l) => l.startsWith("branch "));
    out.set(realKey(at.slice(9)), { branch: br ? br.slice(7).replace(/^refs\/heads\//, "") : null, prunable: lines.some((l) => l.startsWith("prunable")) });
  }
  return out;
}

/** Uncommitted changes and commits not on main (main as last fetched). */
function facts(c: Config, w: Worktree): void {
  if (!w.known || w.changes !== null) return;
  const s = git(w.folder, "status", "--porcelain");
  w.changes = s.code === 0 ? s.out.trim() !== "" : null;
  try {
    w.unmerged = unmergedCommits(c, w.folder).length;
  } catch {
    w.unmerged = null;
  }
}

/** Does prune remove it? Cheapest checks first: the board and the claim, then git (only where they do not settle it). */
function classify(c: Config, w: Worktree, full: boolean): void {
  const decide = (leftover: boolean, why: string): void => {
    w.leftover = leftover;
    w.why = why;
  };
  if (full) facts(c, w);
  if (w.name === GATE_WORKTREE)
    return decide(false, "the gate worktree of the merges");
  if (w.name === OLD_GATE_WORKTREE) {
    // Its merges take the lock before they use it; one in line has set its mind on it.
    const L = locksOf(c), used = L.held(MERGE_LOCK).some((x) => x.name === MERGE_LOCK) || L.waiters(MERGE_LOCK).length > 0;
    return decide(!used, `the gate worktree of VixTab 1.0${used ? ", whose merges may still use it: a merge runs" : `; merges test in ${GATE_WORKTREE} now`}`);
  }
  if (w.name === VERIFY_WORKTREE) return decide(false, `the worktree of the verification of main (vixtab verify)${c.verify ? "" : '; "verify" is false: git worktree remove --force it'}`);
  if (!w.id) return decide(false, "not a ticket worktree name");
  const st = stateOf(w.board);
  if (st === "doing") return decide(false, "⏳ DOING");
  if (st === "ask") return decide(false, "❓ ASK");
  // A claim without a done marker: a session holds the ticket, or its `ticket done` is under way.
  if (w.holder) return decide(false, st === "done" ? "its ticket done is under way" : `claimed by ${w.holder}`);
  const done = isDone(c, w.id) || (st === "done" && !existsSync(claimDir(c, w.id)));
  if (!w.known) return decide(true, "git does not know it as a worktree");
  facts(c, w);
  if (w.changes !== false) return decide(false, w.changes ? "uncommitted changes" : "git status failed");
  if (w.unmerged !== 0) return decide(false, w.unmerged ? `${w.unmerged} commit(s) not on ${mainRef(c)}` : `cannot compare with ${mainRef(c)}`);
  return decide(true, done ? "✅ DONE" : `no claim, every commit on ${mainRef(c)}`);
}

/**
 * The wt-* folders of <home>, each classified. full: also the git facts of the ones the board settles (list shows them);
 * without it only what prune's decision needs (doctor's cheap line). Main is used as last fetched: the caller fetches.
 */
export function scanWorktrees(c: Config, full = true): Worktree[] {
  if (!existsSync(c.home)) return [];
  let rows = new Map<string, string>();
  try {
    rows = new Map(readBoard(c).rows.map((r) => [r.id, r.status]));
  } catch {}
  const known = gitWorktrees(c);
  const out: Worktree[] = [];
  for (const name of readdirSync(c.home)) {
    if (!name.startsWith("wt-")) continue;
    const folder = `${c.home}/${name}`;
    try {
      if (!lstatSync(folder).isDirectory()) continue;
    } catch {
      continue;
    }
    const id = isId(c, name.slice(3)) ? name.slice(3) : null;
    const g = known.get(realKey(folder));
    const w: Worktree = {
      folder, name, id,
      board: id ? (rows.get(id) ?? "") : "",
      holder: id && !isDone(c, id) ? (readClaim(c, id)?.session ?? null) : null,
      known: !!g && !g.prunable,
      branch: g?.branch ?? null,
      unmerged: null, changes: null, leftover: false, why: "",
    };
    classify(c, w, full);
    out.push(w);
  }
  return out.sort((x, y) => (x.id && y.id ? compareIds(c, x.id, y.id) : x.id ? -1 : y.id ? 1 : x.name.localeCompare(y.name)));
}

// ── Sizes ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
export type Size = { size: number; frees: number };
export type Measure = Size & { builds: (Size & { path: string })[] };

/**
 * The size of a folder tree, links not followed. Each file counts once, by its file id (a file hardlinked twice inside
 * counts once). frees: the files whose every hard link is inside the tree — what deleting it gives back; a package
 * hardlinked from a cache outside is in size, not in frees. builds: the build folders at the top and one folder down.
 */
export function measure(dir: string): Measure {
  const files = new Map<string, { size: number; nlink: number; seen: number; bucket: number }>();
  const builds: string[] = [];
  let n = 0;
  const walk = (d: string, rel: string, depth: number, bucket: number) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = `${d}/${name}`;
      let st;
      try {
        st = lstatSync(p, { bigint: true });
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        let b = bucket;
        if (b < 0 && depth <= 1 && BUILD_FOLDERS.includes(name)) b = builds.push(rel + name) - 1;
        walk(p, `${rel}${name}/`, depth + 1, b);
        continue;
      }
      // A file system without file ids (0) counts every path.
      const key = st.ino ? `${st.dev}:${st.ino}` : `#${n++}`;
      const f = files.get(key);
      if (f) f.seen++;
      else files.set(key, { size: Number(st.size), nlink: Number(st.nlink) || 1, seen: 1, bucket });
    }
  };
  walk(dir, "", 0, -1);
  const out: Measure = { size: 0, frees: 0, builds: builds.map((path) => ({ path, size: 0, frees: 0 })) };
  for (const f of files.values()) {
    const freed = f.seen >= f.nlink ? f.size : 0;
    out.size += f.size;
    out.frees += freed;
    if (f.bucket >= 0) {
      out.builds[f.bucket].size += f.size;
      out.builds[f.bucket].frees += freed;
    }
  }
  return out;
}

/** The build folders of the worktrees when somebody measured them last (doctor, worktree list): vixtab status shows them, and measures nothing. */
type Builds = { at: string; builds: { name: string; size: number }[] };
const buildsFile = (c: Config) => join(c.locks, "build-folders.json");
/** builds: by worktree, what deleting its build folders would give back. */
function noteBuilds(c: Config, all: { name: string; m: Measure }[]): Builds {
  const now = { at: nowIso(), builds: all.map(({ name, m }) => ({ name, size: m.builds.reduce((n, b) => n + b.frees, 0) })).filter((b) => b.size > 0).sort((a, b) => b.size - a.size) };
  try {
    mkdirSync(c.locks, { recursive: true });
    writeAtomic(buildsFile(c), JSON.stringify(now));
  } catch {} // shown by whoever measures next
  return now;
}
function knownBuilds(c: Config): Builds | null {
  try {
    const x = JSON.parse(readFileSync(buildsFile(c), "utf8")) as Builds;
    return Array.isArray(x?.builds) ? { ...x, builds: x.builds.filter((b) => existsSync(join(c.home, b.name))) } : null;
  } catch {
    return null;
  }
}
/** So many build folders are named: the line stays 1 line, and the largest are where the room is. vixtab worktree list has them all. */
const LARGEST = 3;
/** The room of the project's drives and its largest build folders, as last measured (null: never). */
export const roomJson = (c: Config, known = knownBuilds(c)) => ({ drives: roomNow(c), build_folders: known });
/**
 * doctor's and status's line about room: what is free on each drive that the project writes to, what went of it during the last batch, and the largest build folders.
 * A warning when the merge worker waits for room, or less is free than went during the last batch. `sizes`: measure the build folders now.
 */
export function roomCheck(c: Config, sizes: boolean): Check {
  const known = sizes ? noteBuilds(c, (existsSync(c.home) ? readdirSync(c.home) : []).filter((n) => n.startsWith("wt-")).map((name) => ({ name, m: measured(join(c.home, name)) }))) : knownBuilds(c), { drives } = roomJson(c, known);
  const lack = lackHere(c), short = drives.filter((d) => d.lastBatch !== null && d.free < d.lastBatch), old = known && !sizes ? `, ${fmtDuration(Math.max(0, Date.now() - Date.parse(known.at)))} ago` : "";
  const on = drives.map((d) => `${d.drive} ${fmtBytes(d.free)} free of ${fmtBytes(d.total)} (${d.holds.join(", ")}${d.lastBatch ? `; ${fmtBytes(d.lastBatch)} went during the last batch` : ""})`).join(" · ");
  const builds = known?.builds.length ? `; largest build folders${old}: ${known.builds.slice(0, LARGEST).map((b) => `${b.name} ${fmtBytes(b.size)}`).join(", ")}` : "";
  const why = lack ? `the merge worker waits for room on ${lack.drive}. ` : short.length ? `less room on ${short.map((d) => d.drive).join(", ")} than went during the last batch. ` : "";
  return { status: why ? "WARN" : "OK", name: "room", detail: `${why}${on}${builds}${why || !builds ? "" : ` — ${FREES}`}`, ...(why ? { fix: FREES } : {}) };
}
const sizesOf = new Map<string, Measure>();
/** measure, once in this process: 2 lines of doctor tell the size of the gate worktree. */
const measured = (dir: string): Measure => sizesOf.get(dir) ?? sizesOf.set(dir, measure(dir)).get(dir)!;

// ── Deleting (src/core/rmtree.ts) ───────────────────────────────────────────────────────────────────────────────────────
/** Delete the build folders of a measured worktree; returns the space freed (the folders that went entirely). */
function deleteBuilds(W: string, m: Measure, only?: (path: string) => boolean): number {
  let freed = 0;
  for (const b of m.builds) if ((!only || only(b.path)) && clearTree(`${W}/${b.path}`).gone) freed += b.frees;
  return freed;
}

/** Delete a local branch whose every commit is on main (never main itself; git refuses one checked out elsewhere). */
function dropMergedBranch(c: Config, branch: string | null): void {
  if (!branch || branch === c.branch) return;
  if (!refAt(c.repo, `refs/heads/${branch}`)) return;
  if (git(c.repo, "rev-list", "--count", `${mainRef(c)}..refs/heads/${branch}`).out.trim() !== "0") return;
  if (git(c.repo, "branch", "-q", "-D", branch).code === 0) console.log(`Deleted branch ${branch} (every commit is on ${mainRef(c)}).`);
}

// ── doctor's line ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** How many ticket worktrees there are and which are leftovers. No sizes: doctor --brief runs before every batch. */
export function worktreeCheck(c: Config): Check {
  const ws = scanWorktrees(c, false).filter((w) => w.name !== GATE_WORKTREE && w.name !== VERIFY_WORKTREE); // the gate's has its own line: gateWorktreeCheck
  if (!ws.length) return { status: "OK", name: "worktrees", detail: `no ticket worktrees in ${native(c.home)}` };
  const left = ws.filter((w) => w.leftover);
  const head = `${ws.length} ticket worktree(s) in ${native(c.home)}`;
  return left.length
    ? { status: "WARN", name: "worktrees", detail: `${head}, ${left.length} leftover(s): ${left.map(label).join(", ")}`, fix: "vixtab worktree list (sizes), then vixtab worktree prune (--dry-run first)" }
    : { status: "OK", name: "worktrees", detail: `${head}, no leftovers (sizes: vixtab worktree list)` };
}

/**
 * doctor's line for the gate worktree: where, its size and build folders (`sizes`; not for --brief, which
 * runs before every batch), its last use and setup. null: not there.
 */
export function gateWorktreeCheck(c: Config, sizes: boolean): Check | null {
  const G = gateWorktreeOf(c), name = "gate worktree";
  if (!existsSync(G)) return null;
  const s = readGateState(c);
  if (!s)
    return { status: "WARN", name, detail: `${native(G)} is not a worktree git knows`, fix: "the next merge that tests there removes it and creates a new one" };
  const ago = (iso: string) => `${fmtDuration(Math.max(0, Date.now() - Date.parse(iso)))} ago`;
  const m = sizes ? measured(join(c.home, GATE_WORKTREE)) : null;
  const builds = m?.builds.filter((b) => b.size > 0).map((b) => `${b.path} ${fmtBytes(b.size)}`).join(", ");
  const detail =
    `${native(G)}${m ? `: ${fmtBytes(m.size)}${builds ? ` (${builds})` : ""}` : ""}, last used ${s.used ? `${ago(s.used.at)} by ${s.used.by} at ${s.used.sha.slice(0, 10)}` : "never"}` +
    `, setup ${s.setup ? `${ago(s.setup.at)} (${fmtDuration(s.setup.ms)})` : c.setup ? "not run yet" : "none configured"}${s.busy ? `, a run since ${ago(s.busy.at)} (pid ${s.busy.pid})` : ""}`;
  return { status: "OK", name, detail };
}

// ── The command ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const table = (rows: string[][]) => {
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => [...r[i]].length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell + " ".repeat(width[i] - [...cell].length))).join("  ").trimEnd()).join("\n");
};
const branchCell = (c: Config, w: Worktree) =>
  !w.known ? "(not a git worktree)" : `${w.branch ?? "(detached)"} ${w.unmerged === null ? "?" : w.unmerged ? `${w.unmerged} not on ${c.branch}` : "merged"}`;
const yesNo = (b: boolean | null) => (b === null ? "?" : b ? "yes" : "no");

function list(c: Config, json: boolean): void {
  const ws = scanWorktrees(c, true);
  const ms = ws.map((w) => measure(w.folder));
  noteBuilds(c, ws.map((w, i) => ({ name: w.name, m: ms[i] })));
  const total = { worktrees: ws.length, leftovers: ws.filter((w) => w.leftover).length, size: 0, frees: 0 };
  for (const m of ms) (total.size += m.size), (total.frees += m.frees);
  if (json) {
    const worktrees = ws.map((w, i) => ({
      id: w.id, folder: w.folder, board: w.board, holder: w.holder, git_worktree: w.known, branch: w.branch,
      merged: w.unmerged === null ? null : w.unmerged === 0, unmerged_commits: w.unmerged, changes: w.changes,
      size: ms[i].size, frees: ms[i].frees, build: ms[i].builds, leftover: w.leftover, why: w.why,
    }));
    return void console.log(JSON.stringify({ home: c.home, worktrees, total }, null, 1));
  }
  if (!ws.length) return void console.log(`No ticket worktrees in ${native(c.home)}.`);
  const rows = [["TICKET", "BOARD", "BRANCH", "CHANGES", "SIZE", "FREES", "PRUNE", "BUILD FOLDERS"]];
  ws.forEach((w, i) => {
    const builds = ms[i].builds.filter((b) => b.size > 0).map((b) => `${b.path} ${fmtBytes(b.size)}`).join(", ") || "-";
    rows.push([label(w), w.board || "-", branchCell(c, w), yesNo(w.changes), fmtBytes(ms[i].size), fmtBytes(ms[i].frees), `${w.leftover ? "remove" : "keep"}: ${w.why}`, builds]);
  });
  console.log(table(rows));
  console.log(
    `\n${total.worktrees} worktree(s) in ${native(c.home)}: ${fmtBytes(total.size)}, removing all of them would free ${fmtBytes(total.frees)}.` +
      (total.leftovers ? ` ${total.leftovers} leftover(s): vixtab worktree prune (--dry-run first).` : " No leftovers."),
  );
  console.log("Sizes count each file once (hard links by file id); FREES leaves out files that also have a link outside the worktree (packages hardlinked from a cache).");
}

/** Remove leftover worktree `w`, whose sizes are `m` (keepsFiles: only its build folders, and it when nothing else is in it); the bytes freed. */
async function removeFolder(c: Config, w: Worktree, m: Measure, keepsFiles: boolean): Promise<number> {
  // What stayed of a folder that could not be deleted completely (its warning is printed); null: gone, or not known.
  let left: Leftover | null = null;
  if (!w.known) {
    const inside = processesInside(w.folder); // the processes as they are now: the folders before it may have taken minutes
    if (inside.length) {
      console.log(`  kept: ${inside.length} process(es) run inside ${native(w.folder)} (vixtab procs list)`);
      return 0;
    }
    if (keepsFiles) {
      const builds = deleteBuilds(w.folder, m);
      const r = clearTree(w.folder, true);
      git(c.repo, "worktree", "prune");
      if (w.id) dropMergedBranch(c, branchOf(c, w.id));
      if (r.gone) console.log(`  removed ${native(w.folder)}, freed ${fmtBytes(m.frees)}`);
      else console.log(`  build folders deleted (${fmtBytes(builds)}); ${r.stayed} file(s) stayed in ${native(w.folder)} — its ticket is not ✅ DONE: check them, then delete the folder`);
      return r.gone ? m.frees : builds;
    }
    // Its ticket is done (its work is on main): everything goes, with the same rounds as ticket done.
    const r: Cleared = await deleteTree(w.folder);
    git(c.repo, "worktree", "prune");
    if (w.id) dropMergedBranch(c, branchOf(c, w.id));
    if (!r.gone) {
      console.log(stayedWarning(w.folder, r, LEFTOVER_FIX, "  "));
      left = { files: r.stayed, bytes: r.bytes };
    }
  } else {
    // removeWorktree deletes the ticket's branch: only when it is the one checked out here (whose commits are all on main).
    const own = w.id ? branchOf(c, w.id) : null;
    try {
      left = await removeWorktree(c, w.folder, w.id ?? w.name, !own || w.branch !== own, 5);
    } catch (e) {
      console.log(`  could not remove the worktree: ${firstLine(e)}`);
    }
    if (w.branch !== own) dropMergedBranch(c, w.branch);
  }
  if (!existsSync(w.folder)) {
    console.log(`  removed ${native(w.folder)}, freed ${fmtBytes(m.frees)}`);
    return m.frees;
  }
  const got = left ? Math.max(0, m.frees - left.bytes) : 0;
  console.log(`  freed about ${fmtBytes(got)}; the rest stayed (see above) — run vixtab worktree prune again once nothing holds it`);
  return got;
}

async function prune(c: Config, dryRun: boolean, build: boolean): Promise<void> {
  const ws = scanWorktrees(c, false);
  const go = ws.filter((w) => w.leftover);
  const stay = ws.filter((w) => !w.leftover);
  // --build: the worktrees that stay, except the ones a session works in.
  // Never those of the gate worktrees: they keep the runs there warm, and one of VixTab 1.0 that stays is in use.
  const lighten = build ? stay.filter((w) => w.known && ![GATE_WORKTREE, OLD_GATE_WORKTREE, VERIFY_WORKTREE].includes(w.name) && !["doing", "ask"].includes(stateOf(w.board)) && !w.holder) : [];
  if (dryRun) console.log("Dry run: nothing is deleted.");
  if (!go.length) console.log(`No leftover worktrees in ${native(c.home)}.`);
  else console.log(`${dryRun ? "Would remove" : "Removing"} ${go.length} leftover worktree(s):`);

  let freed = 0;
  for (const w of go) {
    const m = measure(w.folder);
    const done = !!w.id && (isDone(c, w.id) || stateOf(w.board) === "done");
    // A folder git does not know: its build folders go; the rest only when its ticket is done (its work is on main).
    const keepsFiles = !w.known && !done;
    const frees = keepsFiles ? m.builds.reduce((s, b) => s + b.frees, 0) : m.frees;
    if (dryRun) {
      console.log(`  ${label(w)}  ${w.why}  frees ${fmtBytes(frees)}${keepsFiles ? " (its build folders; other files stay)" : ""}`);
      freed += frees;
      continue;
    }
    console.log(`\n${label(w)} (${w.why}):`);
    // Held while it goes, however long that takes: a merge of VixTab 1.0 that starts meanwhile waits, then makes it anew.
    let free: (() => void) | null = () => {}, kept = "a merge runs, which may use it";
    try {
      if (w.name === OLD_GATE_WORKTREE) free = locksOf(c).tryTake(MERGE_LOCK, "vixtab worktree prune");
    } catch (e) {
      [free, kept] = [null, errorLine(e)]; // no room for the lock: the others that go make some
    }
    if (!free) {
      console.log(`  kept: ${kept}`);
      continue;
    }
    try {
      freed += await removeFolder(c, w, m, keepsFiles);
    } finally {
      free();
    }
  }
  if (!dryRun) git(c.repo, "worktree", "prune");

  // --build: the build folders of the worktrees that stay — only the ones git ignores entirely (no tracked file in them, no
  // untracked file that is not ignored: that could be work not committed yet).
  let buildFreed = 0;
  const lightened: string[] = [];
  for (const w of lighten) {
    const m = measure(w.folder);
    const ignored = (p: string) => {
      if (git(w.folder, "ls-files", "--", p).out.trim() !== "") return false;
      const s = git(w.folder, "status", "--porcelain", "--ignored=matching", "--untracked-files=all", "--", p);
      const lines = s.out.split("\n").filter(Boolean);
      return s.code === 0 && lines.length > 0 && lines.every((l) => l.startsWith("!! "));
    };
    const bs = m.builds.filter((b) => b.size > 0 && ignored(b.path));
    if (!bs.length) continue;
    if (!dryRun && processesInside(w.folder).length) {
      console.log(`${label(w)}: build folders kept — a process runs inside ${native(w.folder)}`);
      continue;
    }
    const got = dryRun ? bs.reduce((s, b) => s + b.frees, 0) : deleteBuilds(w.folder, m, (p) => bs.some((b) => b.path === p));
    buildFreed += got;
    lightened.push(`${label(w)} ${bs.map((b) => b.path).join(", ")} ${fmtBytes(got)}`);
  }

  if (stay.length) console.log(`\nKept: ${stay.map((w) => `${label(w)} (${w.why})`).join(", ")}`);
  if (build) console.log(lightened.length ? `${dryRun ? "--build would delete" : "--build deleted"} the build folders of ${lightened.length} worktree(s) that stay: ${lightened.join("; ")}` : "--build: no build folders to delete in the worktrees that stay.");
  if (go.length || buildFreed) console.log(`${dryRun ? "Would free" : "Freed"} ${fmtBytes(freed + buildFreed)}.`);
}

export const OPTIONS: Options = {
  list: "--json",
  prune: "--dry-run --build",
};

export async function worktree(argv: string[]): Promise<void> {
  const a = parseArgs(argv, specOf(argv, OPTIONS));
  const action = a._[0];
  if (action !== "list" && action !== "prune") fail("usage: vixtab worktree list [--json] | prune [--dry-run] [--build]", 2);
  const c = loadConfig();
  // Merged or not is checked against main as fetched now; a fetch that fails leaves the last one (it only keeps more).
  if (fetchMain(c).code !== 0) console.error(`Warning: cannot fetch ${mainRef(c)}: merged is checked against the last fetched ${mainRef(c)}.`);
  if (action === "list") return list(c, has(a, "json"));
  await prune(c, has(a, "dry-run"), has(a, "build"));
}
