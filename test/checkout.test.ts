// What the runs in the clean checkout have shown, and what follows from it (src/core/checkout.ts): where tests run next, and what makes one that
// did not work be tried again. The worker's side, end to end: batch-checkout, batch-whose and batch-setup.test.ts.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type What, doesNotWork, hasTaken, inTheWay, noBatches, setupWorked, wasGreen, whereTests } from "../src/core/checkout.ts";
import type { Config } from "../src/core/config.ts";
import { changeGateState, gateStateOf } from "../src/core/gatewt.ts";
import { updateVerify } from "../src/core/verifystate.ts";
import { gitWith } from "./git.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-checkout-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
const inRepo = gitWith({ set: ["user.name=T", "user.email=t@example.invalid"] }), git = (cwd: string, ...a: string[]) => inRepo(cwd, ...a).trim();
const own: What = { command: null };
let n = 0, repo = "", c: Config;
/** The project's config, with `more` of it changed. */
const config = (merge: object = {}, more: object = {}) =>
  ({ repo, home: `${repo}.vixtab`, locks: `${repo}.vixtab/locks`, remote: "origin", branch: "main", setup: "sh tools/setup.sh", test: "bun test", tests: null, verify: true, env: {}, ports: { base: 4000 }, merge: { gateWorktree: null, final: null, select: null, gateKeep: [], memMB: null, testTimeoutSec: 0, ...merge }, ...more }) as unknown as Config;
/** Commit these files; main is the new commit. */
function commit(files: Record<string, string>): string {
  for (const [f, t] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    writeFileSync(join(repo, f), t);
    git(repo, "add", "-f", f);
  }
  git(repo, "commit", "-q", "-m", Object.keys(files).join(" "));
  const sha = git(repo, "rev-parse", "HEAD");
  git(repo, "update-ref", "refs/remotes/origin/main", sha);
  return sha;
}
const verified = (sha: string) => updateVerify(c, (s) => void (s.verified = { sha, at: "", ms: 0 }));
let sha = "";
beforeEach(() => {
  repo = join(root, `p${++n}`).replace(/\\/g, "/");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  c = config();
  sha = commit({ "a.txt": "a\n", "bun.lock": "1\n", "tools/setup.sh": "true\n", "test/x.test.ts": "x\n" });
  git(repo, "worktree", "add", "-q", "--detach", `${c.home}/wt-merge`, sha);
});
const state = (w = own, cfg = c) => whereTests(cfg, w).state;
const MIN = 60_000;
/** Red there after a run of 5 minutes, green in T-001's worktree. */
const failsNow = (more: object = {}, w: What = own) => doesNotWork(c, w, { text: "test/x.test.ts is red", last: "", passed: "T-001", lacks: ["local.env"], units: ["test/x.test.ts"], ms: 5 * MIN, ...more });
const setupFails = () => doesNotWork(c, "setup", { text: "the project's setup failed (exit 4)", last: "no registry", passed: "", lacks: [], ms: 5 * MIN });
const failsOf = (id: string) => gateStateOf(c).shown![id].fails!;
/** `n` minutes later. */
const pass = (n: number, id = "tests") => changeGateState(`${c.home}/wt-merge`, (g) => { const f = g.shown![id].fails!; for (const k of ["since", "at", "next"] as const) f[k] = new Date(Date.parse(f[k]) - n * MIN).toISOString(); });
/** Minutes from the first red to the last one, and from that to the next try. */
const mins = (id = "tests") => [Date.parse(failsOf(id).at) - Date.parse(failsOf(id).since), Date.parse(failsOf(id).next) - Date.parse(failsOf(id).at)].map((x) => Math.round(x / MIN));

/** From how many tickets on they go to the gate worktree. */
const from = (w = own, cfg = c) => whereTests(cfg, w).from;

test("nothing known: tried once 2 wait; so it stays after a green run there, until its cost is known; true and false are the user's word", async () => {
  expect([state(), from(), noBatches(c), inTheWay(c)]).toEqual(["try", 2, "", []]);
  wasGreen(c, own);
  expect([state(), from()]).toEqual(["gate", 2]);
  expect([from(own, config({ gateWorktree: true })), from(own, config({ gateWorktree: false }))]).toEqual([1, Infinity]);
  expect([state(own, config({ gateWorktree: true })), state(own, config({ gateWorktree: false }))]).toEqual(["gate", "own"]);
  expect(noBatches(config({ gateWorktree: false }))).toBe('"merge": { "gateWorktree": false }');
});

