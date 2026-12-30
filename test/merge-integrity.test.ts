// What a merge tests is what it pushes: ticket merge and finish refuse a worktree with untracked files git does not ignore
// (the tests would see them, the push would not); the commit the pre run tested is HEAD as it was when the run started, and
// before the push HEAD must still be the tested commit with nothing beside it in the worktree (a commit or a stray file
// during the pre or the locked run stops the merge, NOT pushed); only the tree that ran in full is recorded as a green full
// run. Through the CLI, in throwaway repositories; the steps' runner acts during a chosen phase as a session would.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";

import { cleanUp } from "./e2e.ts";
import { gitWith } from "./git.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-mergeint-"));
afterAll(() => cleanUp(root), 60_000);
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  VIXTAB_VERIFY: "0", // no verification of main in the background
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"),
  VIXTAB_MERGE_HEAVY: "0",
};
for (const k of [
  "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE",
  "VIXTAB_PHASE", "VIXTAB_BASE", "VIXTAB_CHANGED_FILES", "VIXTAB_MERGE_TEST_TIMEOUT", "VIXTAB_HEAVY_SLOT", "VIXTAB_TEST_BATCH_CHARS",
  "VIXTAB_SELECTION", "VIXTAB_TESTED",
])
  delete env[k];

type Out = { code: number; out: string; err: string };
const sh = (cmd: string[], cwd: string): Out => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = gitWith({ env });
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
const slash = (p: string) => p.replace(/\\/g, "/");
const q = (p: string) => `'${slash(p)}'`;

// The runner of every step: one JSON line per run. <dir>/acts.json lists what to do, each once, in the first run of its phase:
// move — push a file to main from a clone (someone else merging meanwhile); commit — commit in the worktree the run is in
// (a session committing while its merge tests); stray — write an untracked file there.
const runner = join(root, "runner.ts");
writeFileSync(
  runner,
  `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [log, step, ...files] = process.argv.slice(2);
const phase = process.env.VIXTAB_PHASE ?? null;
appendFileSync(log, JSON.stringify({ step, phase, files: files.map((f) => f.replace(/^\\.\\//, "")) }) + "\\n");
const actsFile = join(dirname(log), "acts.json");
const acts = existsSync(actsFile) ? JSON.parse(readFileSync(actsFile, "utf8")) : [];
const i = acts.findIndex((a) => a.phase === phase);
if (i >= 0) {
  const [a] = acts.splice(i, 1);
  writeFileSync(actsFile, JSON.stringify(acts));
  const git = (cwd, ...args) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) { console.error("git " + args.join(" ") + ": " + (r.signalCode ?? "exit " + r.exitCode) + ": " + r.stderr.toString()); process.exit(70); }
  };
  if (a.kind === "move") {
    git(a.clone, "pull", "-q", "--ff-only", "origin", "main");
    mkdirSync(dirname(join(a.clone, a.file)), { recursive: true });
    writeFileSync(join(a.clone, a.file), a.text);
    git(a.clone, "add", a.file);
    git(a.clone, "commit", "-q", "-m", "someone else: " + a.file);
    git(a.clone, "push", "-q", "origin", "HEAD:main");
  } else if (a.kind === "commit") {
    git(process.cwd(), "commit", "-q", "--allow-empty", "-m", "committed during the " + phase + " run");
  } else if (a.kind === "stray") writeFileSync("stray.txt", "left by the session\\n");
}
process.exit(0);
`,
);
type Act = { phase: "pre" | "locked"; kind: "move"; file: string; text: string } | { phase: "pre" | "locked"; kind: "commit" | "stray" };

const FILES = {
  "package.json": JSON.stringify({ name: "root", private: true }),
  ".gitignore": "build/\n",
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": "export const b = 1;\n",
  "test/a.test.ts": 'import { a } from "../src/a";\n',
  "test/b.test.ts": 'import { b } from "../src/b";\n',
  "test/c.test.ts": "// on its own\n",
  "docs/guide.md": "guide\n",
};

