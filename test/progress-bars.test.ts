// Text bars of the progress lines (src/core/progress.ts): the bar at 0, 1/3, 0.58, 0.999 and 1 (half cells, full only at
// the end), its ascii form, the one fraction rule (estimate, else counts; a wait in line has none; never 100 % while running), the lines with
// a bar and the part lines of a split step, VIXTAB_PROGRESS_BAR=0, gateLine; vixtab progress's screen and its in-place
// redraw on a terminal (a fake writer); the parts as the split runner reports them (partsReport, an injected clock). No wall
// clock: every time is given.
import { describe, expect, test } from "bun:test";
import { inPlace, progressScreen } from "../src/commands/progress.ts";
import {
  type ProgressPart, type ProgressRecord, barsOn, fractionOf, framedBar, gateLine, partFraction, partLines, progress, progressFraction, progressLine,
  progressText, textBar,
} from "../src/core/progress.ts";
import { partsReport } from "../src/core/testcache.ts";

const AT = 1_000_000;
const iso = (t: number) => new Date(t).toISOString();
/** A record whose phase started `el` ms before AT. */
const rec = (more: Partial<ProgressRecord> = {}, el = 302_000): ProgressRecord => ({
  v: 1, kind: "merge", label: "T-050", project: null, home: null, worktree: null, note: "", pid: 1, host: "h", startedAt: iso(0),
  phase: "tests-pre", phaseStartedAt: iso(AT - el), expectedMs: null, done: null, total: null, unit: null, detail: "", step: null,
  place: null, updatedAt: iso(0), ...more,
});
const part = (name: string, more: Partial<ProgressPart> = {}): ProgressPart => ({ name, done: 0, total: 9, expectedMs: null, startedAt: iso(AT - 290_000), state: "running", ...more });

describe("the bar", () => {
  test("20 cells by default: ─ empty, █ full, ▌ half a cell; full only at 1; ascii", () => {
    expect(textBar(0)).toBe("─".repeat(20));
    expect(textBar(1 / 3)).toBe(`${"█".repeat(6)}▌${"─".repeat(13)}`); // 13.3 halves
    expect(textBar(0.58)).toBe(`${"█".repeat(11)}▌${"─".repeat(8)}`); // 23.2 halves
    expect(textBar(0.999)).toBe(`${"█".repeat(19)}▌`); // not full before the end
    expect(textBar(1)).toBe("█".repeat(20));
    expect(textBar(0.5, 4)).toBe("██──");
    expect(textBar(1 / 4, 2)).toBe("▌─");
    for (const f of [0, 0.01, 1 / 3, 0.58, 0.999, 1]) expect([...textBar(f)].length).toBe(20);
    expect([textBar(-1, 3), textBar(2, 3), textBar(Number.NaN, 3)]).toEqual(["───", "███", "───"]);
    expect(framedBar(0.5, 4)).toBe("██──");
    const saved = process.env.VIXTAB_PROGRESS_BAR;
    try {
      process.env.VIXTAB_PROGRESS_BAR = "ASCII";
      expect(barsOn()).toBe(true);
      expect(framedBar(0.72)).toBe(`[${"#".repeat(14)}${"-".repeat(6)}]`);
      expect([framedBar(0, 3), framedBar(0.999, 3), framedBar(1, 3)]).toEqual(["[---]", "[##-]", "[###]"]);
    } finally {
      if (saved === undefined) delete process.env.VIXTAB_PROGRESS_BAR;
      else process.env.VIXTAB_PROGRESS_BAR = saved;
    }
  });

  test("one fraction rule: the estimate, else the counts, else none; at most 0.99 while running; a wait in line has none; an ended part is 1", () => {
    expect(fractionOf({ expectedMs: 600_000, done: 1, total: 4 }, 150_000)).toBe(0.25); // the estimate first
    expect(fractionOf({ expectedMs: null, done: 1, total: 4 }, 150_000)).toBe(0.25);
    expect(fractionOf({ expectedMs: null, done: null, total: 4 }, 150_000)).toBeNull(); // counts without done: none
    expect(fractionOf({ expectedMs: null, done: 0, total: 0 }, 150_000)).toBeNull();
    expect(fractionOf({ expectedMs: 0, done: null, total: null }, 150_000)).toBeNull();
    expect(fractionOf({ expectedMs: 100_000, done: null, total: null }, 150_000)).toBe(0.99); // past the estimate
    expect(fractionOf({ expectedMs: null, done: 4, total: 4 }, 1)).toBe(0.99); // all counted, the phase not ended
    expect(progressFraction(rec({ expectedMs: 600_000 }, 150_000), AT)).toBe(0.25);
    expect(progressFraction(rec({ expectedMs: 600_000, place: { position: 2, waiting: 3 } }, 150_000), AT)).toBeNull();
    expect(progressFraction(rec({ phaseStartedAt: "not a time", expectedMs: 600_000 }), AT)).toBeNull();
    expect(partFraction(part("u#1", { done: 3, total: 9 }), AT)).toBeCloseTo(1 / 3);
    expect(partFraction(part("u#1", { expectedMs: 580_000 }), AT)).toBe(0.5); // its own start: 290 s of 580 s
    expect(partFraction(part("u#1", { done: 9, state: "ok" }), AT)).toBe(1);
    expect(partFraction(part("u#1", { done: 2, state: "fail" }), AT)).toBe(1);
  });
});