test("the verification of main has passed: that is enough for the project's own tests, not for another command or a docs check", async () => {
  await verified(sha);
  const other: What = { command: ["bun", "test", "one"] }, docs: What = { command: null, docs: true };
  expect([state(), state({ command: ["bun", "test"] }), state(other), state(docs)]).toEqual(["gate", "gate", "try", "try"]);
  wasGreen(c, other);
  expect([state(other), state(docs)]).toEqual(["gate", "try"]);
});

test("it does not work: said with what it lacks and how it ended, until a run there is green", () => {
  wasGreen(c, own);
  failsNow({ last: "exit 1" });
  expect(state()).toBe("own");
  expect(noBatches(c)).toMatch(/^test\/x\.test\.ts is red in a clean checkout, green in the own worktree of T-001; since \d{4}-\d\d-\d\d \d\d:\d\d; the checkout lacks local\.env; it ended: exit 1; tried again after \d{4}-.* — commit what they need or let "setup" create it/);
  wasGreen(c, own);
  expect([state(), noBatches(c)]).toEqual(["gate", ""]);
});

test("what is in the way is said of the tickets it concerns: a command of no ticket that is handed over is left out", () => {
  const e2e = ["bun", "e2e.ts"], w: What = { command: e2e };
  failsNow({}, w);
  expect([state(), inTheWay(c), inTheWay(c, [null, ["bun", "other.ts"]])]).toEqual(["try", [], []]);
  expect(inTheWay(c, [null, e2e]).map((v) => v.of)).toEqual(["tickets with -- bun e2e.ts"]);
  failsNow();
  changeGateState(`${c.home}/wt-merge`, (g) => void Object.assign(g.shown!.tests.fails!, (({ since, at, next }) => ({ since, at, next }))(Object.values(g.shown!).find((s) => s.what.command)!.fails!))); // in the same minute
  expect(inTheWay(c, [e2e]).map((v) => v.of)).toEqual([""]); // the same reason, once
  c = config({ select: { docs: "bun docs.ts" } });
  failsNow({ text: "the docs check is red" }, { command: null, docs: true });
  expect(inTheWay(c).map((v) => v.of)).toContain("tickets that change only docs");
});

test("tried again when something changes that could make it work, and not for anything else", () => {
  failsNow();
  commit({ "a.txt": "b\n" });
  expect(state()).toBe("own");
  for (const cfg of [config({}, { setup: "sh tools/other.sh" }), config({}, { test: "bun test --bail" }), config({ final: { run: "bun e2e.ts", after: [] } }), config({ gateKeep: ["dist"] }), config({}, { env: { DB: "x" } }), config({ testTimeoutSec: 60 })]) expect(state(own, cfg)).toBe("try");
  // The lockfile, a file the setup names, the red test itself, what the checkout lacked.
  for (const f of ["bun.lock", "tools/setup.sh", "test/x.test.ts", "local.env"]) {
    const was = git(repo, "rev-parse", "HEAD");
    commit({ [f]: `${f} changed\n` });
    expect([f, state()]).toEqual([f, "try"]);
    git(repo, "reset", "-q", "--hard", was);
    git(repo, "update-ref", "refs/remotes/origin/main", was);
    expect(state()).toBe("own");
  }
});

test("the verification passed since: 1 more try until it is green there, then only time and another key", async () => {
  await verified(sha);
  failsNow();
  expect(state()).toBe("own"); // it had passed before
  await verified(commit({ "a.txt": "b\n" }));
  expect(state()).toBe("gate");
  // What the checkout lacks is another file each time (a log): the same series all the same.
  for (const log of ["b.log", "c.log"]) {
    failsNow({ lacks: ["local.env", log] });
    await verified(commit({ "a.txt": `${log}\n` }));
    expect([log, state()]).toEqual([log, "own"]);
  }
  // With another lockfile it is another question: a first one again.
  commit({ "bun.lock": "2\n" });
  expect(state()).toBe("gate");
  failsNow();
  expect(state()).toBe("own");
  await verified(commit({ "a.txt": "c\n" }));
  expect(state()).toBe("gate");
  failsNow();
  await verified(commit({ "a.txt": "d\n" }));
  expect(state()).toBe("own");
  wasGreen(c, own);
  failsNow(); // a first one again
  await verified(commit({ "a.txt": "e\n" }));
  expect(state()).toBe("gate");
});

