// The gate worktree between two runs (src/core/gatewt.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import { changeGateState, gateStateOf, prepareGateWorktree } from "../src/core/gatewt.ts";
import { alive } from "../src/core/proc.ts";
import { IS_WIN } from "../src/core/util.ts";
import { gitWith } from "./git.ts";
import { STAY } from "./temp.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-gatewt-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
const inRepo = gitWith({ set: ["user.name=T", "user.email=t@example.invalid"] }), git = (cwd: string, ...a: string[]) => inRepo(cwd, ...a).trim();
let n = 0;
/** A repository with one commit, and its gate worktree at it. */
async function made(setup = "", gateKeep: string[] = []) {
  const repo = join(root, `p${++n}`), home = `${repo}.vixtab`, G = join(home, "wt-merge");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "one");
  const sha = git(repo, "rev-parse", "HEAD"), log = join(root, `runs${n}`), c = { repo, home, locks: join(home, "locks"), setup: setup && `echo run >> '${log.replace(/\\/g, "/")}'; ${setup}`, merge: { gateKeep } } as unknown as Config;
  const again = () => prepareGateWorktree(c, sha, { timeoutSec: 60, by: "T-001" });
  await again();
  /** Another commit, and the gate worktree at it. */
  const next = async (more: Partial<Parameters<typeof prepareGateWorktree>[2]> = {}) => {
    git(repo, "commit", "-q", "--allow-empty", "-m", "next");
    return (await prepareGateWorktree(c, git(repo, "rev-parse", "HEAD"), { timeoutSec: 60, by: "T-001", ...more })).setup;
  };
  const there = (...files: string[]) => files.map((f) => existsSync(join(G, f)));
  const commit = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
    git(repo, "add", ...Object.keys(files));
    git(repo, "commit", "-q", "-m", "more");
  };
  return { c, G, sha, again, next, there, commit, head: () => git(repo, "rev-parse", "HEAD"), runs: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0) };
}

