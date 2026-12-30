// The basics of the main branch that boards, waits and merges share: the project's locks, fetching main, and commits of file
// edits straight onto main. Apart from the merge itself (mainline.ts), so that reading a board does not load the merge code:
// it imports nothing of the merge or the test cache.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, mainRef } from "./config.ts";
import { Locks } from "./locks.ts";
import { git, gitBytes, gitOk, gitRemote, gitRemoteOk, refAt, remoteFailure, run, unreachable } from "./run.ts";
import { VixError, fail, tidy } from "./util.ts";

export const MERGE_LOCK = "merge-main";

export const locksOf = (c: Config) => new Locks(c.locks);
/** One fetch of main, its result for the caller to check (doctor, wait): no retries. */
export const fetchMain = (c: Config) => git(c.repo, "fetch", "-q", c.remote, c.branch);
/** The commit of main as it was last fetched or pushed (mainRef), "" when it never was. */
export const mainSeen = (c: Config): string => refAt(c.repo, `refs/remotes/${c.remote}/${c.branch}`);
/** mainSeen, and throw with git's own message when there is none. */
export const mainAt = (c: Config): string => mainSeen(c) || gitOk(c.repo, "rev-parse", "--verify", mainRef(c)).trim();
const ancestors = new Map<string, boolean>();
/** Whether commit `a` is `b` or one before it. That never changes, so git is asked 1 time for each pair; not when it lacks one of them. */
export function isBefore(c: Config, a: string, b: string): boolean {
  const key = `${c.repo} ${a} ${b}`, had = a === b || ancestors.get(key);
  if (had !== undefined) return had;
  const { code } = git(c.repo, "merge-base", "--is-ancestor", a, b);
  for (const old of [...ancestors.keys()].slice(0, -200)) ancestors.delete(old); // a worker lives long
  if (code === 0 || code === 1) ancestors.set(key, code === 0);
  return code === 0;
}
/** Fetch main, trying again while the remote cannot be reached; throws when it still fails (NETWORK_EXIT when unreachable). */
export const fetchMainOk = (c: Config, cwd = c.repo, after = "") => void gitRemoteOk(cwd, ["fetch", "-q", c.remote, c.branch], after);

/** A rebase conflict (exit 4): `files` are the conflicting files, for the failed event. */
export class ConflictError extends VixError {
  constructor(message: string, public files: string[]) {
    super(message, 4);
  }
}

/**
 * The files where worktree W's HEAD conflicts with commit `main` (git merge-tree, nothing written to the worktree); [] when
 * it merges cleanly; null when this git cannot tell (older than 2.38, or another failure).
 */
export function conflictFiles(W: string, main: string): string[] | null {
  const r = git(W, "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", main);
  if (r.code === 0) return [];
  if (r.code !== 1) return null;
  return [...new Set(r.out.split("\n").slice(1).map((l) => l.trim()).filter(Boolean))];
}

/** Reads files on main at `base` and returns the new contents of the files it changes (path → text, null deletes), or null. */
export type MainEdit = (read: (path: string) => string | null, base: string) => Record<string, string | null> | null;

/**
 * Commit file edits directly on top of main (remote) and push, under the "merge-main" lock (in line with the merges). `edit` receives a reader for
 * files on main (and main's commit) and returns the new contents of the files it changes (path → text, or null to delete it),
 * or null to do nothing. It runs again when the push is rejected (someone pushed without the lock).
 */
export async function commitOnMain(c: Config, message: string, edit: MainEdit): Promise<string | null> {
  const release = await locksOf(c).take(MERGE_LOCK, Infinity, message.slice(0, 80), { queue: true });
  try {
    return commitOnMainHeld(c, message, edit);
  } finally {
    release();
  }
}

/** commitOnMain for a caller that already holds the "merge-main" lock. */
export function commitOnMainHeld(c: Config, message: string, edit: MainEdit): string | null {
  const tmp = mkdtempSync(join(tmpdir(), "vixtab-index-"));
  try {
    for (let attempt = 1; ; attempt++) {
      fetchMainOk(c, c.repo, `NOT committed on ${c.branch}: ${message}`);
      const base = mainAt(c);
      const read = (p: string) => {
        const r = git(c.repo, "show", `${base}:${p}`);
        return r.code === 0 ? r.out : null;
      };
      const files = edit(read, base);
      if (!files || !Object.keys(files).length) return null;
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, `index-${attempt}`) };
      const g = (...a: string[]) => {
        const r = run(["git", ...a], c.repo, env);
        if (r.code !== 0) throw new VixError(`git ${a.join(" ")} failed:\n${(r.err || r.out).trim()}`);
        return r.out.trim();
      };
      g("read-tree", base);
      for (const [path, text] of Object.entries(files)) {
        if (text === null) {
          g("update-index", "--force-remove", "--", path);
          continue;
        }
        const blob = gitBytes(c.repo, ["hash-object", "-w", "--stdin", "--path", path], Buffer.from(text));
        if (blob.exitCode !== 0) fail(`git hash-object failed for ${path}`);
        g("update-index", "--add", "--cacheinfo", `100644,${blob.stdout.toString().trim()},${path}`);
      }
      const tree = g("write-tree");
      if (tree === g("rev-parse", `${base}^{tree}`)) return null;
      const commit = g("commit-tree", tree, "-p", base, "-m", message);
      const args = ["push", "-q", c.remote, `${commit}:refs/heads/${c.branch}`];
      const push = gitRemote(c.repo, ...args);
      if (push.code === 0) {
        git(c.repo, "fetch", "-q", c.remote, c.branch);
        return commit;
      }
      if (unreachable(push)) throw remoteFailure(c.repo, args, push, `NOT committed on ${c.branch}: ${message}`);
      if (attempt >= 3) fail(`push to ${c.branch} rejected 3 times:\n${push.err.trim()}`);
      // Someone pushed without the lock (a human, CI): rebuild on the new main.
    }
  } finally {
    tidy(tmp, { recursive: true });
  }
}
