// What a git command leaves behind that ended in the middle of its work: its lock files, which make every later command of git fail until somebody deletes
// them, and files half brought to another commit. It ends so with the vixtab that started it (Windows: gitstart.ts), at a power cut, or when somebody stops
// it. The normal way costs nothing here but a look at whether such a file is there.
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, gitDirs, gitOk, run } from "./run.ts";
import type { Proc } from "../platform/index.ts";
import { IS_WIN, native, realKey, sameFolder, sleep } from "./util.ts";

const textOf = (file: string): string => {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};

/** How long a git may be without a folder that can be read: it is for a moment, while it starts and while it ends. */
const SETTLE_MS = 2000;
/**
 * Remove the index.lock of the checkout at `top` when the git that made it is gone. True: it did. A lock says nothing of its maker, and git closes the file
 * while a hook or an editor runs: so it is somebody's as long as a git process works in that folder, or one runs whose folder stays unknown, or when another
 * user made it, whose processes are not to be seen everywhere. `processes`: the list, for the tests.
 */
export async function freeIndex(top: string, processes?: () => Proc[]): Promise<boolean> {
  const lock = join(gitDirs(top).dir, "index.lock");
  const now = () => {
    const s = statSync(lock, { throwIfNoEntry: false });
    return s && s.uid === (process.getuid?.() ?? s.uid) && `${s.ino} ${s.size} ${s.mtimeMs}`;
  };
  const was = now();
  if (!was) return false;
  // Loaded only here: whoever reads or writes a board does not need the list of processes.
  const [{ alive }, { platform }] = await Promise.all([import("./proc.ts"), import("../platform/index.ts")]);
  try {
    const at = realKey(top), here = (cwd: string) => ((k) => k === at || k.startsWith(`${at}/`))(realKey(cwd));
    for (const end = Date.now() + SETTLE_MS; ; await sleep(50)) {
      const list = processes?.() ?? platform.processes(), gits = list.filter((p) => /^git(\.exe)?$/i.test(p.name));
      if (!list.some((p) => p.pid === process.pid) || gits.some((p) => p.cwd && here(p.cwd))) return false; // the first: the list is not whole
      // On Linux one without a command line has ended, and only its parent does not know yet.
      if (!gits.some((p) => !p.cwd && alive(p.pid) && (IS_WIN || p.cmdline))) break;
      if (Date.now() > end) return false;
    }
    if (now() !== was) return false;
    rmSync(lock);
  } catch {
    return false; // what git says of the lock stands
  }
  console.error(`  removed ${native(lock)}: the git command that made it ended before it was done`);
  return true;
}

/**
 * Take away the lock with which `git worktree add` holds the worktree W of repository `repo` until it is whole (reason: "initializing"). One that ended in the
 * middle leaves it: git then refuses to remove that worktree, and to make another in its place. True: there was one. For a caller that alone deals with W.
 */
export function unlockHalfMade(repo: string, W: string): boolean {
  const all = join(gitDirs(repo).common, "worktrees");
  for (const name of existsSync(all) ? readdirSync(all) : []) {
    const locked = join(all, name, "locked"), of = existsSync(locked) && textOf(locked) === "initializing" ? textOf(join(all, name, "gitdir")) : "";
    if (!of || !sameFolder(dirname(of), W)) continue;
    rmSync(locked, { force: true });
    return true;
  }
  return false;
}

/**
 * `git reset --keep to` in the worktree W, which is on commit `from`. Changes in the files that it would change make it fail. One before it that ended in the
 * middle has left just that: files that are as in `to` already. When each file is as one of the two commits has it, there is nobody's work to lose, and the
 * rest is brought along. said: what git says when it cannot.
 */
export async function resetKeep(W: string, from: string, to: string, said: (text: string) => void = () => {}): Promise<boolean> {
  const keep = () => ((r) => (r.code && said((r.err || r.out).trim()), r.code === 0))(git(W, "reset", "-q", "--keep", to));
  return keep() || ((await freeIndex(W)) && (keep() || (asOneOf(W, from, to) && git(W, "reset", "-q", "--hard", to).code === 0)));
}
/** Is each file of W, whose index is that of commit `from`, as `from` or as `to` has it, or not there? */
function asOneOf(W: string, from: string, to: string): boolean {
  if (git(W, "diff", "--cached", "--quiet", from).code !== 0) return false;
  const index = join(gitDirs(W).dir, `vixtab-index-${process.pid}`), env = { ...process.env, GIT_INDEX_FILE: index }, names = ["diff", "--name-only", "--ignore-submodules=all", "--no-renames", "-z"];
  const listOf = (text: string) => text.split("\0").filter(Boolean);
  try {
    if (run(["git", "read-tree", to], W, env).code !== 0) return false;
    const r = run(["git", ...names], W, env);
    if (r.code !== 0) return false;
    const notFrom = new Set([...listOf(gitOk(W, ...names)), ...listOf(gitOk(W, ...names, "--diff-filter=A", from, to))]);
    return !listOf(r.out).some((p) => notFrom.has(p) && existsSync(join(W, p)));
  } finally {
    rmSync(index, { force: true });
  }
}