/** A throwaway project: origin, main checkout, its home and config (types and unit steps), a clone for "someone else". */
function project(name: string, more: Record<string, unknown> = {}) {
  const dir = join(root, name), P = join(dir, "project"), H = `${P}.vixtab`, log = join(dir, "runs.log");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  for (const [p, t] of Object.entries(FILES)) {
    mkdirSync(join(P, p, ".."), { recursive: true });
    writeFileSync(join(P, p), t);
  }
  git(P, "add", "-A");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  expect(vt(P, "init").code).toBe(0);
  const cfgFile = join(H, "vixtab.config.json"), base = JSON.parse(readFileSync(cfgFile, "utf8"));
  const run = (step: string) => `${q(process.execPath)} ${q(runner)} ${q(log)} ${step}`;
  writeFileSync(cfgFile, JSON.stringify({
    ...base, heavy: { slots: 4, mem: "512M" },
    tests: { steps: [{ name: "types", run: run("types"), inputs: ["src/**"] }, { name: "unit", run: `${run("unit")} {files}`, files: "test/**/*.test.ts", inputs: ["package.json"] }] },
    ...more,
  }));
  const clone = join(dir, "clone");
  git(dir, "clone", "-q", "origin.git", "clone");
  git(clone, "config", "user.name", "Other");
  git(clone, "config", "user.email", "other@example.invalid");
  let n = 0;
  /** A new ticket, claimed, with `changes` committed and its Answer written. */
  const worked = (changes: Record<string, string>): { id: string; W: string } => {
    const id = `T-${String(++n).padStart(3, "0")}`;
    expect(vt(P, "ticket", "new", `Work ${id}`).code).toBe(0);
    expect(vt(P, "ticket", "claim", id, "--as", `S-${id}`).code).toBe(0);
    const W = join(H, `wt-${id}`);
    for (const [f, t] of Object.entries(changes)) {
      mkdirSync(join(W, f, ".."), { recursive: true });
      writeFileSync(join(W, f), t);
      git(W, "add", f);
    }
    git(W, "commit", "-q", "-m", `work of ${id}`);
    const board = join(H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
    writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
    return { id, W };
  };
  const acts = (list: Act[]) => writeFileSync(join(dir, "acts.json"), JSON.stringify(list.map((a) => ({ ...a, clone }))));
  const runs = (): { step: string; phase: string | null; files: string[] }[] =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const mainHead = () => git(join(dir, "origin.git"), "rev-parse", "main").trim();
  const mainFiles = () => git(join(dir, "origin.git"), "ls-tree", "-r", "--name-only", "main").trim().split("\n");
  return { P, H, worked, acts, runs, mainHead, mainFiles, clearLog: () => rmSync(log, { force: true }) };
}

describe("merge integrity", () => {
  const p = project("int");

  test("untracked files git does not ignore: merge and finish refuse to start (exit 2, the files listed); ignored ones do not count", () => {
    // The session imports a new file and forgets to add it: the tests would pass on the worktree, main would break.
    const { id, W } = p.worked({ "src/a.ts": 'export { n } from "./new";\nexport const a = 2;\n' });
    writeFileSync(join(W, "src", "new.ts"), "export const n = 1;\n");
    mkdirSync(join(W, "build"), { recursive: true });
    writeFileSync(join(W, "build", "out.js"), "ignored\n");
    p.clearLog();
    const before = p.mainHead();
    const r = vt(p.P, "ticket", "merge", id);
    expect(r.code).toBe(2);
    expect(r.err + r.out).toContain("the worktree has untracked files that git does not ignore (src/new.ts): the tests would see them, the push would not — commit them, or ignore them in .gitignore / .git/info/exclude");
    expect([p.mainHead(), p.runs()]).toEqual([before, []]);
    const f = vt(p.P, "ticket", "finish", id, "--json");
    expect(f.code).toBe(2);
    expect(JSON.parse(f.out.trim().split("\n").at(-1)!)).toMatchObject({ result: "error", message: expect.stringContaining("untracked files that git does not ignore (src/new.ts)") });
    // Committed (build/ is ignored, .vixtab.env is excluded at claim): the merge goes through, with the file on main.
    git(W, "add", "src/new.ts");
    git(W, "commit", "-q", "-m", "the new file");
    const ok = vt(p.P, "ticket", "merge", id);
    expect([ok.code, ok.code ? ok.out + ok.err : ""]).toEqual([0, ""]);
    expect(p.mainFiles()).toContain("src/new.ts");
  }, LIMIT);

  test("a file left untracked during the tests: NOT pushed, the file named, the worktree back on its branch", () => {
    const { id, W } = p.worked({ "src/b.ts": "export const b = 2;\n" });
    p.acts([{ phase: "pre", kind: "stray" }]);
    const before = p.mainHead();
    const r = vt(p.P, "ticket", "merge", id);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/wt-T-\d+ changed while its tests ran \(the worktree has untracked files that git does not ignore \(stray\.txt\).*\) — NOT pushed to main/);
    expect([p.mainHead(), git(W, "branch", "--show-current").trim()]).toEqual([before, `vixtab/${id}`]);
  }, LIMIT);

  test("a commit in the worktree during the tests: NOT pushed; the branch is as it was handed over, the commit named", () => {
    const { id, W } = p.worked({ "src/b.ts": "export const b = 3;\n" });
    const tested = git(W, "rev-parse", "HEAD").trim();
    p.acts([{ phase: "pre", kind: "commit" }]);
    const before = p.mainHead();
    const r = vt(p.P, "ticket", "merge", id);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/changed while its tests ran \(a commit that was not tested\) — NOT pushed to main/);
    expect([p.mainHead(), git(W, "rev-parse", `vixtab/${id}`).trim(), git(W, "branch", "--show-current").trim()]).toEqual([before, tested, `vixtab/${id}`]);
    // Nothing is lost: the message says how to have it on the branch.
    const range = /git cherry-pick ([0-9a-f]{12}\.\.[0-9a-f]{12})/.exec(r.err)![1];
    expect(git(W, "rev-list", "--count", range).trim()).toBe("1");
  }, LIMIT);

  test("main moved during the tests, then a commit during those under the merge lock (no gate worktree): NOT pushed", () => {
    const { id } = p.worked({ "src/b.ts": "export const b = 4;\n" });
    p.acts([{ phase: "pre", kind: "move", file: "src/a.ts", text: "export const a = 3;\n" }, { phase: "locked", kind: "commit" }]);
    p.clearLog();
    const r = vt(p.P, "ticket", "merge", id);
    expect(r.code).toBe(1);
    expect(p.runs().some((x) => x.phase === "locked")).toBe(true);
    expect(r.err).toMatch(/changed while its tests ran \(a commit that was not tested\) — NOT pushed to main/);
    expect(git(join(root, "int", "origin.git"), "log", "-1", "--format=%s", "main").trim()).toBe("someone else: src/a.ts");
  }, LIMIT);
});

