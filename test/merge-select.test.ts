// ticket merge with merge.select (the selective gate): what each test run runs and why, the variables, the skipped locked
// re-run, --full, vixtab gate --explain | --full and the full run's record, and the config's checks. Through the CLI, in
// throwaway repositories with a small workspace (one per test, side by side); the "test command" is a small script that
// records what it saw.
import { describe, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { type Out, concurrent, e2e, slash } from "./e2e.ts";
import { DUR, re } from "./duration.ts";

const { root, git, vt, repo } = e2e("vixtab-mergeselect-", {
  set: {
    VIXTAB_MERGE_HEAVY: "0",
    // Stale values from a parent: a test run never sees them.
    VIXTAB_SELECTION: "stale", VIXTAB_AFFECTED_PACKAGES: "stale", VIXTAB_AFFECTED_DIRS: "stale",
  },
});
// Not problems: the line of a wait for the lock, and the progress lines (a phase starts: "[merge T-001] tests-pre: started").
const problems = (err: string) => err.split("\n").filter((l) => l.trim() && !/^\s*… waiting for lock \S+ /.test(l) && !/^\[(merge|gate) [^\]]+\] /.test(l)).join("\n");

// The test command: one JSON line per run with what it saw. In a pre run, when <dir>/move.json exists, it first pushes that
// file to main from a clone (someone else merging meanwhile), then removes it.
const gate = join(root, "gate.ts");
writeFileSync(
  gate,
  `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
const [log, mode, ...args] = process.argv.slice(2);
const e = process.env;
appendFileSync(log, JSON.stringify({ mode, args, phase: e.VIXTAB_PHASE ?? null, selection: e.VIXTAB_SELECTION ?? null,
  packages: e.VIXTAB_AFFECTED_PACKAGES ?? null, dirs: e.VIXTAB_AFFECTED_DIRS ?? null, cwd: process.cwd() }) + "\\n");
const move = join(dirname(log), "move.json");
if (e.VIXTAB_PHASE === "pre" && existsSync(move)) {
  const { clone, file } = JSON.parse(readFileSync(move, "utf8"));
  rmSync(move);
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", ...a], { cwd: clone, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) { console.error("git " + a.join(" ") + ": " + (r.signalCode ?? "exit " + r.exitCode) + ": " + r.stderr.toString()); process.exit(70); }
  };
  git("pull", "-q", "--ff-only", "origin", "main");
  mkdirSync(dirname(join(clone, file)), { recursive: true });
  writeFileSync(join(clone, file), "moved\\n");
  git("add", file);
  git("commit", "-q", "-m", "someone else: " + file);
  git("push", "-q", "origin", "HEAD:main");
}
process.exit(mode === "red" ? 5 : 0);
`,
);
type Run = { mode: string; args: string[]; phase: string | null; selection: string | null; packages: string | null; dirs: string | null; cwd: string };

/**
 * A throwaway project: a ← b (b depends on a); c; d. The root package.json and bun.lock are in `full`. merge.select is set
 * (`select`).
 */
