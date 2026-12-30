// ticket merge through the test cache (src/core/testcache.ts): with "tests", the cached steps are the gate — a pre run after a
// green vixtab test runs nothing, a locked re-run runs only the units whose inputs main changed, --full runs everything and
// refreshes the records, red is not pushed; merge.select's ignore still decides first. Without "tests", the test command's
// whole-tree key, also for a command after --, for that command only. Through the CLI, in throwaway repositories; the
// steps' runner records what it was given. Each test in a project of its own, side by side (a test that needs
// main's units green in the cache runs vixtab test on main first).
import { describe, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { TestStore } from "../src/core/testcache.ts";
import { type Out, concurrent, e2e, q } from "./e2e.ts";
import { DUR, re } from "./duration.ts";

const { root, git, vt, repo } = e2e("vixtab-mergecache-", {
  set: (root) => ({
    VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"),
    VIXTAB_MERGE_HEAVY: "0",
    VIXTAB_HEAVY_POLL_MS: "200", // vixtab test takes a slot of the pool (4): tests beside each other may wait for one
    // Stale values from a parent: the steps never see them.
    VIXTAB_SELECTION: "stale", VIXTAB_TESTED: "stale",
  }),
});
// Not problems: a wait for the lock, and the progress lines ("[merge T-001] tests-pre: started", "[test T-001] unit: started").
const problems = (err: string) => err.split("\n").filter((l) => l.trim() && !/^\s*… waiting for lock \S+ /.test(l) && !/^\[(merge|gate|test) [^\]]+\] /.test(l)).join("\n");

// The runner of every step: one JSON line per run with what it got. A file that contains FAIL fails it (exit 5). In a pre run,
// when <dir>/move.json exists, it first pushes that file to main from a clone (someone else merging meanwhile), then removes it.
const runner = join(root, "runner.ts");
writeFileSync(
  runner,
  `import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [log, step, ...files] = process.argv.slice(2);
const e = process.env;
appendFileSync(log, JSON.stringify({ step, files: files.map((f) => f.replace(/^\\.\\//, "")), phase: e.VIXTAB_PHASE ?? null,
  base: !!e.VIXTAB_BASE, changed: !!e.VIXTAB_CHANGED_FILES && existsSync(e.VIXTAB_CHANGED_FILES), selection: e.VIXTAB_SELECTION ?? null,
  tested: e.VIXTAB_TESTED ?? null }) + "\\n");
const move = join(dirname(log), "move.json");
if (e.VIXTAB_PHASE === "pre" && existsSync(move)) {
  const { clone, file, text } = JSON.parse(readFileSync(move, "utf8"));
  rmSync(move);
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", ...a], { cwd: clone, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) { console.error("git " + a.join(" ") + ": " + (r.signalCode ?? "exit " + r.exitCode) + ": " + r.stderr.toString()); process.exit(70); }
  };
  git("pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(dirname(join(clone, file)), { recursive: true });
  writeFileSync(join(clone, file), text);
  git("add", file);
  git("commit", "-q", "-m", "someone else: " + file);
  git("push", "-q", "origin", "HEAD:main");
}
process.exit(files.some((f) => readFileSync(f, "utf8").includes("FAIL")) ? 5 : 0);
`,
);
type Run = { step: string; files: string[]; phase: string | null; base: boolean; changed: boolean; selection: string | null; tested: string | null };

/** A throwaway project: origin, main checkout, its home and config, a clone for "someone else", a log for the runner. */
async function project(name: string, files: Record<string, string>, config: (log: string) => Record<string, unknown>) {
  const dir = join(root, name), log = join(dir, "runs.log");
  const P = await repo(dir, files), H = `${P}.vixtab`;
  expect((await vt(P, "init")).code).toBe(0);
  const cfgFile = join(H, "vixtab.config.json"), base = JSON.parse(readFileSync(cfgFile, "utf8"));
  const heavy = { slots: 4, mem: "512M" };
  const setConfig = (more: Record<string, unknown> = {}) => writeFileSync(cfgFile, JSON.stringify({ ...base, heavy, ...config(log), ...more }));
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
  const mainHead = async () => (await git(join(dir, "origin.git"), "rev-parse", "main")).trim();
  return { P, H, log, setConfig, worked, merged, runs, event, move, mainHead, clearLog: () => rmSync(log, { force: true }) };
}
type Project = Awaited<ReturnType<typeof project>>;

