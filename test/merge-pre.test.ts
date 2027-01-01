// ticket merge, its test command: run once by the merge worker, without the merge lock; again under it only when main moved
// meanwhile; the VIXTAB_* variables the tests get, the test timeout, the timings. Through the CLI, in throwaway repositories,
// each test with a project of its own, side by side; the "test command" is a small script (gate.ts) that records what it saw.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER, addRow, boardReadme, renderTicket } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { Locks } from "../src/core/locks.ts";
import { fmtLimit, fmtSec, isInside, parseDurationSec } from "../src/core/util.ts";
import { type Out, cli, concurrent, e2e, inOrder } from "./e2e.ts";
import { STAY } from "./temp.ts";
import { until } from "./wait.ts";
import { DUR, re } from "./duration.ts";
import { printed } from "./printed.ts";

const { root, env, sh, git, vt, repo } = e2e("vixtab-mergepre-", {
  set: { VIXTAB_MERGE_HEAVY: "0" }, // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
});
/** The CLI in the background. */
function vtLater(cwd: string, ...a: string[]) {
  const p = Bun.spawn([process.execPath, cli, ...a], { cwd, env, stdout: "pipe", stderr: "pipe" });
  let exited = false;
  const result: Promise<Out> = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => {
    exited = true;
    return { code, out, err };
  });
  return { result, exited: () => exited, kill: () => p.kill() };
}
/** stderr without the lock queue's progress lines (a merge that waits a few seconds for merge-main says so there). */
// Not problems: the line of a wait for the lock, and the progress lines (a phase starts: "[merge T-001] tests-pre: started").
const problems = (err: string) => err.split("\n").filter((l) => l.trim() && !/^\s*… waiting for lock \S+ /.test(l) && !/^(  now: )?\[(merge|gate) [^\]]+\] /.test(l)).join("\n");
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The test command: records its phase, VIXTAB_* and the changed-files list to <log> (one JSON line per run), then acts by mode.
const gate = join(root, "gate.ts");
writeFileSync(
  gate,
  `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [log, mode, ...args] = process.argv.slice(2);
const e = process.env, phase = e.VIXTAB_PHASE ?? null;
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
appendFileSync(log, JSON.stringify({
  mode, args, phase, base: e.VIXTAB_BASE ?? null, tested: e.VIXTAB_TESTED ?? null, head, cwd: process.cwd(),
  changedFile: e.VIXTAB_CHANGED_FILES ?? null, changed: e.VIXTAB_CHANGED_FILES ? readFileSync(e.VIXTAB_CHANGED_FILES, "utf8") : null,
}) + "\\n");
const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) { console.error("git " + a.join(" ") + ": " + (r.signalCode ?? "exit " + r.exitCode) + ": " + r.stderr.toString()); process.exit(70); }
};
if (mode === "red") process.exit(phase === "pre" ? 3 : 0);
if (mode === "move" && phase === "pre") {
  // Someone else pushes to main while this merge tests.
  const [clone] = args;
  git(clone, "pull", "-q", "--ff-only", "origin", "main");
  writeFileSync(join(clone, "other.txt"), "other\\n");
  git(clone, "add", "other.txt");
  git(clone, "commit", "-q", "-m", "someone else");
  git(clone, "push", "-q", "origin", "HEAD:main");
}
if (mode === "hang") {
  // A child that started a grandchild, and neither ever ends.
  const [pids] = args;
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(STAY)}], { stdio: ["ignore", "ignore", "ignore"] });
  writeFileSync(pids, process.pid + " " + child.pid);
  ${STAY}
} else process.exit(0);
`,
);
type GateRun = { mode: string; args: string[]; phase: string | null; base: string | null; tested: string | null; head: string; cwd: string; changedFile: string | null; changed: string | null };
const runsIn = (log: string): GateRun[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const gateCmd = (log: string, mode: string, ...args: string[]) => ["--", process.execPath, gate, log, mode, ...args];

/** <dir>/origin.git (bare) + <dir>/project with one commit on main holding `files`; a private board unless `legacy`. */
async function project(name: string, files: Record<string, string> = {}, legacy = false) {
  const dir = join(root, name);
  const P = await repo(dir, { "README.md": "# Demo\n", ...files });
  if (!legacy) expect((await vt(P, "init")).code).toBe(0);
  const H = `${P}.vixtab`, origin = join(dir, "origin.git");
  const L = new Locks(join(H, "locks"));
  return {
    dir, P, H, origin, L,
    mainHead: async () => (await git(origin, "rev-parse", "main")).trim(),
    onMain: async (file: string) => (await sh(["git", "cat-file", "-e", `main:${file}`], origin)).code === 0,
    lockFree: () => !existsSync(join(H, "locks", "merge-main.lock")),
    events: (id: string) => readEvents(H).filter((e) => e.id === id),
  };
}
type Project = Awaited<ReturnType<typeof project>>;

/** A ticket claimed by a session that changed files (path → text, null deletes) in one commit and wrote its Answer. */
async function worked(p: Project, id: string, changes: Record<string, string | null>): Promise<string> {
  expect((await vt(p.P, "ticket", "new", `Work ${id}`, "--id", id)).code).toBe(0);
  expect((await vt(p.P, "ticket", "claim", id, "--as", `S-${id}`)).code).toBe(0);
  const W = join(p.H, `wt-${id}`);
  for (const [f, t] of Object.entries(changes)) {
    if (t === null) await git(W, "rm", "-q", f);
    else {
      mkdirSync(join(W, f, ".."), { recursive: true });
      writeFileSync(join(W, f), t);
      await git(W, "add", f);
    }
  }
  await git(W, "commit", "-q", "-m", `work of ${id}`);
  const board = join(p.H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
  writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
  return W;
}

test("durations: seconds, 45m, 2h, 900s, 1h30m; printed as 4s, 12m04s, 1h02m03s and 30m, 1h30m", () => {
  expect(["900", 900, "45m", "2h", "900s", "1h30m", "0", " 90S "].map((x) => parseDurationSec(x))).toEqual([900, 900, 2700, 7200, 900, 5400, 0, 90]);
  expect(["", "m", "-5", "5d", "abc", -1].map((x) => parseDurationSec(x))).toEqual([null, null, null, null, null, null]);
  expect([4, 724, 3723].map(fmtSec)).toEqual(["4s", "12m04s", "1h02m03s"]);
  expect([1800, 5400, 45, 7200, 0].map(fmtLimit)).toEqual(["30m", "1h30m", "45s", "2h", "0s"]);
});

describe("ticket merge: its test command", () => {
  /** A project of the test's own, as each of them starts. */
  const main = (name: string) => project(name, { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
  const lockOwner = (p: Project) => p.L.owner("merge-main")?.note;

  concurrent("(b, d) main unchanged after the tests: one run (pre), then the push; VIXTAB_* and the changed files", async () => {
    const p = await main("unchanged");
    const W = await worked(p, "T-001", { "new.txt": "new\n", "a.txt": "a changed\n", "b.txt": null, "sub/d.txt": "c\n", "c.txt": null });
    const log = join(p.dir, "b.log"), before = await p.mainHead();
    const r = await vt(p.P, "ticket", "merge", "T-001", ...gateCmd(log, "ok"));
    expect([r.code, problems(r.err)]).toEqual([0, ""]);
    const runs = runsIn(log);
    expect(runs.map((x) => x.phase)).toEqual(["pre"]);
    expect(runs[0]).toMatchObject({ base: before, tested: null, head: await p.mainHead() });
    // Added, modified, deleted, and a renamed file as its old and new path; outside the worktree's tracked tree.
    expect(runs[0].changed!.split("\n").filter(Boolean).sort()).toEqual(["a.txt", "b.txt", "c.txt", "new.txt", "sub/d.txt"]);
    expect(isInside(runs[0].changedFile!, W)).toBe(false);
    expect(await git(W, "status", "--porcelain")).toBe("");
    expect(r.out).toMatch(re`merge timings: wait-batch ${DUR}, tests-pre ${DUR}, push ${DUR}, total ${DUR}`);
    const merged = p.events("T-001").find((e) => e.type === "merged");
    expect(merged?.timings).toEqual({ waitSlot: null, pre: expect.any(Number), waitLock: expect.any(Number), locked: null, push: expect.any(Number), total: expect.any(Number) });
    expect([await p.onMain("new.txt"), await p.onMain("b.txt"), p.lockFree()]).toEqual([true, false, true]);
    expect((await vt(p.P, "ticket", "done", "T-001")).code).toBe(0);
  });

  concurrent("(c) main moved during the tests: on the new main they run again, under the lock; VIXTAB_TESTED = the commit that passed, VIXTAB_BASE = new main", async () => {
    const p = await main("moved");
    await worked(p, "T-002", { "two.txt": "two\n" });
    const clone = join(p.dir, "clone");
    await git(p.dir, "clone", "-q", "origin.git", "clone");
    await git(clone, "config", "user.name", "Other");
    await git(clone, "config", "user.email", "other@example.invalid");
    const log = join(p.dir, "c.log");
    const r = await vt(p.P, "ticket", "merge", "T-002", ...gateCmd(log, "move", clone));
    expect([r.code, problems(r.err)]).toEqual([0, ""]);
    const runs = runsIn(log), moved = (await git(clone, "rev-parse", "HEAD")).trim();
    expect(runs.map((x) => x.phase)).toEqual(["pre", "locked"]);
    expect(runs[1].base).toBe(moved);
    expect(runs[1].tested).toBe(runs[0].head);
    expect(runs[1].head).not.toBe(runs[0].head);
    expect(runs[1].changed).toBe("two.txt\n"); // the other push's file is main's, not the ticket's
    expect((await git(p.origin, "rev-parse", "main~1")).trim()).toBe(moved);
    expect(r.out).toMatch(re`merge timings: wait-batch ${DUR}, tests-pre ${DUR}, tests-locked ${DUR}, push ${DUR}, total ${DUR}`);
    expect(p.events("T-002").find((e) => e.type === "merged")?.timings).toMatchObject({ locked: expect.any(Number) });
    expect((await vt(p.P, "ticket", "done", "T-002")).code).toBe(0);
  });

  concurrent("(e) red: the tests' exit code, nothing pushed, the lock never taken (merge ends while another holds it)", async () => {
    const p = await main("red");
    await worked(p, "T-003", { "three.txt": "three\n" });
    const log = join(p.dir, "e.log"), before = await p.mainHead();
    const hold = p.L.tryTake("merge-main", "test holder")!;
    try {
      const m = vtLater(p.P, "ticket", "merge", "T-003", ...gateCmd(log, "red"));
      await until("the merge ends", m.exited, { dir: p.dir });
      const r = await m.result;
      expect(r.code).toBe(3);
      expect(r.err).toContain("Tests failed (exit 3) — NOT pushed to main.");
      expect(r.out).toMatch(re`merge timings: wait-batch ${DUR}, tests-pre ${DUR}, total ${DUR}`);
      expect([await p.mainHead(), lockOwner(p), p.L.waiters("merge-main")]).toEqual([before, "test holder", []]);
      expect(runsIn(log).map((x) => x.phase)).toEqual(["pre"]);
      const failed = p.events("T-003").filter((e) => e.type === "failed").at(-1);
      expect(failed).toMatchObject({ step: "merge", reason: "tests-failed", code: 3, returned: true, timings: { pre: expect.any(Number), locked: null, push: null } });
    } finally {
      hold();
    }
  });

  concurrent("(a) 2 merges at the same time: together, or the second tested on top of the first; no run is repeated", async () => {
    const p = await main("two");
    await worked(p, "T-004", { "four.txt": "four\n" });
    await worked(p, "T-005", { "five.txt": "five\n" });
    const log = join(p.dir, "a.log"), before = await p.mainHead();
    const [r4, r5] = await Promise.all([vt(p.P, "ticket", "merge", "T-004", ...gateCmd(log, "ok")), vt(p.P, "ticket", "merge", "T-005", ...gateCmd(log, "ok"))]);
    expect([r4.code, r5.code, problems(r4.err), problems(r5.err)]).toEqual([0, 0, "", ""]);
    const runs = runsIn(log);
    // One run when the second was there before the first had its slot.
    expect(["pre", "pre pre"]).toContain(runs.map((x) => x.phase).join(" "));
    expect([...runs.map((x) => x.base), await p.mainHead()]).toEqual([before, ...runs.map((x) => x.head)]);
    expect([await p.onMain("four.txt"), await p.onMain("five.txt"), p.lockFree()]).toEqual([true, true, true]);
    expect((await vt(p.P, "ticket", "done", "T-004")).code).toBe(0);
    expect((await vt(p.P, "ticket", "done", "T-005")).code).toBe(0);
  });

  // The timed-out merge leaves T-006's worktree for ticket finish: one project, in order.
  let timedOut: Promise<Project> | null = null;
  const step = inOrder();

  step("(f) timeout: the test, its child and grandchild are stopped, exit 124, the lock free, failed event reason timeout", async () => {
    const p = await (timedOut = main("timeout"));
    const W = await worked(p, "T-006", { "six.txt": "six\n" });
    const log = join(p.dir, "f.log"), pids = join(p.dir, "f.pids"), before = await p.mainHead();
    const r = await vt(p.P, "ticket", "merge", "T-006", "--test-timeout", "3s", ...gateCmd(log, "hang", pids));
    expect(r.code).toBe(124);
    expect(r.err).toContain("Tests timed out after 3s — NOT pushed to main.");
    const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    await until("the test and what it started are stopped", () => !alive(gatePid) && !alive(childPid));
    expect([await p.mainHead(), p.lockFree()]).toEqual([before, true]);
    expect(p.events("T-006").filter((e) => e.type === "failed").at(-1)).toMatchObject({ step: "merge", reason: "timeout", code: 124 });
    expect(existsSync(W)).toBe(true);
  });

  step("(f) ticket finish: a timeout counts as red tests — tests-failed, timed_out, exit 3, the branch pushed for a look", async () => {
    const p = await timedOut!;
    const log = join(p.dir, "f2.log"), pids = join(p.dir, "f2.pids");
    const r = await sh([process.execPath, cli, "ticket", "finish", "T-006", "--json", ...gateCmd(log, "hang", pids)], p.P, { VIXTAB_MERGE_TEST_TIMEOUT: "2" });
    expect(r.code).toBe(3);
    const j = printed(r);
    expect(j).toMatchObject({ result: "tests-failed", timed_out: true, branch_pushed: true });
    expect(j.message).toMatch(/^Tests timed out after 2s — NOT pushed to main\./);
    expect(j.commits.map((x: { title: string }) => x.title)).toEqual(["work of T-006"]);
    const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect([alive(gatePid), alive(childPid)]).toEqual([false, false]);
    // A fix later; --no-pre changes nothing any more.
    const log2 = join(p.dir, "f3.log");
    const ok = await vt(p.P, "ticket", "finish", "T-006", "--no-pre", ...gateCmd(log2, "ok"));
    expect(ok.code).toBe(0);
    expect(runsIn(log2).map((x) => [x.phase, x.tested])).toEqual([["pre", null]]);
  });

  concurrent("(g) no test command: pushed as it is, timings without tests", async () => {
    const p = await main("no-tests");
    await worked(p, "T-007", { "seven.txt": "seven\n" });
    const r = await vt(p.P, "ticket", "merge", "T-007");
    expect([r.code, problems(r.err)]).toEqual([0, ""]);
    expect(r.out).not.toContain("== Tests");
    expect(r.out).toMatch(re`merge timings: wait-batch ${DUR}, push ${DUR}, total ${DUR}`);
    expect(p.events("T-007").find((e) => e.type === "merged")?.timings).toMatchObject({ pre: null, locked: null });
    expect(await p.onMain("seven.txt")).toBe(true);
    expect((await vt(p.P, "ticket", "done", "T-007")).code).toBe(0);
  });

  concurrent("merge.pre has no effect any more and doctor says so; merge.testTimeout: a bad duration exits 2", async () => {
    const p = await main("config");
    const cfg = join(p.H, "vixtab.config.json"), saved = readFileSync(cfg, "utf8");
    try {
      await worked(p, "T-008", { "eight.txt": "eight\n" });
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(saved), merge: { pre: false, testTimeout: "1h" } }));
      const log = join(p.dir, "g.log");
      expect((await vt(p.P, "ticket", "merge", "T-008", ...gateCmd(log, "ok"))).code).toBe(0);
      expect(runsIn(log).map((x) => x.phase)).toEqual(["pre"]);
      expect((await vt(p.P, "doctor", "--brief")).out).toContain("merge.pre has no effect any more");
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(saved), merge: { testTimeout: "soon" } }));
      const bad = await vt(p.P, "ticket", "list");
      expect([bad.code, bad.err]).toEqual([2, expect.stringContaining("merge.testTimeout must be a duration")]);
      const flag = await vt(p.P, "ticket", "merge", "T-008", "--test-timeout", "soon");
      expect(flag.code).toBe(2);
    } finally {
      writeFileSync(cfg, saved);
    }
    expect((await vt(p.P, "ticket", "done", "T-008")).code).toBe(0);
  });
});

