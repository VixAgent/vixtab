// A ticket's worktree: the files git ignores in it, what still runs inside it, and its removal with its folder and branch.
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Config, branchOf } from "./config.ts";
import { unlockHalfMade } from "./gitleft.ts";
import { printProcesses, processesInside, stopPids } from "./proc.ts";
import { deleteTree, stayedWarning } from "./rmtree.ts";
import { checkoutOf, git, gitDirs, gitOk } from "./run.ts";
import { IS_WIN, isInside, native, sameFolder, sleep } from "./util.ts";

/** Is W a worktree of this repository as git knows it (its own top level, the repository's git folder)? Not a folder half deleted. */
export function isWorktree(c: Pick<Config, "repo">, W: string): boolean {
  if (!existsSync(join(W, ".git"))) return false;
  let is = checkoutOf(W);
  if (!is) {
    const r = git(W, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir");
    if (r.code !== 0) return false;
    const [top = "", common = ""] = r.out.split("\n").map((l) => l.trim());
    is = { top, common };
  }
  return sameFolder(is.top, W) && sameFolder(is.common, join(c.repo, ".git"));
}

/** What worktree W holds beside git's files, ignored or not, and worktree `other` does not; a folder of them as one name. */
export const lacksOf = (other: string, W: string): string[] =>
  git(W, "ls-files", "--others", "--directory", "-z").out.split("\0").filter((p) => p && p !== ".vixtab.env" && !existsSync(join(other, p)));

/** The files of commit `sha`, checked out in worktree W, that are not as it has them. */
export const changedFiles = (W: string, sha: string): string[] => gitOk(W, "diff", "--name-only", "--ignore-submodules=all", "-z", sha).split("\0").filter(Boolean);
/** What worktree W changes against commit `sha`: committed or not, new files too. */
export const changedSince = (W: string, sha: string): string[] => [...changedFiles(W, sha), ...gitOk(W, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)];

/**
 * What git would overwrite or delete in worktree W, without a word, when commit `to` comes into it: the files that it ignores there, where `to` has a file and
 * the commit that is there now has none (it stops only for those that it does not ignore). `head`: the commits up to it are put on `to` one after the other, by a
 * rebase; a file that one of them deletes is there until then. A folder that a file takes the place of is named with a / at its end.
 */
export function ignoredInTheWay(W: string, to: string, head = ""): string[] {
  const list = (...a: string[]) => gitOk(W, ...a).split("\0").filter(Boolean), out = new Set<string>(), what = ["--name-only", "--no-renames", "--ignore-submodules=all", "-z"];
  const at = (p: string) => lstatSync(join(W, p), { bigint: true, throwIfNoEntry: false });
  let held: Map<string, string> | undefined;
  /** Git holds it; where letters may be written big or small, by whichever name. */
  const isHeld = (p: string): boolean => {
    const q = (held ??= new Map(list("ls-files", "-z").flatMap((x) => [[x.toLowerCase(), x], [x, x]]))).get(p) ?? held.get(p.toLowerCase());
    return q === p || (!!q && at(q)?.ino === at(p)?.ino);
  };
  const hasOther = (dir: string): boolean => readdirSync(join(W, dir), { withFileTypes: true }).some((e) => (e.isDirectory() ? hasOther(`${dir}/${e.name}`) : !isHeld(`${dir}/${e.name}`)));
  for (const p of new Set([...list("diff", "--diff-filter=A", ...what, "HEAD", to), ...(head ? list("log", "--diff-filter=D", "--format=", ...what, `${to}..${head}`) : [])]))
    for (let i = p.indexOf("/"); ; i = p.indexOf("/", i + 1)) {
      const part = i < 0 ? p : p.slice(0, i), is = at(part);
      if (is?.isDirectory() && i > 0) continue;
      if (is && (is.isDirectory() ? hasOther(part) : !isHeld(part))) out.add(is.isDirectory() ? `${part}/` : part);
      break;
    }
  return [...out].sort();
}

export function excludeLocally(W: string, name: string): void {
  const ex = join(gitDirs(W).common, "info", "exclude");
  const cur = existsSync(ex) ? readFileSync(ex, "utf8") : "";
  if (!cur.split(/\r?\n/).includes(name)) appendFileSync(ex, (cur && !cur.endsWith("\n") ? "\n" : "") + name + "\n");
}

export async function stopInside(W: string, listOnly = false, quiet = false): Promise<boolean> {
  let ps: ReturnType<typeof processesInside>;
  try {
    ps = processesInside(W);
  } catch (e) {
    console.log(`What runs inside ${native(W)} is not known: ${(e as Error).message}`);
    return false;
  }
  if (!ps.length) {
    if (!quiet) console.log(`No process runs inside ${native(W)}.`);
    return true;
  }
  console.log(`${listOnly ? "" : "Stopping "}${ps.length} process(es) running inside ${native(W)}:`);
  printProcesses(ps);
  return listOnly ? true : await stopPids(ps.map((p) => p.pid));
}

/** What stayed of a worktree folder that could not be deleted completely (the done event's `leftover`). */
export type Leftover = { files: number; bytes: number; processes?: number };
export const LEFTOVER_FIX =
  "Close what holds them (vixtab procs list <folder> shows the processes inside; a shell or editor standing in it counts too), then run: vixtab worktree prune";

/**
 * Remove a ticket's worktree, its folder and (unless keepBranch) its branch. The caller has decided it can go — done checked
 * its work is on main (or --force), release that it holds nothing unmerged, prune that it is a leftover — so whatever git's
 * remove leaves (it can stop half way on Windows: a file still locked, a path too long) is deleted here too, links unlinked,
 * never followed. Returns what stayed when the folder could not be deleted completely (its warning printed), else null.
 * keepBranch: the worktree goes, its branch stays (done --force of a branch that is not on main). attempts: of git worktree
 * remove, 2 s apart, while it fails before deleting anything (worktree prune gives up sooner). `leaveBusy`: a worktree with a process inside, or with work that is not committed, is left as it is (its branch too) — the merge worker
 * finishes a ticket whose session may still stand in it; worktree prune takes it later.
 */
export async function removeWorktree(c: Config, W: string, id: string, keepBranch = false, attempts = 15, leaveBusy = false): Promise<Leftover | null> {
  if (leaveBusy) {
    const n = processesInside(W).length;
    if (n) {
      console.log(`${native(W)} stays: ${n} process(es) still run inside it (vixtab procs list ${native(W)}); vixtab worktree prune removes it once they have ended.`);
      return { files: 0, bytes: 0, processes: n };
    }
    if (isWorktree(c, W) && git(W, "status", "--porcelain").out.trim()) {
      console.log(`${native(W)} stays: it has changes that are not committed (git status).`);
      return { files: 0, bytes: 0 };
    }
  }
  // Windows cannot delete a folder that is the current directory of any process — this one included.
  if (isInside(process.cwd(), W)) process.chdir(c.repo);
  if (IS_WIN && process.env.PWD && isInside(process.env.PWD, W))
    console.log(`Warning: the calling shell stands inside ${native(W)}; the folder stays until the shell leaves (run done/release from the repository root).`);
  (await stopInside(W)) || console.log(`Warning: processes may still run inside ${native(W)} (see above) — removing the worktree anyway.`);
  // Deep node_modules paths pass 260 characters: git for Windows needs core.longpaths to delete them.
  const longpaths = IS_WIN ? ["-c", "core.longpaths=true"] : [];
  unlockHalfMade(c.repo, W);
  let removed = false;
  for (let attempt = 1; ; attempt++) {
    const r = git(c.repo, ...longpaths, "worktree", "remove", "--force", W);
    if ((removed = r.code === 0)) break;
    const why = r.err.trim().split("\n")[0];
    // A remove that failed half way deletes the worktree's .git file and git's record of it: git no longer knows the worktree
    // ("is not a working tree"), or refuses it ("validation failed … .git does not exist"). The rest is deleted below.
    if (/is not a working tree|validation failed/.test(r.err)) {
      console.log(`Warning: the worktree was half removed (${why}) — deleting the rest.`);
      break;
    }
    if (attempt >= attempts) {
      console.log(`Warning: git worktree remove ${native(W)} failed ${attempts} times (${why}) — deleting the folder.`);
      break;
    }
    // Files stay locked a moment after a process exits, or a watcher respawned: stop what runs inside again now and then.
    if (attempt % 3 === 0) await stopInside(W);
    await sleep(2000);
  }
  // Even a remove that exits 0 can leave a junction it could not delete (bun's node_modules links on Windows).
  const left = await deleteTree(W, { between: () => stopInside(W, false, true) });
  if (!removed) git(c.repo, "worktree", "prune"); // git still has its record
  const branch = branchOf(c, id);
  if (!keepBranch) git(c.repo, "branch", "-q", "-D", branch);
  if (!left.gone) {
    console.log(stayedWarning(W, left, LEFTOVER_FIX));
    console.log(keepBranch ? `Branch ${branch} is kept.` : `Removed branch ${branch}.`);
    return { files: left.stayed, bytes: left.bytes };
  }
  console.log(keepBranch ? `Removed the worktree; branch ${branch} is kept.` : `Removed worktree and branch ${branch}.`);
  return null;
}