async function project(name: string) {
  const dir = join(root, name), origin = join(dir, "origin.git"), log = join(dir, "runs.log");
  const P = await repo(dir, {
    "README.md": "# Demo\n",
    "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
    "bun.lock": "lock\n",
    "docs/guide.md": "guide\n",
    "packages/a/package.json": JSON.stringify({ name: "a" }),
    "packages/b/package.json": JSON.stringify({ name: "b", dependencies: { a: "workspace:*" } }),
    "packages/c/package.json": JSON.stringify({ name: "c" }),
    "packages/d/package.json": JSON.stringify({ name: "d" }),
  });
  const H = `${P}.vixtab`;
  expect((await vt(P, "init")).code).toBe(0);
  const cfgFile = join(H, "vixtab.config.json"), fullRun = join(H, "locks", "merge-main.full-run.json");
  const baseConfig = { ...JSON.parse(readFileSync(cfgFile, "utf8")), setup: "" }; // init's install command: this bun.lock is not one
  const select = {
    ignore: ["docs/**", "**/*.md"],
    full: ["bun.lock", "package.json"],
    workspace: ".",
    owners: { "content/**": ["c"] },
    affected: `'${slash(process.execPath)}' '${slash(gate)}' '${slash(log)}' affected {packages} {packages:-p}`,
  };
  const setSelect = (s: Record<string, unknown> | null) => writeFileSync(cfgFile, JSON.stringify({ ...baseConfig, ...(s ? { merge: { select: s } } : {}) }));
  const mainHead = async () => (await git(origin, "rev-parse", "main")).trim();
  const record = () => (existsSync(fullRun) ? JSON.parse(readFileSync(fullRun, "utf8")) : null);
  setSelect(select);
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
    expect([r.code, problems(r.err)]).toEqual([0, ""]);
    const d = await vt(P, "ticket", "done", id);
    expect([d.code, d.code ? d.out + d.err : ""]).toEqual([0, ""]);
    return r;
  };
  /** Someone else's push of `file` to main from a clone, done by the test command at the start of the next pre run. */
  const moveDuringPre = async (file: string) => {
    const clone = join(dir, "clone");
    await git(dir, "clone", "-q", "origin.git", "clone");
    await git(clone, "config", "user.name", "Other");
    await git(clone, "config", "user.email", "other@example.invalid");
    writeFileSync(join(dir, "move.json"), JSON.stringify({ clone, file }));
  };
  const runs = (): Run[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const events = (id: string) => readEvents(H).filter((e) => e.id === id);
  return {
    P, H, origin, log, select, fullRun, setSelect, mainHead, record, worked, merged, moveDuringPre, runs, events,
    gateCmd: (mode = "ok") => ["--", process.execPath, gate, log, mode],
    mergedEvent: (id: string) => events(id).find((e) => e.type === "merged") as Record<string, any>,
  };
}

