// The gate worktree and merge.final: the merge worker tests in <home>/wt-merge (checked out at the commit it pushes, cleaned except
// merge.gateKeep, set up on first use and when a lockfile changed), with merge.gateWorktree from the first merge on; without it a
// ticket that waits alone is tested in its own worktree until a run was green there (batch-checkout.test.ts). merge.final runs
// after green tests, not for a change that needs none, and red is not pushed. Through the CLI, in throwaway repositories; one runner
// plays the test command, merge.final and the setup and records what it saw. The gate worktree's tests build on each other (one project, in
// order); the others have a project each; both run beside each other.
import { describe, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { loadConfig } from "../src/core/config.ts";
import { readEvents } from "../src/core/events.ts";
import { type Out, concurrent, e2e, inOrder, q, slash } from "./e2e.ts";
import { printed } from "./printed.ts";

const { root, sh, git, vt, repo } = e2e("vixtab-mergegate-", {
  set: (root) => ({
    VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"),
    VIXTAB_MERGE_HEAVY: "0",
    // A stale value from a parent: only merge.final's run sees VIXTAB_FINAL.
    VIXTAB_FINAL: "stale",
  }),
});
const problems = (err: string) => err.split("\n").filter((l) => l.trim() && !/^\s*… waiting for lock \S+ /.test(l) && !/^\[(merge|gate|test) [^\]]+\] /.test(l)).join("\n");
/** A path as the runner prints it (its cwd: long form, forward slashes), for comparing. */
const key = (p: string) => slash(p).toLowerCase();

// The runner: `<log> test|final|setup`. One JSON line per run with what it saw. In the gate worktree a test run then leaves
// files behind (kept and cleaned folders, a stray file, a change to a tracked file) for the next run to look for. A file
// fail-<what> next to the log makes it fail (exit 7), a file hang-<what> makes it sleep 2 minutes. In a pre run, when move.json is next to the log, it first pushes that
// file to main from a clone (someone else merging meanwhile, so the locked phase tests again), then removes it.
const runner = join(root, "runner.ts");
writeFileSync(
  runner,
  `import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
const [log, what] = process.argv.slice(2);
const e = process.env, dir = dirname(log);
const run = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) { console.error("git " + a.join(" ") + ": " + (r.signalCode ?? "exit " + r.exitCode) + ": " + r.stderr.toString()); process.exit(70); }
  return r.stdout.toString().trim();
};
const move = join(dir, "move.json");
if (what === "test" && e.VIXTAB_PHASE === "pre" && existsSync(move)) {
  const { clone, file, text } = JSON.parse(readFileSync(move, "utf8"));
  rmSync(move);
  run(clone, "pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(dirname(join(clone, file)), { recursive: true });
  writeFileSync(join(clone, file), text);
  run(clone, "add", file);
  run(clone, "commit", "-q", "-m", "someone else: " + file);
  run(clone, "push", "-q", "origin", "HEAD:main");
}
const cwd = realpathSync.native(process.cwd()).replace(/\\\\/g, "/");
appendFileSync(log, JSON.stringify({
  what, phase: e.VIXTAB_PHASE ?? null, final: e.VIXTAB_FINAL ?? null, cwd, head: run(".", "rev-parse", "HEAD"),
  worktree: e.VIXTAB_WORKTREE ? realpathSync.native(e.VIXTAB_WORKTREE).replace(/\\\\/g, "/") : null, tested: e.VIXTAB_TESTED ?? null,
  changed: e.VIXTAB_CHANGED_FILES && existsSync(e.VIXTAB_CHANGED_FILES) ? readFileSync(e.VIXTAB_CHANGED_FILES, "utf8").split("\\n").filter(Boolean) : null,
  target: existsSync("target/keep"), modules: existsSync("node_modules/keep"), build: existsSync("build/drop"), stray: existsSync("stray.txt"),
  a: readFileSync("a.txt", "utf8"), lock: existsSync("bun.lock") ? readFileSync("bun.lock", "utf8").trim() : null,
}) + "\\n");
if (what === "test" && basename(cwd) === "wt-merge") {
  for (const [f, t] of [["target/keep", "x"], ["node_modules/keep", "x"], ["build/drop", "x"], ["stray.txt", "x"]]) {
    if (dirname(f) !== ".") mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, t);
  }
  writeFileSync("a.txt", readFileSync("a.txt", "utf8") + "dirty\\n");
}
if (existsSync(join(dir, "hang-" + what))) await Bun.sleep(120_000);
process.exit(existsSync(join(dir, "fail-" + what)) ? 7 : 0);
`,
);
type Run = {
  what: string; phase: string | null; final: string | null; cwd: string; head: string; worktree: string | null; tested: string | null;
  changed: string[] | null; target: boolean; modules: boolean; build: boolean; stray: boolean; a: string; lock: string | null;
};

