// The timeline of a project's ticket tabs: what vixtab timeline prints and the extension's Timeline view draws (it calls
// vixtab timeline --json). One pure function, buildTimeline, turns what the files hold into rows of bars and markers:
//  - events.jsonl (both files): a ticket's lifecycle — claimed starts its "work" bar, done or released ends it; ask/answered an
//    "ask" bar with ❓ markers; session_started (the tab label), handed-over, merged, failed, returned, pushed, exit markers;
//    main-red, main-green (a test the verification of main found) on the row of the ticket named, else on the verification's.
//  - timeline.jsonl (phaselog.ts): the phases that ended (the merge worker's wait-slot, tests-pre, push…, vixtab heavy,
//    gate --full, session open --wait-gate, usage wait), with results, and the steps of their test commands. A batch's are
//    bars on the row of each of its tickets.
//  - the progress records (progress.ts): the phases running now, a bar that grows to "now" with its % and eta.
//  - merges from before the phase log: their bars derived backwards from merged.timings (and failed.timings), approximate.
//    From the timings of the worker's merges only the wait for the batch (wait-batch), which no phase shows.
//  - the tab log (tabs.ts): a tab closed or gone ends a row that was still working.
// Plus the merge-main lock row (who held it, when: the push, and the tests that ran under it), the machine's
// heavy slot band (heavy.timeline.jsonl and the slots held now, every project's) and the "Running now" list (one entry per
// progress record: its fraction done by the shared rule, counts, eta, place in line, and the parts of a split step).
import { basename } from "node:path";
import type { VixEvent } from "./events.ts";
import type { PhaseLine, PhaseResult, SlotLine } from "./phaselog.ts";
import { fmtDur, ordinal } from "./format.ts";
import { type ProgressPart, type ProgressRecord, partFraction, phaseTiming, progressFraction, progressLine } from "./progress.ts";

/** Colour families of the bars. */
export type BarFamily = "work" | "test" | "wait" | "lock-wait" | "merge" | "push" | "ask" | "other";
export const FAMILIES: BarFamily[] = ["work", "test", "wait", "lock-wait", "merge", "push", "ask", "other"];

