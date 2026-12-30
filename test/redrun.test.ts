// The rule by which every red is judged (src/core/redrun.ts), and the red runs that are kept until they are explained (src/core/handover.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, claimDir } from "../src/core/config.ts";
import { dropRun, forgetAll, hidIn, keepRun, notHidIn, readRuns, waitedFor } from "../src/core/handover.ts";
import { type InRun, type RedUnit, type SameRun, aboutOf, apartIn, askedIn, judgeRun, only, runKey, togetherText } from "../src/core/redrun.ts";

type U = RedUnit & { slow?: true } & InRun;
const red = (unit: string, more: Partial<U> = {}): U => ({ step: "unit", unit, tests: [`${unit} works`], ...more });
/** 2 parts side by side; the first one of 2 commands. */
const R: SameRun = [{ step: "unit", parts: [[["m", "x"], ["y"]], [["z"]]] }];
const names = (us: Iterable<RedUnit>) => [...new Set([...us].map((u) => u.unit))];

/** Judge R, red in `first`: alone the ones of `own` are red, made again the run is red in `second`; with the runs that it took. */
async function judged(first: U[], own: string[], second: U[] | null, whole = false) {
  const made: string[] = [];
  const j = await judgeRun(R, first, {
    whole,
    alone: async (us) => (made.push(names(us).join("")), us.filter((u) => own.includes(u.unit))),
    again: async () => (made.push("R"), second),
  });
  return j && { made, own: names(j.own.values()), together: names(j.together), flaky: names(j.flaky), said: names(j.said), open: names(j.open) };
}

describe("what the reds of a run are", () => {
  const none = { own: [], together: [], flaky: [], said: [], open: [] };
  test("green without the others: red in the same run again is red only together, green is flaky; what did not finish says nothing", async () => {
    expect(await judged([red("x")], [], [red("x")])).toEqual({ made: ["x", "R"], ...none, together: ["x"], open: ["x"] });
    expect(await judged([red("x")], [], [])).toEqual({ made: ["x", "R"], ...none, flaky: ["x"] });
    expect(await judged([red("x")], [], null)).toBeNull();
  });

  test("red without the others: the run is not made again for it, only for those that are green alone", async () => {
    expect(await judged([red("x")], ["x"], null)).toEqual({ made: ["x"], ...none, own: ["x"] });
    expect(await judged([red("x"), red("z")], ["z"], [red("z")])).toEqual({ made: ["xz", "R"], ...none, own: ["z"], flaky: ["x"] });
  });

  test("the run once more is red in another file: that one is asked alone first", async () => {
    expect(await judged([red("x")], ["z"], [red("z")])).toEqual({ made: ["x", "R", "z"], ...none, own: ["z"], flaky: ["x"] });
    expect(await judged([red("x")], [], [red("y")])).toEqual({ made: ["x", "R", "y"], ...none, together: ["y"], open: ["y", "x"] }); // x: nobody knows
  });

  test("a red by a time limit under load is not asked again in the run; nor is anything when the red files are all of it", async () => {
    expect(await judged([red("x", { slow: true })], [], null)).toEqual({ made: ["x"], ...none, flaky: ["x"] });
    expect(await judged([red("m"), red("x"), red("y"), red("z")], [], null, true)).toMatchObject({ made: ["mxyz"], flaky: ["m", "x", "y", "z"] });
  });

  test("more of a file is red in the run than alone: the run stays known", async () => {
    expect(await judged([red("x", { tests: ["x works", "x is alone"] })], [], [])).toMatchObject({ open: [] });
    const j = await judgeRun(R, [red("x", { tests: ["x works", "x is alone"] })], { whole: false, alone: async () => [red("x")], again: async () => [] });
    expect([names(j!.own.values()), names(j!.open)]).toEqual([["x"], ["x"]]);
  });

  test("a command that names no test is red by whichever of its files is red alone", async () => {
    const all = [red("m", { tests: [] }), red("x", { tests: [] })];
    expect(await judged(all, ["m"], null)).toEqual({ made: ["mx"], ...none, own: ["m"], said: ["x"] });
    expect(aboutOf({ ...all[1], beside: R })).toEqual(["m", "x"]);
    expect(aboutOf({ ...red("x"), beside: R })).toEqual(["x"]);
  });
});

test("the run of some files keeps their parts, commands and order", () => {
  expect(only(R, [red("z"), red("y"), red("m")])).toEqual([{ step: "unit", parts: [[["m"], ["y"]], [["z"]]] }]);
  expect(only(R, [red("x")])).toEqual([{ step: "unit", parts: [[["x"]]] }]);
  expect(only(R, [{ ...red("x"), step: "other" }])).toEqual([]);
});

test("main has a red of a run only when it is that very run and those tests", () => {
  const other: SameRun = [{ step: "unit", parts: [[["m", "x"]]] }], main = [{ ...red("x"), beside: R, apart: true as const }];
  expect([red("x"), red("y"), red("x", { tests: ["another"] }), red("x", { tests: null })].map((u) => apartIn(main, R, u))).toEqual([true, false, false, false]);
  expect([apartIn(main, other, red("x")), apartIn([{ ...red("x"), beside: R }], R, red("x"))]).toEqual([false, false]);
});