describe("the gate worktree before the next run", () => {
  test("a repository of its own that a test left inside goes too; of a link to a folder outside only the link", async () => {
    const { G, again } = await made(), inner = join(G, "tmp", "repo"), outside = join(root, "outside");
    for (const d of [inner, outside]) mkdirSync(d, { recursive: true });
    git(inner, "init", "-q");
    writeFileSync(join(inner, "left.txt"), "x");
    writeFileSync(join(outside, "mine.txt"), "mine");
    symlinkSync(outside, join(G, "link"), "junction");
    symlinkSync(outside, join(inner, "link"), "junction");
    await again();
    expect([existsSync(join(G, "tmp")), existsSync(join(G, "link")), readFileSync(join(outside, "mine.txt"), "utf8")]).toEqual([false, false, "mine"]);
  }, LIMIT);

  test("a HEAD that a crash left empty, or full of zero bytes: the worktree is made anew", async () => {
    const { c, G, sha, again } = await made();
    for (const left of ["", "\0".repeat(41)]) {
      writeFileSync(join(c.repo, ".git", "worktrees", "wt-merge", "HEAD"), left);
      expect((await again()).created).toBe(true);
      expect([git(G, "rev-parse", "HEAD"), git(G, "status", "--porcelain")]).toEqual([sha, ""]);
    }
  }, LIMIT);

  test("a git hook changes a file that git holds at every checkout: the tests see the commit's, in a new worktree too, with and without a setup", async () => {
    for (const setup of ["", "echo setup > a.txt"]) {
      const { c, G, again, next } = await made(setup), hook = join(c.repo, ".git", "hooks", "post-checkout"), a = () => readFileSync(join(G, "a.txt"), "utf8").trim();
      mkdirSync(join(hook, ".."), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\necho hook > a.txt\necho ran >> ../hooked\n");
      chmodSync(hook, 0o755);
      await again();
      expect(a()).toBe("a");
      await next();
      expect(a()).toBe("a");
      rmSync(G, { recursive: true, force: true });
      expect([(await again()).created, a()]).toEqual([true, "a"]);
      expect(readFileSync(join(c.home, "hooked"), "utf8")).toBe("ran\n".repeat(3)); // it did run, but for what puts the file back
    }
  }, LIMIT);

  test("a process of the last run still stands in a folder the clean removes: it is stopped, and the run goes on", async () => {
    const { G, again } = await made(), out = join(G, "out");
    mkdirSync(out);
    // Started by a program that has ended, as what a run leaves behind.
    const start = `const p = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(STAY)}], { cwd: ${JSON.stringify(out)}, detached: true, stdio: "ignore" }); p.unref(); console.log(p.pid);`;
    const pid = Number(Bun.spawnSync([process.execPath, "-e", start], { env: { ...process.env }, stdout: "pipe", stderr: "inherit" }).stdout.toString());
    try {
      expect(alive(pid)).toBe(true);
      await again();
      expect([existsSync(out), IS_WIN && alive(pid)]).toEqual([false, false]);
    } finally {
      if (alive(pid)) process.kill(pid);
    }
  }, LIMIT);

});

describe("the setup there: it starts from what a green one left whole, or from nothing", () => {
  const setup = "mkdir -p deps && echo x > deps/x && echo x > local.txt", state = (p: Awaited<ReturnType<typeof made>>) => gateStateOf(p.c).setup;

  test("what merge.gateKeep does not name is cleaned and made again by each run, also at the same commit; nothing cleaned: no setup", async () => {
    const some = await made(setup, ["deps"]), all = await made(setup, ["deps", "local.txt"]);
    writeFileSync(join(some.G, "local.txt"), "a test's leftover\n");
    expect([(await some.again()).setup?.why, readFileSync(join(some.G, "local.txt"), "utf8")]).toEqual(["local.txt is not kept between runs", "x\n"]);
    expect([(await all.again()).setup, await all.next(), all.runs(), all.there("deps/x", "local.txt")]).toEqual([null, null, 1, [true, true]]);
    // Only a look at the commit, without the setup: the next run has it all back.
    await some.next({ setup: false });
    expect(some.there("deps/x", "local.txt")).toEqual([true, false]);
    await some.next();
    expect([some.runs(), some.there("deps/x", "local.txt")]).toEqual([3, [true, true]]);
    expect((await all.next({ setup: "always" }))?.why).toBe("asked once more");
  }, LIMIT);

  test("a setup that skips its work when a kept folder is there: once more, from nothing", async () => {
    const p = await made(`test -d deps || { ${setup}; }`, ["deps", "target"]);
    mkdirSync(join(p.G, "target"));
    await p.next();
    expect([p.there("deps/x", "local.txt", "target"), p.runs()]).toEqual([[true, true, false], 3]);
  }, LIMIT);

  test("one that makes a name of its own each time does not run from nothing again and again", async () => {
    const p = await made("mkdir -p deps && echo x > deps/x && echo x > run-$$-$RANDOM.log", ["deps"]);
    await p.next();
    const n = p.runs();
    await p.next();
    expect([n, p.runs(), p.there("deps/x")]).toEqual([3, 3, [true]]);
  }, LIMIT);

  test("it may read any file of the commit: it runs again when one has changed, on what the last one left", async () => {
    const p = await made("mkdir -p deps && cp a.txt deps/x", ["deps"]), at = () => readFileSync(join(p.G, "deps", "x"), "utf8").trim();
    writeFileSync(join(p.G, "deps", "cache"), "");
    p.commit({ "a.txt": "b\n" });
    expect([(await p.next())?.why, at(), p.there("deps/cache"), p.runs()]).toEqual(["the last one was for other files", "b", [true], 2]);
    expect([await p.next(), p.runs()]).toEqual([null, 2]); // the same files in another commit
  }, LIMIT);

  test("it changes and deletes files that git holds: the tests see those of the commit; what it made beside them stays", async () => {
    const p = await made("echo changed > a.txt; rm -f b.txt; mkdir -p deps; echo x > deps/x");
    p.commit({ "b.txt": "b\n" });
    await p.next();
    expect([...["a.txt", "b.txt"].map((f) => readFileSync(join(p.G, f), "utf8").trim()), p.there("deps/x"), git(p.G, "status", "--porcelain", "--untracked-files=no")]).toEqual(["a", "b", [true], ""]);
  }, LIMIT);

  test("one that failed: nothing of what it left stays, kept or not", async () => {
    const p = await made("test -e deps/done && exit 0; mkdir -p deps; echo new > deps/x; test -e ../ready || exit 3; echo x > deps/done", ["deps"]);
    expect([p.there("deps/x"), state(p)]).toEqual([[true], undefined]);
    writeFileSync(join(p.G, "deps", "done"), ""); // as a stamp that an install before it had left
    writeFileSync(join(p.c.home, "ready"), "");
    expect([await p.next(), readFileSync(join(p.G, "deps", "done"), "utf8"), p.runs()]).toMatchObject([{ code: 0, why: "no green setup recorded" }, "x\n", 2]);
  }, LIMIT);

  // Red, or killed, with a lockfile that says "bad", after it has changed what a green one left: the stamp is still that of the green one.
  for (const [end, then] of [["failed", "exit 3"], ["was killed", "sleep 60"]])
    test(`one that ${end} after a green one, with another lockfile: what the green one had made counts no more`, async () => {
      const p = await made(`mkdir -p deps; cmp -s lock.txt deps/stamp && exit 0; cp lock.txt deps/x; grep -q bad lock.txt && ${then}; cp lock.txt deps/stamp`, ["deps"]), at = (name: string) => readFileSync(join(p.G, "deps", name), "utf8").trim();
      p.commit({ "lock.txt": "good\n", "bun.lock": "good\n" });
      expect([(await p.next())?.code, at("x")]).toEqual([0, "good"]);
      const good = p.head();
      p.commit({ "lock.txt": "bad\n", "bun.lock": "bad\n" });
      const child = Bun.spawn([process.execPath, "-e", `const { prepareGateWorktree } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/gatewt.ts"))}); await prepareGateWorktree(${JSON.stringify(p.c)}, ${JSON.stringify(p.head())}, { timeoutSec: 60, by: "T-001" });`], { stdout: "ignore", stderr: "inherit" });
      if (end === "was killed") {
        for (const until = Date.now() + 20_000; at("x") !== "bad" && Date.now() < until; ) await Bun.sleep(20);
        child.kill("SIGKILL");
      }
      await child.exited;
      expect([at("x"), p.there("deps/stamp"), state(p)]).toEqual(["bad", [end === "was killed"], undefined]); // red: once more, from nothing
      const again = await prepareGateWorktree(p.c, good, { timeoutSec: 60, by: "T-001" });
      expect([again.setup?.code, at("x")]).toEqual([0, "good"]);
    }, LIMIT);

  test("one that cannot do its work twice: once more from nothing, and at once from nothing the next time; on what the last one left it is tried again now and then", async () => {
    const p = await made("mkdir -p deps && mkdir deps/gen", ["deps", "target"]), anew = () => gateStateOf(p.c).anew;
    /** The code of the setup for the next commit, how often it ran, and whether what else is kept is still there. */
    const next = async (name: string) => {
      mkdirSync(join(p.G, "target"), { recursive: true });
      p.commit({ "a.txt": `${name}\n` });
      const was = p.runs(), s = await p.next();
      return [s?.code, p.runs() - was, p.there("deps/gen", "target"), anew()?.left];
    };
    const kept = [true, true], gone = [true, false];
    // Red and once more; 1 time from nothing; tried and red again; 2 times from nothing.
    for (const [i, is] of [[0, 2, gone, 1], [0, 1, gone, 0], [0, 2, gone, 2], [0, 1, gone, 1], [0, 1, gone, 0], [0, 2, gone, 4]].entries()) expect(await next(`v${i}`)).toEqual(is);
    p.c.setup = p.c.setup.replace("mkdir deps/gen", "mkdir -p deps/gen"); // another command
    expect(await next("other")).toEqual([0, 1, kept, undefined]);
  }, LIMIT);

  test("one that was red for a moment only: on what the last one left again after 1 run from nothing", async () => {
    const p = await made("mkdir -p deps; test ! -e ../away || { rm ../away; exit 3; }", ["deps", "target"]), at: boolean[] = [];
    writeFileSync(join(p.G, "..", "away"), "");
    for (const f of ["1", "2", "3", "4"]) {
      mkdirSync(join(p.G, "target"), { recursive: true });
      p.commit({ "a.txt": f });
      expect((await p.next())?.code).toBe(0);
      at.push(...p.there("target"));
    }
    expect([at, p.runs(), gateStateOf(p.c).anew]).toEqual([[false, false, true, true], 6, undefined]);
  }, LIMIT);

  test("one that is red from nothing too is red", async () => {
    const p = await made("mkdir -p deps; test ! -e a.txt || ! grep -q bad a.txt", ["deps"]), was = p.runs();
    p.commit({ "a.txt": "bad\n" });
    expect([await p.next(), p.runs() - was, state(p), gateStateOf(p.c).anew]).toMatchObject([{ code: 1 }, 2, undefined, undefined]);
  }, LIMIT);

  test("the record of a version that did not note what the setup made: once from nothing", async () => {
    const p = await made(`test -d deps || { ${setup}; }`, ["deps"]);
    changeGateState(p.G, (s) => void delete s.setup!.made);
    rmSync(join(p.G, "local.txt"));
    expect([await p.next(), p.there("deps/x", "local.txt"), p.runs()]).toMatchObject([{ why: "the last one was for other files" }, [true, true], 2]);
    expect(state(p)!.made!.sort()).toEqual(["deps/", "local.txt"]);
  }, LIMIT);

  test("the record of a version whose bash did not get the command as it stands: once more; of any other command: it counts", async () => {
    for (const [cmd, again] of [["mkdir -p deps && echo 'a\\\\b' > deps/x", IS_WIN], ["mkdir -p deps && echo 'a\\b' > deps/x", false]] as const) {
      const p = await made(cmd, ["deps/"]);
      changeGateState(p.G, (s) => void (s.setup!.command = p.c.setup)); // as such a version noted it
      await p.again();
      expect({ cmd, runs: p.runs() }).toEqual({ cmd, runs: again ? 2 : 1 });
      await p.again();
      expect({ cmd, runs: p.runs() }).toEqual({ cmd, runs: again ? 2 : 1 });
    }
  }, LIMIT);
});
