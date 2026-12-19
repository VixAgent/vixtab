// The line for merge-main (src/core/mergequeue.ts): shortest expected locked run first, aging that stops the passing, the
// expected wait; a conflict with a main that moved found while waiting (the merge leaves the line without the lock, exit 4,
// and keeps its place when it comes back); who passed a merge and why, in its merged event. Through the CLI, in throwaway
// repositories; the "test command" is a small script (gate.ts) that may declare its locked run (VIXTAB_LOCKED_ESTIMATE).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { Locks, type Owner, expectedWait, queueOrder } from "../src/core/locks.ts";
import { mergeOrder } from "../src/core/mergequeue.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-mergequeue-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"),
  VIXTAB_MERGE_HEAVY: "0", // no heavy slots here (merge-heavy.test.ts tests those)
};
for (const k of [
  "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE",
  "VIXTAB_PHASE", "VIXTAB_BASE", "VIXTAB_TESTED", "VIXTAB_CHANGED_FILES", "VIXTAB_MERGE_TEST_TIMEOUT", "VIXTAB_HEAVY_SLOT",
  "VIXTAB_LOCKED_ESTIMATE",
])
  delete env[k];

type Out = { code: number; out: string; err: string };
const sh = (cmd: string[], cwd: string): Out => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => {
  const r = sh(["git", ...a], cwd);
  if (r.code !== 0) throw new Error(`git ${a.join(" ")}: ${r.err}`);
  return r.out;
};
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
/** The CLI in the background; `seen.out` is its stdout so far. */
function vtLater(cwd: string, ...a: string[]) {
  const p = Bun.spawn([process.execPath, cli, ...a], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const seen = { out: "" };
  const out = (async () => {
    const dec = new TextDecoder();
    for await (const chunk of p.stdout) seen.out += dec.decode(chunk, { stream: true });
    return (seen.out += dec.decode());
  })();
  const done = Promise.all([out, new Response(p.stderr).text(), p.exited]).then(([out, err, code]): Out => ({ code, out, err }));
  return Object.assign(done, { seen });
}
async function until(ok: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (ok()) return true;
  return ok();
}

// The test command: records its phase to <log>; in the pre phase it declares its locked run (seconds) when given one.
const gate = join(root, "gate.ts");
writeFileSync(
  gate,
  `import { appendFileSync, writeFileSync } from "node:fs";
const [log, estimate] = process.argv.slice(2);
const e = process.env;
appendFileSync(log, JSON.stringify({ phase: e.VIXTAB_PHASE ?? null, cwd: process.cwd() }) + "\\n");
if (e.VIXTAB_PHASE === "pre" && estimate) writeFileSync(e.VIXTAB_LOCKED_ESTIMATE!, estimate);
`,
);
const gateCmd = (log: string, estimate = "") => ["--", process.execPath, gate, log, ...(estimate ? [estimate] : [])];

/** <dir>/origin.git (bare) + <dir>/project on a private board, main holding a.txt. */
function project(name: string) {
  const dir = join(root, name), P = join(dir, "project");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  writeFileSync(join(P, "a.txt"), "a\n");
  git(P, "add", "a.txt");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  expect(vt(P, "init").code).toBe(0);
  const H = `${P}.vixtab`, origin = join(dir, "origin.git");
  return {
    dir, P, H, origin,
    L: new Locks(join(H, "locks")),
    titles: () => git(origin, "log", "--reverse", "--format=%s", "main").trim().split("\n"),
    events: (id: string) => readEvents(H).filter((e) => e.id === id),
  };
}
type Project = ReturnType<typeof project>;

/** A ticket claimed by a session that wrote `text` into `file` in one commit and wrote its Answer. */
function worked(p: Project, id: string, file: string, text: string): string {
  expect(vt(p.P, "ticket", "new", `Work ${id}`).code).toBe(0);
  expect(vt(p.P, "ticket", "claim", id, "--as", `S-${id}`).code).toBe(0);
  const W = join(p.H, `wt-${id}`);
  writeFileSync(join(W, file), text);
  git(W, "add", file);
  git(W, "commit", "-q", "-m", `work of ${id}`);
  const board = join(p.H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
  writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
  return W;
}

describe("the order of the line", () => {
  const w = (ticket: string, more: Partial<Owner>) => ({ pid: 1, host: "h", at: new Date(0).toISOString(), note: ticket, ticket, ...more });

  test("no claims: arrival order; with claims: shortest first; past aging (or saying nothing): arrival order, ahead of the rest", () => {
    const now = 100_000;
    const plain = [w("1", {}), w("2", {}), w("3", {})];
    expect(queueOrder(plain, now).map((x) => x.ticket)).toEqual(["1", "2", "3"]);
    const line = [
      w("older-cli", {}), // says nothing: it and everyone before it stay in arrival order
      w("long-old", { since: 0, expectMs: 600_000, agedAt: 90_000 }), // aged
      w("long", { since: 10_000, expectMs: 300_000, agedAt: 500_000 }),
      w("short", { since: 20_000, expectMs: 15_000, agedAt: 500_000 }),
      w("short-2", { since: 30_000, expectMs: 15_000, agedAt: 500_000 }), // equal: arrival order
      w("board", { since: 40_000, expectMs: 10_000, agedAt: 40_000 }), // agingMs 0: never passed
    ];
    expect(queueOrder(line, now).map((x) => x.ticket)).toEqual(["older-cli", "long-old", "board", "short", "short-2", "long"]);
    // Before long-old's aging it is one of the others, ordered by its length.
    expect(queueOrder(line, 80_000).map((x) => x.ticket)).toEqual(["older-cli", "board", "short", "short-2", "long", "long-old"]);
    // A waiter that said nothing (an older vixtab waits in arrival order): everything up to it keeps arrival order, so a new
    // waiter ahead of it is never ranked behind it (else each would wait on the other with the lock free).
    const mixed = [w("A", { since: 1, expectMs: 5_000, agedAt: 900_000 }), w("B", {}), w("C", { since: 3, expectMs: 1_000, agedAt: 900_000 })];
    expect(queueOrder(mixed, now).map((x) => x.ticket)).toEqual(["A", "B", "C"]);
    // Merges that only push (main unchanged since their tests) expect 0: the one whose turn saves the longest re-test first.
    const pushes = [
      w("p-short", { since: 1, expectMs: 0, skipMs: 15_000, agedAt: 500_000 }),
      w("p-long", { since: 2, expectMs: 0, skipMs: 600_000, agedAt: 500_000 }),
      w("retest", { since: 3, expectMs: 5_000, agedAt: 500_000 }),
      w("p-mid", { since: 4, expectMs: 0, skipMs: 60_000, agedAt: 500_000 }),
    ];
    expect(queueOrder(pushes, now).map((x) => x.ticket)).toEqual(["p-long", "p-mid", "p-short", "retest"]);
    // The merge line ranks each waiter as of main now: tests passed on that very commit ⇒ a push only.
    const merges = [
      w("long", { since: 1, expectMs: 600_000, testedOn: "aaa", agedAt: 500_000 }),
      w("short", { since: 2, expectMs: 15_000, testedOn: "aaa", agedAt: 500_000 }),
      w("no-pre", { since: 3, expectMs: 300_000, agedAt: 500_000 }),
      w("old-base", { since: 4, expectMs: 5_000, testedOn: "000", agedAt: 500_000 }),
    ];
    const show = (main: string) => mergeOrder(merges, main, now).map((x) => `${x.ticket} ${x.expectMs}/${x.skipMs ?? 0}`);
    expect(show("aaa")).toEqual(["long 0/600000", "short 0/15000", "old-base 5000/0", "no-pre 300000/0"]);
    expect(show("bbb")).toEqual(["old-base 5000/0", "short 15000/0", "no-pre 300000/0", "long 600000/0"]);
  });

  test("expected wait: what the holder has left plus the expectations ahead; someone who said nothing counts at the median", () => {
    const now = Date.parse("2026-01-01T00:01:00Z");
    const holder: Owner = { pid: 1, host: "h", at: "2026-01-01T00:00:00Z", note: "holder", expectMs: 90_000 };
    const line = [w("a", { expectMs: 20_000 }), w("b", { expectMs: 40_000 }), w("c", {})];
    const med = 250_000;
    expect(expectedWait(holder, line, 0, med, now)).toEqual({ ms: 30_000, older: 0 });
    expect(expectedWait(holder, line, 2, med, now)).toEqual({ ms: 90_000, older: 0 });
    expect(expectedWait(holder, line, 3, med, now)).toEqual({ ms: 340_000, older: 1 });
    expect(expectedWait({ ...holder, expectMs: 10_000 }, [], 0, med, now)).toEqual({ ms: 0, older: 0 }); // past its expectation
    expect(expectedWait(null, line, 1, med, now)).toEqual({ ms: 20_000, older: 0 });
    // An older holder (60 s into the median 250 s) and an older waiter ahead: 190 s + 250 s + 20 s.
    expect(expectedWait({ ...holder, expectMs: undefined }, [w("o", {}), line[0]], 2, med, now)).toEqual({ ms: 460_000, older: 2 });
  });

  test("Locks.take with claims: a short waiter passes a long one; once the long one is past its aging, nobody does", async () => {
    const L = new Locks(mkdtempSync(join(root, "locks-")));
    const order: string[] = [];
    const wait = (n: string, expectMs: number, agingMs: number) =>
      L.take("x", 20_000, n, { queue: true, expect: { expectMs, agingMs } }).then((r) => (order.push(n), r()));
    let hold = L.tryTake("x", "holder")!;
    const long = wait("long", 600_000, 10_000);
    await until(() => L.waiters("x").length === 1, 5_000);
    const short = wait("short", 1_000, 60_000);
    await until(() => L.waiters("x").length === 2, 5_000);
    hold();
    await Promise.all([long, short]);
    expect(order).toEqual(["short", "long"]);
    // Again, but the short one comes after the long one has waited past its aging (1.5 s): it stays behind.
    order.length = 0;
    hold = L.tryTake("x", "holder")!;
    const long2 = wait("long", 600_000, 1_500);
    await until(() => L.waiters("x").length === 1, 5_000);
    await Bun.sleep(2_000);
    const short2 = wait("short", 1_000, 60_000);
    await until(() => L.waiters("x").length === 2, 5_000);
    expect(queueOrder(L.waiters("x")).map((x) => x.note)).toEqual(["long", "short"]);
    hold();
    await Promise.all([long2, short2]);
    expect(order).toEqual(["long", "short"]);
  }, 30_000);
});

describe("a line shared with an older vixtab", () => {
  test("Locks.take: a waiter that arrived before a waiter that said nothing takes the free lock at once, not after its aging", async () => {
    const L = new Locks(mkdtempSync(join(root, "locks-")));
    const order: string[] = [];
    const hold = L.tryTake("x", "holder")!;
    // 0.12 waiter, aging far away.
    const a = L.take("x", 20_000, "A", { queue: true, expect: { expectMs: 5_000, agingMs: 600_000 } }).then((r) => (order.push("A"), r()));
    await until(() => L.waiters("x").length === 1, 5_000);
    // An older vixtab's waiter: a ticket with no expectMs, taking by arrival.
    const b = L.take("x", 20_000, "B", { queue: true }).then((r) => (order.push("B"), r()));
    await until(() => L.waiters("x").length === 2, 5_000);
    expect(L.waiters("x").map((x) => x.expectMs)).toEqual([5_000, undefined]);
    hold();
    await Promise.all([a, b]);
    expect(order).toEqual(["A", "B"]);
  }, 30_000);
});

describe("ticket merge in a busy line", () => {
  const p = project("busy");

  test("short first, the place and expected wait shown, who passed whom; a conflict found while waiting leaves the line without the lock and keeps the place", async () => {
    const log = join(p.dir, "busy.log");
    const tickets: [string, string, string, string][] = [
      ["T-001", "long.txt", "long\n", "300"], // a long locked run: passed by the short ones
      ["T-002", "short.txt", "short\n", "1"],
      ["T-003", "a.txt", "three\n", "2"], // T-003 and T-004 change the same line of a.txt
      ["T-004", "a.txt", "four\n", "200"],
    ];
    for (const [id, file, text] of tickets) worked(p, id, file, text);
    let hold: (() => void) | null = p.L.tryTake("merge-main", "test holder")!;
    const runs: Promise<Out>[] = [];
    try {
      // They enter the line one after the other (each after the previous one's pre phase), while the lock is held here.
      for (const [i, [id, , , estimate]] of tickets.entries()) {
        const run = vtLater(p.P, "ticket", "merge", id, ...gateCmd(log, estimate));
        runs.push(run);
        expect(await until(() => p.L.waiters("merge-main").length === i + 1, 60_000)).toBe(true);
        // A merge says its wait once it has waited 1 s: T-001 says it while still alone in line (on a fast machine the
        // others would all be in line, and main moved, within that second).
        if (i === 0) expect(await until(() => run.seen.out.includes("== Waiting for the merge lock"), 20_000)).toBe(true);
      }
      // main is still what their tests passed on: each expects only a push; the one whose turn saves the longest re-test first.
      const order = () =>
        mergeOrder(p.L.waiters("merge-main"), git(p.P, "rev-parse", "origin/main").trim()).map((x) => `${x.note.replace(/^.*wt-/, "")} ${x.expectMs}/${x.skipMs ?? 0}`);
      expect(order()).toEqual(["T-001 0/300000", "T-004 0/200000", "T-003 0/2000", "T-002 0/1000"]);
      // Someone else pushes to main (this repository fetches it): now each must test again, and expects its pre run.
      const clone = join(p.dir, "clone");
      git(p.dir, "clone", "-q", "origin.git", "clone");
      writeFileSync(join(clone, "other.txt"), "other\n");
      git(clone, "add", "other.txt");
      git(clone, "-c", "user.name=Other", "-c", "user.email=other@example.invalid", "commit", "-q", "-m", "other");
      git(clone, "push", "-q", "origin", "HEAD:main");
      git(p.P, "fetch", "-q", "origin", "main");
      const moved = ["T-002 1000/0", "T-003 2000/0", "T-004 200000/0", "T-001 300000/0"];
      expect(await until(() => JSON.stringify(order()) === JSON.stringify(moved), 20_000)).toBe(true);
      // vixtab session queue shows the line, in that order, with each expected wait.
      const q = vt(p.P, "session", "queue");
      expect(q.code).toBe(0);
      expect(q.out).toContain('merge-main lock: pid ');
      expect(q.out).toContain("test holder");
      const shown = /^merge line \(shortest first.*$/m.exec(q.out)?.[0] ?? "";
      expect(shown.indexOf("wt-T-002")).toBeGreaterThan(0);
      expect(shown.indexOf("wt-T-002")).toBeLessThan(shown.indexOf("wt-T-003"));
      expect(shown.indexOf("wt-T-004")).toBeLessThan(shown.indexOf("wt-T-001"));
      expect(shown).toContain("expects 1s");
      expect(shown).toMatch(/4\. pid \d+ merge .*wt-T-001 \(expects 5m00s, in line \d+s, expected wait ~\d+m\d+s \(1 from an older vixtab counted at the median\)\)/);
      hold();
      hold = null;
    } finally {
      hold?.();
    }
    const [r1, r2, r3, r4] = await Promise.all(runs);
    expect([r1.code, r2.code, r3.code, r4.code]).toEqual([0, 0, 0, 4]);
    expect(p.titles()).toEqual(["initial", "other", "work of T-002", "work of T-003", "work of T-001"]);
    expect(r1.out).toMatch(/== Waiting for the merge lock "merge-main": 1 of 1 in line, expected wait ~\d+m\d+s \(1 from an older vixtab counted at the median\); this merge expects a push only \(main is still what its tests passed on\); holder: test holder/);
    // T-004: main moved to T-003's push, which conflicts with it: it left before its turn, the worktree mid-rebase.
    expect(r4.out).toMatch(/== main moved to [0-9a-f]{10} and this branch now conflicts with it \(a\.txt\): leaving the merge line without taking the lock/);
    expect(r4.err).toContain("Rebase conflict in a.txt. Resolve it in");
    expect(r4.out).toMatch(/merge timings: tests-pre \d+s, wait-lock \d+s, total \d+s/);
    const failed = p.events("T-004").filter((e) => e.type === "failed").at(-1)!;
    expect(failed).toMatchObject({ reason: "conflict", code: 4, files: ["a.txt"], timings: { locked: null, push: null } });
    expect(failed.queue).toMatchObject({ position: 2, waiting: 4, expectSec: 200, order: "short-first", left: "conflict", keptPlace: false });
    // T-001 was passed by the 2 short merges that came after it; T-004 never had the lock.
    const merged = p.events("T-001").find((e) => e.type === "merged")!;
    expect(merged.queue).toMatchObject({ position: 1, waiting: 1, expectSec: 300, left: null });
    expect((merged.queue as { overtaken: unknown[] }).overtaken).toEqual([
      { by: "merge wt-T-002", reason: "shorter: it expected 1s, this merge 5m00s" },
      { by: "merge wt-T-003", reason: "shorter: it expected 2s, this merge 5m00s" },
    ]);
    expect(r1.out).toContain("passed in line by merge wt-T-002: shorter: it expected 1s, this merge 5m00s");
    expect(p.events("T-002").find((e) => e.type === "merged")?.queue).toMatchObject({ overtaken: [] });
    // T-004 resolves the conflict and merges again: back at the place it left (its first wait counts for its aging).
    const W4 = join(p.H, "wt-T-004");
    writeFileSync(join(W4, "a.txt"), "three and four\n");
    git(W4, "add", "a.txt");
    const cont = Bun.spawnSync(["git", "rebase", "--continue"], { cwd: W4, env: { ...env, GIT_EDITOR: "true" }, stdout: "pipe", stderr: "pipe" });
    expect(cont.exitCode).toBe(0);
    const again = vt(p.P, "ticket", "merge", "T-004", ...gateCmd(log, "1"));
    expect(again.code).toBe(0);
    expect(again.out).toMatch(/== Back in the merge line at the place it left \d+[smhd]/);
    expect(p.events("T-004").find((e) => e.type === "merged")?.queue).toMatchObject({ keptPlace: true, left: null });
    expect(existsSync(join(p.H, "locks", "merge-main.places"))).toBe(true);
    expect(readdirSync(join(p.H, "locks", "merge-main.places"))).toEqual([]);
    // vixtab events without --json: the line in short.
    const human = vt(p.P, "events").out.split("\n");
    expect(human.find((l) => / failed T-004 /.test(l))).toMatch(/ queue=place:2\/4,left:conflict( |$)/);
    expect(human.find((l) => / merged T-001 /.test(l))).toMatch(/ queue=place:1\/1,overtaken:2$/);
    expect(human.find((l) => / merged T-004 /.test(l))).toMatch(/ queue=place:\d\/\d,kept$/);
    for (const id of ["T-001", "T-002", "T-003", "T-004"]) expect(vt(p.P, "ticket", "done", id).code).toBe(0);
  }, 240_000);

  test("merge.shortFirst: false: arrival order; merge.watchConflicts: false: the conflict shows at the head, under the lock", async () => {
    const cfg = join(p.H, "vixtab.config.json"), saved = readFileSync(cfg, "utf8");
    writeFileSync(cfg, JSON.stringify({ ...JSON.parse(saved), merge: { shortFirst: false, watchConflicts: false } }));
    try {
      const log = join(p.dir, "off.log");
      worked(p, "T-005", "b.txt", "five\n");
      worked(p, "T-006", "b.txt", "six\n");
      let hold: (() => void) | null = p.L.tryTake("merge-main", "test holder")!;
      const runs: Promise<Out>[] = [];
      try {
        runs.push(vtLater(p.P, "ticket", "merge", "T-005", ...gateCmd(log, "300")));
        expect(await until(() => p.L.waiters("merge-main").length === 1, 60_000)).toBe(true);
        runs.push(vtLater(p.P, "ticket", "merge", "T-006", ...gateCmd(log, "1")));
        expect(await until(() => p.L.waiters("merge-main").length === 2, 60_000)).toBe(true);
        expect(queueOrder(p.L.waiters("merge-main")).map((x) => x.note.replace(/^.*wt-/, ""))).toEqual(["T-005", "T-006"]);
        expect(vt(p.P, "session", "queue").out).toContain("merge line (arrival order)");
        hold();
        hold = null;
      } finally {
        hold?.();
      }
      const [r5, r6] = await Promise.all(runs);
      expect([r5.code, r6.code]).toEqual([0, 4]);
      expect(r6.out).not.toContain("leaving the merge line");
      expect(p.events("T-006").filter((e) => e.type === "failed").at(-1)).toMatchObject({ reason: "conflict", files: ["b.txt"], queue: { left: null, order: "arrival" } });
      expect(vt(p.P, "ticket", "done", "T-005").code).toBe(0);
      expect(vt(p.P, "ticket", "release", "T-006").code).toBe(0);
    } finally {
      writeFileSync(cfg, saved);
    }
  }, 180_000);
});

test("config: the merge line's keys and their checks", () => {
  const p = project("config");
  const cfg = join(p.H, "vixtab.config.json"), base = JSON.parse(readFileSync(cfg, "utf8"));
  const config = JSON.stringify(join(import.meta.dir, "..", "src", "core", "config.ts"));
  const merge = () => JSON.parse(sh([process.execPath, "-e", `const { loadConfig } = await import(${config}); console.log(JSON.stringify(loadConfig().merge))`], p.P).out);
  expect(merge()).toMatchObject({ shortFirst: true, aging: 2, watchConflicts: true, lockedSlot: true, lockedPriority: "normal" });
  writeFileSync(cfg, JSON.stringify({ ...base, merge: { shortFirst: false, aging: 3.5, watchConflicts: false, lockedSlot: false, lockedPriority: "low" } }));
  expect(merge()).toMatchObject({ shortFirst: false, aging: 3.5, watchConflicts: false, lockedSlot: false, lockedPriority: "low" });
  for (const [bad, msg] of [[{ aging: 0 }, "merge.aging must be a number above 0"], [{ lockedPriority: "high" }, "merge.lockedPriority must be normal or low"]] as const) {
    writeFileSync(cfg, JSON.stringify({ ...base, merge: bad }));
    const r = vt(p.P, "ticket", "list");
    expect([r.code, r.err]).toEqual([2, expect.stringContaining(msg)]);
  }
}, 60_000);