describe("the lines", () => {
  test("progressLine with a bar where the fraction is known; words otherwise, and without the option as before", () => {
    const step = { i: 2, n: 2, name: "unit", startedAt: iso(0) };
    const run = rec({ expectedMs: 522_000, done: 17, total: 42, unit: "files", step });
    expect(progressLine(run, AT, { bar: true })).toBe(`[merge T-050] tests-pre ${"█".repeat(11)}▌${"─".repeat(8)} 58% 5m02s of ~8m42s, eta 3m40s · step 2/2 unit · 17/42 files`);
    expect(progressLine(run, AT)).toBe("[merge T-050] tests-pre 5m02s of ~8m42s (58%), eta 3m40s · step 2/2 unit · 17/42 files");
    // Only counts: the bar and percent from them.
    expect(progressLine(rec({ done: 2, total: 5, unit: "files" }), AT, { bar: true })).toBe(`[merge T-050] tests-pre ${"█".repeat(8)}${"─".repeat(12)} 40% 5m02s · 2/5 files`);
    // Past the estimate: the bar stops short of full, no percent, the words say how much longer.
    expect(progressLine(rec({ expectedMs: 200_000 }), AT, { bar: true })).toBe(`[merge T-050] tests-pre ${"█".repeat(19)}▌ 5m02s of ~3m20s, longer than usual (+1m42s)`);
    // A wait in line, a wait without an estimate: their words.
    const wait = rec({ phase: "wait-lock", expectedMs: 522_000, place: { position: 2, waiting: 3 } });
    expect(progressLine(wait, AT, { bar: true })).toBe(progressLine(wait, AT));
    expect(progressLine(wait, AT, { bar: true })).toBe("[merge T-050] wait-lock 5m02s of ~8m42s (58%), eta 3m40s · 2nd of 3 in line");
    const slot = rec({ phase: "wait-slot", detail: "all 11 slots busy" });
    expect(progressLine(slot, AT, { bar: true })).toBe("[merge T-050] wait-slot 5m02s (all 11 slots busy)");
  });

  test("a split step: one line per part under the record's line, names aligned; none without parts; VIXTAB_PROGRESS_BAR=0: the words only", () => {
    const parts = [
      part("unit#1", { done: 7, expectedMs: 400_000 }),
      part("unit#2", { done: 9, expectedMs: 280_000, state: "ok" }),
      part("unit#3", { done: 1, total: 12, expectedMs: 200_000 }),
      part("unit#10", { done: 3, total: 12 }),
    ];
    const r = rec({ expectedMs: 522_000, done: 20, total: 42, unit: "files", parts });
    expect(partLines(r, AT)).toEqual([
      `  unit#1  ${"█".repeat(14)}▌${"─".repeat(5)} 73% 7/9 files, eta 1m50s`,
      `  unit#2  ${"█".repeat(20)} 9/9 files, ok`,
      `  unit#3  ${"█".repeat(19)}▌ 1/12 files, longer than usual (+1m30s)`,
      `  unit#10 ${"█".repeat(5)}${"─".repeat(15)} 25% 3/12 files`,
    ]);
    expect(progressText(r, AT, true).split("\n")).toEqual([progressLine(r, AT, { bar: true }), ...partLines(r, AT)]);
    expect(progressText(r, AT, false)).toBe(progressLine(r, AT)); // words, no part lines
    // Records without parts (other steps, an older vixtab): no part lines.
    expect(partLines(rec(), AT)).toEqual([]);
    expect(partLines(rec({ parts: null }), AT)).toEqual([]);
    expect(progressText(rec({ done: 1, total: 2 }), AT, true)).toBe(progressLine(rec({ done: 1, total: 2 }), AT, { bar: true }));
    const saved = process.env.VIXTAB_PROGRESS_BAR;
    try {
      for (const off of ["0", "false", "off", "NO"]) {
        process.env.VIXTAB_PROGRESS_BAR = off;
        expect(barsOn()).toBe(false);
        expect(progressText(r, AT)).toBe(progressLine(r, AT));
      }
      for (const on of ["1", ""]) {
        process.env.VIXTAB_PROGRESS_BAR = on;
        expect(barsOn()).toBe(true);
      }
      delete process.env.VIXTAB_PROGRESS_BAR;
      expect(barsOn()).toBe(true);
      expect(progressText(r, AT)).toBe(progressText(r, AT, true));
    } finally {
      if (saved === undefined) delete process.env.VIXTAB_PROGRESS_BAR;
      else process.env.VIXTAB_PROGRESS_BAR = saved;
    }
  });

  test("gateLine with a bar: its percent and counts after the step; past the estimate no percent", () => {
    const step = { i: 2, n: 2, name: "unit", startedAt: iso(0) };
    const run = rec({ expectedMs: 522_000, done: 17, total: 42, unit: "files", step });
    expect(gateLine(run, AT, { bar: true })).toBe(`tests 2/2 unit ${"█".repeat(11)}▌${"─".repeat(8)} 58% 17/42 files, 5m02s elapsed, ~3m40s left`);
    expect(gateLine(run, AT)).toBe("tests 2/2 unit, 5m02s elapsed, ~3m40s left");
    expect(gateLine(rec({ phase: "tests-locked", expectedMs: 200_000 }), AT, { bar: true })).toBe(`tests under the merge lock ${"█".repeat(19)}▌, 5m02s elapsed, longer than usual (+1m42s)`);
    expect(gateLine(rec({ phase: "wait-slot", detail: "all 2 slots busy" }), AT, { bar: true })).toBe("waiting for a heavy slot, 5m02s elapsed (all 2 slots busy)");
  });
});

