// A made-up project for the timeline tests and screenshots: n tickets of a project "demo-app" with every kind of row — done
// after a merge logged phase by phase (with test steps), a merge running tests (42 %), one in line for the lock, one asking,
// one whose tests failed before they passed, one merged before the phase log (approximate bars from merged.timings), working
// ones, a tab gone — plus heavy slots of this project and of another one.
import type { VixEvent } from "../src/core/events.ts";
import type { PhaseLine, PhaseResult, SlotLine } from "../src/core/phaselog.ts";
import type { ProgressRecord } from "../src/core/progress.ts";
import type { LiveSlot, TabEnd, TimelineInput } from "../src/core/timeline.ts";

export const FIXTURE_NOW = Date.parse("2026-12-22T12:00:00Z");
export const PROJECT = "/work/demo-app";
const OTHER = "/work/billing-service";
const MIN = 60_000;
const iso = (t: number) => new Date(t).toISOString();
const TITLES = [
  "Login form keeps the e-mail after an error", "Export the report as CSV", "Dark mode for the settings page", "Retry failed uploads",
  "Cache the product list", "Faster search index rebuild", "Paginate the order history", "Audit log for admin actions",
  "Rate limit the public API", "Image thumbnails on upload", "Weekly digest e-mail", "Two-factor sign-in",
];

export type Fixture = TimelineInput & { kinds: string[] };

