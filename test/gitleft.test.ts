// What a git command leaves that ended in the middle of its work (src/core/gitleft.ts): the next command of VixTab goes on all the same, and nobody else's lock or change is
// touched.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freeIndex, resetKeep, unlockHalfMade } from "../src/core/gitleft.ts";
import { git as gitNow } from "../src/core/run.ts";
import type { Proc } from "../src/platform/index.ts";
import { concurrent } from "./e2e.ts";
import { FILES, handRepo } from "./handrepo.ts";
import { LIMIT, until } from "./wait.ts";

const { root, env, git, sh, project } = handRepo("vixtab-gitleft-");
const OF = Object.fromEntries(["package.json", "src/a.ts", "test/a.test.ts"].map((f) => [f, FILES[f]]));
const write = (dir: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) mkdirSync(join(dir, f, ".."), { recursive: true }), writeFileSync(join(dir, f), t); };
const repo = async (name: string, files: Record<string, string>) => {
  const dir = join(root, name);
  mkdirSync(dir), await git(dir, "init", "-q", "-b", "main"), await git(dir, "config", "core.autocrlf", "false"), await git(dir, "config", "user.name", "T"), await git(dir, "config", "user.email", "t@example.invalid");
  write(dir, files), await git(dir, "add", "-A"), await git(dir, "commit", "-q", "-m", "1");
  return dir;
};
const sha = async (dir: string) => (await git(dir, "rev-parse", "HEAD")).trim();

