// What VixTab reads from git's own files instead of starting git (run.ts: checkoutOf, gitDirs, refAt, refsBelow) and in 1 listing instead of 2 (Tree) is
// what git says, whatever way it is stored, also right after it changed.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { changedNames, rebasing } from "../src/core/mainline.ts";
import { checkoutOf, headBranch, refAt, refsBelow, run, treeOf } from "../src/core/run.ts";
import { Tree } from "../src/core/testcache.ts";
import { isWorktree } from "../src/core/ticketwt.ts";
import { norm } from "../src/core/util.ts";
import { TESTER, gitWith } from "./git.ts";

const git = gitWith({ set: TESTER }), root = realpathSync.native(mkdtempSync(join(tmpdir(), "vixtab-gitfiles-")));
/** git's answer, "" when it has none. */
const says = (cwd: string, ...a: string[]) => run(["git", ...a], cwd).out.trim();
let n = 0;
const commit = (P: string, f = "a.txt") => (writeFileSync(join(P, f), `${++n}\n`), git(P, "add", "--", f), git(P, "commit", "-q", "-m", `${n}`), says(P, "rev-parse", "HEAD"));
function repo(name: string, ...init: string[]): string {
  const P = join(root, name);
  mkdirSync(P);
  git(P, "init", "-q", "-b", "main", ...init);
  commit(P);
  return P;
}
/** The processes that `f` starts here. */
function starts(f: () => unknown): string[] {
  const real = Bun.spawnSync, out: string[] = [];
  (Bun as any).spawnSync = (...a: any[]) => (out.push((Array.isArray(a[0]) ? a[0] : a[0].cmd).join(" ")), (real as any).apply(Bun, a));
  try {
    f();
  } finally {
    (Bun as any).spawnSync = real;
  }
  return out;
}