/** The timeline input of `n` tickets at FIXTURE_NOW. */
export function fixture(n: number): Fixture {
  const now = FIXTURE_NOW, events: VixEvent[] = [], phases: PhaseLine[] = [], progress: ProgressRecord[] = [], slots: SlotLine[] = [], liveSlots: LiveSlot[] = [];
  const tabs: TabEnd[] = [], kinds: string[] = [];
  let seq = 0;
  const ev = (type: VixEvent["type"], id: string, at: number, more: Record<string, unknown> = {}) => events.push({ seq: ++seq, at: iso(at), type, id, ...more });
  const pid = (i: number) => 4000 + i;
  const phase = (id: string, i: number, kind: string, name: string, a: number, b: number, result: PhaseResult = "ok", detail = "", op = `${pid(i)}`) =>
    phases.push({ v: 1, id, label: id, kind, phase: name, start: iso(a), end: iso(b), result, detail, pid: pid(i), op });
  const steps = (id: string, i: number, parent: string, a: number, b: number, results: PhaseResult[], op = `${pid(i)}`) => {
    const w = (b - a) / results.length;
    results.forEach((r, k) =>
      phases.push({ v: 1, id, label: id, kind: "merge", phase: parent, start: iso(a + k * w), end: iso(a + (k + 1) * w - 1000), result: r, detail: "", pid: pid(i), op, step: { i: k + 1, n: results.length, name: `unit-${k + 1}` } }),
    );
  };
  const slot = (s: string, project: string, a: number, b: number, note: string, cpus = 8) => slots.push({ v: 1, slot: s, project, cpus, declared: false, note, pid: 1, start: iso(a), end: iso(b) });
  const rec = (id: string, i: number, more: Partial<ProgressRecord>): ProgressRecord => ({
    v: 1, kind: "merge", label: id, id, op: `${pid(i)}`, project: PROJECT, home: "/home", worktree: `/home/wt-${id}`, note: "", pid: pid(i), host: "h", startedAt: iso(now - 20 * MIN),
    phase: "tests-pre", phaseStartedAt: iso(now - 5 * MIN), expectedMs: null, done: null, total: null, unit: null, detail: "", step: null, place: null, updatedAt: iso(now), ...more,
  });
  /** A full merge logged phase by phase, ending (push) at `end`; returns its start. */
  const merge = (id: string, i: number, end: number, o: { redFirst?: boolean } = {}) => {
    const push = [end - 0.3 * MIN, end], locked = [push[0] - 4 * MIN, push[0]], wl = [locked[0] - 2 * MIN, locked[0]], pre = [wl[0] - 9 * MIN, wl[0]], ws = [pre[0] - 1.5 * MIN, pre[0]];
    phase(id, i, "merge", "wait-slot", ws[0], ws[1], "ok", "all 4 slot(s) of this machine busy");
    phase(id, i, "merge", "tests-pre", pre[0], pre[1]);
    steps(id, i, "tests-pre", pre[0], pre[1], ["cached", "ok", "ok", "ok"]);
    slot(`heavy-${(i % 3) + 1}`, PROJECT, pre[0], pre[1], `merge tests (pre) in wt-${id}: bun test`);
    phase(id, i, "merge", "wait-lock", wl[0], wl[1], "ok", "2 of 3 in line");
    phase(id, i, "merge", "tests-locked", locked[0], locked[1]);
    slot("heavy-locked-1", PROJECT, locked[0], locked[1], `merge tests (locked, holding merge-main) in wt-${id}: bun test`);
    phase(id, i, "merge", "push", push[0], push[1]);
    ev("merged", id, end - 1000, { pushed_to: "origin/main", commits: [{ sha: "a1b2c3d4e5", title: "x" }], timings: { waitSlot: 90, pre: 540, waitLock: 120, locked: 240, push: 18, total: 1008 } });
    if (o.redFirst) {
      const a = ws[0] - 20 * MIN;
      phase(id, i, "merge", "tests-pre", a, a + 7 * MIN, "fail", "Tests failed (exit 1) — NOT pushed to main.", `${pid(i)}-r`);
      steps(id, i, "tests-pre", a, a + 7 * MIN, ["ok", "fail"], `${pid(i)}-r`);
      ev("failed", id, a + 7 * MIN, { step: "merge", reason: "tests-failed", code: 1, message: "Tests failed (exit 1) — NOT pushed to main." });
      return a;
    }
    return ws[0];
  };

  for (let i = 0; i < n; i++) {
    const id = `T-${String(101 + i)}`, label = `DA-${id}`;
    const claim = now - 5 * 60 * MIN + i * Math.round((4 * 60 * MIN) / Math.max(n, 6));
    const kind = i < 6 ? ["done", "live-tests", "live-lock", "asking", "red-then-green", "approx"][i] : ["done", "working", "approx", "done", "gone"][(i - 6) % 5];
    kinds.push(kind);
    ev("session_started", id, claim - 20_000, { session_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, label, mode: "tab", model: "default" });
    ev("claimed", id, claim, { session: label, branch: `vixtab/${id}` });
    const doneAt = Math.min(now - 3 * MIN, claim + 55 * MIN);
    switch (kind) {
      case "done":
        merge(id, i, doneAt - MIN);
        ev("done", id, doneAt, { session: label });
        break;
      case "red-then-green": {
        merge(id, i, doneAt - MIN, { redFirst: true });
        ev("done", id, doneAt, { session: label });
        break;
      }
      case "approx":
        ev("merged", id, doneAt - MIN, { pushed_to: "origin/main", commits: [], timings: { waitSlot: 60, pre: 600, waitLock: 180, locked: 300, push: 12, total: 1152 } });
        ev("done", id, doneAt, { session: label });
        break;
      case "live-tests": {
        phase(id, i, "merge", "wait-slot", now - 7 * MIN, now - 5 * MIN, "ok", "RAM: 2.1G free, needs 6.0G");
        progress.push(rec(id, i, { phase: "tests-pre", phaseStartedAt: iso(now - 150_000), expectedMs: 360_000, step: { i: 2, n: 4, name: "unit-2", startedAt: iso(now - 60_000) } }));
        steps(id, i, "tests-pre", now - 150_000, now - 60_000, ["cached"]);
        liveSlots.push({ slot: "heavy-1", project: PROJECT, cpus: 8, declared: false, note: `merge tests (pre) in wt-${id}: bun test`, pid: pid(i), start: iso(now - 150_000) });
        break;
      }
      case "live-lock":
        phase(id, i, "merge", "tests-pre", now - 16 * MIN, now - 6 * MIN);
        progress.push(rec(id, i, { phase: "wait-lock", phaseStartedAt: iso(now - 6 * MIN), expectedMs: 9 * MIN, place: { position: 2, waiting: 3 } }));
        break;
      case "asking":
        ev("ask", id, now - 40 * MIN, { question: 1, session: label, text: "Should the CSV use ; or , as the separator?" });
        ev("answered", id, now - 31 * MIN, { question: 1, text: "Use , and quote fields." });
        ev("ask", id, now - 8 * MIN, { question: 2, session: label, text: "Keep the old export button?" });
        break;
      case "gone":
        tabs.push({ ev: "gone", at: claim + 30 * MIN, label, sessionId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` });
        break;
    }
  }
  // The other project's runs in the machine's slots, and one holding a slot now.
  for (let k = 0; k < 6; k++) slot(`heavy-${(k % 4) + 1}`, OTHER, now - (270 - k * 45) * MIN, now - (250 - k * 45) * MIN, "cargo test --workspace", 12);
  liveSlots.push({ slot: "heavy-2", project: OTHER, cpus: 12, declared: true, note: "cargo test --workspace", pid: 9, start: iso(now - 4 * MIN) });
  const tickets = Array.from({ length: n }, (_, i) => ({ id: `T-${101 + i}`, title: TITLES[i % TITLES.length], status: kinds[i] === "done" || kinds[i] === "approx" || kinds[i] === "red-then-green" ? "✅ DONE" : "⏳ DOING" }));
  return { now, since: null, events, phases, progress, slots, liveSlots, tickets, tabs, project: PROJECT, kinds };
}