test("merge.final was red: the verification of main never runs it, so that it passed is no reason to try again", async () => {
  c = config({ final: { run: "bun e2e.ts", after: [] } });
  failsNow({ final: true });
  await verified(commit({ "a.txt": "b\n" }));
  expect(state()).toBe("own");
});

for (const [id, name, fails, works] of [
  ["tests", "tests", () => failsNow(), () => wasGreen(c, own)],
  ["setup", "a setup", setupFails, () => setupWorked(c)],
] as const)
  test(`${name} red there, nobody knows why: tried again after as long again as it has been so, at least as long as the run took; said all the while`, () => {
    wasGreen(c, own);
    fails();
    expect([mins(id), state()]).toEqual([[0, 5], "own"]);
    pass(6, id);
    expect([state(), inTheWay(c).map((v) => [v.state, /; since .*; tried again with the next batch$/.test(v.why)])]).toEqual(["gate", [["gate", true]]]);
    fails();
    expect([mins(id), state()]).toEqual([[6, 6], "own"]);
    expect(noBatches(c)).toMatch(/; since \d{4}-\d\d-\d\d \d\d:\d\d, last tried \d{4}-.*; tried again after \d{4}-/);
    pass(60, id);
    fails();
    expect([mins(id), state()]).toEqual([[66, 66], "own"]);
    // Another lockfile: at once, and a first one again when it is red with that too.
    commit({ "bun.lock": "2\n" });
    expect(state()).toBe("gate");
    fails();
    expect([mins(id), state()]).toEqual([[0, 5], "own"]);
    // Green: the next red one is a first one again.
    works();
    expect([state(), noBatches(c), inTheWay(c)]).toEqual(["gate", "", []]);
    fails();
    expect(mins(id)).toEqual([0, 5]);
  });