describe("ticket merge with merge.select", () => {
  concurrent("a change in package a: the affected command with {packages} = a b, {packages:-p} = -p a -p b and the variables, on the first merge too", async () => {
    const p = await project("affected");
    const { id } = await p.worked({ "packages/a/src/x.ts": "x\n", "docs/a.md": "a\n" });
    const r = await p.merged(id, ...p.gateCmd());
    expect(r.out).toContain("tests: affected 2/4 packages (a, b) from 2 changed files");
    expect(p.runs()).toEqual([
      { mode: "affected", args: ["a", "b", "-p", "a", "-p", "b"], phase: "pre", selection: "affected", packages: "a\nb", dirs: "packages/a\npackages/b", cwd: expect.any(String) },
    ]);
    expect(r.out).toMatch(/tests-pre \d+s \(affected 2\/4\)/);
    expect(p.mergedEvent(id).selection.pre).toEqual({ kind: "affected", reason: "1 changed package and their dependents", files: 2, packages: ["a", "b"], total: 4 });
    expect(p.record()).toBeNull(); // only vixtab gate --full records one
  });

  concurrent("an owners glob and an ignored file inside a package count for their packages", async () => {
    const p = await project("owners");
    const { id } = await p.worked({ "content/data.json": "{}\n", "packages/d/README.md": "d\n" });
    const r = await p.merged(id, ...p.gateCmd());
    expect(r.out).toContain("tests: affected 2/4 packages (c, d) from 2 changed files");
    expect(p.runs().map((x) => x.args)).toEqual([["c", "d", "-p", "c", "-p", "d"]]);
  });

  concurrent("docs only: no tests; with merge.select.docs, the docs command", async () => {
    const p = await project("docs");
    const { id } = await p.worked({ "docs/more.md": "more\n" });
    const r = await p.merged(id, ...p.gateCmd());
    expect(r.out).toContain("tests: skipped, docs only (1 file)");
    expect(r.out).not.toContain("== Tests");
    expect(r.out).toMatch(/tests-pre \d+s \(skipped\)/);
    expect(p.runs()).toEqual([]);
    p.setSelect({ ...p.select, docs: `'${slash(process.execPath)}' '${slash(gate)}' '${slash(p.log)}' docs` });
    const two = await p.worked({ "docs/again.md": "again\n" });
    const r2 = await p.merged(two.id, ...p.gateCmd());
    expect(r2.out).toContain("tests: docs check (1 file)");
    expect(p.runs().map((x) => [x.mode, x.selection, x.packages])).toEqual([["docs", "docs", null]]);
    p.setSelect(p.select);
  });

  concurrent("bun.lock changed: full; --full: full for this merge", async () => {
    const p = await project("lockfile");
    const { id } = await p.worked({ "bun.lock": "lock 2\n", "packages/a/y.ts": "y\n" });
    const r = await p.merged(id, ...p.gateCmd());
    expect(r.out).toContain("tests: full (bun.lock changed)");
    expect(p.runs().map((x) => [x.mode, x.selection])).toEqual([["ok", "full"]]);
    const two = await p.worked({ "packages/c/y.ts": "y\n" });
    const r2 = await p.merged(two.id, "--full", ...p.gateCmd());
    expect(r2.out).toContain("tests: full (--full)");
    expect(p.runs().map((x) => [x.mode, x.selection])).toEqual([["ok", "full"], ["ok", "full"]]);
  });

  concurrent("main moved only in ignored files while the pre run tested: the locked re-run is skipped", async () => {
    const p = await project("moved-docs");
    const { id } = await p.worked({ "packages/c/z.ts": "z\n" });
    await p.moveDuringPre("docs/moved.md");
    const r = await p.merged(id, ...p.gateCmd());
    expect(p.runs().map((x) => [x.mode, x.phase])).toEqual([["affected", "pre"]]);
    expect(r.out).toContain("tests: skipped, main moved only in ignored files (1 file)");
    expect(r.out).toMatch(/tests-pre \d+s \(affected 1\/4\), tests-locked \d+s \(skipped\), push/);
    expect(p.mergedEvent(id).selection.locked).toEqual({ kind: "skip", reason: "main moved only in ignored files", files: 1 });
    expect(await git(p.origin, "show", "main:docs/moved.md")).toBe("moved\n");
  });

  concurrent("main moved in another package: the locked re-run tests both changes together, not everything", async () => {
    const p = await project("moved-package");
    const { id } = await p.worked({ "packages/c/w.ts": "w\n" });
    await p.moveDuringPre("packages/a/moved.ts");
    const r = await p.merged(id, ...p.gateCmd());
    expect(p.runs().map((x) => [x.phase, x.args.join(" ")])).toEqual([["pre", "c -p c"], ["locked", "a b c -p a -p b -p c"]]);
    expect(r.out).toContain("tests: affected 3/4 packages (a, b, c) from 2 changed files");
    expect(r.out).toMatch(/tests-locked \d+s \(affected 3\/4\)/);
  });

  concurrent("fullAfterHours of an older config: no effect, said by vixtab gate --explain and vixtab doctor", async () => {
    const p = await project("periodic");
    p.setSelect({ ...p.select, fullAfterHours: 1 });
    const { id } = await p.worked({ "packages/d/v.ts": "v\n" });
    expect((await vt(p.P, "gate", "--explain", id)).out).toContain("Note: merge.select.fullAfterHours has no effect any more");
    expect((await vt(p.P, "doctor")).out).toMatch(/WARN\s+config\s+merge\.select\.fullAfterHours has no effect any more/);
    expect((await p.merged(id, ...p.gateCmd())).out).toContain("tests: affected 1/4 packages (d) from 1 changed file");
  });

  concurrent("a package.json that cannot be read: full, with why (never fewer tests)", async () => {
    const p = await project("broken");
    const { id } = await p.worked({ "packages/d/package.json": "{ broken" });
    const r = await p.merged(id, ...p.gateCmd());
    expect(r.out).toContain("tests: full (selection failed: packages/d/package.json: invalid JSON");
    expect(p.runs().map((x) => x.selection)).toEqual(["full"]);
    const fix = await p.worked({ "packages/d/package.json": JSON.stringify({ name: "d" }) });
    await p.merged(fix.id, ...p.gateCmd());
  });

  concurrent("without merge.select: as before — no selection line, no variables (stale ones removed), no record", async () => {
    const p = await project("no-select");
    p.setSelect(null);
    rmSync(p.fullRun, { force: true });
    const { id } = await p.worked({ "packages/a/t.ts": "t\n" });
    const r = await p.merged(id, ...p.gateCmd());
    expect(r.out).not.toContain("tests:");
    expect(p.runs().map((x) => [x.mode, x.selection, x.packages, x.dirs])).toEqual([["ok", null, null, null]]);
    expect(r.out).toMatch(re`merge timings: wait-batch ${DUR}, tests-pre ${DUR}, push ${DUR}, total ${DUR}`);
    expect(p.mergedEvent(id).selection).toBeUndefined();
    expect(existsSync(p.fullRun)).toBe(false);
    p.setSelect(p.select);
  });
});

