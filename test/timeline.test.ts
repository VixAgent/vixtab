// The timeline (src/core/phaselog.ts, src/core/timeline.ts, vixtab timeline, extension/timeline-view.js): a line per phase when
// it ends (normal end, an error, the process's exit code; a process killed hard writes none), step lines, rotation and reading
// across both files, the heavy slot log; the model from a fixture (rows and their order, markers, the lock row, the slot band,
// approximate bars from merged.timings, --since), the text rendering, the CLI, the page's HTML and the extension's tab reveal.
import type { VixEvent } from "../src/core/events.ts";
import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import { takeHeavySlot } from "../src/core/heavy.ts";
import { appendLine, readLines, readPhaseLines, readSlotLines, rotatedFile, timelineFile } from "../src/core/phaselog.ts";
import { type ProgressRecord, progress, progressDir, readProgress, ticketIdOf } from "../src/core/progress.ts";
import { type Timeline, type TimelineRow, buildTimeline, familyOf, timelineText } from "../src/core/timeline.ts";
import { sinceOf } from "../src/commands/timeline.ts";
import { FIXTURE_NOW, PROJECT, fixture } from "./timeline-fixture.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-timeline-"));
const saved = { locks: process.env.VIXTAB_MACHINE_LOCKS, sec: process.env.VIXTAB_PROGRESS_SEC };
process.env.VIXTAB_MACHINE_LOCKS = join(root, "machine-locks");
afterAll(() => {
  for (const [k, v] of [["VIXTAB_MACHINE_LOCKS", saved.locks], ["VIXTAB_PROGRESS_SEC", saved.sec]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

/** A config with what progress and the heavy slots read. */
const fakeConfig = (name: string): Config => {
  const home = join(root, name, "home");
  return {
    repo: join(root, name, "repo"), home, locks: join(home, "locks"), progress: { intervalSec: 0 }, sessionPrefix: "DA", prefix: "T-", digits: 3,
    heavy: { slots: 2, cpus: null, minCpus: null, headroomMB: 0, maxCpu: 2, maxCommit: 2 },
  } as unknown as Config;
};
const MIN = 60_000;

describe("the phase log", () => {
  test("one line per phase when it ends, with its result; steps; the ticket from the worktree; nothing for 'starting'", () => {
    const c = fakeConfig("lines");
    const p = progress(c, { kind: "merge", label: "T-001", worktree: join(c.home, "wt-T-001"), print: () => {} });
    p.phase("wait-slot", { detail: "all 2 slot(s) busy" });
    p.phase("tests-pre");
    p.line("::vixtab-step 1/2 unit");
    p.line("::vixtab-step-done unit 1.5 ok");
    p.line("::vixtab-step 2/2 e2e");
    p.line("::vixtab-step-done e2e 3 cached");
    p.end("fail", "Tests failed (exit 1)");
    p.end("ok"); // a second end changes nothing
    const lines = readPhaseLines(c.home);
    expect(lines.map((l) => [l.phase, l.result, l.step?.name ?? null])).toEqual([
      ["wait-slot", "ok", null], ["tests-pre", "ok", "unit"], ["tests-pre", "cached", "e2e"], ["tests-pre", "fail", null],
    ]);
    expect(lines[0]).toMatchObject({ v: 1, id: "T-001", label: "T-001", kind: "merge", detail: "all 2 slot(s) busy", pid: process.pid, op: String(process.pid) });
    expect(lines[1].step).toEqual({ i: 1, n: 2, name: "unit" });
    expect(lines[3].detail).toBe("Tests failed (exit 1)");
    for (const l of lines) expect(Date.parse(l.end)).toBeGreaterThanOrEqual(Date.parse(l.start));
    expect(readdirSync(progressDir(c.home))).toEqual([]); // the record is gone
    // A session label of the project names its ticket; anything else has none.
    expect([ticketIdOf(c, null, "DA-T-035"), ticketIdOf(c, null, "T-035"), ticketIdOf(c, null, "full"), ticketIdOf(c, "/elsewhere/x", "limit")]).toEqual(["T-035", "T-035", null, null]);
    const q = progress(c, { kind: "session", label: "DA-T-007", print: () => {} });
    q.phase("wait-gate", { quiet: true });
    q.end("timeout", "gate stayed closed");
    expect(readPhaseLines(c.home).pop()).toMatchObject({ id: "T-007", label: "DA-T-007", phase: "wait-gate", result: "timeout" });
  });

  const child = (c: Config, body: string) => {
    const script = join(root, `child-${Math.random().toString(36).slice(2)}.ts`);
    writeFileSync(
      script,
      `import { progress } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "progress.ts"))};
const c = ${JSON.stringify(c)};
const p = progress(c, { kind: "merge", label: "T-002", id: "T-002", print: () => {} });
p.phase("tests-pre");
${body}`,
    );
    return Bun.spawn([process.execPath, script], { env: { ...process.env, VIXTAB_MACHINE_LOCKS: process.env.VIXTAB_MACHINE_LOCKS }, stdout: "pipe", stderr: "pipe" });
  };
  test("an error that ends the process: the phase it was in, with the exit code's result", async () => {
    const c = fakeConfig("exit");
    const timedOut = child(c, `process.exit(124);`);
    expect(await timedOut.exited).toBe(124);
    const failed = child(c, `throw new Error("boom");`);
    expect(await failed.exited).not.toBe(0);
    const lines = readPhaseLines(c.home);
    expect(lines.map((l) => [l.phase, l.result, l.detail])).toEqual([["tests-pre", "timeout", "exit 124"], ["tests-pre", "fail", "exit 1"]]);
    expect(existsSync(progressDir(c.home)) ? readdirSync(progressDir(c.home)) : []).toEqual([]);
  });
  test("a process killed hard writes no line: only its record was there, and readers drop it", async () => {
    const c = fakeConfig("kill");
    const p = child(c, `console.log("ready"); await Bun.sleep(60_000);`);
    const reader = p.stdout.getReader();
    await reader.read(); // the phase has started
    expect(readProgress(c.home).map((r) => r.phase)).toEqual(["tests-pre"]);
    p.kill("SIGKILL");
    await p.exited;
    expect(readPhaseLines(c.home)).toEqual([]);
    expect(readProgress(c.home)).toEqual([]);
  });

  test("rotation: a new file past the limit, the old one kept as .1; readers read both in order; torn lines skipped", () => {
    const file = join(root, "rot", "timeline.jsonl");
    for (let i = 0; i < 6; i++) appendLine(file, { v: 1, n: i, pad: "x".repeat(40) }, 200);
    expect(existsSync(rotatedFile(file))).toBe(true);
    const got = readLines<{ n: number }>(file).map((x) => x.n);
    expect(got).toEqual([...got].sort((a, b) => a - b));
    expect(got[got.length - 1]).toBe(5);
    expect(got.length).toBeGreaterThanOrEqual(2);
    writeFileSync(file, `${readFileSync(file, "utf8")}{"v":1,"n":`); // a writer killed mid-line
    appendLine(file, { v: 1, n: 6 }, 10_000);
    expect(readLines<{ n: number }>(file).map((x) => x.n).slice(-1)).toEqual([6]);
  });

  test("heavy slot holds: one line per hold when released (once), on the machine's heavy timeline", async () => {
    const c = fakeConfig("slots");
    const release = await takeHeavySlot(c, { capMB: 1, note: "merge tests of T-003", claim: null });
    expect(readSlotLines(process.env.VIXTAB_MACHINE_LOCKS!)).toEqual([]);
    release();
    release();
    const lines = readSlotLines(process.env.VIXTAB_MACHINE_LOCKS!);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatchObject({ v: 1, slot: "heavy-1", declared: false, note: "merge tests of T-003", pid: process.pid });
    expect(lines[0].project).toContain("repo");
  });
});

describe("the model", () => {
  const byId = (rows: TimelineRow[], id: string) => rows.find((r) => r.id === id)!;
  test("rows: running tickets first, then finished, by start; labels, titles, states; markers with the question", () => {
    const t = buildTimeline(fixture(8));
    expect(t.rows.map((r) => [r.id, r.running])).toEqual([
      ["T-102", true], ["T-103", true], ["T-104", true], ["T-108", true], ["T-101", false], ["T-105", false], ["T-106", false], ["T-107", false],
    ]);
    const live = byId(t.rows, "T-102");
    expect(live).toMatchObject({ label: "DA-T-102", title: "Export the report as CSV" });
    expect(live.state).toBe("tests-pre 2m30s (42%), eta 3m30s");
    const bar = live.bars.find((b) => b.live && b.kind === "merge")!;
    expect(bar).toMatchObject({ phase: "tests-pre", family: "test", pct: 42, etaMs: 210_000, end: new Date(FIXTURE_NOW).toISOString() });
    expect(bar.line).toContain("[merge T-102] tests-pre 2m30s of ~6m (42%), eta 3m30s · step 2/4 unit-2");
    expect(bar.steps.map((s) => s.result)).toEqual(["cached"]); // a step that ended inside the running phase
    expect(byId(t.rows, "T-103").state).toMatch(/^wait-lock /);
    expect(byId(t.rows, "T-103").bars.find((b) => b.live && b.kind === "merge")).toMatchObject({ family: "lock-wait", wait: true, detail: "2 of 3 in line" });
    const ask = byId(t.rows, "T-104");
    expect(ask.state).toBe("asking");
    expect(ask.markers.filter((m) => m.type === "ask").map((m) => m.text)).toEqual(["question 1: Should the CSV use ; or , as the separator?", "question 2: Keep the old export button?"]);
    expect(ask.bars.filter((b) => b.family === "ask").map((b) => [b.live, b.detail])).toEqual([[false, "Should the CSV use ; or , as the separator?"], [true, "Keep the old export button?"]]);
    const gone = byId(t.rows, "T-108");
    expect(gone.state).toBe("working"); // T-108 works; the gone tab is T-111 in a larger fixture
    expect(byId(t.rows, "T-101")).toMatchObject({ running: false, state: "done" });
  });

  test("a merge logged phase by phase: bars with results, steps on their phase, a failed run outlined; the lock row", () => {
    const t = buildTimeline(fixture(8));
    const done = byId(t.rows, "T-101");
    expect(done.bars.filter((b) => b.kind === "merge").map((b) => [b.phase, b.family, b.result, b.approx])).toEqual([
      ["wait-slot", "wait", "ok", false], ["tests-pre", "test", "ok", false], ["wait-lock", "lock-wait", "ok", false], ["tests-locked", "merge", "ok", false], ["push", "push", "ok", false],
    ]);
    expect(done.bars.find((b) => b.phase === "tests-pre")!.steps.map((s) => `${s.i}/${s.n} ${s.result}`)).toEqual(["1/4 cached", "2/4 ok", "3/4 ok", "4/4 ok"]);
    expect(done.bars[0]).toMatchObject({ phase: "work", result: "ok", live: false });
    expect(done.markers.map((m) => m.type)).toEqual(["session", "claimed", "merged", "done"]);
    const red = byId(t.rows, "T-105");
    const pre = red.bars.filter((b) => b.phase === "tests-pre");
    expect(pre.map((b) => b.result)).toEqual(["fail", "ok"]);
    expect(pre[0].steps.map((s) => s.result)).toEqual(["ok", "fail"]); // steps of the red run stay on the red run
    expect(red.markers.find((m) => m.type === "failed")!.text).toBe("merge failed: tests-failed — Tests failed (exit 1) — NOT pushed to main.");
    // The lock: tests-locked + push of each merge as one hold, in time order; none for the merge still waiting.
    expect(t.lock.map((h) => [h.id, h.phases.join("+"), h.approx])).toEqual([
      ["T-101", "tests-locked+push", false], ["T-105", "tests-locked+push", false], ["T-106", "tests-locked+push", true], ["T-107", "tests-locked+push", false],
    ]);
    for (let i = 1; i < t.lock.length; i++) expect(Date.parse(t.lock[i].start)).toBeGreaterThanOrEqual(Date.parse(t.lock[i - 1].end));
  });

  test("merges before the phase log: approximate bars derived backwards from merged.timings", () => {
    const t = buildTimeline(fixture(8));
    const old = byId(t.rows, "T-106");
    const merged = Date.parse(old.markers.find((m) => m.type === "merged")!.at);
    const bars = old.bars.filter((b) => b.kind === "merge");
    expect(bars.map((b) => [b.phase, (Date.parse(b.end) - Date.parse(b.start)) / 1000, b.approx])).toEqual([
      ["wait-slot", 60, true], ["tests-pre", 600, true], ["wait-lock", 180, true], ["tests-locked", 300, true], ["push", 12, true],
    ]);
    expect(Date.parse(bars[bars.length - 1].end)).toBe(merged);
    for (let i = 1; i < bars.length; i++) expect(bars[i].start).toBe(bars[i - 1].end);
    // A logged merge is not doubled by its merged.timings.
    expect(byId(t.rows, "T-101").bars.some((b) => b.approx)).toBe(false);
  });

  test("a batch of the merge worker: its phases on the row of each ticket, one hold of the lock; the wait for it; handed over and returned", () => {
    const at = (min: number) => new Date(FIXTURE_NOW - min * MIN).toISOString();
    let seq = 0;
    const ev = (min: number, type: string, id: string, more: object = {}) => ({ seq: ++seq, at: at(min), type, id, ...more }) as VixEvent;
    const phase = (name: string, from: number, to: number) => ({ v: 1 as const, id: null, ids: ["T-001", "T-002"], label: "T-001 +1", kind: "merge", phase: name, start: at(from), end: at(to), result: "ok" as const, detail: "", pid: 7, op: "7" });
    const t = buildTimeline({
      now: FIXTURE_NOW, since: null, slots: [], liveSlots: [],
      events: [
        ...["T-001", "T-002", "T-003"].map((id) => ev(90, "claimed", id, { session: "S" })),
        ev(60, "handed-over", "T-001"), ev(50, "handed-over", "T-002"),
        ev(20, "merged", "T-001", { handed_over: "a", pushed_to: "origin/main", timings: { waitSlot: null, pre: 1500, waitLock: 900, locked: null, push: 60, total: 2400 } }),
        ev(20, "failed", "T-002", { returned: true, step: "merge", reason: "tests-failed", message: "Tests failed", timings: { waitSlot: null, pre: 1500, waitLock: 300, locked: null, push: null, total: 1800 } }),
        ev(5, "handed-over", "T-003"), ev(4, "no-room", "T-003", { drive: "D:" }),
      ],
      phases: [phase("tests-pre", 45, 21), phase("push", 21, 20)],
      progress: [],
    });
    const merge = (id: string) => byId(t.rows, id).bars.filter((b) => b.kind === "merge").map((b) => [b.phase, (FIXTURE_NOW - Date.parse(b.start)) / MIN, (FIXTURE_NOW - Date.parse(b.end)) / MIN, b.live]);
    expect(merge("T-001")).toEqual([["wait-batch", 60, 45, false], ["tests-pre", 45, 21, false], ["push", 21, 20, false]]);
    expect(merge("T-002")).toEqual([["wait-batch", 50, 45, false], ["tests-pre", 45, 21, false], ["push", 21, 20, false]]);
    expect(merge("T-003")).toEqual([["wait-batch", 5, 0, true]]);
    expect(t.lock.map((h) => [h.id, h.label, h.phases])).toEqual([[null, "T-001 +1", ["push"]]]);
    expect([byId(t.rows, "T-002").state, byId(t.rows, "T-002").markers.map((m) => m.type)]).toEqual(["returned", ["claimed", "handed-over", "returned"]]);
    expect(byId(t.rows, "T-003").state).toMatch(/^wait-batch 5m/);
    expect(t.rows.length).toBe(3); // no row of the batch's own
  });

  test("tabs gone end their rows; the board's ✅ ends a row whose events never said done; other operations last", () => {
    const f = fixture(12);
    const t = buildTimeline(f);
    const gone = byId(t.rows, "T-111");
    expect(gone).toMatchObject({ running: false, state: "tab gone" });
    expect(gone.markers.map((m) => m.type)).toContain("gone");
    expect(gone.bars.find((b) => b.phase === "work")!.end).toBe(gone.markers.find((m) => m.type === "gone")!.at);
    // A claimed ticket the board says is done, without a done event: not running.
    const g = fixture(8);
    g.events = g.events.filter((e) => !(e.id === "T-101" && e.type === "done"));
    expect(byId(buildTimeline(g).rows, "T-101").running).toBe(false);
    g.tickets = g.tickets!.map((x) => (x.id === "T-101" ? { ...x, status: "⏳ DOING" } : x));
    expect(byId(buildTimeline(g).rows, "T-101").running).toBe(true);
    // An operation outside a ticket (gate --full): its own row, after the tickets.
    g.phases.push({ v: 1, id: null, label: "full", kind: "gate", phase: "tests-full", start: new Date(FIXTURE_NOW - 30 * MIN).toISOString(), end: new Date(FIXTURE_NOW - 10 * MIN).toISOString(), result: "ok", detail: "", pid: 7, op: "7" });
    const rows = buildTimeline(g).rows;
    expect(rows[rows.length - 1]).toMatchObject({ key: "gate:full", id: null, label: "full", title: "gate --full" });
  });

  test("the machine band: one lane per slot (reserved last), live holds to now, this project's marked", () => {
    const t = buildTimeline(fixture(8));
    expect(t.machine.lanes.map((l) => l.slot)).toEqual(["heavy-1", "heavy-2", "heavy-3", "heavy-4", "heavy-locked-1"]);
    expect(t.machine.projects.map((p) => [p.name, p.own])).toEqual([["billing-service", false], ["demo-app", true]]);
    const live = t.machine.lanes.flatMap((l) => l.holds).filter((h) => h.live);
    expect(live.map((h) => [h.slot, h.own, h.end])).toEqual([["heavy-1", true, new Date(FIXTURE_NOW).toISOString()], ["heavy-2", false, new Date(FIXTURE_NOW).toISOString()]]);
    expect(t.machine.lanes.find((l) => l.slot === "heavy-locked-1")!.holds.every((h) => h.project === PROJECT)).toBe(true);
    // A slot kept for other work has a line for what ran before: the hold goes on from there.
    const f = fixture(8), s = f.liveSlots.find((x) => x.slot === "heavy-1")!, end = new Date(Date.parse(s.start) + 60_000).toISOString();
    f.slots.push({ v: 1, ...s, declared: false, end });
    expect(buildTimeline(f).machine.lanes[0].holds.slice(-2).map((h) => [h.start, h.end, h.live])).toEqual([[s.start, end, false], [end, new Date(FIXTURE_NOW).toISOString(), true]]);
  });

  test("--since: what ended before it is left out, running rows stay; the range starts there", () => {
    const all = buildTimeline(fixture(30));
    const since = FIXTURE_NOW - 60 * MIN;
    const t = buildTimeline({ ...fixture(30), since });
    expect(t.from).toBe(new Date(since).toISOString());
    expect(t.rows.length).toBeLessThan(all.rows.length);
    for (const r of t.rows) {
      expect(r.running || Date.parse(r.end) >= since).toBe(true);
      for (const b of r.bars) expect(b.live || Date.parse(b.end) >= since).toBe(true);
      for (const m of r.markers) expect(Date.parse(m.at)).toBeGreaterThanOrEqual(since);
    }
    expect(all.rows.filter((r) => r.running).map((r) => r.id)).toEqual(t.rows.filter((r) => r.running).map((r) => r.id));
    for (const h of t.lock) expect(Date.parse(h.end)).toBeGreaterThanOrEqual(since);
    expect(all.from < t.from).toBe(true);
    expect([sinceOf("all"), sinceOf("6h", 1e9), sinceOf("90m", 1e9), sinceOf("2d", 1e9)]).toEqual([null, 1e9 - 6 * 3600e3, 1e9 - 90 * MIN, 1e9 - 2 * 86400e3]);
    expect(() => sinceOf("soon")).toThrow(/--since/);
  });

  test("families of phase names", () => {
    expect(["work", "ask", "wait-slot", "wait-gate", "wait-reset", "wait-lock", "tests-pre", "tests-locked", "tests-full", "run", "setup", "push", "final", "rebase", "locked", "wait-batch", "tests-find", "x"].map(familyOf)).toEqual([
      "work", "ask", "wait", "wait", "wait", "lock-wait", "test", "merge", "test", "test", "test", "push", "push", "merge", "merge", "wait", "test", "other",
    ]);
  });
});

// Records added to fixture(8) (it has T-102 running tests-pre at 42 % and T-103 2nd in line for the lock), times before FIXTURE_NOW.
const ago = (msAgo: number) => new Date(FIXTURE_NOW - msAgo).toISOString();
function withRecords(...more: Record<string, unknown>[]) {
  const f = fixture(8), base = f.progress[0];
  f.progress.push(...more.map((m, k) => ({ ...base, op: `x${k}`, pid: 7000 + k, step: null, place: null, expectedMs: null, ...m }) as ProgressRecord));
  return f;
}
const PARTS = [
  { name: "unit#1", done: 7, total: 9, expectedMs: null, startedAt: ago(60_000), state: "running" },
  { name: "unit#2", done: 9, total: 9, expectedMs: 50_000, startedAt: ago(90_000), state: "ok" },
  { name: "3", done: null, total: null, expectedMs: 120_000, startedAt: ago(30_000), state: "running" },
  { name: "unit#4", done: 2, total: 9, expectedMs: null, startedAt: ago(60_000), state: "fail" },
  { name: 5, state: "running" }, // no name: not a part
  { name: "unit#6", done: "x", startedAt: 3, state: "lost" }, // fields checked one by one
  { name: "unit#7", done: null, total: null, expectedMs: 20_000, startedAt: ago(60_000), state: "running" }, // past its estimate
];

describe("Running now (the model)", () => {
  test("the shared fraction rule: the estimate first, else the counts; never above 0.99; none without either, or in line", () => {
    const fractions = (...recs: Record<string, unknown>[]) =>
      buildTimeline(withRecords(...recs.map((r, k) => ({ id: null, label: `op${k}`, kind: "heavy", phase: "run", phaseStartedAt: ago(60_000), ...r })))).running
        .filter((r) => r.kind === "heavy").map((r) => r.fraction);
    expect(fractions(
      { expectedMs: 240_000, done: 1, total: 2 }, { expectedMs: 30_000 }, { done: 17, total: 42 }, { expectedMs: 0, done: 42, total: 42 }, { done: null, total: 42 },
      { done: 3, total: 0 }, {}, { expectedMs: 240_000, place: { position: 1, waiting: 1 } },
    )).toEqual([0.25, 0.99, 17 / 42, 0.99, null, null, null, null]);
  });

  test("one entry per running operation: label, phase, fraction, counts, eta; waits with their place in line, no bar", () => {
    const t = buildTimeline(fixture(8));
    expect(t.running.map((r) => [r.label, r.phase, r.place?.position ?? null])).toEqual([["DA-T-102", "tests-pre", null], ["DA-T-103", "wait-lock", 2]]);
    const [tests, wait] = t.running;
    expect(tests).toMatchObject({
      key: "T-102", id: "T-102", title: "Export the report as CSV", kind: "merge", family: "test", wait: false, elapsedMs: 150_000, expectedMs: 360_000,
      etaMs: 210_000, overMs: 0, words: null, parts: [], step: { i: 2, n: 4, name: "unit-2" },
    });
    expect(tests.fraction).toBe(150 / 360);
    expect(tests.line).toContain("tests-pre 2m30s of ~6m (42%), eta 3m30s");
    expect(wait).toMatchObject({ family: "lock-wait", wait: true, fraction: null, etaMs: 180_000, words: "2nd in line, ~3m" });
    // Counts only, past its estimate, neither estimate nor counts (outside a ticket), a record still starting (left out).
    const t2 = buildTimeline(withRecords(
      { id: "T-108", label: "T-108", phaseStartedAt: ago(80_000), done: 17, total: 42, unit: "files" },
      { id: "T-101", label: "T-101", phase: "tests-locked", phaseStartedAt: ago(400_000), expectedMs: 300_000 },
      { id: null, label: "full", kind: "gate", phase: "tests-full", phaseStartedAt: ago(30_000) },
      { id: "T-105", label: "T-105", phase: "starting", phaseStartedAt: ago(1000) },
    ));
    expect(t2.running.map((r) => r.label)).toEqual(["DA-T-101", "DA-T-102", "DA-T-108", "full", "DA-T-103"]);
    const [over, , counts, gate] = t2.running;
    expect(over).toMatchObject({ family: "merge", fraction: 0.99, etaMs: 0, overMs: 100_000 });
    expect(counts).toMatchObject({ fraction: 17 / 42, done: 17, total: 42, unit: "files", etaMs: null, overMs: null });
    expect(gate).toMatchObject({ key: "gate:full", id: null, title: "gate --full", fraction: null, words: null, etaMs: null });
    // Nothing running: an empty list (the CLI test checks it in the JSON).
    expect(buildTimeline({ ...fixture(8), progress: [] }).running).toEqual([]);
  });

  test("a split step's parts: a fraction each from its own start, ended parts full; records without parts have none", () => {
    const t = buildTimeline(withRecords({ id: "T-108", label: "T-108", phaseStartedAt: ago(90_000), done: 18, total: 36, unit: "files", parts: PARTS }));
    const op = t.running.find((r) => r.id === "T-108")!;
    expect(op.fraction).toBe(0.5);
    expect(op.parts.map((p) => [p.name, p.state, p.done, p.total, p.fraction, p.etaMs, p.overMs])).toEqual([
      ["unit#1", "running", 7, 9, 7 / 9, null, null], ["unit#2", "ok", 9, 9, 1, null, null], ["3", "running", null, null, 0.25, 90_000, 0], ["unit#4", "fail", 2, 9, 1, null, null],
      ["unit#6", "running", null, null, null, null, null], ["unit#7", "running", null, null, 0.99, 0, 40_000],
    ]);
    expect(buildTimeline(withRecords({ id: "T-108", label: "T-108", parts: null })).running.find((r) => r.id === "T-108")!.parts).toEqual([]);
    expect(buildTimeline(withRecords({ id: "T-108", label: "T-108", parts: "x" })).running.find((r) => r.id === "T-108")!.parts).toEqual([]);
  });
});

describe("the text rendering", () => {
  test("one line per row with what it does now and a coarse bar; the lock row; the slot band; the legend", () => {
    const t = buildTimeline({ ...fixture(8), since: FIXTURE_NOW - 6 * 3600e3 });
    const text = timelineText(t, { width: 40, project: "demo-app" });
    const lines = text.split("\n");
    expect(lines[0]).toMatch(/^Timeline of demo-app · last 6h00m \(\d\d:\d\d → \d\d:\d\d\)$/);
    const row = (label: string) => lines.find((l) => l.startsWith(label))!;
    expect(row("DA-T-102")).toContain("tests-pre 2m30s (42%), eta 3m30s");
    expect(row("DA-T-104")).toContain("asking");
    expect(row("DA-T-105")).toContain("!"); // its red run
    for (const l of lines.slice(1, 9)) expect(l.split("|")[1].length).toBe(40);
    expect(row("DA-T-101")).toMatch(/\|\s*-+[^|]*P/);
    expect(row("merge-main lock")).toMatch(/free\s+\|.*#/);
    expect(row("heavy slots (machine)")).toMatch(/2 held now\s+\|.*[1-9]/);
    expect(lines[lines.length - 1]).toContain("! failed");
    expect(timelineText(buildTimeline({ ...fixture(0), liveSlots: [], slots: [] }))).toContain("nothing logged in this range");
  });
});

describe("vixtab timeline (CLI)", () => {
  test("--json is the model of the project's files; text by default; --since checked", () => {
    const dir = join(root, "cli");
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
    const home = join(dir, "repo.vixtab");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "events.jsonl"), [
      { seq: 1, at: new Date(Date.now() - 20 * MIN).toISOString(), type: "claimed", id: "T-001", session: "x" },
      { seq: 2, at: new Date(Date.now() - 5 * MIN).toISOString(), type: "merged", id: "T-001", timings: { waitSlot: null, pre: 60, waitLock: 5, locked: null, push: 2, total: 70 } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    appendLine(timelineFile(home), { v: 1, id: null, label: "full", kind: "gate", phase: "tests-full", start: new Date(Date.now() - 9 * MIN).toISOString(), end: new Date(Date.now() - 8 * MIN).toISOString(), result: "fail", detail: "", pid: 1, op: "1" });
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k !== "VIXTAB_HOME" && v !== undefined)) as Record<string, string>;
    const run = (...a: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "timeline", ...a], { cwd: repo, env });
    const j = run("--json");
    expect(j.exitCode).toBe(0);
    const t = JSON.parse(j.stdout.toString());
    expect(t.v).toBe(1);
    expect(t.running).toEqual([]); // nothing runs
    expect(t.rows.map((r: TimelineRow) => r.key)).toEqual(["T-001", "gate:full"]);
    expect(t.rows[0].bars.filter((b: { approx: boolean }) => b.approx).map((b: { phase: string }) => b.phase)).toEqual(["push", "wait-lock", "tests-pre"].reverse());
    const txt = run("--since", "1h");
    expect(txt.exitCode).toBe(0);
    expect(txt.stdout.toString()).toContain("merge-main lock");
    expect(run("--since", "soon").exitCode).toBe(2);
  }, LIMIT);
});

describe("the page (extension/timeline-view.js)", () => {
  const { timelineHtml, client } = require("../extension/timeline-view.js");
  test("a whole page with a strict CSP and one nonce: no external script, style or font; the model inside it", () => {
    const model = buildTimeline(fixture(3));
    const html: string = timelineHtml(model, { nonce: "abc123", cspSource: "vscode-resource:", orientation: "columns", range: "24h", inView: true });
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain(`content="default-src 'none'; style-src vscode-resource: 'nonce-abc123'; script-src 'nonce-abc123';`);
    expect(html.match(/<script nonce="abc123">/g)!.length).toBe(1);
    expect(html.match(/<script/g)!.length).toBe(1);
    expect(html).not.toMatch(/<script[^>]* src=|<link |@import|https?:\/\//);
    expect(html).toContain('"orientation":"columns"');
    expect(html).toContain('"range":"24h"');
    expect(html).toContain("DA-T-102");
    expect(html).toContain('class="in-view"');
    // Text from the data cannot close the script.
    const evil = buildTimeline(fixture(1));
    evil.rows[0].title = "</script><script>alert(1)</script>";
    const e: string = timelineHtml(evil, {});
    expect(e.match(/<script/g)!.length).toBe(1);
    expect(timelineHtml(null, { orientation: "sideways", range: "3w" })).toContain('"orientation":"rows","range":"6h"');
    expect(() => new Function(`return (${client.toString()})`)()).not.toThrow();
  });

  test("the Running now strip: a bar per running operation with its width, a thin bar per part, place words, hidden when nothing runs", () => {
    const model = buildTimeline(withRecords(
      { id: "T-108", label: "T-108", phaseStartedAt: ago(90_000), done: 18, total: 36, unit: "files", parts: PARTS },
      { id: "T-101", label: "T-101", phase: "tests-locked", phaseStartedAt: ago(400_000), expectedMs: 300_000 },
    ));
    // The page keeps its CSP: the strip's widths are set from the script (CSSOM), never as style attributes.
    const html: string = timelineHtml(model, { nonce: "abc123" });
    expect(html).toContain(`content="default-src 'none'; style-src 'nonce-abc123'; script-src 'nonce-abc123';`);
    expect(html).toContain('"running":[{');
    expect(html).not.toMatch(/\sstyle="/);
    expect(html.match(/<script/g)!.length).toBe(1);

    const page = runPage(client, model);
    const box = page.find("running")[0];
    expect(box.hidden).toBe(false);
    expect(page.find("run-head")[0].textContent).toBe("Running now · 4");
    // T-101 (past its estimate: no percent), T-102 (estimate: the rest hatched), T-108 (counts: the rest faint), then T-103's
    // place in line instead of a bar.
    const main = box.children.filter((n) => n instanceof FakeEl && n.className.startsWith("run-bar") && !n.className.includes("part")) as FakeEl[];
    expect(main.map((b) => [b.find("run-fill")[0].style.width, b.find("run-fill")[0].className, b.find("run-rest")[0].className])).toEqual([
      ["99%", "run-fill k-merge", "run-rest eta"], ["41.7%", "run-fill k-test", "run-rest eta"], ["50%", "run-fill k-test", "run-rest"],
    ]);
    const texts = page.find("run-text").filter((n) => !n.className.includes("part")).map((n) => n.textContent);
    expect(texts).toEqual(["DA-T-101 tests-locked longer than usual (+1m40s)", "DA-T-102 tests-pre 42% · eta 3m30s", "DA-T-108 tests-pre 50% · 18/36 files · 1m30s", "DA-T-103 wait-lock 6m"]);
    expect(page.find("run-words").map((n) => n.textContent)).toEqual(["2nd in line, ~3m"]);
    // One thin bar per part, under T-108's bar: its width, its colour for a failed part, its text.
    const parts = page.find("part").filter((n) => n.className.startsWith("run-bar"));
    expect(parts.map((b) => [b.find("run-fill")[0].style.width, b.find("run-fill")[0].className])).toEqual([
      ["77.8%", "run-fill k-test"], ["100%", "run-fill k-test"], ["25%", "run-fill k-test"], ["100%", "run-fill k-fail"], ["0%", "run-fill k-test"], ["99%", "run-fill k-test"],
    ]);
    expect(page.find("run-text").filter((n) => n.className.includes("part")).map((n) => n.textContent)).toEqual(["#1 7/9", "#2 9/9 ok", "#3 25%", "#4 2/9 fail", "#6", "#7"]);
    const order = box.children.map((n) => (n as FakeEl).className.split(" ")[0]);
    expect(order.indexOf("run-bar")).toBeLessThan(order.indexOf("run-words"));
    // A new model from the extension redraws it: nothing running hides it; a model of an older vixtab (no list) too.
    page.post({ ...model, running: [] });
    expect([box.hidden, box.children.length]).toEqual([true, 0]);
    page.post({ ...model, running: undefined });
    expect(box.hidden).toBe(true);
    page.post(model);
    expect(box.hidden).toBe(false);
    expect(runPage(client, buildTimeline({ ...fixture(3), progress: [] })).find("running")[0].hidden).toBe(true);
  });
});

// A minimal DOM, enough for the page's client() to draw a model (no browser in the unit tests).
class FakeText {
  constructor(public textContent: string) {}
}
class FakeEl {
  className = "";
  title = "";
  hidden = false;
  children: (FakeEl | FakeText)[] = [];
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  on: Record<string, ((e: unknown) => void)[]> = {};
  clientWidth = 900;
  clientHeight = 400;
  scrollWidth = 900;
  scrollHeight = 400;
  scrollLeft = 0;
  scrollTop = 0;
  offsetWidth = 100;
  offsetHeight = 20;
  classList = { add: (c: string) => void (this.className = `${this.className} ${c}`.trim()) };
  constructor(public tagName: string) {}
  get textContent(): string {
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.children = v === "" ? [] : [new FakeText(String(v))];
  }
  append(...nodes: (FakeEl | FakeText | string)[]) {
    for (const n of nodes) this.children.push(typeof n === "string" ? new FakeText(n) : n);
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  addEventListener(type: string, f: (e: unknown) => void) {
    (this.on[type] ??= []).push(f);
  }
  closest() {
    return null;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, width: this.clientWidth, height: this.clientHeight };
  }
  /** Descendants with the class `cls`, in document order. */
  find(cls: string): FakeEl[] {
    return this.children.flatMap((c) => (c instanceof FakeEl ? [...(c.className.split(" ").includes(cls) ? [c] : []), ...c.find(cls)] : []));
  }
}
/** Runs client() on `model` (frozen at its now) in the fake DOM; post() delivers a new model as the extension does. */
function runPage(client: (init: unknown) => void, model: Timeline) {
  const g = globalThis as unknown as Record<string, unknown>;
  const body = new FakeEl("body"), app = new FakeEl("div"), listeners: ((e: unknown) => void)[] = [];
  body.append(app);
  const page = {
    document: { body, getElementById: () => app, createElement: (t: string) => new FakeEl(t), createTextNode: (s: string) => new FakeText(s) },
    window: { innerWidth: 1200, innerHeight: 800, addEventListener: (type: string, f: (e: unknown) => void) => void (type === "message" && listeners.push(f)) },
  };
  const inPage = (f: () => void) => {
    const saved = { document: g.document, window: g.window };
    Object.assign(g, page);
    try {
      f();
    } finally {
      for (const k of ["document", "window"] as const) {
        if (saved[k] === undefined) delete g[k];
        else g[k] = saved[k];
      }
    }
  };
  inPage(() => client({ model, orientation: "rows", range: "6h", inView: false, frozen: true }));
  return {
    find: (cls: string) => body.find(cls),
    post: (m: unknown) => inPage(() => listeners.forEach((f) => f({ data: { type: "model", model: m } }))),
  };
}

describe("the extension", () => {
  test("a row's click brings this window's Claude tab with that label (or a fork of it) to the front", async () => {
    class TabInputWebview {
      constructor(public viewType: string) {}
    }
    const ran: unknown[][] = [];
    const tab = (label: string) => ({ label, input: new TabInputWebview("mainThreadWebview-claudeVSCodePanel") });
    mock.module("vscode", () => ({
      TabInputWebview,
      workspace: { workspaceFolders: [], getConfiguration: () => ({ get: () => true }) },
      window: { tabGroups: { all: [{ viewColumn: 1, tabs: [tab("Orchestrator")] }, { viewColumn: 2, tabs: [tab("DA-T-001"), tab("DA-T-002 (fork)")] }] } },
      commands: { executeCommand: async (...a: unknown[]) => void ran.push(a) },
      StatusBarAlignment: { Left: 1 }, ConfigurationTarget: { Global: 1 },
    }));
    // Another test file may have loaded the extension already, bound to its own "vscode" mock: load it again with this one.
    delete require.cache[require.resolve("../extension/extension.js")];
    const ext = require("../extension/extension.js").timeline;
    expect(await ext.revealTab("DA-T-002")).toBe(true);
    expect(ran).toEqual([["workbench.action.focusSecondEditorGroup"], ["workbench.action.openEditorAtIndex", 1]]);
    expect(await ext.revealTab("DA-T-009")).toBe(false);
    expect(Object.keys(ext.TIMELINE_SINCE)).toEqual(["1h", "6h", "24h", "all"]);
  });
});