export type TimelineStep = { name: string; i: number; n: number; start: string; end: string; result: PhaseResult };
export type TimelineBar = {
  /** merge, heavy, gate, session, usage; "ticket" for the work and ask bars (from events). */
  kind: string;
  phase: string;
  family: BarFamily;
  start: string;
  end: string;
  /** Running now: end is the model's now. */
  live: boolean;
  /** null: running, or a work / ask bar still open. */
  result: PhaseResult | null;
  detail: string;
  /** Derived from merged.timings (before the phase log): times are approximate. */
  approx: boolean;
  /** A wait: for a slot, a gate, the lock or an answer (drawn hatched). */
  wait: boolean;
  /** Live bars with an estimate: percent done (≤ 99) and time left; line: the progress line. */
  pct: number | null;
  etaMs: number | null;
  line: string | null;
  steps: TimelineStep[];
  /** The tickets of the batch it belongs to (more than one). */
  batch?: string[];
};
export type MarkerType = "session" | "claimed" | "ask" | "answered" | "handed-over" | "merged" | "failed" | "returned" | "pushed" | "done" | "released" | "exit" | "closed" | "gone" | "main-red" | "main-green";
export type TimelineMarker = { type: MarkerType; at: string; text: string };
export type TimelineRow = {
  /** The ticket id, or "<kind>:<label>" for an operation outside a ticket. */
  key: string;
  id: string | null;
  /** The tab label (VE-T-035) when a session ran, else the id or the operation's label. */
  label: string;
  title: string;
  running: boolean;
  /** What it does now (the live phase with % / eta, asking, working) or how it ended (done, released, failed, merged). */
  state: string;
  start: string;
  end: string;
  bars: TimelineBar[];
  markers: TimelineMarker[];
};
export type LockHold = { id: string | null; label: string; start: string; end: string; live: boolean; approx: boolean; result: PhaseResult | null; phases: string[] };
export type SlotHold = { slot: string; project: string; own: boolean; cpus: number | null; declared: boolean; note: string; start: string; end: string; live: boolean };
export type PartState = ProgressPart["state"];
/** A part of a split step running now (the record's optional `parts`): its own fraction, from its own start. */
export type RunningPart = { name: string; state: PartState; done: number | null; total: number | null; fraction: number | null; etaMs: number | null; overMs: number | null };
/** An operation running now (one progress record), for the "Running now" strip above the Gantt. */
export type RunningOp = {
  /** The key, id and label of its row (the tab label when a session ran); title: the ticket's or the operation's. */
  key: string;
  id: string | null;
  label: string;
  title: string;
  kind: string;
  phase: string;
  family: BarFamily;
  wait: boolean;
  /** When the phase started, and how long it has run at the model's now. */
  startedAt: string;
  elapsedMs: number;
  expectedMs: number | null;
  /** Done so far by the shared rule (progress.ts progressFraction): ≤ 0.99 while it runs; null: no bar (a wait in line, or no estimate and no counts). */
  fraction: number | null;
  /** Time left to the estimate (0 past it) and how far past it the phase is; null without an estimate. */
  etaMs: number | null;
  overMs: number | null;
  done: number | null;
  total: number | null;
  unit: string | null;
  place: { position: number; waiting: number } | null;
  step: { i: number; n: number; name: string } | null;
  detail: string;
  /** A wait with a place in line: "2nd in line, ~6m"; null otherwise. */
  words: string | null;
  /** The progress line, as vixtab progress prints it. */
  line: string;
  /** The parts of a split step (one test runner each), in order; [] for other records and records without parts. */
  parts: RunningPart[];
};
export type Timeline = {
  v: 1;
  now: string;
  /** The range drawn: from the --since limit (or the first thing logged), to now. */
  from: string;
  to: string;
  since: string | null;
  rows: TimelineRow[];
  /** The merge-main lock: one hold per merge that held it. */
  lock: LockHold[];
  machine: { lanes: { slot: string; holds: SlotHold[] }[]; projects: { project: string; name: string; own: boolean }[] };
  /** What runs now (empty: nothing): operations outside a line first, by start; then those in a line, by place. */
  running: RunningOp[];
};

/** A heavy slot held now (from its lock): end is now. */
export type LiveSlot = { slot: string; project: string; cpus: number | null; declared: boolean; note: string; pid: number; start: string };
/** A tab VixTab opened that was closed (session close) or disappeared (gone). */
export type TabEnd = { ev: "close" | "gone"; at: number; label: string; sessionId: string | null };

export type TimelineInput = {
  now: number;
  /** Only what ends at or after this time (epoch ms); null: everything. */
  since: number | null;
  events: VixEvent[];
  phases: PhaseLine[];
  /** This project's live progress records, with their id filled in (the caller knows the ticket ids). */
  progress: ProgressRecord[];
  slots: SlotLine[];
  liveSlots: LiveSlot[];
  /** The board's tickets: titles, and a ✅ status ends a row whose events never said done. */
  tickets?: { id: string; title: string; status?: string }[];
  tabs?: TabEnd[];
  /** This project's main checkout: its holds in the band are "own". */
  project?: string | null;
};

/** The phases of a merge that hold the merge lock. */
const LOCK_PHASES = new Set(["locked", "tests-locked", "tests-locked-retry", "push"]);

/** The colour family of a phase name. */
export function familyOf(phase: string): BarFamily {
  if (phase === "work") return "work";
  if (phase === "ask") return "ask";
  if (phase === "wait-lock") return "lock-wait";
  if (phase.startsWith("wait")) return "wait";
  if (phase === "locked" || phase === "tests-locked" || phase === "tests-locked-retry" || phase === "rebase") return "merge";
  if (phase === "push" || phase === "final") return "push";
  if (phase.startsWith("tests") || phase === "run" || phase === "setup" || phase === "test") return "test";
  return "other";
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => Date.parse(s);
const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const pathKey = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

const PART_STATES = new Set<string>(["running", "ok", "fail", "stopped"]);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** The record's parts (a split step's), each field checked: a record file may come from any vixtab. [] when it has none. */
function partsOf(r: ProgressRecord): ProgressPart[] {
  if (!Array.isArray(r.parts)) return [];
  return r.parts.flatMap((p) =>
    p && typeof p.name === "string"
      ? [{
          name: p.name, done: num(p.done), total: num(p.total), expectedMs: num(p.expectedMs), startedAt: typeof p.startedAt === "string" ? p.startedAt : r.phaseStartedAt,
          state: PART_STATES.has(p.state) ? p.state : "running",
        }]
      : [],
  );
}