describe("the lock of the index", () => {
  concurrent("goes when nobody works there any more, and stays as long as a git does, whatever it waits for", async () => {
    const dir = await repo("index", { "a.txt": "1\n" }), lock = join(dir, ".git", "index.lock");
    expect(await freeIndex(dir)).toBe(false);
    writeFileSync(lock, "");
    expect(await freeIndex(dir)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    // Somebody's own commit, whose editor is open: git has closed the file by then.
    const editor = join(root, "editor"), open = join(root, "open").replaceAll("\\", "/");
    writeFileSync(editor, `#!/bin/sh\n: > "${open}"\nwhile [ -e "${open}" ]; do sleep 0.1; done\necho 2 > "$1"\n`), chmodSync(editor, 0o755);
    write(dir, { "a.txt": "2\n" });
    const commit = sh(["git", "commit", "-q", "-a"], dir, { GIT_EDITOR: editor.replaceAll("\\", "/") });
    try {
      await until("the editor is open", () => existsSync(open), { dir: root });
      expect(existsSync(lock)).toBe(true);
      expect(await freeIndex(dir)).toBe(false);
      expect(existsSync(lock)).toBe(true);
    } finally {
      rmSync(open, { force: true });
    }
    expect((await commit).code).toBe(0);
    expect((await git(dir, "log", "-1", "--format=%s")).trim()).toBe("2");
  });
  concurrent("a git whose folder cannot be read is looked at again, and one that stays so may be the lock's", async () => {
    const dir = await repo("unknown", { "a.txt": "1\n" }), lock = join(dir, ".git", "index.lock"), stays = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
    const proc = (pid: number, name: string, cwd: string | null, cmdline = name): Proc => ({ pid, ppid: 1, name, cmdline, cwd, started: 0 }), me = proc(process.pid, "bun", root), git = process.platform === "win32" ? "git.exe" : "git";
    try {
      let looks = 0;
      const free = async (list: (look: number) => Proc[]) => ((looks = 0), writeFileSync(lock, ""), [await freeIndex(dir, () => list(++looks)), existsSync(lock)]);
      expect(await free(() => [me, proc(stays.pid, git, null)])).toEqual([false, true]);
      expect(looks).toBeGreaterThan(1);
      expect(await free((n) => [me, proc(stays.pid, git, n < 3 ? null : root)])).toEqual([true, false]);
      expect(looks).toBe(3);
      expect(await free((n) => [me, proc(stays.pid, git, n < 3 ? null : join(dir, ".git"))])).toEqual([false, true]);
      expect(await free(() => [me, proc(stays.pid, "bash", dir)])).toEqual([true, false]); // it can wait for ever
      expect(await free(() => [proc(stays.pid, git, root)])).toEqual([false, true]); // the list is not whole
      expect(await free(() => { throw new Error("no list"); })).toEqual([false, true]);
      if (process.platform !== "win32") expect(await free(() => [me, proc(stays.pid, git, null, "")])).toEqual([true, false]); // ended, and not yet collected
      // Another git made it anew meanwhile.
      expect(await free(() => (writeFileSync(lock, "another"), [me]))).toEqual([false, true]);
    } finally {
      stays.kill();
      await stays.exited;
    }
  });
  concurrent("in the board: the next command writes it", async () => {
    const p = await project("board", {}, OF), board = join(p.H, "board");
    await p.ok("ticket", "new", "First");
    writeFileSync(join(board, ".git", "index.lock"), "");
    const { err } = await p.ok("ticket", "new", "Second");
    expect(err).toContain("index.lock: the git command that made it ended before it was done");
    expect((await git(board, "status", "--porcelain")).trim()).toBe("");
    expect(await git(board, "log", "--format=%s")).toContain("add Second");
  });
});

describe("a worktree that is half made", () => {
  concurrent("is given back and claimed again, also when its folder is gone", async () => {
    const p = await project("claim", {}, OF), W = join(p.H, "wt-T-001"), locked = join(p.P, ".git", "worktrees", "wt-T-001", "locked");
    await p.ok("ticket", "new", "Work"), await p.ok("ticket", "claim", "T-001", "--as", "S");
    writeFileSync(locked, "initializing");
    const { out } = await p.ok("ticket", "release", "T-001");
    expect(out).not.toContain("failed");
    expect(existsSync(W)).toBe(false);
    await p.ok("ticket", "claim", "T-001", "--as", "S");
    writeFileSync(locked, "initializing"), rmSync(W, { recursive: true, force: true }), rmSync(join(p.H, "locks", "tickets", "T-001"), { recursive: true, force: true });
    await p.ok("ticket", "claim", "T-001", "--as", "S2");
    expect((await git(W, "status", "--porcelain")).trim()).toBe("");
    expect(existsSync(locked)).toBe(false);
  });
  concurrent("only that lock, and only of that worktree", async () => {
    const dir = await repo("locks", { "a.txt": "1\n" }), at = (n: string) => join(root, `locks-${n}`), locked = (n: string) => join(dir, ".git", "worktrees", `locks-${n}`, "locked");
    for (const n of ["one", "two", "mine"]) await git(dir, "worktree", "add", "-q", "--detach", at(n));
    expect(unlockHalfMade(dir, at("one"))).toBe(false);
    writeFileSync(locked("one"), "initializing\n"), writeFileSync(locked("two"), "initializing"), await git(dir, "worktree", "lock", "--reason", "on a stick", at("mine"));
    expect(unlockHalfMade(dir, at("mine"))).toBe(false);
    expect(unlockHalfMade(dir, at("one"))).toBe(true);
    expect([existsSync(locked("one")), readFileSync(locked("two"), "utf8"), readFileSync(locked("mine"), "utf8").trim()]).toEqual([false, "initializing", "on a stick"]);
  });
});

concurrent("files half brought to another commit: the rest follows, unless somebody's work is among them", async () => {
  const one = { "same.txt": "same\n", "a.txt": "1\n", "b.txt": "1\n", "gone.txt": "1\n", "left.txt": "1\n" }, two = { "a.txt": "2\n", "b.txt": "2\n", "new.txt": "2\n", "more.txt": "2\n" };
  const dir = await repo("reset", one), from = await sha(dir), lock = join(dir, ".git", "index.lock");
  write(dir, two), rmSync(join(dir, "gone.txt")), rmSync(join(dir, "left.txt")), await git(dir, "add", "-A"), await git(dir, "commit", "-q", "-m", "2");
  const to = await sha(dir), clean = async () => [await sha(dir), await git(dir, "status", "--porcelain")];
  /** As a reset leaves it that ended in the middle: a.txt, new.txt and gone.txt are done, b.txt is taken away for its new text. */
  const cut = async () => (await git(dir, "reset", "-q", "--hard", from), await git(dir, "clean", "-qfd"), write(dir, { "a.txt": "2\n", "new.txt": "2\n" }), rmSync(join(dir, "gone.txt")), rmSync(join(dir, "b.txt")), writeFileSync(lock, ""));
  await cut();
  expect(await resetKeep(dir, from, to)).toBe(true);
  expect(await clean()).toEqual([to, ""]);
  for (const f of ["same.txt", "a.txt", "b.txt", "new.txt", "more.txt"]) {
    await cut(), write(dir, { [f]: "somebody's\n" });
    expect({ f, moved: await resetKeep(dir, from, to), text: readFileSync(join(dir, f), "utf8"), on: await sha(dir) }).toEqual({ f, moved: false, text: "somebody's\n", on: from });
  }
  await cut(), rmSync(lock), write(dir, { "same.txt": "staged\n" }), await git(dir, "add", "same.txt"), writeFileSync(lock, "");
  expect(await resetKeep(dir, from, to)).toBe(false);
  expect(readFileSync(join(dir, "same.txt"), "utf8")).toBe("staged\n");
  // Without a lock that is left it is somebody's, whatever it looks like.
  await cut(), rmSync(lock);
  expect(await resetKeep(dir, from, to)).toBe(false);
  // The usual way, with a change that is in nobody's way.
  await git(dir, "reset", "-q", "--hard", from), await git(dir, "clean", "-qfd"), write(dir, { "same.txt": "mine\n" });
  expect(await resetKeep(dir, from, to)).toBe(true);
  expect(readFileSync(join(dir, "same.txt"), "utf8")).toBe("mine\n");
  expect(gitNow(dir, "ls-files", "--others").out).toBe("");
});

describe.if(process.platform === "win32")("Windows: VixTab alone is ended while its git writes", () => {
  /** Ends the VixTab that runs `args` once `when` is true. */
  const endedAt = async (P: string, env: Record<string, string>, when: () => boolean, ...args: string[]) => {
    const c = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), ...args], { cwd: P, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(`${args.join(" ")}: git writes`, when, { pids: () => [c.pid] });
    c.kill("SIGKILL"), await c.exited;
  };
  test("a commit in the board and a claim: the next command goes on", async () => {
    const p = await project("ended", {}, OF), board = join(p.H, "board"), lock = join(board, ".git", "index.lock"), hook = join(board, ".git", "hooks", "pre-commit"), waits = join(root, "waits").replaceAll("\\", "/");
    const own = { ...env, ...p.own };
    await p.ok("ticket", "new", "First");
    writeFileSync(waits, ""), mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\n: > "${waits}.commit"\nwhile [ -e "${waits}" ]; do sleep 0.1; done\n`);
    await endedAt(p.P, own, () => existsSync(`${waits}.commit`) && existsSync(lock), "ticket", "new", "Second");
    rmSync(hook);
    expect(existsSync(lock)).toBe(true);
    await p.ok("ticket", "new", "Third");
    expect(existsSync(lock)).toBe(false);
    // The checkout of a claim stands still in a filter.
    const W = join(p.H, "wt-T-001"), locked = join(p.P, ".git", "worktrees", "wt-T-001", "locked");
    await git(p.P, "config", "filter.slow.smudge", `: > '${waits}.claim'; while [ -e '${waits}' ]; do sleep 0.1; done; cat`), await git(p.P, "config", "filter.slow.clean", "cat");
    writeFileSync(join(p.P, ".git", "info", "attributes"), "src/* filter=slow\n");
    await endedAt(p.P, own, () => existsSync(`${waits}.claim`) && existsSync(locked), "ticket", "claim", "T-001", "--as", "S");
    rmSync(waits);
    expect(readFileSync(locked, "utf8").trim()).toBe("initializing");
    await p.ok("ticket", "release", "T-001");
    expect(existsSync(W)).toBe(false);
    await p.ok("ticket", "claim", "T-001", "--as", "S");
    expect((await git(W, "status", "--porcelain")).trim()).toBe("");
  }, LIMIT);
});
