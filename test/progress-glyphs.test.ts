// The bars of the CLI (src/core/progress.ts) and of the extension (extension/extension.js) use only glyphs the usual editor,
// terminal and status bar fonts have: a fallback font draws other characters with other metrics and the bar looks broken.
// Times are injected: nothing here depends on the clock.
import { describe, expect, mock, test } from "bun:test";
import { type ProgressPart, type ProgressRecord, framedBar, gateLine, partLines, progressText, textBar } from "../src/core/progress.ts";

mock.module("vscode", () => ({ workspace: {}, window: {}, commands: {}, StatusBarAlignment: {}, ViewColumn: {} }));
delete require.cache[require.resolve("../extension/extension.js")];
const ext = require("../extension/extension.js").progress;

const BAR = /^[█─▌●○#\-\[\] ]+$/;
/** Box drawing, block elements and geometric shapes other than the allowed ones. */
const FORBIDDEN = /(?![█─▌●○])[\u2500-\u25ff]/;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (t: number) => new Date(t).toISOString();
const fractions = [...Array.from({ length: 101 }, (_, i) => i / 100), 1 / 3, 0.999, -1, 2, Number.NaN];
const part = (name: string, done: number, state: ProgressPart["state"] = "running"): ProgressPart => ({ name, done, total: 100, expectedMs: null, startedAt: iso(T0), state });
const rec = (done: number): ProgressRecord => ({
  v: 1, kind: "merge", label: "T-050", project: null, home: null, worktree: null, note: "", pid: 1, host: "h", startedAt: iso(T0),
  phase: "tests-pre", phaseStartedAt: iso(T0), expectedMs: null, done, total: 100, unit: "files", detail: "",
  step: { i: 1, n: 1, name: "unit", startedAt: iso(T0) }, place: null, updatedAt: iso(T0),
  parts: [part("unit#1", done), part("unit#2", done, "fail")],
});

describe("bar glyphs", () => {
  for (const mode of ["", "ascii"]) {
    test(`CLI and extension bars stay in the allowed set (VIXTAB_PROGRESS_BAR=${mode || "unset"})`, () => {
      const saved = process.env.VIXTAB_PROGRESS_BAR;
      process.env.VIXTAB_PROGRESS_BAR = mode;
      try {
        for (const f of fractions) for (const bar of [textBar(f), framedBar(f), ext.textBar(f), ext.progressBar(f)]) expect(bar).toMatch(BAR);
        for (let done = 0; done <= 100; done++) {
          const r = rec(done);
          const text = [progressText(r, T0), ...partLines(r, T0), gateLine(r, T0, { bar: true }), ext.progressStatusText([r], T0), ...ext.progressTooltipLines(r, T0)].join("\n");
          expect(text).not.toMatch(FORBIDDEN);
        }
      } finally {
        if (saved === undefined) delete process.env.VIXTAB_PROGRESS_BAR;
        else process.env.VIXTAB_PROGRESS_BAR = saved;
      }
    });
  }

  test("the tooltip's bar is the CLI's text bar", () => {
    const saved = process.env.VIXTAB_PROGRESS_BAR;
    delete process.env.VIXTAB_PROGRESS_BAR;
    try {
      for (const f of fractions) expect(ext.textBar(f)).toBe(textBar(f));
    } finally {
      if (saved !== undefined) process.env.VIXTAB_PROGRESS_BAR = saved;
    }
  });
});
