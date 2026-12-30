// The status bar's progress bars (extension/extension.js): the fraction rule, the 5-dot bar and the tooltip's text bar, the short text and the
// tooltip lines. Times are injected: nothing here depends on the clock.
import { describe, expect, mock, test } from "bun:test";

mock.module("vscode", () => ({ workspace: {}, window: {}, commands: {}, StatusBarAlignment: {}, ViewColumn: {} }));
const ext = require("../extension/extension.js").progress;

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const rec = (o: Record<string, unknown> = {}) => ({
  v: 1, kind: "merge", label: "T-050", id: "T-050", pid: 1, host: "h", phase: "tests-pre", startedAt: iso(T0), phaseStartedAt: iso(T0),
  expectedMs: null, done: null, total: null, unit: null, detail: "", step: null, place: null, updatedAt: iso(T0), ...o,
});
const part = (name: string, o: Record<string, unknown> = {}) => ({ name, done: null, total: null, expectedMs: null, startedAt: iso(T0), state: "running", ...o });

describe("status bar progress bars", () => {
  test("status bar: 5 dots, full only at the end", () => {
    expect(ext.progressBar(0)).toBe("○○○○○");
    expect(ext.progressBar(1 / 3)).toBe("●●○○○");
    expect(ext.progressBar(0.58)).toBe("●●●○○");
    expect(ext.progressBar(0.99)).toBe("●●●●○");
    expect(ext.progressBar(1)).toBe("●●●●●");
  });

  test("fraction: time, else counts; none with a place in line; capped at 0.99", () => {
    expect(ext.progressFraction(rec(), T0)).toBeNull();
    expect(ext.progressFraction(rec({ expectedMs: 100_000, done: 9, total: 10 }), T0 + 58_000)).toBe(0.58);
    expect(ext.progressFraction(rec({ expectedMs: 100_000 }), T0 + 500_000)).toBe(0.99);
    expect(ext.progressFraction(rec({ done: 1, total: 3 }), T0)).toBeCloseTo(1 / 3);
    expect(ext.progressFraction(rec({ done: 3, total: 3 }), T0)).toBe(0.99);
    expect(ext.progressFraction(rec({ expectedMs: 100_000, place: { position: 2, waiting: 3 } }), T0 + 5000)).toBeNull();
    expect(ext.progressFraction(part("a", { state: "fail" }), T0)).toBe(1);
  });

  test("short text: 1, 3 and 5 operations, a wait, an overrun", () => {
    const timed = rec({ expectedMs: 360_000 });
    const wait = rec({ label: "T-051", phase: "wait-lock", place: { position: 2, waiting: 3 } });
    const counted = rec({ label: "T-052", done: 1, total: 3 });
    const at = T0 + 180_000;
    expect(ext.progressStatusText([timed], at)).toBe("T-050 ●●●○○ 50% 3m");
    expect(ext.progressStatusText([timed, wait, counted], at)).toBe("T-050 ●●●○○ 50% 3m · T-051 wait-lock 2nd · T-052 ●●○○○ 33%");
    expect(ext.progressStatusText([{ ...wait, phase: "wait-batch", expectedMs: 420_000 }], at)).toBe("T-051 wait-batch 2nd 4m");
    expect(ext.progressStatusText([timed], T0 + 440_000)).toBe("T-050 ●●●●○ +1m20s");
    expect(ext.progressStatusText([rec({ phase: "run" })], T0 + 150_000)).toBe("T-050 run 2m30s");
  });

  test("tooltip: a bar per part; a record without parts or id is one line", () => {
    const r = rec({
      done: 1, total: 2,
      parts: [part("unit#1", { done: 7, total: 9 }), part("unit#10", { expectedMs: 100_000 }), part("unit#3", { done: 9, total: 9, state: "ok" }), part("unit#4", { state: "stopped" }), part("unit#5")],
    });
    const [head, ...parts] = ext.progressTooltipLines(r, T0 + 50_000);
    expect(head).toStartWith("██████████────────── [merge T-050] tests-pre 50s");
    expect(parts).toEqual([
      "  unit#1  ███████████████▌──── 7/9",
      "  unit#10 ██████████────────── 50%",
      "  unit#3  ████████████████████ 9/9",
      "  unit#4  ████████████████████ stopped",
      "  unit#5  running",
    ]);
    const old = rec({ id: undefined });
    expect(ext.progressTooltipLines(old, T0 + 5000)).toEqual([ext.progressLine(old, T0 + 5000)]);
    expect(ext.progressTooltipLines(rec({ parts: null }), T0)).toHaveLength(1);
  });
});