/** The "Running now" entry of a record at `now`; its row gives the label and title. */
function runningOf(r: ProgressRecord, row: TimelineRow | undefined, now: number): RunningOp {
  const el = now - ms(r.phaseStartedAt), exp = r.expectedMs && r.expectedMs > 0 ? r.expectedMs : null;
  const etaMs = exp !== null ? Math.max(0, exp - el) : null;
  const family = familyOf(r.phase);
  const parts = partsOf(r).map((p): RunningPart => {
    const running = p.state === "running", pe = running && p.expectedMs && p.expectedMs > 0 ? p.expectedMs : null, pel = now - ms(p.startedAt);
    return {
      name: p.name, state: p.state, done: p.done, total: p.total, fraction: partFraction(p, now),
      etaMs: pe !== null ? Math.max(0, pe - pel) : null, overMs: pe !== null ? Math.max(0, pel - pe) : null,
    };
  });
  return {
    key: row?.key ?? r.id ?? `${r.kind}:${r.label}`, id: r.id ?? null, label: row?.label ?? r.label, title: row?.title ?? r.ids?.join(", ") ?? "",
    kind: r.kind, phase: r.phase, family, wait: family === "wait" || family === "lock-wait",
    startedAt: r.phaseStartedAt, elapsedMs: Math.max(0, el), expectedMs: exp,
    fraction: progressFraction(r, now), etaMs, overMs: exp !== null ? Math.max(0, el - exp) : null,
    done: r.done, total: r.total, unit: r.unit, place: r.place, step: r.step ? { i: r.step.i, n: r.step.n, name: r.step.name } : null, detail: r.detail,
    words: r.place ? `${ordinal(r.place.position)} in line${etaMs ? `, ~${fmtDur(etaMs)}` : ""}` : null,
    line: progressLine(r, now), parts,
  };
}

function bar(kind: string, phase: string, start: number, end: number, o: Partial<TimelineBar> = {}): TimelineBar {
  const family = familyOf(phase);
  return {
    kind, phase, family, start: iso(start), end: iso(Math.max(start, end)), live: false, result: null, detail: "", approx: false,
    wait: family === "wait" || family === "lock-wait" || family === "ask", pct: null, etaMs: null, line: null, steps: [], ...o,
  };
}

type Draft = {
  key: string;
  id: string | null;
  label: string | null;
  opLabel: string;
  bars: TimelineBar[];
  markers: TimelineMarker[];
  sessions: { sessionId: string; at: number }[];
  /** Open work / ask bars (from events): their start, closed by done / released / answered. */
  work: number | null;
  ask: { at: number; text: string } | null;
  /** Handed over and not decided yet: since when. */
  handed: number | null;
  last: { type: string; at: number } | null;
};