describe("the record's parts", () => {
  test("p.parts() puts them in the record (its text shows them); a new phase clears them", () => {
    const p = progress(null, { kind: "test", label: "wt", print: () => {}, intervalSec: 0 }); // no project: no file, the record in memory
    const saved = process.env.VIXTAB_PROGRESS_BAR;
    delete process.env.VIXTAB_PROGRESS_BAR;
    try {
      p.phase("unit", { total: 4, unit: "files" });
      p.parts([part("unit#1", { total: 2, startedAt: iso(AT) }), part("unit#2", { total: 2, done: 2, startedAt: iso(AT), state: "ok" })]);
      expect(p.text(AT).split("\n").slice(1)).toEqual([`  unit#1 ${"─".repeat(20)} 0% 0/2 files`, `  unit#2 ${"█".repeat(20)} 2/2 files, ok`]);
      p.parts(null);
      expect(p.text(AT)).not.toContain("\n");
      p.parts([part("unit#1", { total: 2, startedAt: iso(AT) })]);
      p.phase("unit-retry");
      expect(p.text(AT)).not.toContain("\n");
    } finally {
      if (saved !== undefined) process.env.VIXTAB_PROGRESS_BAR = saved;
      p.end();
    }
  });
});

describe("vixtab progress", () => {
  test("the screen: each record's text (with --all its project first), or that nothing runs", () => {
    const r = rec({ project: "/p/alpha", done: 1, total: 2, unit: "files", parts: [part("unit#1", { done: 1, total: 1, state: "ok" }), part("unit#2", { total: 1 })] });
    expect(progressScreen([], AT, { all: false, bar: true })).toBe("nothing running in this project");
    expect(progressScreen([], AT, { all: true, bar: true })).toBe("nothing running on this machine");
    expect(progressScreen([r], AT, { all: false, bar: true })).toBe(progressText(r, AT, true));
    expect(progressScreen([r, rec({ project: null })], AT, { all: true, bar: false })).toBe(`alpha: ${progressLine(r, AT)}\n(no project): ${progressLine(rec(), AT)}`);
  });

  test("--watch on a terminal: drawn in place — back up over the rows the last draw took (wrapped lines too), cleared to the end; too tall: the screen cleared", () => {
    const out: string[] = [];
    let size = { columns: 10, rows: 24 };
    const draw = inPlace((s) => out.push(s), () => size);
    draw("abc\ndef\n");
    expect(out).toEqual(["abc\ndef\n"]); // the first draw as it is
    draw("abcdefghijklmnopqrstuvwxy\n\nz"); // 25 columns: 3 rows of 10; an empty line takes 1
    expect(out[1]).toBe("\x1b[2A\r\x1b[Jabcdefghijklmnopqrstuvwxy\n\nz\n");
    draw("x");
    expect(out[2]).toBe("\x1b[5A\r\x1b[Jx\n");
    draw("\x1b[1mbold\x1b[0m-but-short"); // escape sequences take no room
    draw("y");
    expect(out[4]).toBe("\x1b[2A\r\x1b[Jy\n");
    size = { columns: 0, rows: 0 }; // width unknown: one row per line
    draw("a".repeat(50));
    draw("b");
    expect(out[6]).toBe("\x1b[1A\r\x1b[Jb\n");
    size = { columns: 80, rows: 3 };
    draw("1\n2\n3");
    draw("4"); // 3 rows on a 3-row terminal: the cursor cannot get back up there
    expect(out[8]).toBe("\x1b[H\x1b[2J4\n");
  });
});