test("other runs have asked the same of a file when it ran in 1 command behind all that may have run before it", () => {
  const one = (...files: string[]): SameRun => [{ step: "unit", parts: [[files]] }], line = one("m", "n", "x", "y"), x = [red("x")];
  expect([one("m", "n", "x"), one("n", "z", "m", "x"), one("m", "x", "n"), one("m", "x"), one("m", "n")].map((r) => askedIn([r], line, x))).toEqual([true, true, false, false, false]);
  expect(askedIn([one("m", "x"), one("n", "x")], line, x)).toBe(false); // not in 1 command
  expect(askedIn([one("m", "n", "x"), one("m", "n", "x", "y")], line, [red("x"), red("y")])).toBe(true);
  expect(askedIn([one("m", "n", "x")], line, [red("x"), red("y")])).toBe(false);
  // y is behind m and x in its own part, z ran beside it, whenever.
  expect([one("m", "x", "y"), one("m", "x", "z", "y")].map((r) => askedIn([r], R, [red("y")]))).toEqual([false, true]);
  // A build before them is no file, a file of another step is one.
  const two = (step: string, unit: string): SameRun => [{ step, parts: [[[unit]]] }, ...line];
  expect([two("build", ""), two("other", "o")].map((r) => askedIn([one("m", "n", "x")], r, x))).toEqual([true, false]);
  // No report names a test: any file of its command may be it.
  expect([one("m", "n", "x"), one("m", "n", "x", "y")].map((r) => askedIn([r], line, [red("m", { tests: [] })]))).toEqual([false, true]);
});

test("the message names the other files of the run, those of the same command first", () => {
  expect(togetherText([{ ...red("y"), beside: R }])).toBe("red only together with other files of its run: m, x, z, green alone");
  expect(togetherText([{ ...red("z"), beside: [{ step: "unit", parts: [[["a"], ["z", "b"]]] }] }])).toBe("red only together with other files of its run: b, a, green alone");
  expect(togetherText([{ ...red("m", { tests: [] }), beside: [{ step: "unit", parts: [[["m", "x"]]] }] }])).toBe("red only together, each green alone");
});

describe("the red runs that are not explained yet", () => {
  const root = mkdtempSync(join(tmpdir(), "vixtab-redruns-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  const home = () => ({ repo: root, home: join(root, String(++n)), locks: join(root, String(n), "locks") }) as Config;
  const kept = (c: Config) => readRuns(c).map((r) => [r.run === R || runKey(r.run) === runKey(R) ? "R" : "other", r.tickets, names(r.reds)]);
  const other: SameRun = [{ step: "unit", parts: [[["n", "x"]]] }];

  test("run by run, with every ticket that was in it; explained for one ticket it stays for the others", async () => {
    const c = home();
    await keepRun(c, R, ["T-001"], [red("x")]);
    await keepRun(c, other, ["T-002"], [red("x")]);
    await keepRun(c, structuredClone(R), ["T-001", "T-003"], [red("x"), red("y")]);
    expect(kept(c)).toEqual([["other", ["T-002"], ["x"]], ["R", ["T-001", "T-003"], ["x", "y"]]]);
    await dropRun(c, R, ["T-001", "T-002"]);
    expect(kept(c)).toEqual([["other", ["T-002"], ["x"]], ["R", ["T-003"], ["x", "y"]]]);
    await forgetAll(c, "T-002");
    await dropRun(c, R, ["T-003"]);
    expect(kept(c)).toEqual([]);
  });

  test("which of its tickets came back because of it, until it is explained for them", async () => {
    const c = home(), blamed = () => readRuns(c).map((r) => [r.tickets, r.blamed ?? []]);
    await keepRun(c, R, ["T-001", "T-002"], [red("x")]);
    await keepRun(c, R, ["T-001"], [red("x")], true);
    await keepRun(c, R, ["T-001", "T-003"], [red("y")]);
    expect(blamed()).toEqual([[["T-001", "T-002", "T-003"], ["T-001"]]]);
    await dropRun(c, R, ["T-001"]);
    await keepRun(c, R, ["T-001"], [red("x")]);
    expect(blamed()).toEqual([[["T-002", "T-003", "T-001"], []]]);
  });

  test("what a file that is red by itself hid: for the verification only, until the ticket is done", async () => {
    const c = home(), of = () => readRuns(c).map((r) => [r.tickets, r.hid ?? [], names(r.reds)]);
    await hidIn(c, R, ["T-001", "T-002"], [red("x")]);
    await hidIn(c, only(R, [red("x")]), ["T-001"], [red("x")]);
    await hidIn(c, [{ step: "types", parts: [[[""]]] }, ...only(R, [red("x")])], ["T-001"], [red("x")]);
    await hidIn(c, R, ["T-003"], [{ step: "types", unit: "", tests: null }]);
    expect(of()).toEqual([[[], ["T-001", "T-002"], ["x"]]]);
    await keepRun(c, R, ["T-001"], [red("y")]);
    await dropRun(c, R, ["T-001"]);
    expect(of()).toEqual([[[], ["T-001", "T-002"], ["x", "y"]]]);
    await notHidIn(c, R, ["T-002"]);
    await forgetAll(c, "T-001");
    expect(of()).toEqual([]);
  });

  test("a ticket waits for one of its runs while somebody holds it", async () => {
    const c = home(), waits = () => [R, other].map((r) => waitedFor(c).has(runKey(r)));
    await keepRun(c, R, ["T-001", "T-002"], [red("x")]);
    await keepRun(c, other, ["T-003"], [red("x")]);
    expect(waits()).toEqual([false, false]);
    for (const id of ["T-002", "T-003"]) mkdirSync(claimDir(c, id), { recursive: true });
    expect(waits()).toEqual([true, true]);
    rmSync(claimDir(c, "T-003"), { recursive: true }); // released: its run is kept for whoever takes it up again
    expect([waits(), kept(c).length]).toEqual([[true, false], 2]);
    await forgetAll(c, "T-002");
    expect(waits()).toEqual([false, false]);
  });

  test("a file that is red in a run of its own is not kept: it is never recorded green", async () => {
    const c = home();
    await keepRun(c, only(R, [red("x")]), ["T-001"], [red("x")]);
    await keepRun(c, R, ["T-001"], []);
    expect(kept(c)).toEqual([]);
  });
});