/** The timeline of the files' contents at `now` (see the top of this file). */
export function buildTimeline(inp: TimelineInput): Timeline {
  const now = inp.now, rows = new Map<string, Draft>();
  const row = (id: string | null, kind: string, label: string): Draft => {
    const key = id ?? `${kind}:${label}`;
    let d = rows.get(key);
    if (!d) rows.set(key, (d = { key, id, label: null, opLabel: label, bars: [], markers: [], sessions: [], work: null, ask: null, handed: null, last: null }));
    return d;
  };
  const mark = (d: Draft, type: MarkerType, at: number, text: string) => d.markers.push({ type, at: iso(at), text });
  const closeWork = (d: Draft, at: number, result: PhaseResult | null) => {
    if (d.work !== null) d.bars.push(bar("ticket", "work", d.work, at, { result }));
    d.work = null;
  };
  const closeAsk = (d: Draft, at: number) => {
    if (d.ask) d.bars.push(bar("ticket", "ask", d.ask.at, at, { result: "ok", detail: d.ask.text }));
    d.ask = null;
  };

  /** The wait of a ticket that was handed over until its batch began: its timings say it. */
  const waited = (d: Draft, e: VixEvent, at: number) => {
    const t = (e.timings ?? {}) as Record<string, unknown>, sec = num(t.waitLock), total = num(t.total);
    d.handed = null;
    if (sec && total) d.bars.push(bar("merge", "wait-batch", at - total * 1000, at - (total - sec) * 1000, { result: "ok", detail: "handed over, waits for the merge worker" }));
  };

  // Events, in order: the lifecycle of each ticket.
  const timed: { d: Draft; e: VixEvent; at: number }[] = [];
  for (const e of [...inp.events].sort((a, b) => a.seq - b.seq)) {
    if (!e.id || e.type === "usage_wait" || e.type === "no-room") continue; // a ticket stays what it was: the wait for its batch goes on
    const at = ms(e.at);
    if (!Number.isFinite(at)) continue;
    if (e.type === "main-red" || e.type === "main-green") {
      // On the row of the ticket whose commit it was, else on the verification's own. A ticket's state stays what it was.
      mark(e.ticket ? row(str(e.ticket), "ticket", str(e.ticket)) : row(null, "verify", e.id), e.type, at,
        `${str(e.test) || `step ${str(e.step)}`} ${e.type === "main-red" ? "red on main" : "green on main again"}${e.commit ? ` (${str(e.commit).slice(0, 10)}${e.title ? ` ${str(e.title)}` : ""})` : ""}`);
      continue;
    }
    const d = row(e.id, "ticket", e.id);
    switch (e.type) {
      case "claimed":
        if (d.work === null) d.work = at;
        mark(d, "claimed", at, `claimed by ${str(e.session) || "a session"}${e.takeover ? " (takeover)" : ""}`);
        break;
      case "session_started":
        if (typeof e.label === "string" && e.label) d.label = e.label;
        if (typeof e.session_id === "string") d.sessions.push({ sessionId: e.session_id, at });
        mark(d, "session", at, `session started (${str(e.mode) || "tab"}${e.model && e.model !== "default" ? `, ${str(e.model)}` : ""})`);
        break;
      case "ask":
        closeAsk(d, at);
        d.ask = { at, text: str(e.text) };
        mark(d, "ask", at, `question ${str(e.question)}: ${str(e.text)}`);
        break;
      case "answered":
        closeAsk(d, at);
        mark(d, "answered", at, `answer ${str(e.question)}: ${str(e.text)}`);
        break;
      case "merged":
        mark(d, "merged", at, `merged to ${str(e.pushed_to)}${Array.isArray(e.commits) ? ` (${e.commits.length} commit(s))` : ""}`);
        if (e.handed_over) waited(d, e, at);
        else timed.push({ d, e, at });
        break;
      case "handed-over":
        d.handed = at;
        mark(d, "handed-over", at, "handed over to the merge worker");
        break;
      case "failed":
        mark(d, e.returned ? "returned" : "failed", at, `${str(e.step)} ${e.returned ? "returned" : "failed"}: ${str(e.reason)}${e.message ? ` — ${str(e.message)}` : ""}`);
        if (e.returned) waited(d, e, at);
        else if (e.timings) timed.push({ d, e, at });
        break;
      case "pushed":
        mark(d, "pushed", at, `branch pushed to ${str(e.pushed_to)}`);
        break;
      case "done":
        closeAsk(d, at);
        closeWork(d, at, "ok");
        mark(d, "done", at, "done");
        break;
      case "released":
        closeAsk(d, at);
        closeWork(d, at, null);
        mark(d, "released", at, `released${e.reason ? `: ${str(e.reason)}` : ""}`);
        break;
      case "exit":
        mark(d, "exit", at, `headless session ended (exit ${str(e.code)})`);
        break;
    }
    if (e.type !== "session_started") d.last = { type: e.returned ? "returned" : e.type, at };
  }

  // Tabs closed or gone: a row still working without its tab stops at that moment.
  for (const t of inp.tabs ?? []) {
    if (!t.sessionId) continue;
    for (const d of rows.values()) {
      const s = d.sessions.findLast((x) => x.sessionId === t.sessionId);
      if (!s || t.at < s.at || d.sessions.some((x) => x.at > t.at)) continue;
      mark(d, t.ev === "gone" ? "gone" : "closed", t.at, t.ev === "gone" ? "tab gone (closed by hand or its window closed)" : "tab closed");
      if (!d.last || d.last.at <= t.at) d.last = { type: t.ev, at: t.at };
    }
  }

  // Ended phases and their steps.
  const lines = [...inp.phases].sort((a, b) => ms(a.start) - ms(b.start));
  const byOp = new Map<string, TimelineBar[]>();
  const opKey = (op: string, phase: string) => `${op}\n${phase}`;
  /** Bar `b` on the row of its operation; a batch's on the row of each of its tickets. */
  const onRows = (x: { id?: string | null; ids?: string[]; kind: string; label: string }, b: TimelineBar) => {
    const ids = Array.isArray(x.ids) && x.ids.length > 1 ? x.ids : null;
    if (ids) b.batch = ids;
    for (const id of ids ?? [x.id ?? null]) row(id, x.kind, x.label).bars.push(b);
  };
  for (const l of lines) {
    if (l.step) continue;
    const b = bar(l.kind, l.phase, ms(l.start), ms(l.end), { result: l.result, detail: str(l.detail) });
    onRows(l, b);
    const k = opKey(str(l.op), l.phase);
    byOp.set(k, [...(byOp.get(k) ?? []), b]);
  }

  // Phases running now.
  for (const r of inp.progress) {
    if (r.phase === "starting") continue;
    const start = ms(r.phaseStartedAt), el = now - start, exp = r.expectedMs && r.expectedMs > 0 ? r.expectedMs : null;
    const detail = [r.step ? `step ${r.step.i}/${r.step.n} ${r.step.name}` : "", r.place ? `${r.place.position} of ${r.place.waiting} in line` : "", r.detail].filter(Boolean).join(" · ");
    const b = bar(r.kind, r.phase, start, now, {
      live: true, detail, pct: exp ? Math.min(99, Math.round((el / exp) * 100)) : null, etaMs: exp ? Math.max(0, exp - el) : null, line: progressLine(r, now),
    });
    onRows(r, b);
    if (r.op) byOp.set(opKey(r.op, r.phase), [...(byOp.get(opKey(r.op, r.phase)) ?? []), b]);
  }
  for (const l of lines) {
    if (!l.step) continue;
    const s = ms(l.start), e = ms(l.end);
    const parent = (byOp.get(opKey(str(l.op), l.phase)) ?? []).find((b) => ms(b.start) - 1000 <= s && (b.live || e <= ms(b.end) + 1000));
    parent?.steps.push({ name: l.step.name, i: l.step.i, n: l.step.n, start: l.start, end: l.end, result: l.result });
  }

  // Merges from before the phase log: bars derived backwards from their timings, when no logged phase covers them.
  const ORDER: [string, string][] = [["push", "push"], ["locked", "tests-locked"], ["waitLock", "wait-lock"], ["pre", "tests-pre"], ["waitSlot", "wait-slot"]];
  for (const { d, e, at } of timed) {
    const t = (e.timings ?? {}) as Record<string, unknown>;
    const total = typeof t.total === "number" ? t.total * 1000 : 0;
    const covered = d.bars.some((b) => b.kind === "merge" && !b.approx && ms(b.start) <= at + 1000 && ms(b.end) >= at - Math.max(total, 1000));
    if (covered) continue;
    let end = at, first = true;
    const failure: PhaseResult = e.type === "merged" ? "ok" : e.reason === "timeout" ? "timeout" : e.reason === "conflict" ? "conflict" : "fail";
    for (const [k, phase] of ORDER) {
      const sec = t[k];
      if (typeof sec !== "number" || sec <= 0) continue;
      d.bars.push(bar("merge", phase, end - sec * 1000, end, { approx: true, result: first ? failure : "ok" }));
      end -= sec * 1000;
      first = false;
    }
  }

  // Close what is still open at now: work and ask bars of rows whose tab is not gone.
  const titles = new Map((inp.tickets ?? []).map((t) => [t.id, t.title]));
  const doneOnBoard = new Set((inp.tickets ?? []).filter((t) => t.status?.startsWith("✅")).map((t) => t.id));
  const OTHER: Record<string, string> = { gate: "gate --full", usage: "usage wait", heavy: "vixtab heavy", session: "session open", merge: "merge" };
  const out: TimelineRow[] = [];
  for (const d of rows.values()) {
    const gone = d.last && (d.last.type === "gone" || d.last.type === "close") ? d.last.at : null;
    const ended = gone ?? (d.id && doneOnBoard.has(d.id) ? (d.last?.at ?? now) : null);
    if (d.ask) {
      d.bars.push(bar("ticket", "ask", d.ask.at, ended ?? now, { live: ended === null, detail: d.ask.text }));
    }
    if (d.work !== null) d.bars.push(bar("ticket", "work", d.work, ended ?? now, { live: ended === null }));
    // Handed over and in no batch yet (its worker may have ended: the next command that looks starts another).
    if (d.handed !== null && ended === null && !d.bars.some((b) => b.live && b.phase === "wait-batch")) {
      const from = d.handed, began = Math.min(now, ...d.bars.filter((b) => b.kind === "merge" && ms(b.start) >= from).map((b) => ms(b.start)));
      d.bars.push(bar("merge", "wait-batch", from, began, { live: began === now, result: began === now ? null : "ok", detail: "handed over, waits for the merge worker" }));
    }
    const bars = d.bars.sort((a, b) => ms(a.start) - ms(b.start) || (a.family === "work" ? -1 : 0));
    const markers = d.markers.sort((a, b) => ms(a.at) - ms(b.at));
    if (!bars.length && !markers.length) continue;
    const live = bars.filter((b) => b.live && b.family !== "work" && b.family !== "ask").pop();
    const running = bars.some((b) => b.live);
    const t0 = Math.min(...bars.map((b) => ms(b.start)), ...markers.map((m) => ms(m.at)));
    const t1 = Math.max(...bars.map((b) => ms(b.end)), ...markers.map((m) => ms(m.at)));
    out.push({
      key: d.key, id: d.id, label: d.label ?? d.id ?? d.opLabel, title: d.id ? (titles.get(d.id) ?? "") : (OTHER[d.key.split(":")[0]] ?? d.key.split(":")[0]),
      running, state: stateOf(d, live, running, now), start: iso(t0), end: iso(t1), bars, markers,
    });
  }

  // The range: rows, holds and slots that end before `since` are left out.
  const since = inp.since;
  const keep = <T extends { end: string; live?: boolean }>(x: T) => since === null || x.live || ms(x.end) >= since;
  const rowsIn = out
    .filter((r) => r.running || since === null || ms(r.end) >= since)
    .map((r) => ({ ...r, bars: r.bars.filter(keep), markers: r.markers.filter((m) => since === null || ms(m.at) >= since) }));
  const group = (r: TimelineRow) => (r.id ? (r.running ? 0 : 1) : 2);
  rowsIn.sort((a, b) => group(a) - group(b) || ms(a.start) - ms(b.start) || a.key.localeCompare(b.key));

  // The merge lock: consecutive phases of one merge that hold it are one hold; a batch's stand on each of its rows, once here.
  const lock: LockHold[] = [], seen = new Set<TimelineBar>();
  for (const r of rowsIn) {
    let cur: LockHold | null = null;
    for (const b of r.bars) {
      if (b.kind !== "merge" || !LOCK_PHASES.has(b.phase)) continue;
      if (seen.has(b)) continue;
      seen.add(b);
      if (cur && ms(b.start) - ms(cur.end) <= 2000 && cur.approx === b.approx) {
        Object.assign(cur, { end: b.end, live: b.live, result: b.result });
        cur.phases.push(b.phase);
      } else lock.push((cur = { id: b.batch ? null : r.id, label: b.batch ? `${b.batch[0]} +${b.batch.length - 1}` : r.label, start: b.start, end: b.end, live: b.live, approx: b.approx, result: b.result, phases: [b.phase] }));
    }
  }
  lock.sort((a, b) => ms(a.start) - ms(b.start));

  // The machine's heavy slots, one lane per slot.
  const own = inp.project ? pathKey(inp.project) : null;
  /** A held slot goes on where the log ends that it has already: each work in it has a line of its own (HeavyRelease.next). */
  const goesOn = (s: LiveSlot) => inp.slots.reduce((at, l) => (l.slot === s.slot && l.pid === s.pid && l.end > at ? l.end : at), s.start);
  const holds: SlotHold[] = [
    ...inp.slots.map((s) => ({ slot: s.slot, project: str(s.project), cpus: s.cpus ?? null, declared: !!s.declared, note: str(s.note), start: s.start, end: s.end, live: false })),
    ...inp.liveSlots.map((s) => ({ slot: s.slot, project: s.project, cpus: s.cpus, declared: s.declared, note: s.note, start: goesOn(s), end: iso(now), live: true })),
  ]
    .filter(keep)
    .map((h) => ({ ...h, own: !!own && !!h.project && pathKey(h.project) === own }))
    .sort((a, b) => ms(a.start) - ms(b.start));
  const slotOrder = (s: string) => (s.startsWith("heavy-locked-") ? 1000 + Number(s.slice(13)) : Number(s.slice(6)) || 0);
  const lanes = [...new Set(holds.map((h) => h.slot))].sort((a, b) => slotOrder(a) - slotOrder(b)).map((slot) => ({ slot, holds: holds.filter((h) => h.slot === slot) }));
  const projects = [...new Map(holds.filter((h) => h.project).map((h) => [pathKey(h.project), h])).values()].map((h) => ({ project: h.project, name: basename(h.project.replace(/\\/g, "/")), own: h.own }));

  // Running now: one entry per record (as its live bar), those outside a line first by start, then those in it by place.
  const rowOf = new Map(out.map((r) => [r.key, r]));
  const running = inp.progress
    .filter((r) => r.phase !== "starting")
    .map((r) => runningOf(r, rowOf.get(r.id ?? `${r.kind}:${r.label}`), now))
    .sort((a, b) => Number(!!a.place) - Number(!!b.place) || (a.place?.position ?? 0) - (b.place?.position ?? 0) || ms(a.startedAt) - ms(b.startedAt) || a.label.localeCompare(b.label));

  const starts = [...rowsIn.flatMap((r) => [ms(r.start)]), ...holds.map((h) => ms(h.start))];
  const from = since ?? (starts.length ? Math.min(...starts) : now - 3600_000);
  return { v: 1, now: iso(now), from: iso(Math.min(from, now)), to: iso(now), since: since === null ? null : iso(since), rows: rowsIn, lock, machine: { lanes, projects }, running };
}