describe("the parts of a split step as the runner reports them", () => {
  test("partsReport: files done per part, the expected length from their start (time so far + the lane's rest, kept once the rest is 0), the state once ended", () => {
    let t = 50_000;
    const rests: (number | null)[] = [60_000, null];
    const lanes = rests.map((_, k) => ({ rest: () => rests[k] }));
    const rep = partsReport(["unit#1", "unit#2"], [3, 2], lanes, () => t);
    expect(rep.list()).toEqual([
      { name: "unit#1", done: 0, total: 3, expectedMs: 60_000, startedAt: iso(50_000), state: "running" },
      { name: "unit#2", done: 0, total: 2, expectedMs: null, startedAt: iso(50_000), state: "running" }, // no unit time known
    ]);
    t += 20_000;
    rep.tick(0, 2);
    rests[0] = 30_000;
    expect(rep.list()[0]).toMatchObject({ done: 2, expectedMs: 50_000 }); // 20 s so far + 30 s left
    t += 40_000;
    rests[0] = 0; // past its estimate: the length stays, the bar stays short of full
    expect(rep.list()[0]).toMatchObject({ expectedMs: 50_000 });
    rep.tick(0, 1);
    rep.ended(0, "ok");
    rep.tick(1, 2);
    rep.ended(1, "fail");
    expect(rep.list().map((p) => [p.name, p.done, p.state])).toEqual([["unit#1", 3, "ok"], ["unit#2", 2, "fail"]]);
    // A part whose rest is 0 from the start: its length is the time so far.
    const late = partsReport(["u#1"], [1], [{ rest: () => 0 }], () => t);
    t += 5_000;
    expect(late.list()[0].expectedMs).toBe(5_000);
  });
});