/** A throwaway project: origin, main checkout, its home and config, a clone for "someone else", a log for the runner. */
async function project(name: string, config: (cmd: (what: string) => string) => Record<string, unknown>) {
  const dir = join(root, name), log = join(dir, "runs.log");
  const cmd = (what: string) => `${q(process.execPath)} ${q(runner)} ${q(log)} ${what}`;
  const files: Record<string, string> = { "a.txt": "a\n", "bun.lock": "lock 1\n", ".gitignore": "target/\nnode_modules/\nbuild/\n", "src/x.txt": "x\n", "docs/guide.md": "guide\n" };
  const P = await repo(dir, files), H = `${P}.vixtab`;
  expect((await vt(P, "init")).code).toBe(0);
  const cfgFile = join(H, "vixtab.config.json"), base = JSON.parse(readFileSync(cfgFile, "utf8"));
  const heavy = { slots: 4, mem: "512M" };
  const setConfig = (more: Record<string, unknown> = {}) => writeFileSync(cfgFile, JSON.stringify({ ...base, setup: "", heavy, test: cmd("test"), ...config(cmd), ...more }));
  setConfig();
  const clone = join(dir, "clone");
  await git(dir, "clone", "-q", "origin.git", "clone");
  await git(clone, "config", "user.name", "Other");
  await git(clone, "config", "user.email", "other@example.invalid");
  let n = 0;
  /** A new ticket, claimed, with `changes` committed and its Answer written. */
  const worked = async (changes: Record<string, string>): Promise<{ id: string; W: string }> => {
    const id = `T-${String(++n).padStart(3, "0")}`;
    expect((await vt(P, "ticket", "new", `Work ${id}`)).code).toBe(0);
    expect((await vt(P, "ticket", "claim", id, "--as", `S-${id}`)).code).toBe(0);
    const W = join(H, `wt-${id}`);
    for (const [f, t] of Object.entries(changes)) {
      mkdirSync(join(W, f, ".."), { recursive: true });
      writeFileSync(join(W, f), t);
      await git(W, "add", f);
    }
    await git(W, "commit", "-q", "-m", `work of ${id}`);
    const board = join(H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
    writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
    return { id, W };
  };
  const merged = async (id: string, ...flags: string[]): Promise<Out> => {
    const r = await vt(P, "ticket", "merge", id, ...flags);
    expect([r.code, problems(r.err), r.code ? r.out : ""]).toEqual([0, "", ""]);
    const d = await vt(P, "ticket", "done", id);
    expect([d.code, d.code ? d.out + d.err : ""]).toEqual([0, ""]);
    return r;
  };
  const runs = (): Run[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const event = (id: string, type: string) => readEvents(H).find((e) => e.id === id && e.type === type) as Record<string, any>;
  const move = (file: string, text: string) => writeFileSync(join(dir, "move.json"), JSON.stringify({ clone, file, text }));
  const failing = (what: string, on: boolean, how = "fail") => (on ? writeFileSync(join(dir, `${how}-${what}`), "") : rmSync(join(dir, `${how}-${what}`), { force: true }));
  const mainHead = async () => (await git(join(dir, "origin.git"), "rev-parse", "main")).trim();
  return { P, H, G: join(H, "wt-merge"), log, setConfig, worked, merged, runs, event, move, failing, mainHead, clearLog: () => rmSync(log, { force: true }) };
}
type Project = Awaited<ReturnType<typeof project>>;

describe("merge.gateWorktree: the tests run in <home>/wt-merge at the commit that is pushed", () => {
  // Each test finds the gate worktree as the ones before it left it: one project, in order.
  let made: Promise<Project> | null = null;
  /** The shared project, its runner's log cleared. */
  const fresh = async () => {
    const p = await (made ??= project("gate", (cmd) => ({ setup: cmd("setup"), merge: { gateWorktree: true, final: cmd("final") } })));
    p.clearLog();
    return p;
  };
  const seen = (p: Project) => p.runs().map((r) => [r.what, r.phase, key(r.cwd) === key(p.G) ? "gate" : "ticket"]);
  const step = inOrder();
  const log = (p: Project) => readFileSync(join(p.H, "logs", "merge.log"), "utf8"); // the merge worker's

  step("first merge: setup on first use, the tests and merge.final in wt-merge; main moved meanwhile: both again, at the commit pushed", async () => {
    const p = await fresh();
    const { id, W } = await p.worked({ "src/one.txt": "one\n" });
    p.move("other/one.txt", "one\n");
    const r = await p.merged(id);
    // The setup too, as it may read any file.
    expect(seen(p)).toEqual([["setup", null, "gate"], ["test", "pre", "gate"], ["final", "pre", "gate"], ["setup", null, "gate"], ["test", "locked", "gate"], ["final", "locked", "gate"]]);
    const [, pre, , , locked, fin] = p.runs();
    const main = await p.mainHead();
    expect([locked.head, fin.head]).toEqual([main, main]);
    expect(locked.tested).toBe(pre.head);
    expect([locked.worktree, fin.worktree].map((x) => key(x!))).toEqual([key(p.G), key(p.G)]);
    expect(locked.changed).toEqual(["src/one.txt"]);
    expect([pre.final, locked.final, fin.final]).toEqual([null, null, "1"]);
    expect(log(p)).toMatch(/== Gate worktree .*wt-merge: created at [0-9a-f]{10}/);
    expect(log(p)).toContain("== Setup in the gate worktree (no green setup recorded): ");
    expect(r.out).toMatch(/wait-batch \d+s, setup \d+s, tests-pre \d+s, tests-locked \d+s, final \d+s, push \d+s/);
    expect(p.event(id, "merged").timings).toMatchObject({ setup: expect.any(Number), final: expect.any(Number) });
    expect(existsSync(W)).toBe(false);
  });

  step("second merge: kept folders survive, the rest is cleaned, the tracked file reset, and the tests that change it are said; main unchanged: one run", async () => {
    const p = await fresh();
    const { id } = await p.worked({ "src/two.txt": "two\n" });
    const r = await p.merged(id);
    expect(seen(p)).toEqual([["setup", null, "gate"], ["test", "pre", "gate"], ["final", "pre", "gate"]]);
    const [, run] = p.runs();
    expect([run.target, run.modules, run.build, run.stray, run.a]).toEqual([true, true, false, false, "a\n"]);
    expect(run.head).toBe(await p.mainHead());
    expect(log(p)).toContain("checked out and cleaned at");
    expect(log(p)).toContain("== Setup in the gate worktree (the last one was for other files): ");
    expect(r.out).toContain("tests: they changed files that git holds (a.txt); main gets them as they are committed");
    expect(r.out).toMatch(/wait-batch \d+s, setup \d+s, tests-pre \d+s, final \d+s, push/);
  });

  step("a red merge.final is not pushed; merged again as it is: no setup, as that was green on the same files", async () => {
    const p = await fresh();
    const { id } = await p.worked({ "bun.lock": "lock 2\n" });
    p.failing("final", true);
    const before = await p.mainHead();
    const red = await vt(p.P, "ticket", "merge", id);
    expect(red.code).toBe(7);
    expect(red.out + red.err).toContain("Tests failed (merge.final, exit 7) — NOT pushed to main.");
    expect(await p.mainHead()).toBe(before);
    expect(seen(p)).toEqual([["setup", null, "gate"], ["test", "pre", "gate"], ["final", "pre", "gate"]]);
    expect(p.runs()[0].lock).toBe("lock 2");
    p.failing("final", false);
    p.clearLog();
    const r = await p.merged(id);
    // The tests run again: they changed a tracked file, so their green was not recorded.
    expect(r.out).toMatch(/wait-batch \d+s, tests-pre \d+s, final/);
    expect(seen(p)).toEqual([["test", "pre", "gate"], ["final", "pre", "gate"]]);
  });

  step("worktree list shows wt-merge, prune keeps it and its build folders; doctor reports it", async () => {
    const p = await fresh();
    const l = await vt(p.P, "worktree", "list");
    expect(l.code).toBe(0);
    expect(l.out).toMatch(/wt-merge .*keep: the gate worktree of the merges/);
    const json = printed(await vt(p.P, "worktree", "list", "--json"));
    expect(json.worktrees.find((w: any) => key(w.folder) === key(p.G))).toMatchObject({ id: null, leftover: false });
    const dry = await vt(p.P, "worktree", "prune", "--build", "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out).not.toMatch(/--build would delete.*wt-merge/);
    const pr = await vt(p.P, "worktree", "prune", "--build");
    expect(pr.code).toBe(0);
    expect([existsSync(p.G), existsSync(join(p.G, "target", "keep"))]).toEqual([true, true]);
    const code = `import { loadConfig } from ${JSON.stringify(slash(join(import.meta.dir, "..", "src", "core", "config.ts")))};
import { gateWorktreeCheck } from ${JSON.stringify(slash(join(import.meta.dir, "..", "src", "commands", "worktree.ts")))};
console.log(JSON.stringify(gateWorktreeCheck(loadConfig(), true)));`;
    const d = await sh([process.execPath, "-e", code], p.P);
    expect(d.code).toBe(0);
    const check = printed(d);
    expect(check.status).toBe("OK");
    expect(check.detail).toMatch(/wt-merge: .*target .*, last used .* ago by T-003 at [0-9a-f]{10}, setup .* ago/);
  });
});

describe("merge.final without the gate worktree", () => {
  // Each test in a project of its own.
  const finalProject = (name: string) => project(name, (cmd) => ({ merge: { final: cmd("final"), select: { ignore: ["docs/**"] } } }));
  const seen = (p: Project) => p.runs().map((r) => [r.what, r.phase, r.final]);

  concurrent("runs in the ticket's worktree after its tests; no wt-merge", async () => {
    const p = await finalProject("final-1");
    const { id, W } = await p.worked({ "src/one.txt": "one\n" });
    const r = await p.merged(id);
    expect(seen(p)).toEqual([["test", "pre", null], ["final", "pre", "1"]]);
    expect(key(p.runs()[1].cwd)).toBe(key(W));
    expect(r.out).toMatch(/tests-pre \d+s \(full\), final \d+s, push/);
    expect(existsSync(p.G)).toBe(false);
  });

  concurrent("main moved only in ignored files: neither the tests nor merge.final run again", async () => {
    const p = await finalProject("final-2");
    const { id } = await p.worked({ "src/two.txt": "two\n" });
    p.move("docs/new.md", "new\n");
    const r = await p.merged(id);
    expect(seen(p)).toEqual([["test", "pre", null], ["final", "pre", "1"]]);
    expect(r.out).toMatch(/tests-pre \d+s \(full\), tests-locked \d+s \(skipped\), final \d+s, push/);
  });

  concurrent("main moved in a source file: the tests under the merge lock, then merge.final again", async () => {
    const p = await finalProject("final-3");
    const { id } = await p.worked({ "src/three.txt": "three\n" });
    p.move("src/other.txt", "other\n");
    await p.merged(id);
    expect(seen(p)).toEqual([["test", "pre", null], ["final", "pre", "1"], ["test", "locked", null], ["final", "locked", "1"]]);
  });

  concurrent("a docs-only change: no tests and no merge.final", async () => {
    const p = await finalProject("final-4");
    const { id } = await p.worked({ "docs/guide.md": "guide 2\n" });
    const r = await p.merged(id);
    expect(seen(p)).toEqual([]);
    expect(r.out).toMatch(/tests-pre \d+s \(skipped\), push/);
  });

  concurrent("red or timed out: not pushed", async () => {
    const p = await finalProject("final-5");
    const { id } = await p.worked({ "src/four.txt": "four\n" });
    p.failing("final", true);
    const before = await p.mainHead();
    const r = await vt(p.P, "ticket", "merge", id);
    expect(r.code).toBe(7);
    expect(await p.mainHead()).toBe(before);
    expect(p.event(id, "failed")).toMatchObject({ reason: "tests-failed", code: 7 });
    p.failing("final", false);
    p.failing("final", true, "hang");
    const slow = await vt(p.P, "ticket", "merge", id, "--test-timeout", "10s");
    expect(slow.code).toBe(124);
    expect(slow.out + slow.err).toContain("Tests timed out after 10s (merge.final) — NOT pushed to main.");
    expect(await p.mainHead()).toBe(before);
    expect(readEvents(p.H).filter((e) => e.id === id && e.type === "failed").at(-1)).toMatchObject({ reason: "timeout", code: 124 });
    p.failing("final", false, "hang");
    await p.merged(id);
    expect(await p.mainHead()).not.toBe(before);
  });
});

concurrent("merge.final: what it says of the steps it builds on is kept apart from saying nothing", async () => {
  const p = await project("final-config", () => ({}));
  for (const [final, is] of [["true", { run: "true" }], [{ run: "true" }, { run: "true" }], [{ run: "true", after: [] }, { run: "true", after: [] }], [{ run: "true", after: "tests" }, { run: "true", after: ["tests"] }]] as const) {
    p.setConfig({ merge: { final } });
    expect(loadConfig(p.P).merge.final).toEqual(is as { run: string });
  }
});

concurrent("merge.gateWorktree, merge.gateKeep and merge.final are checked (exit 2)", async () => {
  const p = await project("config", () => ({}));
  for (const [bad, msg] of [
    [{ gateWorktree: "yes" }, "merge.gateWorktree must be true or false"],
    [{ gateKeep: ["../out"] }, "merge.gateKeep must be a list of globs"],
    [{ gateKeep: "target" }, "merge.gateKeep must be a list of globs"],
    [{ final: "" }, "merge.final must be a command"],
    [{ final: { after: ["tests"] } }, "merge.final must be a command"],
    [{ final: { run: "true", befor: "tests" } }, "merge.final must be a command"],
    [{ final: { run: "true", after: null } }, "merge.final must be a command"], // not the same as [], nothing
    [{ final: { run: "true", after: ["build"] } }, 'merge.final.after: "build" is not a step of tests (tests)'],
  ] as const) {
    p.setConfig({ merge: bad });
    const r = await vt(p.P, "ticket", "list");
    expect([r.code, r.err]).toEqual([2, expect.stringContaining(msg)]);
  }
});
