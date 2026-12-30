// The parts of the verification of main on their own: what it runs next (nextChunk), what it knows of a red (sameRed, mainWas, redOn, seenFrom, redSince), who waits for
// that (waitsOn), and its place in the machine's line (YieldingSlot).
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import { YieldingSlot, heavySlots, heavyWaiters, machineLocks, takeHeavySlot } from "../src/core/heavy.ts";
import { mainWas } from "../src/core/mainline.ts";
import { sameRed } from "../src/core/testcache.ts";
import { nextChunk } from "../src/core/verify.ts";
import { type RedTest, type VerifyState, apartOn, eachOnce, entryOf, redOn, redSince, redText, seenFrom, waitsOn } from "../src/core/verifystate.ts";
import { runKey } from "../src/core/redrun.ts";
import { until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-verifyparts-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("nextChunk", () => {
  const u = (o: Record<string, number | null>) => Object.entries(o).map(([unit, ms]) => ({ unit, ms }));
  test("the longest first, and what fits beside and after it", () => {
    expect(nextChunk(u({ a: 1, b: 8, c: 5, d: 3 }), 2, 1)).toEqual({ units: ["b", "c", "d"], ms: 8 });
    expect(nextChunk(u({ a: 1, b: 8, c: 5, d: 3 }), 1, 1)).toEqual({ units: ["b"], ms: 8 });
  });
  test("short ones together up to the asked length", () => expect(nextChunk(u({ a: 4, b: 4, c: 4, d: 4 }), 1, 10)).toEqual({ units: ["a", "b"], ms: 8 }));
  test("never timed: one per part, length not known", () => expect(nextChunk(u({ a: null, b: 4, c: null, d: null }), 2, 10)).toEqual({ units: ["a", "c"], ms: null }));
  test("what comes first leads; the others only fill what it leaves, and none whose time is not known", () => {
    const d = new Set(["d"]);
    expect(nextChunk(u({ a: 1, b: 8, c: 5, d: 3 }), 1, 10, d)).toEqual({ units: ["d", "c", "a"], ms: 9 });
    expect(nextChunk(u({ a: null, b: 4, d: 3 }), 1, 10, d)).toEqual({ units: ["d", "b"], ms: 7 });
    expect(nextChunk(u({ a: 4, d: null }), 2, 10, d)).toEqual({ units: ["d"], ms: null });
  });
  test("every unit has its turn", () => {
    let left = u({ a: 0, b: 7, c: 7, d: 1, e: 30 }), rounds = 0;
    for (; left.length; rounds++) {
      const next = nextChunk(left, 2, 5).units;
      expect(next.length).toBeGreaterThan(0);
      left = left.filter((x) => !next.includes(x.unit));
    }
    expect(rounds).toBeLessThanOrEqual(3);
  });
});

test("waitsOn: a merge waits for what is listed as red until that commit has said it, and for a run until that was made since it was asked", () => {
  const run = [{ step: "unit", parts: [[["a", "b"]]] }], on = (s: object) => ["1", "2"].map((sha) => waitsOn({ v: 1, rounds: 1, red: [], closed: [], ...s } as unknown as VerifyState, sha));
  expect([on({}), on({ want: "1" }), on({ want: "1", said: "2" })]).toEqual([[false, false], [true, false], [true, false]]);
  // Said early, judged at the end of the round, or it could not be set up.
  expect([on({ want: "1", said: "1" }), on({ want: "1", judged: "1" }), on({ want: "1", error: { sha: "1" } })]).toEqual([[false, false], [false, false], [false, false]]);
  const ask = { run, reds: [], seen: "1" };
  expect([on({ ask: [ask] }), on({ ask: [{ ...ask, cut: "1" }] }), on({ ask: [{ ...ask, hid: true }] })]).toEqual([[true, true], [false, true], [false, false]]);
  // Red there already: it stays for the end of the round, and a merge on another commit asks anew. Seen red on main by the merge worker itself: that counts until somebody says otherwise.
  expect([on({ ask: [{ ...ask, tried: "1" }] }), on({ ask: [{ ...ask, apart: true }] })]).toEqual([[false, false], [false, false]]);
});

test("sameRed: the same tests or fewer; a new one, or a report that names tests on one side only, is not the same", () => {
  const red = (tests: string[] | null, unit = "x") => ({ step: "unit", unit, tests, at: "", seen: "", why: "no-base" }) as RedTest;
  expect([sameRed(red(["a"]), null), sameRed(red(null), ["a"])]).toEqual([false, false]);
  expect([sameRed(red(null), null), sameRed(red(null, ""), null)]).toEqual([true, false]);
  expect(sameRed(red(["a", "b"]), ["b"])).toBe(true);
  expect(sameRed(red(["a", "b"]), ["b", "c"])).toBe(false);
  // Red without a name: it gave no result of its own, or a step that it builds on was red there.
  expect([sameRed(red([]), null), sameRed(red([]), []), sameRed(red(null), [])]).toEqual([false, false, false]);
  for (const tests of [null, ["a"]]) expect(sameRed({ ...red(tests), below: "build" }, tests)).toBe(false);
});

test("mainWas: what a ticket is told of main, for a red without names there, each with its commit; a step that was red with what it hid", () => {
  const red = (unit: string, tests: string[] | null = null, more: object = {}) => ({ step: unit ? "unit" : "build", unit, tests, at: "", seen: "0123456789abcdef", why: "new", ...more }) as RedTest;
  const said = (reds: RedTest[], ...units: [string, (string[] | null)?][]) => mainWas("main", reds, units.map(([unit, tests = null]) => ({ step: unit ? "unit" : "build", unit, tests })));
  const was = (what: string) => `; ${what}: hand over again when main is green, or mend it in this ticket`, hidden = red("a", null, { below: "build" }), build = "main was red in step build at 0123456789";
  expect([said([red("")], [""]), said([red(""), hidden], ["a"]), said([hidden], [""], ["a"]), said([red("a")], ["a", ["t"]])]).toEqual([was(build), was(`${build}, which hid a`), was(`${build}, which hid a`), was("main was red in a at 0123456789")]);
  // The first word on a file counts, which is that of the newest commit.
  const other = red("b", [], { seen: "abcdef0123456789" });
  expect([said([hidden, other, red("c", [], { seen: other.seen })], ["a"], ["b"], ["c"]), said([hidden, { ...hidden, below: undefined, seen: other.seen }], ["a"])]).toEqual([was(`${build}, which hid a; b, c gave no result of their own on main at abcdef0123`), was(`${build}, which hid a`)]);
  expect([said([red(""), hidden], ["b"]), said([red("a", ["t"])], ["a", ["u"]]), said([red("a", null, { passes: "x" })], ["a"])]).toEqual(["", "", ""]);
});

test("redOn: what a run has shown red on this very commit of main, with the tests that were red then", () => {
  const of = (more: Partial<RedTest>, judged: string | null = "new") => redOn({ judged, red: [{ step: "unit", unit: "a", tests: ["t", "u"], at: "", seen: "old", why: "commit", ...more }] } as VerifyState, "new").map((r) => r.tests);
  expect([of({ on: { sha: "new", tests: ["t"] } }), of({ on: { sha: "old", tests: ["t"] } })]).toEqual([[["t"]], []]);
  // Listed by an older VixTab: red on the commit it was found on, and on the one judged last.
  expect([of({}), of({}, "old"), of({ seen: "new" }, null)]).toEqual([[["t", "u"]], [], [["t", "u"]]]);
  // Red in the verification's worktree only, or hidden below a red step: that is not what main is.
  // On a commit where it has passed elsewhere, a red says something of the checkout only; on a later one it is main's.
  expect([of({ passed: "new", on: { sha: "new", tests: ["t"] } }), of({ passed: "old", on: { sha: "new", tests: ["t"] } })]).toEqual([[], [["t"]]]);
  expect([of({ passes: "old" }), of({ below: "build" }), of({ passes: "old", on: { sha: "new", tests: ["t"] } })]).toEqual([[], [], []]);
});

test("seenFrom: what is noted before the end of a round says what that commit is, and that a listed red is green since; nothing else", () => {
  const run = (...of: string[]) => [{ step: "unit", parts: [[of]] }], R = run("a", "b"), at = (sha: string, tests = ["t"]) => ({ sha, tests });
  const red = (unit: string, more: Partial<RedTest> = {}) => ({ step: "unit", unit, tests: ["t"], at: "", seen: "1", why: "commit", ...more }) as RedTest, together = red("a", { beside: R, apart: true }), alone = entryOf(red("c"));
  const on = (sha: string, red: RedTest[], early: object[] = [], more: object = {}) => {
    const s = seenFrom({ v: 1, rounds: 1, verified: null, judged: "1", error: null, closed: [], red, early, ...more } as unknown as VerifyState, sha, (a, b) => a <= b);
    return [...redOn(s, sha), ...apartOn(s)].map((r) => `${r.unit}${r.apart ? " apart" : ""} ${r.tests}`);
  };
  // As it is listed: by itself on the commit that it was seen on, together on every one.
  expect(["1", "2"].map((sha) => on(sha, [together, red("c")]))).toEqual([["c t", "a apart t"], ["a apart t"]]);
  // Red on 2, noted: there only, a listed one in the way that it is red there.
  const two = { sha: "2", red: [{ ...together, seen: "2", on: at("2") }, red("c", { seen: "2", on: at("2", ["u"]) })], green: [] };
  expect(["2", "3"].map((sha) => [on(sha, [], [two]), on(sha, [red("c")], [two])])).toEqual([[["c u", "a apart t"], ["c u", "a apart t"]], [[], []]]);
  // Green on 2: a listed one is no more what main is, there or later, unless the commit that is asked says so itself.
  const green = { sha: "2", red: [], green: [runKey(R), alone] };
  expect(["2", "3"].map((sha) => on(sha, [together, red("c", { on: at("2") })], [green]))).toEqual([[], []]);
  expect(on("3", [red("c", { on: at("3") })], [green])).toEqual(["c t"]);
  expect([on("3", [together], [green, { ...two, sha: "3" }]), on("2", [together], [green, { ...two, sha: "3" }]), on("4", [together], [green, { ...two, sha: "3" }])]).toEqual([["a apart t"], [], ["a apart t"]]);
  expect(on("3", [red("a", { beside: run("a", "c"), apart: true })], [green])).toEqual(["a apart t"]); // that is another run
  // Red on 3, seen by a merge: that 2 was green says nothing of that, wherever it stands in the list, and an answer of 3 itself or of a later one does.
  expect([on("4", [{ ...together, seen: "3" }], [green]), on("4", [{ ...together, on: at("3") }], [green]), on("4", [{ ...together, on: at("3") }], [{ ...green, sha: "4" }, green])]).toEqual([["a apart t"], ["a apart t"], []]);
  expect([["3", "4"], ["4", "3"]].map((shas) => on("5", [together], shas.map((sha) => (sha === "3" ? { ...green, sha } : { ...two, sha }))))).toEqual([["a apart t"], ["a apart t"]]);
  // What was said of a commit that main has no more, as it was set back to an earlier one, is said of nothing that this one is.
  expect(on("1", [together, red("c")], [green])).toEqual(["c t", "a apart t"]);
  // A merge has passed it on that commit since: it is red in the verification's worktree only.
  expect(on("2", [], [two], { closed: [red("c", { fixed: "2" } as object)] })).toEqual(["a apart t"]);
});

test("redSince: a commit that broke a test, and those right before it that say nothing of it", () => {
  const since = (over?: number) => redSince({ step: "unit", unit: "a", tests: null, at: "", seen: "", why: "commit", sha: "0123456789abcdef", title: "x", ticket: "T-1", over });
  const why = "nothing of it: a step that it builds on is red there, or the setup fails";
  expect([since(), since(1), since(2)]).toEqual(["", `, or the commit right before it, which says ${why}`, `, or one of the 2 commits right before it, which say ${why}`].map((x) => `since 0123456789 (T-1 x)${x}`));
});

test("eachOnce: the same tests, red only together with others in several runs since the same commit, are 1 line", () => {
  const run = (...of: string[]) => [{ step: "unit", parts: [[of]] }], red = (unit: string, more: Partial<RedTest> = {}) => ({ step: "unit", unit, tests: ["t"], at: "", seen: "0123456789abcdef", why: "no-base", ...more }) as RedTest;
  const [m, n] = [["m", "a"], ["n", "a"]].map((of, i) => red("a", { beside: run(...of), apart: true, tests: i ? ["u", "t"] : ["t", "u"] })), told = (...reds: RedTest[]) => eachOnce(reds).map((r) => [r.unit, r.tests, r.more ?? 0]);
  expect(told(m, red("b"), n, { ...n, beside: run("o", "a") })).toEqual([["a", ["t", "u"], 2], ["b", ["t"], 0]]);
  expect(redText(eachOnce([m, n])[0])).toBe('a ("t", "u") is red on 0123456789, red only together with other files of its run: m, green alone, and so in 1 other run, no earlier commit is known to pass it');
  // By itself it is another red, and so are another test of the file, and one since another commit, though none is to blame: each of these has to be mended.
  for (const other of [red("a"), { ...n, why: "commit", sha: "fedcba9876543210" } as const, { ...n, tests: ["u"] }, { ...n, seen: "fedcba9876543210" }]) expect(told(m, other).map(([, , more]) => more)).toEqual([0, 0]);
  // Where no test is named it is the command that is red: other files, another red.
  expect(told({ ...m, tests: null }, { ...n, tests: null }).length).toBe(2);
});

describe("YieldingSlot", () => {
  const conf = { repo: "/r", heavy: { slots: 1, memMB: 1, headroomMB: 0, maxCpu: 1, maxCommit: 1 } } as unknown as Config;
  const saved = { ...process.env };
  let n = 0;
  const fresh = () => {
    process.env.VIXTAB_MACHINE_LOCKS = join(root, `slot-${++n}`);
    process.env.VIXTAB_HEAVY_POLL_MS = "20";
    process.env.VIXTAB_CPU_SAMPLE_MS = "20";
    delete process.env.VIXTAB_HEAVY_SLOT;
  };
  afterEach(() => {
    for (const k of ["VIXTAB_MACHINE_LOCKS", "VIXTAB_HEAVY_POLL_MS", "VIXTAB_CPU_SAMPLE_MS", "VIXTAB_HEAVY_SLOT"]) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  });
  const slotOf = (waited = false) => new YieldingSlot(conf, { capMB: 1, note: "verify", waited: () => waited, onWait: () => {} });

  test("holds a slot nobody needs; needed as soon as a run waits; that run gets it, and it waits outside the line", async () => {
    fresh();
    const s = slotOf(), L = machineLocks();
    await s.take();
    expect([heavySlots(L).length, s.needed()]).toEqual([1, null]);
    const other = takeHeavySlot(conf, { capMB: 1, note: "a merge", onWait: () => {} });
    await until("the run stands in line", () => heavyWaiters(L).length === 1);
    expect(s.needed()).toContain("a merge");
    s.release();
    const got = await other;
    const back = s.take();
    await Bun.sleep(100);
    expect([heavySlots(L).length, heavyWaiters(L).length]).toEqual([1, 0]);
    got!();
    await back;
    expect(heavySlots(L).length).toBe(1);
    s.release();
  });

  test("gone without a slot for as long as the rest of it takes: it keeps its slot from then on", async () => {
    fresh();
    const s = slotOf(), L = machineLocks();
    s.rest = 1000;
    s.lost(1000);
    await s.take();
    const other = takeHeavySlot(conf, { capMB: 1, note: "a merge", onWait: () => {} });
    await until("the run stands in line", () => heavyWaiters(L).length === 1);
    expect(s.needed()).toBeNull();
    s.release();
    (await other)!();
  });

  test("somebody waits for it: it gives way to nobody", async () => {
    fresh();
    const s = slotOf(true);
    expect(s.givesWay()).toBe(false);
  });
});