describe("vixtab gate", () => {
  concurrent("--explain <id>: each file, the selection and the command, running nothing", async () => {
    const p = await project("explain");
    const { id, W } = await p.worked({ "packages/a/e.ts": "e\n", "docs/e.md": "e\n", "content/e.json": "{}\n", "tools/x.sh": "x\n" });
    const r = await vt(p.P, "gate", "--explain", id, ...p.gateCmd());
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/owners\s+content\/e\.json → c/);
    expect(r.out).toMatch(/ignore\s+docs\/e\.md/);
    expect(r.out).toMatch(/package\s+packages\/a\/e\.ts → a/);
    expect(r.out).toMatch(/no package\s+tools\/x\.sh\s+\(in the workspace folder, in no package or owners glob\)/);
    expect(r.out).toContain("tests: full (no package or owners glob holds tools/x.sh, in the workspace folder)");
    rmSync(join(W, "tools"), { recursive: true });
    await git(W, "rm", "-q", "--cached", "tools/x.sh");
    await git(W, "commit", "-q", "-m", "drop tools");
    const r2 = await vt(p.P, "gate", "--explain", id, ...p.gateCmd());
    expect(r2.out).toContain("tests: affected 3/4 packages (a, b, c) from 3 changed files");
    expect(r2.out).toContain("changed packages: a, c; packages that depend on them: b");
    expect(r2.out).toContain("  workspace .: 4 packages (package.json)");
    expect(r2.out).toMatch(/would run: .*affected a b c/);
    // From inside the worktree, without an id.
    const r3 = await vt(W, "gate", "--explain");
    expect(r3.out).toContain("tests: affected 3/4 packages (a, b, c) from 3 changed files");
    expect(r3.out).not.toContain("A merge now:");
    expect(p.runs()).toEqual([]);
    expect((await vt(p.P, "ticket", "release", id)).code).toBe(0);
  });

  concurrent("--full: main in a temporary worktree; green is recorded, red is not; the worktree is removed", async () => {
    const p = await project("full-run");
    rmSync(p.fullRun, { force: true });
    const green = await vt(p.P, "gate", "--full", ...p.gateCmd());
    expect([green.code, problems(green.err)]).toEqual([0, ""]);
    expect(green.out).toContain("tests: full (vixtab gate --full)");
    expect(p.runs().map((x) => [x.selection, x.phase])).toEqual([["full", "pre"]]);
    expect(p.record()).toMatchObject({ sha: await p.mainHead() });
    expect(existsSync(p.runs()[0].cwd)).toBe(false);
    expect(await git(p.P, "worktree", "list")).not.toContain("gate-");
    const before = p.record();
    const red = await vt(p.P, "gate", "--full", ...p.gateCmd("red"));
    expect(red.code).toBe(5);
    expect(red.err).toContain("Tests failed (exit 5)");
    expect(p.record()).toEqual(before);
    expect((await vt(p.P, "gate")).code).toBe(2);
  });
});

concurrent("merge.select is checked: a wrong type stops with the key's name (exit 2)", async () => {
  const p = await project("checked");
  for (const [bad, says] of [
    [[], "merge.select must be an object"],
    [{ ignore: "docs/**" }, "merge.select.ignore must be a list of globs"],
    [{ docs: 3 }, "merge.select.docs must be a command"],
    [{ workspace: "../up" }, "merge.select.workspace must be a folder inside the repository"],
    [{ owners: { "content/**": "a" }, workspace: "." }, "merge.select.owners must be an object of glob"],
    [{ owners: { "content/**": ["a"] } }, "merge.select.owners needs merge.select.workspace"],
  ] as const) {
    p.setSelect(bad as unknown as Record<string, unknown>);
    const r = await vt(p.P, "ticket", "list");
    expect([r.code, r.err]).toEqual([2, expect.stringContaining(says)]);
  }
  p.setSelect(p.select);
  expect((await vt(p.P, "ticket", "list")).code).toBe(0);
});