describe("refs", () => {
  const NAMES = ["HEAD", "refs/heads/main", "refs/heads/work/a", "refs/heads/work", "refs/heads/none", "refs/heads/link", "refs/remotes/origin/main", "refs/remotes/origin/HEAD", "refs/tags/v1", "refs/vixtab/tested/T-1", "refs/vixtab/made/T-1/x"];
  const same = (P: string) => {
    const all = new Map(says(P, "show-ref", "--head").split("\n").filter(Boolean).map((l) => l.split(" ").reverse() as [string, string]));
    for (const r of NAMES) expect([r, refAt(P, r)]).toEqual([r, all.get(r) ?? ""]);
    for (const d of ["refs/vixtab/made/T-1", "refs/vixtab/made/T-2", "refs/heads"]) expect([d, refsBelow(P, d)]).toEqual([d, [...all.keys()].filter((r) => r.startsWith(`${d}/`))]);
    expect(headBranch(P)).toBe(says(P, "symbolic-ref", "-q", "--short", "HEAD"));
  };
  test("loose, packed, both, linked, deleted, of a linked worktree: each as git says it at that moment, without starting it", () => {
    const P = repo("refs"), W = join(root, "refs-wt"), first = says(P, "rev-parse", "HEAD");
    git(P, "branch", "work/a");
    for (const r of ["refs/remotes/origin/main", "refs/vixtab/made/T-1/x", "refs/vixtab/made/T-1/y/z", "refs/vixtab/tested/T-1"]) git(P, "update-ref", r, first);
    git(P, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(P, "symbolic-ref", "refs/heads/link", "refs/heads/main");
    git(P, "tag", "-a", "v1", "-m", "v1");
    git(P, "worktree", "add", "-q", "--detach", W);
    for (const change of [
      () => {},
      () => git(P, "pack-refs", "--all"),
      () => commit(P), // loose again, over the packed one
      () => commit(W),
      () => git(P, "update-ref", "refs/remotes/origin/main", "HEAD"),
      () => git(P, "update-ref", "-d", "refs/vixtab/made/T-1/x"),
      () => git(P, "branch", "-q", "-D", "work/a"), // leaves an empty folder, or none
      () => git(P, "checkout", "-q", "-b", "work"),
      () => git(P, "checkout", "-q", "--orphan", "new"), // no commit yet
      () => git(W, "checkout", "-q", "main"),
    ]) {
      change();
      for (const at of [P, W]) same(at);
      expect(starts(() => [P, W].forEach((at) => NAMES.forEach((r) => refAt(at, r))))).toEqual([]);
    }
  });
  test("what is not stored in files is asked of git", () => {
    const P = join(root, "reftable");
    mkdirSync(P);
    if (run(["git", "init", "-q", "-b", "main", "--ref-format=reftable"], P).code) return; // a git that has none
    commit(P);
    git(P, "branch", "work/a");
    same(P);
    expect(isWorktree({ repo: P }, P)).toBe(true);
  });
  test("the tree of a commit, and what lies between 2 commits: asked once, and of the commits that are there now", () => {
    const P = repo("between"), base = says(P, "rev-parse", "HEAD"), one = commit(P, "b.txt");
    expect(starts(() => expect([treeOf(P, one), treeOf(P, one)]).toEqual([says(P, "rev-parse", `${one}^{tree}`), says(P, "rev-parse", `${one}^{tree}`)]))).toHaveLength(2); // both this test's
    expect(starts(() => expect([changedNames(P, base), changedNames(P, base), changedNames(P, one)]).toEqual([["b.txt"], ["b.txt"], []]))).toHaveLength(1);
    git(P, "branch", "from", base);
    expect(changedNames(P, "from")).toEqual(["b.txt"]);
    commit(P, "c.txt");
    expect([changedNames(P, base), changedNames(P, "from")]).toEqual([["b.txt", "c.txt"], ["b.txt", "c.txt"]]);
    git(P, "branch", "-f", "from", "HEAD");
    expect(changedNames(P, "from")).toEqual([]);
  });
});

test("the tree of a commit is read from the file that git has written for it; git is asked when it is not there, not whole, no commit or replaced", () => {
  const P = repo("trees"), W = join(root, "trees-wt"), tree = (sha: string) => says(P, "rev-parse", `${sha}^{tree}`), file = (sha: string) => join(P, ".git", "objects", sha.slice(0, 2), sha.slice(2));
  git(P, "worktree", "add", "-q", "--detach", W);
  /** Whether git was asked, and that the answer is its own. */
  const asks = (sha: string, at = P) => {
    let got = "";
    const n = starts(() => (got = treeOf(at, sha))).length;
    expect(got).toBe(tree(sha));
    return n;
  };
  expect([asks(commit(P)), asks(commit(W), W), asks(commit(W))]).toEqual([0, 0, 0]);
  const packed = commit(P);
  git(P, "repack", "-q", "-a", "-d");
  expect(asks(packed)).toBe(1);
  const mixed = commit(P), other = commit(P);
  chmodSync(file(mixed), 0o644);
  writeFileSync(file(mixed), readFileSync(file(other))); // a whole object, but not this one
  let said = "";
  expect(starts(() => { try { said = treeOf(P, mixed); } catch {} })).toHaveLength(1);
  expect(said).not.toBe(tree(other));
  git(P, "tag", "-a", "v1", "-m", "v1", other);
  expect(asks(says(P, "rev-parse", "v1"))).toBe(1);
  const from = commit(P), to = commit(P);
  git(P, "replace", from, to);
  expect([asks(from), tree(from) === tree(to)]).toEqual([1, true]);
  git(P, "pack-refs", "--all");
  expect(asks(commit(P))).toBe(1); // some object is replaced, whichever
});

describe("checkouts", () => {
  /** What git says of the checkout around `cwd`; null: none. */
  const asked = (cwd: string) => {
    const r = run(["git", "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], cwd), [top, common] = r.out.split("\n").map((l) => norm(l.trim()));
    return r.code ? null : { top, common };
  };
  test("the top folder and the git folder, from any folder in it, a linked worktree and through a link", () => {
    const P = repo("top"), W = join(root, "top-wt"), sub = join(P, "x", "y"), link = join(root, "top-link");
    mkdirSync(sub, { recursive: true });
    git(P, "worktree", "add", "-q", "--detach", W);
    mkdirSync(join(W, "z"));
    symlinkSync(P, link, "junction");
    for (const at of [P, sub, W, join(W, "z"), link, join(link, "x")]) {
      expect(starts(() => checkoutOf(at))).toEqual([]);
      expect([at, checkoutOf(at)]).toEqual([at, asked(at)]);
    }
    expect([isWorktree({ repo: P }, P), isWorktree({ repo: P }, W), isWorktree({ repo: P }, link), isWorktree({ repo: P }, sub), isWorktree({ repo: W }, P)]).toEqual([true, true, true, false, false]);
    // Half deleted: git's record of it is gone, or its own .git.
    rmSync(join(P, ".git", "worktrees", basename(W)), { recursive: true });
    expect([checkoutOf(W), isWorktree({ repo: P }, W)]).toEqual([null, false]);
    rmSync(join(W, ".git"));
    expect(isWorktree({ repo: P }, W)).toBe(false);
  });
  test("where the folders do not tell: git is asked, never answered for", () => {
    const P = repo("odd"), bare = join(root, "bare.git"), moved = join(root, "elsewhere"), broken = join(P, "broken");
    git(root, "clone", "-q", "--bare", P, bare);
    mkdirSync(moved);
    for (const at of [bare, join(bare, "refs"), join(P, ".git"), join(P, ".git", "refs"), root]) expect([at, checkoutOf(at)]).toEqual([at, null]);
    mkdirSync(join(broken, ".git"), { recursive: true }); // git walks past it, to the repository around it
    expect([checkoutOf(broken), isWorktree({ repo: P }, broken)]).toEqual([null, false]);
    git(P, "config", "core.worktree", norm(moved));
    expect(checkoutOf(P)).toBeNull();
    git(P, "config", "--unset", "core.worktree");
    expect(checkoutOf(P)).not.toBeNull();
    const config = join(P, ".git", "config"), was = readFileSync(config, "utf8");
    for (const [line, plain] of [["bare = true ; as a comment says", false], ["bare", false], ['bare = "true"', false], ["bare = false # no", true], ["bare=no", true]] as const) {
      writeFileSync(config, was.replace(/^\s*bare = false$/m, `\t${line}`));
      expect([line, checkoutOf(P) !== null]).toEqual([line, plain]);
    }
    writeFileSync(config, was);
    for (const [name, value] of [["GIT_DIR", bare], ["GIT_COMMON_DIR", bare]]) {
      commit(P); // the 2 repositories differ
      process.env[name] = value;
      try {
        expect([name, checkoutOf(P), ...["HEAD", "refs/heads/main"].map((r) => refAt(P, r))]).toEqual([name, null, ...["HEAD", "refs/heads/main"].map((r) => says(P, "rev-parse", "-q", "--verify", r))]);
      } finally {
        delete process.env[name];
      }
    }
    // What a crash may leave: git does not know the folder, and nor does VixTab.
    const head = join(P, ".git", "HEAD");
    for (const left of ["", "\0".repeat(30)]) {
      writeFileSync(head, left);
      expect([checkoutOf(P), isWorktree({ repo: P }, P), refAt(P, "refs/heads/main"), rebasing(P)]).toEqual([null, false, "", false]);
    }
  });
  test("a rebase that stopped half way", () => {
    const P = repo("rebase"), W = join(root, "rebase-wt");
    git(P, "worktree", "add", "-q", "-b", "other", W);
    commit(W), commit(P);
    expect(rebasing(W)).toBe(false);
    expect(() => git(W, "rebase", "-q", "main")).toThrow();
    expect([rebasing(W), rebasing(P)]).toEqual([true, false]);
    git(W, "rebase", "--abort");
    expect(rebasing(W)).toBe(false);
  });
});

describe("the files of a worktree", () => {
  /** As the 2 listings said it: the index, then what is changed (C), deleted (R) or not in git (?). */
  const twice = (W: string) => {
    const ls = (...a: string[]) => git(W, "ls-files", "-z", ...a).split("\0").filter(Boolean), clean = new Map<string, string>(), all = new Set<string>();
    for (const l of ls("-s")) {
      const [mode, id, stage] = l.split("\t")[0].split(" "), p = l.slice(l.indexOf("\t") + 1);
      all.add(p);
      if (stage === "0") clean.set(p, mode === "160000" ? `commit:${id}` : id);
    }
    for (const e of ls("-t", "-m", "-d", "-o", "--exclude-standard")) {
      const p = e.slice(2);
      if (e[0] === "C") clean.delete(p);
      else if (e[0] === "R") all.delete(p);
      else if (e[0] === "?" && !p.endsWith("/")) all.add(p);
    }
    return { files: [...all].sort(), clean };
  };
  const same = (W: string) => {
    const t = new Tree(W), was = twice(W);
    expect(t.files).toEqual(was.files);
    expect(new Map([...(t as any).clean].filter(([p]) => was.files.includes(p)))).toEqual(new Map([...was.clean].filter(([p]) => was.files.includes(p))));
    return t;
  };
  test("changed, deleted, new, ignored, in conflict, only noted, not checked out, another repository: 1 listing says what 2 did", () => {
    const P = repo("messy");
    writeFileSync(join(P, ".gitignore"), "*.log\n");
    mkdirSync(join(P, "fōlder ẇ"));
    for (const f of ["changed.txt", "gone.txt", "staged.txt", "both.txt", "away.txt", "fōlder ẇ/ñote 1.txt", "? odd.txt".replace("?", process.platform === "win32" ? "C" : "?")]) commit(P, f);
    same(P);
    git(P, "add", ".gitignore"), git(P, "commit", "-q", "-m", "ignore");
    git(P, "checkout", "-q", "-b", "other"), commit(P, "both.txt"), git(P, "checkout", "-q", "main"), commit(P, "both.txt");
    git(P, "update-index", "--skip-worktree", "away.txt"), rmSync(join(P, "away.txt"));
    expect(() => git(P, "merge", "-q", "other")).toThrow();
    writeFileSync(join(P, "changed.txt"), "other\n"), rmSync(join(P, "gone.txt"));
    writeFileSync(join(P, "staged.txt"), "staged\n"), git(P, "add", "staged.txt"), writeFileSync(join(P, "staged.txt"), "and changed\n");
    writeFileSync(join(P, "new.txt"), "new\n"), writeFileSync(join(P, "x.log"), "ignored\n"), writeFileSync(join(P, "noted.txt"), "noted\n"), git(P, "add", "-N", "noted.txt");
    mkdirSync(join(P, "nested")), git(join(P, "nested"), "init", "-q"), commit(join(P, "nested"));
    const t = same(P);
    expect(t.files).toEqual(expect.arrayContaining(["changed.txt", "new.txt", "both.txt", "fōlder ẇ/ñote 1.txt", "noted.txt", "away.txt"]));
    expect(t.files).not.toEqual(expect.arrayContaining(["gone.txt"]));
    expect(t.files).not.toEqual(expect.arrayContaining(["x.log"]));
    expect(starts(() => new Tree(P))).toHaveLength(1);
    // Read anew each time: what changes in between is there.
    const was = t.hash("changed.txt");
    writeFileSync(join(P, "changed.txt"), "once more\n"), writeFileSync(join(P, "newer.txt"), "");
    expect([new Tree(P).hash("changed.txt") === was, new Tree(P).set.has("newer.txt")]).toEqual([false, true]);
  });
  test("a repository with SHA-256 names, and one without a commit", () => {
    const P = join(root, "sha256");
    mkdirSync(P);
    if (run(["git", "init", "-q", "-b", "main", "--object-format=sha256"], P).code) return;
    expect(new Tree(P).files).toEqual([]);
    const id = commit(P);
    expect([refAt(P, "HEAD"), id.length, same(P).algo]).toEqual([id, 64, "sha256"]);
  });
});