test("the git commands of a merge: each question once between 2 changes, the worktree asked again right before the push", () => {
  const p = project("asks"), { id } = p.worked({ "src/b.ts": "export const b = 2;\n" }), trace = join(root, "asks", "trace.json");
  const r = Bun.spawnSync([process.execPath, cli, "ticket", "merge", id], { cwd: p.P, env: { ...env, GIT_TRACE2_EVENT: trace }, stdout: "pipe", stderr: "pipe" });
  expect([r.exitCode, r.exitCode ? r.stdout.toString() + r.stderr : ""]).toEqual([0, ""]);
  // The commands VixTab starts (one git starts itself has its parent's id before a "/").
  const events = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const cmds: string[] = events.filter((e) => e.event === "start" && !e.sid.includes("/")).map((e) => e.argv.slice(1).join(" "));
  const status = "status --porcelain=v1 -z --untracked-files=normal";
  // Where refs and HEAD are is read from git's files, each time anew (the tests above commit and move main in between).
  expect(cmds.filter((x) => /^(rev-parse|fetch|rebase|commit|push|status)/.test(x))).toEqual([
    status, // what is handed over
    "fetch --no-write-fetch-head -q origin main", // the merge worker
    status, expect.stringMatching(/^rebase -q --onto /), // the tree of the new commit is read from its file
    status, // after the tests
    "fetch --no-write-fetch-head -q origin main", // with the lock
    expect.stringMatching(/^push -q origin [0-9a-f]{40}:refs\/heads\/main$/),
  ]);
}, LIMIT);

describe("the green full run record", () => {
  test("a full pre run, then a locked run on a new tree that took units from the cache: no full run recorded", () => {
    const p = project("full", { merge: { select: { ignore: ["docs/**"] } } });
    const fullRun = join(p.H, "locks", "merge-main.full-run.json");
    const { id } = p.worked({ "src/b.ts": "export const b = 2;\n" });
    p.acts([{ phase: "pre", kind: "move", file: "src/a.ts", text: "export const a = 2;\n" }]);
    const r = vt(p.P, "ticket", "merge", id);
    expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
    expect(r.out).toContain("tests: full (");
    // pre: everything (nothing was green yet); locked: types and test/a, test/b and test/c from the cache.
    expect(p.runs().map((x) => [x.phase, x.step, x.files])).toEqual([
      ["pre", "types", []], ["pre", "unit", ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]], ["locked", "types", []], ["locked", "unit", ["test/a.test.ts"]],
    ]);
    expect(existsSync(fullRun)).toBe(false);
  }, LIMIT);
});