describe('with "tests": the cached steps are the gate', () => {
  // types: one unit over src/**; unit: one unit per test file, keyed on its imports.
  const stepsProject = (name: string) =>
    project(
      name,
      {
        "package.json": JSON.stringify({ name: "root", private: true }),
        "src/a.ts": "export const a = 1;\n",
        "src/b.ts": "export const b = 1;\n",
        "test/a.test.ts": 'import { a } from "../src/a";\n',
        "test/b.test.ts": 'import { b } from "../src/b";\n',
        "test/c.test.ts": "// on its own\n",
        "docs/guide.md": "guide\n",
      },
      (log) => ({
        tests: {
          steps: [
            { name: "types", run: `${q(process.execPath)} ${q(runner)} ${q(log)} types`, inputs: ["src/**"] },
            { name: "unit", run: `${q(process.execPath)} ${q(runner)} ${q(log)} unit {files}`, files: "test/**/*.test.ts", inputs: ["package.json"], after: [] },
          ],
        },
      }),
    );
  /**
   * A project of its own for each test. `green`: first every unit of main green in the cache (a vixtab test in the main
   * checkout: what the first test leaves for the ones after it), then the runner's log cleared.
   */
  const fresh = async (name: string, green = true) => {
    const p = await stepsProject(name);
    if (green) {
      const t = await vt(p.P, "test");
      expect([t.code, problems(t.err)]).toEqual([0, ""]);
      p.clearLog();
    }
    return p;
  };
  const steps = (p: Project) => p.runs().map((r) => [r.phase, r.step, r.files]);

  concurrent("a green vixtab test, then merge with main unchanged: the pre run runs nothing", async () => {
    const p = await fresh("steps-1", false);
    const { id, W } = await p.worked({ "src/b.ts": "export const b = 2;\n" });
    const t = await vt(W, "test");
    expect([t.code, problems(t.err)]).toEqual([0, ""]);
    expect(steps(p)).toEqual([[null, "types", []], [null, "unit", ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]]]);
    p.clearLog();
    const r = await p.merged(id);
    expect(p.runs()).toEqual([]);
    expect(r.out).toContain("tests: types already green, unit all 3 files already green on identical inputs");
    expect(r.out).toMatch(re`merge timings: wait-batch ${DUR}, tests-pre ${DUR} \(0\/4 run\), push ${DUR}`);
    expect(p.event(id, "merged").cache).toEqual({ pre: { ran: 0, cached: 4 }, locked: null });
  });

  concurrent("main moved in one source file during the pre run: the locked re-run runs only the units whose inputs it changed", async () => {
    const p = await fresh("steps-2");
    const { id } = await p.worked({ "src/b.ts": "export const b = 3;\n" });
    p.move("src/a.ts", "export const a = 2;\n");
    const r = await p.merged(id);
    // pre: types (src/b.ts) and test/b; locked: types (src/a.ts) and test/a — test/b passed in pre on identical inputs.
    expect(steps(p)).toEqual([["pre", "types", []], ["pre", "unit", ["test/b.test.ts"]], ["locked", "types", []], ["locked", "unit", ["test/a.test.ts"]]]);
    expect(p.runs().map((x) => [x.base, x.changed, x.selection])).toEqual(Array(4).fill([true, true, null]));
    expect(p.runs().map((x) => x.tested === null)).toEqual([true, true, false, false]);
    expect(r.out).toContain("tests: types to run, unit 1/3 files to run (2 already green on identical inputs)");
    expect(r.out).toMatch(/tests-pre \d+s \(2\/4 run\), tests-locked \d+s \(2\/4 run\)/);
    expect(p.event(id, "merged").cache).toEqual({ pre: { ran: 2, cached: 2 }, locked: { ran: 2, cached: 2 } });
  });

  concurrent("--full runs every unit, whatever is green, and refreshes the records", async () => {
    const p = await fresh("steps-3");
    const { id, W } = await p.worked({ "test/c.test.ts": "// on its own, v2\n" });
    expect((await vt(W, "test")).code).toBe(0);
    expect(steps(p)).toEqual([[null, "unit", ["test/c.test.ts"]]]);
    p.clearLog();
    const r = await p.merged(id, "--full");
    expect(steps(p)).toEqual([["pre", "types", []], ["pre", "unit", ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]]]);
    expect(r.out).toContain("unit 3/3 files to run (full run: the cache is not used)");
    expect(r.out).toMatch(/tests-pre \d+s \(4\/4 run\)/);
    const c = new TestStore(join(p.H, "test-cache")).list().find((x) => x.unit === "test/c.test.ts");
    expect(c).toMatchObject({ phase: "pre", ticket: id }); // the record vixtab test wrote, written again by the full run
  });

  concurrent("red: nothing pushed, the failed event says what ran and what was green", async () => {
    const p = await fresh("steps-4");
    const before = await p.mainHead();
    const { id } = await p.worked({ "test/b.test.ts": 'import { b } from "../src/b";\n// FAIL\n' });
    const r = await vt(p.P, "ticket", "merge", id);
    expect(r.code).toBe(5);
    expect(r.err).toContain("Tests failed (exit 5)");
    expect(await p.mainHead()).toBe(before);
    // Red, and red again alone on the same commit: not a flaky test.
    expect(steps(p)).toEqual([["pre", "unit", ["test/b.test.ts"]], ["pre", "unit", ["test/b.test.ts"]]]);
    expect(p.event(id, "failed").cache).toEqual({ pre: { ran: 1, cached: 3 }, locked: null });
    expect((await vt(p.P, "ticket", "release", id)).code).toBe(0);
  });

  concurrent("merge.select: ignored files only still run nothing; a full selection runs the cached steps and is not a green full run", async () => {
    const p = await fresh("steps-5");
    const fullRun = join(p.H, "locks", "merge-main.full-run.json");
    rmSync(fullRun, { force: true });
    p.setConfig({ merge: { select: { ignore: ["docs/**"] } } });
    try {
      const docs = await p.worked({ "docs/more.md": "more\n" });
      const r = await p.merged(docs.id);
      expect(r.out).toContain("tests: skipped, docs only (1 file)");
      expect(r.out).not.toContain("tests: types");
      expect(p.runs()).toEqual([]);
      const code = await p.worked({ "src/b.ts": "export const b = 4;\n" });
      const r2 = await p.merged(code.id);
      expect(r2.out).toContain("tests: full (");
      expect(r2.out).toContain("tests: types to run, unit 1/3 files to run (2 already green on identical inputs)");
      expect(steps(p)).toEqual([["pre", "types", []], ["pre", "unit", ["test/b.test.ts"]]]);
      expect(p.runs().map((x) => x.selection)).toEqual(["full", "full"]);
      expect(r2.out).toMatch(/tests-pre \d+s \(full, 2\/4 run\)/);
      expect(existsSync(fullRun)).toBe(false); // units came from the cache: not a full run
      expect(p.event(code.id, "merged").selection.pre).toMatchObject({ kind: "full" });
    } finally {
      p.setConfig();
    }
  });

  concurrent("vixtab gate --full: every unit of main runs, the records are refreshed, the full run is recorded", async () => {
    const p = await stepsProject("steps-gate");
    const fullRun = join(p.H, "locks", "merge-main.full-run.json");
    rmSync(fullRun, { force: true });
    p.setConfig({ merge: { select: { ignore: ["docs/**"] } } });
    try {
      const r = await vt(p.P, "gate", "--full");
      expect([r.code, problems(r.err)]).toEqual([0, ""]);
      expect(r.out).toContain("tests: full (vixtab gate --full)");
      expect(r.out).toContain("tests: types to run (full run), unit 3/3 files to run (full run: the cache is not used)");
      expect(steps(p)).toEqual([["pre", "types", []], ["pre", "unit", ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]]]);
      expect(JSON.parse(readFileSync(fullRun, "utf8")).sha).toBe(await p.mainHead());
      expect(new TestStore(join(p.H, "test-cache")).list()[0]).toMatchObject({ phase: "pre", worktree: expect.stringMatching(/\/gate-[^/]+$/) });
    } finally {
      p.setConfig();
    }
  });
});