concurrent("a config with every setting that 1.1 removed: each command goes on, doctor names them once, no command repeats it", async () => {
  const p = await project("removed");
  const old = { pre: true, shortFirst: false, aging: 3, watchConflicts: false, lockedSlot: false, lockedPriority: "low", train: { max: 8 }, preJustInTime: true };
  const cfg = join(p.H, "vixtab.config.json");
  writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), merge: { ...old, retry: { max: 1 }, testTimeout: "30m", select: { ignore: ["docs/**"], fullAfterHours: 24 } } }));
  const id = "T-001";
  await worked(p, id, { "removed.txt": "x\n" });
  const commands = [["ticket", "list"], ["ticket", "ready"], ["ticket", "show", id], ["status"], ["gate", "status"], ["session", "queue"], ["session", "count"], ["progress"], ["timeline"], ["worktree", "list"], ["verify", "status"], ["flaky"], ["events"], ["board", "path"], ["ticket", "merge", id, "--", "echo", "ok"]];
  for (const r of await Promise.all(commands.map(async (a) => ({ a: a.join(" "), ...(await vt(p.P, ...a)) })))) expect([r.a, r.code, /no effect any more/.test(r.out + r.err)]).toEqual([r.a, 0, false]);
  const said = (await vt(p.P, "doctor", "--brief")).out.split("\n").filter((l) => /no effect any more/.test(l));
  expect(said.length).toBe(2); // the merge settings in one line, fullAfterHours with its own reason
  for (const k of Object.keys(old)) expect(said.join("\n")).toContain(`merge.${k}`);
  expect(said.join("\n")).not.toContain("merge.retry"); // it still works
});