function stateOf(d: Draft, live: TimelineBar | undefined, running: boolean, now: number): string {
  if (live) {
    const el = now - ms(live.start), exp = live.etaMs !== null ? el + live.etaMs : null;
    return `${live.phase} ${phaseTiming(el, exp)}`.replace(/ of ~[^,( ]+/, "");
  }
  if (d.ask && running) return "asking";
  const t = d.last?.type;
  if (d.work !== null && running && t !== "handed-over" && t !== "returned") return "working";
  return t === "done" ? "done" : t === "released" ? "released" : t === "failed" ? "failed" : t === "returned" ? "returned" : t === "handed-over" ? "handed over" : t === "merged" ? "merged" : t === "gone" ? "tab gone" : t === "close" ? "tab closed" : t === "claimed" ? "claimed" : running ? "running" : "ended";
}

// ── Text rendering (vixtab timeline) ─────────────────────────────────────────────────────────────────────────────────────

const CHAR: Record<BarFamily, string> = { work: "-", test: "T", wait: ".", "lock-wait": ":", merge: "M", push: "P", ask: "?", other: "o" };
const BAD = new Set<PhaseResult>(["fail", "timeout", "conflict"]);
/** Which bar a column shows: a phase over the work bar, the latest one started. */
function cells(bars: { start: string; end: string; ch: string; bad?: boolean }[], from: number, to: number, width: number): string {
  const step = (to - from) / width;
  let s = "";
  for (let i = 0; i < width; i++) {
    const a = from + i * step, b = a + step;
    let pick: { ch: string; bad?: boolean; rank: number; end: number } | null = null;
    for (const x of bars) {
      if (ms(x.end) < a || ms(x.start) >= b) continue;
      const rank = (x.ch === CHAR.work ? 0 : 1) * 1e15 + ms(x.start);
      if (!pick || rank >= pick.rank) pick = { ch: x.ch, bad: x.bad, rank, end: ms(x.end) };
    }
    s += !pick ? " " : pick.bad && pick.end < b ? "!" : pick.ch;
  }
  return s;
}

/** The timeline for terminals: one line per row (label, what it does now, a coarse bar), the lock row and the slot band. */
export function timelineText(t: Timeline, o: { width?: number; project?: string } = {}): string {
  const width = Math.max(10, o.width ?? 48), from = ms(t.from), to = ms(t.to);
  const span = to - from;
  const fmt = (x: number) => {
    const d = new Date(x), hm = d.toTimeString().slice(0, 5);
    return span >= 20 * 3600_000 ? `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}` : hm;
  };
  const head = `Timeline${o.project ? ` of ${o.project}` : ""} · ${t.since ? `last ${fmtDur(span)}` : "all"} (${fmt(from)} → ${fmt(to)})`;
  if (!t.rows.length && !t.lock.length && !t.machine.lanes.length) return `${head}\nnothing logged in this range`;
  const name = (r: TimelineRow) => `${r.label}${r.title ? ` ${r.title}` : ""}`;
  const W1 = Math.min(30, Math.max(16, ...t.rows.map((r) => name(r).length))), W2 = Math.min(34, Math.max(12, ...t.rows.map((r) => r.state.length)));
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));
  const lines = [head];
  for (const r of t.rows) {
    const bars = r.bars.map((b) => ({ start: b.start, end: b.end, ch: CHAR[b.family], bad: !!b.result && BAD.has(b.result) }));
    lines.push(`${cut(name(r), W1)} ${cut(r.state, W2)} |${cells(bars, from, to, width)}|`);
  }
  const held = t.lock.find((h) => h.live);
  lines.push(`${cut("merge-main lock", W1)} ${cut(held ? `held by ${held.label}` : "free", W2)} |${cells(t.lock.map((h) => ({ start: h.start, end: h.end, ch: "#" })), from, to, width)}|`);
  if (t.machine.lanes.length) {
    const all = t.machine.lanes.flatMap((l) => l.holds), step = span / width;
    let band = "";
    for (let i = 0; i < width; i++) {
      const a = from + i * step, b = a + step;
      const n = all.filter((h) => ms(h.start) < b && ms(h.end) >= a).length;
      band += n === 0 ? " " : n > 9 ? "+" : String(n);
    }
    const busy = all.filter((h) => h.live).length;
    lines.push(`${cut("heavy slots (machine)", W1)} ${cut(`${busy} held now`, W2)} |${band}|`);
  }
  lines.push(`${" ".repeat(W1 + W2 + 2)} ${fmt(from).padEnd(width - 3)}now`);
  lines.push("- work  T tests  . wait (slot, gate, batch)  : lock wait  M merge (locked)  P push  ? asking  ! failed  # lock held  digits: slots held");
  return lines.join("\n");
}