describe('without "tests": the test command keyed on the whole tree', () => {
  // Each test in a project of its own.
  const treeProject = async (name: string) => {
    const p = await project(name, { "x.txt": "0\n" }, (log) => ({ test: `${q(process.execPath)} ${q(runner)} ${q(log)} whole` }));
    return { ...p, configured: () => JSON.parse(readFileSync(join(p.H, "vixtab.config.json"), "utf8")).test as string };
  };

  concurrent("merge on the tree vixtab test just found green runs nothing; a new tree runs and is recorded", async () => {
    const p = await treeProject("tree-1");
    const { id, W } = await p.worked({ "x.txt": "1\n" });
    expect((await vt(W, "test")).code).toBe(0);
    p.clearLog();
    const r = await p.merged(id);
    expect(p.runs()).toEqual([]);
    expect(r.out).toMatch(/tests: already green on this exact tree \(T-001, \d+s ago\) — not run again/);
    expect(r.out).toMatch(/tests-pre \d+s \(already green\)/);
    expect(p.event(id, "merged").cache).toEqual({ pre: { ran: 0, cached: 1 }, locked: null });
    // No vixtab test first: the pre run runs, its green is recorded for this tree.
    const two = await p.worked({ "x.txt": "2\n" });
    const r2 = await p.merged(two.id);
    expect(p.runs().map((x) => [x.phase, x.step])).toEqual([["pre", "whole"]]);
    expect(r2.out).not.toContain("already green");
    expect(p.event(two.id, "merged").cache).toEqual({ pre: { ran: 1, cached: 0 }, locked: null });
    expect(new TestStore(join(p.H, "test-cache")).list()[0]).toMatchObject({ step: "tests", phase: "pre", ticket: two.id });
  });

  concurrent("a command after -- has a key of its own: green for test does not skip it; the same command line does", async () => {
    const p = await treeProject("tree-2");
    const { id, W } = await p.worked({ "x.txt": "3\n" });
    expect((await vt(W, "test")).code).toBe(0);
    p.clearLog();
    await p.merged(id, "--", process.execPath, runner, p.log, "other");
    expect(p.runs().map((x) => [x.phase, x.step])).toEqual([["pre", "other"]]);
    const two = await p.worked({ "x.txt": "4\n" });
    expect((await vt(two.W, "test")).code).toBe(0);
    p.clearLog();
    const r = await p.merged(two.id, "--", p.configured());
    expect(p.runs()).toEqual([]);
    expect(r.out).toContain("tests: already green on this exact tree");
  });

  concurrent("--full runs the command on a tree already green", async () => {
    const p = await treeProject("tree-3");
    const { id, W } = await p.worked({ "x.txt": "5\n" });
    expect((await vt(W, "test")).code).toBe(0);
    p.clearLog();
    const r = await p.merged(id, "--full");
    expect(p.runs().map((x) => [x.phase, x.step])).toEqual([["pre", "whole"]]);
    expect(r.out).not.toContain("already green");
  });
});