describe("status bar with many tabs", () => {
  const op = (n: number, o: Record<string, unknown> = {}) => rec({ label: `T-05${n}`, id: `T-05${n}`, ...o });
  const ve = () => "VE";
  const labels = (runs: { label: string }[]) => runs.map((r) => r.label);

  test("order: the active tab's ticket first, forks and older records included", () => {
    const runs = [op(1), op(2), op(3), op(2, { kind: "test" })];
    for (const tab of ["VE-T-052", "VE-T-052 (fork) (fork)"]) {
      const o = ext.orderByActive(runs, tab, ve);
      expect(o.runs).toEqual([runs[1], runs[3], runs[0], runs[2]]);
      expect([...o.active]).toEqual([runs[1], runs[3]]);
    }
    const old = [op(1), op(2, { id: undefined }), op(3, { id: undefined, label: "VE-T-053" })];
    expect(labels(ext.orderByActive(old, "VE-T-052", ve).runs)).toEqual(["T-052", "T-051", "VE-T-053"]);
    expect(labels(ext.orderByActive(old, "VE-T-053 (fork)", ve).runs)).toEqual(["VE-T-053", "T-051", "T-052"]);
  });

  test("order: kept without an active ticket, for another project's tab and for a ticket with nothing running", () => {
    const runs = [op(1), op(2), op(3, { id: null })];
    for (const tab of [null, "Orchestrator", "XY-T-052", "VE-T-052 draft", "VE-T-099", "VE-T-053"]) {
      const o = ext.orderByActive(runs, tab, ve);
      expect(o.runs).toEqual(runs);
      expect(o.active.size).toBe(0);
    }
  });

  const at = T0 + 60_000;
  const four = [
    op(0, { expectedMs: 600_000 }), // 10 %, 9m left
    op(1, { expectedMs: 180_000 }), // 33 %, 2m left
    op(2, { done: 3, total: 4 }), // 75 %, no estimate
    op(3, { phase: "wait-lock", place: { position: 1, waiting: 1 }, expectedMs: 90_000 }),
  ];

  test("at or under the limit: a chip each, the active one marked", () => {
    const active = new Set([four[1]]);
    expect(ext.progressStatusText([four[1], four[0]], at, { active, max: 2 })).toBe("▸T-051 ●●○○○ 33% 2m · T-050 ●○○○○ 10% 9m");
    expect(ext.progressStatusText(four, at, { max: 6 }).split(" · ")).toHaveLength(4);
    expect(ext.progressStatusText([four[0]], at, { max: 1 })).toBe("T-050 ●○○○○ 10% 9m");
  });

  test("past the limit: the active chip, then the summary", () => {
    expect(ext.progressStatusText(four, at)).toBe("3 running ●●○○○ · 1 in line · next T-051 in 2m");
    expect(ext.progressStatusText(four, at, { active: new Set([four[0]]) })).toBe("▸T-050 ●○○○○ 10% 9m · 3 running ●●○○○ · 1 in line · next T-051 in 2m");
    const six = [...four, op(4, { expectedMs: 50_000 }), op(5, { phase: "run" })];
    // T-054 is past its estimate (99 %): it is not the "next in".
    expect(ext.progressStatusText(six, at, { max: 1 })).toBe("5 running ●●●○○ · 1 in line · next T-051 in 2m");
  });

  test("summary: no estimate, nothing to draw", () => {
    expect(ext.progressSummary([op(1, { done: 1, total: 2 }), op(2)], at)).toBe("2 running ●●●○○");
    expect(ext.progressSummary([op(1), op(2)], at)).toBe("2 running");
  });
});