concurrent("(h) legacy board: merge, then done pushes ✅ DONE", async () => {
  const c = { prefix: "T-", digits: 3, branch: "main" } as any;
  const p = await project(
    "legacy",
    {
      "vixtab.config.json": JSON.stringify({ board: "tickets", branch: "main" }),
      "tickets/README.md": addRow(boardReadme(c), { id: "T-001", file: "T-001-old.md", title: "Old", after: [] }),
      "tickets/T-001-old.md": renderTicket("T-001", "Old", { area: "x.md" }),
    },
    true,
  );
  expect((await vt(p.P, "ticket", "claim", "T-001", "--as", "S-1")).code).toBe(0);
  const W = join(p.H, "wt-T-001");
  writeFileSync(join(W, "x.md"), "x\n");
  const tf = join(W, "tickets", "T-001-old.md");
  writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, "Added x.md."));
  await git(W, "add", "x.md", "tickets/T-001-old.md");
  await git(W, "commit", "-q", "-m", "add x.md");
  const log = join(p.dir, "h.log");
  const r = await vt(p.P, "ticket", "merge", "T-001", ...gateCmd(log, "ok"));
  expect(r.code).toBe(0);
  expect(runsIn(log).map((x) => x.phase)).toEqual(["pre"]);
  expect((await vt(p.P, "ticket", "done", "T-001")).code).toBe(0);
  expect(await git(p.origin, "show", "main:tickets/README.md")).toContain("✅ DONE (S-1)");
  expect([await p.onMain("x.md"), p.lockFree(), existsSync(W)]).toEqual([true, true, false]);
});