test("a setup that fails is in the way of every command; green, it says nothing about their tests", () => {
  const other: What = { command: ["bun", "test", "one"] };
  setupFails();
  expect([state(), state(other)]).toEqual(["own", "own"]);
  expect(noBatches(c)).toMatch(/^the project's setup failed \(exit 4\) in a clean checkout; since .*; it ended: no registry; tried again after .* — what it needs from outside may be away/);
  commit({ "a.txt": "b\n" });
  expect(state()).toBe("own");
  setupWorked(c);
  expect([state(), state(other)]).toEqual(["try", "try"]);
  // Both in the way: the setup is said first, and both have to be due.
  failsNow();
  setupFails();
  pass(6);
  expect([state(), noBatches(c).startsWith("the project's setup")]).toEqual(["own", true]);
  pass(6, "setup");
  expect(state()).toBe("try");
});

test("a setup that failed and is no longer in the config is in nobody's way", () => {
  setupFails();
  expect(state()).toBe("own");
  c = config({}, { setup: "" });
  expect([state(), noBatches(c), inTheWay(c)]).toEqual(["try", "", []]);
});

test("red there and nobody explains it: the setup is recorded no more, so that the next one starts from nothing", () => {
  const setup = () => gateStateOf(c).setup;
  changeGateState(`${c.home}/wt-merge`, (g) => void (g.setup = { command: c.setup, tree: "x", made: [], at: "", ms: 0 }));
  wasGreen(c, own);
  expect(setup()).toBeDefined();
  failsNow();
  expect(setup()).toBeUndefined();
});

describe("what a run costs there and in a ticket's own worktree", () => {
  // The config of beforeEach: a test command that names no files, and no merge.select, so that main is never verified.
  const SEC = 1000, gate = () => gateStateOf(c).shown!.tests.took!.gate!, later = (ms: number) => changeGateState(`${c.home}/wt-merge`, (g) => { const t = g.shown!.tests.took!.gate!; for (const k of ["since", "next"] as const) t[k] = new Date(Date.parse(t[k]) - ms).toISOString(); });
  beforeEach(() => wasGreen(c, own));

  test("measured on both sides: there from as many tickets on as it pays for; said when that is not so for 2", () => {
    hasTaken(c, own, 10 * SEC, 0);
    expect(from()).toBe(2);
    hasTaken(c, own, 8 * SEC, 2);
    expect([from(), inTheWay(c)]).toEqual([1, []]);
    hasTaken(c, own, 60 * SEC, 2);
    expect([from(), state(), inTheWay(c).map((v) => [v.of, v.why])]).toEqual([7, "gate", [["", "the last run in a clean checkout took 1m, setup included, and one in a ticket's own worktree 10s: worth it from 7 tickets on"]]]);
    hasTaken(c, own, 40 * SEC, 0); // the ticket's own have become slower
    expect(from()).toBe(2);
    hasTaken(c, own, 60 * SEC, 1);
    expect([from(), inTheWay(c)]).toEqual([2, []]);
  });

  const steps = (files?: string) => ({ steps: [{ name: "unit", run: "bun test", files }] });
  for (const [what, cfg, before] of [
    ["the tests name files", () => config({}, { tests: steps("test/*.test.ts"), verify: false })],
    ["a step without files, main is verified", () => config({}, { tests: steps() })],
    ["merge.select, main is verified", () => config({ select: {} })],
    ["main was verified by hand", () => config(), true],
  ] as const)
    test(`${what}: after a green run there every ticket goes there, however long it takes; only for another command does that count`, async () => {
      const p = cfg(), other: What = { command: ["bun", "test", "one"] };
      changeGateState(`${c.home}/wt-merge`, (g) => void delete g.shown);
      expect([state(own, p), from(own, p)]).toEqual(["try", 2]);
      if (before) await verified(sha);
      for (const w of [own, other]) {
        wasGreen(p, w);
        hasTaken(p, w, SEC, 0);
        hasTaken(p, w, 60 * SEC, 2);
      }
      expect([from(own, p), from(other, p), gateStateOf(p).shown!.tests.took, inTheWay(p)]).toEqual([1, 61, undefined, []]);
      changeGateState(`${c.home}/wt-merge`, (g) => void delete g.shown);
      await verified(sha);
      expect([state(own, p), from(own, p)]).toEqual(["gate", 1]);
    });

  test("another command, a changed lockfile: other times", () => {
    const other: What = { command: ["bun", "test", "one"] };
    hasTaken(c, own, SEC, 0);
    hasTaken(c, own, 60 * SEC, 2);
    expect([from(), from(other)]).toEqual([61, 2]);
    commit({ "a.txt": "b\n" });
    expect(from()).toBe(61);
    commit({ "bun.lock": "2\n" });
    expect(from()).toBe(2);
    hasTaken(c, own, 60 * SEC, 2);
    expect(from()).toBe(2); // its own is not measured with that yet
  });

  test("dearer once is not dearer for ever: measured again after as long again, also by a single ticket; cheaper then, it is used", () => {
    hasTaken(c, own, 10 * SEC, 0);
    hasTaken(c, own, 300 * SEC, 1); // the machine was busy
    expect(from()).toBe(31);
    later(300 * SEC);
    expect(from()).toBe(1);
    hasTaken(c, own, 400 * SEC, 1);
    expect([from(), Math.round((Date.parse(gate().next) - Date.now()) / SEC / 10)]).toEqual([41, 40]);
    later(1000 * SEC);
    hasTaken(c, own, 400 * SEC, 1);
    expect(Math.round((Date.parse(gate().next) - Date.now()) / SEC / 10)).toBe(130); // since the first one
    later(1300 * SEC);
    hasTaken(c, own, 8 * SEC, 1);
    expect(from()).toBe(1);
  });

  test("a batch for which it pays does not start the count for a single ticket again", () => {
    hasTaken(c, own, 10 * SEC, 0);
    hasTaken(c, own, 60 * SEC, 1);
    later(1000 * SEC);
    hasTaken(c, own, 60 * SEC, 10);
    expect([from(), Math.round((Date.parse(gate().next) - Date.now()) / SEC / 10)]).toEqual([7, 100]);
  });
});
