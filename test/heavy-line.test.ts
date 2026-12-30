// The line of the machine's heavy pool: a run starts before one that waits longer only when it does not put that one off
// (putsOff, startsAt: pure, on a made-up machine and clock), so a run that needs much room is not passed forever, however wrong the
// times are that the others were expected to take; then the same with real slots. The pool counts 8 CPUs here (VIXTAB_MACHINE_CPUS).
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { type HeavyRelease, type PoolRun, type Seen, type SlotNeeds, Holds, YieldingSlot, heavySlotLines, heavySlots, heavyWaiters, machineLocks, putsOff, startsAt, takeHeavySlot } from "../src/core/heavy.ts";
import { heavyTimelineFile } from "../src/core/phaselog.ts";
import { EARLIER } from "../src/core/memory.ts";
import type { Sample } from "../src/core/resources.ts";
import { native } from "../src/core/util.ts";
import { LIMIT, until as waitFor } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-heavy-line-")), machine = join(root, "machine-locks");
const env = { VIXTAB_MACHINE_LOCKS: machine, VIXTAB_MACHINE_CPUS: "8", VIXTAB_CPU_SAMPLE_MS: "30", VIXTAB_HEAVY_SLOT: undefined, VIXTAB_HEAVY_CPUS: undefined };
const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
const setEnv = (e: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
};
setEnv(env);
afterAll(() => {
  setEnv(saved);
  rmSync(root, { recursive: true, force: true });
});

const T0 = Date.parse("2026-12-24T10:00:00Z"), S = 1000;
/** A machine with this much free RAM and an idle CPU, looked at at T0 + `at`. */
const idle = (freeMB = 100_000, at = 0): Sample => ({ at: T0 + at, freeMB, swapMB: 0, commit: null, load: { cpu: 0, groups: null } });
const needs = (cpus: number | null, more: Partial<SlotNeeds> = {}): SlotNeeds => ({ slots: 8, claim: cpus === null ? null : { cpus }, defaultCpus: 1, capMB: 100, headroomMB: 0, maxCommit: 1, maxCpu: 1, ...more });
/** A run that holds a slot since 10 minutes before T0 (grown: its cap is no longer kept free) and ends at T0 + `end`. */
const holds = (name: string, cpus: number, end: number | null, more: Partial<PoolRun> = {}): PoolRun => ({
  name, project: "p", command: "", capMB: 100, cpus, declared: true, endsAt: end === null ? 0 : T0 + end,
  owner: { pid: 1, host: "h", at: new Date(T0 - 600 * S).toISOString(), note: "" }, ...more,
});
/** A run that waits since T0 + `came`. */
const waits = (n: SlotNeeds | undefined, note = "H", came = 0) => ({ note, needs: n as Record<string, unknown> | undefined, since: T0 + came, at: new Date(T0 + came).toISOString() });
/** Who of `older` a run with these CPUs that starts at T0 and ends at T0 + `end` would put off. */
const off = (older: ReturnType<typeof waits>[], runs: PoolRun[], cpus: number, end: number | null, s = idle(), capMB = 100) =>
  putsOff({ capMB, cpus, declared: true, endsAt: end === null ? Infinity : T0 + end }, older, runs, s, T0)?.note ?? null;

describe("who may start before a run that waits longer (pure)", () => {
  test("a run that leaves the other one room, at the time when that one can start, too; what it needs itself is taken by nobody, however short", () => {
    const A = [holds("heavy-1", 6, 600 * S)]; // 2 of 8 CPUs free, all 8 in 10 minutes
    const AB = [holds("heavy-1", 3, 600 * S), holds("heavy-2", 3, 900 * S)]; // 2 free, 5 in 10 minutes
    expect([startsAt(needs(8), A, idle(), T0), startsAt(needs(5), AB, idle(), T0)]).toEqual([T0 + 600 * S, T0 + 600 * S]);
    expect(off([waits(needs(5))], AB, 2, 20 * S)).toBeNull(); // over long before
    expect(off([waits(needs(5))], AB, 2, 600 * S)).toBeNull();
    expect(off([waits(needs(5))], AB, 2, 601 * S)).toBe("H"); // there is room for both, but only once heavy-2 has ended, too
    expect(off([waits(needs(5))], AB, 2, null)).toBe("H"); // not known how long
    expect(off([waits(needs(8))], A, 2, 20 * S)).toBe("H"); // it needs all: were the 20 s wrong, it would wait for this one
    expect(off([waits(needs(4))], A, 2, 9000 * S)).toBeNull(); // 6 are left for the other one's 4
    expect(off([waits(needs(4))], A, 5, 9000 * S)).toBe("H");
  });

  test("the minimum counts, not what it would like; a holder that is late or unknown may end any moment: nobody passes on its account", () => {
    const min = needs(0, { claim: { cpus: 8, minCpus: 2 } });
    expect(off([waits(min)], [holds("heavy-1", 7, 600 * S)], 1, 700 * S)).toBeNull(); // from 600 s on 7 are free
    for (const end of [null, -30 * S]) {
      const A = [holds("heavy-1", 6, end)];
      expect(startsAt(needs(8), A, idle(), T0)).toBe(T0);
      expect(off([waits(needs(8))], A, 2, 1 * S)).toBe("H");
      expect(off([waits(needs(4))], A, 2, 9000 * S)).toBeNull(); // still harmless
    }
  });

  test("slots and RAM count like the CPUs; reserved slots are no shared ones", () => {
    const A = [holds("heavy-1", 1, 600 * S, { capMB: 2000 })];
    const AB = [...A, holds("heavy-2", 1, 900 * S)], two = [waits(needs(null, { slots: 2 }))]; // of 2 slots, 1 is free in 10 minutes
    expect([off(two, AB, 1, 900 * S), off(two, AB, 1, 300 * S)]).toEqual(["H", null]);
    expect(off([waits(needs(null, { slots: 1 }))], A, 1, 300 * S)).toBe("H"); // it needs the only one
    expect(startsAt(needs(null, { slots: 1 }), [holds("heavy-locked-1", 1, 600 * S)], idle(), T0)).toBe(T0);
    // 3000 MB free now, 5000 once A gives its 2000 back; the other one needs 4000.
    const ram = needs(null, { capMB: 4000 });
    expect(startsAt(ram, A, idle(3000), T0)).toBe(T0 + 600 * S);
    expect(off([waits(ram)], A, 1, 9000 * S, idle(3000), 500)).toBeNull();
    expect(off([waits(ram)], A, 1, 9000 * S, idle(3000), 1500)).toBe("H");
  });

  test("what is not the pool's doing holds nobody back once the pool is empty", () => {
    const huge = needs(null, { capMB: 900_000 }), A = [holds("heavy-1", 1, 600 * S)];
    expect([startsAt(huge, A, idle(), T0), startsAt(huge, [], idle(), T0)]).toEqual([T0 + 600 * S, Infinity]);
    expect(off([waits(huge)], [], 8, null)).toBeNull();
    expect(off([waits(huge)], A, 1, 300 * S)).toBeNull();
  });

  test("every run that waits longer counts, first in line first; one of an older vixtab says no needs and holds nobody back", () => {
    const A = [holds("heavy-1", 6, 600 * S)];
    expect(off([waits(needs(2), "small"), waits(needs(8), "big"), waits(needs(8), "big too")], A, 1, null)).toBe("small"); // of the 2 free, 1 would be left
    expect(off([waits(needs(1), "small"), waits(needs(8), "big")], A, 1, null)).toBe("big");
    expect(off([waits(undefined), waits({ slots: 2 } as SlotNeeds)], A, 2, null)).toBeNull();
  });

  /**
   * A stream of small runs, 1 every 20 s, against one that needs 6 of the 8 CPUs: when does that one start? `slower`: how much
   * longer than expected they all really take; `ordered` false: everyone takes what is free, as before there was an order.
   */
  function stream(slower: number, ordered = true): { started: number; passed: number; held: number } {
    let runs = [100, 200, 300].map((end, i) => ({ ...holds(`heavy-${i + 1}`, 2, end * S), ends: end * S * slower })), passed = 0, held = 0;
    const line: number[] = [];
    for (let t = 0; t < 2 * 3600 * S; t += 10 * S) {
      const now = T0 + t, s = idle(100_000, t);
      runs = runs.filter((r) => r.ends > t);
      if (runs.reduce((a, r) => a + (r.cpus ?? 0), 0) <= 2) return { started: t, passed, held };
      if (t % (20 * S) === 0) line.push(t);
      while (line.length && runs.reduce((a, r) => a + (r.cpus ?? 0), 0) + 2 <= 8) {
        const me = { capMB: 100, cpus: 2, declared: true, endsAt: now + 120 * S };
        if (ordered && putsOff(me, [waits(needs(6))], runs, s, now)) {
          held++;
          break; // the others in line are like it
        } else {
          runs.push({ ...holds("heavy-9", 2, 0), ...me, owner: { pid: 1, host: "h", at: new Date(now).toISOString(), note: "" }, ends: t + 120 * S * slower });
          line.shift();
          passed++;
        }
      }
    }
    return { started: Infinity, passed, held };
  }
  test("a stream of small runs never keeps a big one waiting: it starts when the runs before it end, those that fit in before pass", () => {
    expect(stream(1, false).started).toBe(Infinity); // not within 2 hours
    const right = stream(1);
    expect(right.started).toBe(200 * S);
    expect(right.passed).toBeGreaterThan(0);
    expect(right.held).toBeGreaterThan(0);
    // Everything takes 3 times as long as expected: later than hoped, but only by the runs that had started by then.
    expect(stream(3).started).toBeLessThanOrEqual(3 * 300 * S);
  });

  const G = 1024;
  /** A machine that may promise 100 GB, of which programs outside the pool hold `outside` and rise by 5 GB at most. */
  const promised = (outside: number, runs: PoolRun[], at = 0): Seen => ({
    ...idle(1_000_000, at), commit: { used: (outside + runs.reduce((t, r) => t + r.useMB! / G, 0)) * G, limit: 100 * G }, risen: () => ({ commit: 5 * G, ram: 0 }), beyond: () => 0,
  });
  const takes = (gb: number, forS: number): SlotNeeds => needs(null, { slots: 50, capMB: 90 * G, peaksMB: [gb * G], lastsMs: forS * S });
  const held = (name: string, gb: number, from: number, end: number): PoolRun => ({
    ...holds(name, 0, end), declared: false, useMB: gb * G, owner: { pid: 1, host: "h", at: new Date(T0 + from).toISOString(), note: "", peaksMB: [gb * G] },
  });
  /** 1 run that takes 60 GB, and small ones of 5 GB for 2 minutes, 1 every 10 s: when does the large one start? */
  function memoryStream(outside: (t: number) => number, ordered = true): { started: number; passed: number[]; held: number } {
    let runs = [100, 200, 300].map((s, i) => held(`heavy-${i + 1}`, 5, -600 * S, s * S)), put = 0, line = 0;
    const large = takes(60, 600), small = takes(5, 120), passed: number[] = [];
    for (let t = 0; t < 2 * 3600 * S; t += 10 * S) {
      const now = T0 + t;
      runs = runs.filter((r) => r.endsAt > now);
      if (startsAt(large, runs, promised(outside(t), runs, t), now) <= now) return { started: t, passed, held: put };
      for (line++; line; line--) {
        const s = promised(outside(t), runs, t);
        if (startsAt(small, runs, s, now) > now) break;
        const me = held(`heavy-${passed.length + 4}`, 5, t, t + 120 * S);
        if (ordered && putsOff(me, [waits(large)], runs, s, now, me.owner)) {
          put++;
          break;
        }
        runs.push(me);
        passed.push(t);
      }
    }
    return { started: Infinity, passed, held: put };
  }
  test("a stream of small runs never keeps the memory from a large one: it starts as soon as those that ran before it have ended", () => {
    expect(memoryStream(() => 35, false).started).toBe(Infinity); // not within 2 hours
    const all = memoryStream(() => 35); // 35 + 60 + 5 = 100: it needs all that the pool holds
    expect([all.started, all.passed]).toEqual([300 * S, []]);
    const r = memoryStream(() => 30); // 1 run of 5 GB may go on beside it
    expect(r.started).toBe(200 * S);
    expect(r.passed.length).toBeGreaterThan(0);
    expect(Math.max(...r.passed)).toBeLessThanOrEqual(80 * S); // over by then
    expect(r.held).toBeGreaterThan(0);
    expect(memoryStream(() => 25).started).toBe(100 * S); // 2 of the 3 may go on beside it
  });
  test("while other programs hold what the large one lacks, the small ones pass: they do not put it off; from when it would fit without them, they do", () => {
    const full = 1200 * S, r = memoryStream((t) => (t < full ? 60 : 35));
    expect(startsAt(takes(60, 600), [held("heavy-1", 5, -600 * S, 60 * S)], promised(60, [held("heavy-1", 5, -600 * S, 60 * S)]), T0)).toBe(Infinity);
    expect(r.passed.filter((t) => t > 300 * S && t < full).length).toBeGreaterThan(50);
    expect(r.passed.filter((t) => t >= full)).toEqual([]);
    expect(r.started).toBeLessThanOrEqual(full + 120 * S); // the last small one before that has ended
  });
  test("a run whose use is not known (an older vixtab) may hold what is missing: nobody passes on its account", () => {
    const A = [{ ...held("heavy-1", 5, -600 * S, 600 * S), useMB: null }], s = promised(60, [held("heavy-1", 5, 0, 0)]);
    expect(startsAt(takes(60, 600), A, s, T0)).toBe(T0 + 600 * S);
    expect(putsOff(held("heavy-2", 5, 0, 900 * S), [waits(takes(60, 600))], A, s, T0)?.note).toBe("H");
  });

  test("a run may start when either lets it, the limits or what is measured: never closed where the limits are open", () => {
    // States in which what is measured alone kept a run out for as long as the machine stayed as it was. GB; used, limit: commit.
    const old = (name: string, gb: number, peak?: number) => ({ ...held(name, gb, -600 * S, 3600 * S), capMB: 24 * G, owner: { ...held(name, gb, -600 * S, 0).owner, peaksMB: peak ? [peak * G] : undefined } });
    const at = (used: number, limit: number, need: number | undefined, runs: PoolRun[], { rise = 10, miss = 0, cap = 6 } = {}) =>
      startsAt(needs(null, { slots: 50, capMB: cap * G, headroomMB: 4 * G, maxCommit: 0.85, peaksMB: need ? [need * G] : undefined, lastsMs: need ? 60 * S : undefined }), runs,
        { ...idle(100 * G), commit: { used: used * G, limit: limit * G }, risen: () => ({ commit: rise * G, ram: 0 }), beyond: () => miss * G }, T0) === T0 ? "starts" : "waits";
    expect(at(245, 298, 3, [], { miss: 22, rise: 30 })).toBe("starts"); // 1 run went 22 GB past what was expected: no matter with nothing going
    expect(at(250, 298, 3, [], { miss: 22, rise: 30 })).toBe("starts"); // nor where the limits are closed
    expect(at(250, 298, 3, [old("heavy-1", 1, 1)], { miss: 22, rise: 30 })).toBe("waits"); // beside another one it is kept free
    const red = [1, 2, 3].map((i) => old(`heavy-${i}`, 1, 24)); // never green: each may take all of its cap
    expect(at(220, 298, 1, red)).toBe("starts"); // and the limits are open
    expect(at(250, 298, 1, red)).toBe("waits");
    expect(at(200, 298, 60, [], { rise: 50 })).toBe("starts"); // it took more than is free, once: the limits let it
    expect([at(245, 298, undefined, []), at(250, 298, undefined, [])]).toEqual(["starts", "waits"]); // never measured: the limits alone
    expect(at(260, 298, 3, [old("heavy-1", 1)])).toBe("waits"); // beside one of which nothing is known, too
    expect(at(260, 298, 3, [old("heavy-1", 1, 2)])).toBe("starts");
    expect(at(260, 298, 3, [{ ...old("heavy-1", 1, 2), useMB: null }])).toBe("waits"); // what it holds cannot be read
  });
  test("made-up machines and lines: whatever is measured, a run that the limits let in is never kept out", () => {
    let seed = 1, open = 0, more = 0;
    const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647), upTo = (x: number) => Math.floor(rnd() * x), one = <T,>(...xs: T[]) => xs[upTo(xs.length)];
    for (let k = 0; k < 4000; k++) {
      const limit = one(20, 72, 298) * G, runs = Array.from({ length: upTo(5) }, (_, i): PoolRun => {
        const r = held(`heavy-${i + 1}`, 0, -upTo(200) * S, upTo(900) * S);
        return { ...r, capMB: one(1, 6, 24) * G, useMB: one(null, ...Array(9).fill(upTo(8 * G))), owner: { ...r.owner, peaksMB: one(undefined, ...Array(9).fill(Array.from({ length: 1 + upTo(EARLIER) }, () => upTo(9 * G)))) } };
      });
      const s: Seen = { ...idle(upTo(limit)), commit: one(null, { used: upTo(limit), limit, growMB: upTo(16 * G) }), risen: () => ({ commit: upTo(limit / 9), ram: upTo(limit / 9) }), beyond: () => upTo(9 * G) };
      const byLimits = needs(null, { slots: 50, capMB: one(1, 6, 24) * G, headroomMB: 4 * G, maxCommit: one(0.85, 0.92, 10), set: { commit: rnd() < 0.2, ram: rnd() < 0.2 } });
      const all = { ...byLimits, peaksMB: Array.from({ length: 1 + upTo(EARLIER) }, () => upTo(9 * G)), lastsMs: 60 * S }, a = startsAt(byLimits, runs, s, T0) === T0, b = startsAt(all, runs, s, T0) === T0;
      if (a) (open++, expect(b).toBe(true));
      else if (b) more++;
    }
    expect(open).toBeGreaterThan(500);
    expect(more).toBeGreaterThan(50); // and what is measured lets in more
  });

  /** A run of a made-up line (s, GB): it comes, and lasts and takes this much; `says`: how long it is expected to last. gb: at its highest, 1 minute after its start. */
  type Due = { note: string; comes: number; lasts: number; says: number; cpus: number; gb?: number };
  /** Beside all that hold a slot, whenever they are expected to end. */
  const fitsNow = (n: SlotNeeds, runs: PoolRun[], s: Seen, now: number) => startsAt(n, runs.map((r) => ({ ...r, endsAt: Infinity })), s, now) === now;
  /**
   * The line as it goes on, looked at every 10 s: when does each run start (s; Infinity: not within 4 hours; `until`: only until these have started, at most 1 hour)? A run comes with `comes` < 0: it holds a slot at
   * the start. Programs outside the pool hold `outside` GB of the 100.
   */
  function play(due: Due[], { outside = () => 0, until = [] }: { outside?: (t: number) => number; until?: string[] } = {}): Map<string, number> {
    const started = new Map<string, number>(), line: Due[] = [], coming = [...due].sort((a, b) => a.comes - b.comes);
    let on: { d: Due; from: number }[] = [];
    const needsOf = (d: Due) => needs(d.cpus, { slots: 50, ...(d.gb === undefined ? {} : { capMB: 90 * G, peaksMB: [d.gb * G], lastsMs: d.lasts * S }) });
    const runOf = ({ d, from }: { d: Due; from: number }, t: number): PoolRun => ({
      ...holds(d.note, d.cpus, 0), endsAt: T0 + (from + d.says) * S, capMB: d.gb === undefined ? 0 : 90 * G, useMB: (d.gb ?? 0) * G * Math.min(1, 0.1 + (t - from) / 60),
      owner: { pid: 1, host: "h", at: new Date(T0 + from * S).toISOString(), note: "", peaksMB: [(d.gb ?? 0) * G], since: T0 + d.comes * S },
    });
    for (let t = 0; t <= (until.length ? 3600 : 4 * 3600) && (coming.length || line.length) && !(until.length && until.every((n) => started.has(n))); t += 10) {
      on = on.filter((r) => r.from + r.d.lasts > t);
      for (; coming.length && coming[0].comes <= t; coming.shift()) coming[0].comes < 0 ? on.push({ d: coming[0], from: coming[0].comes }) : line.push(coming[0]);
      for (let i = 0; i < line.length; ) {
        const d = line[i], runs = on.map((r) => runOf(r, t)), now = T0 + t * S, sample = promised(outside(t), runs, t * S);
        const older = line.slice(0, i).map((w) => waits(needsOf(w), w.note, w.comes * S)), me = { capMB: 0, cpus: d.cpus, declared: true, endsAt: now + d.says * S };
        if (!fitsNow(needsOf(d), runs, sample, now) || putsOff(me, older, runs, sample, now, { peaksMB: [(d.gb ?? 0) * G] })) i++;
        else {
          on.push({ d, from: t });
          started.set(d.note, t);
          line.splice(i, 1);
        }
      }
    }
    for (const w of until.length ? until.filter((n) => !started.has(n)) : line.map((d) => d.note)) started.set(w, Infinity);
    return started;
  }
  /** Small runs, 1 every 20 s, expected to be over in 1 minute each; they take 10. */
  const small = (cpus: number, gb?: number, from = 20): Due[] => Array.from({ length: 180 }, (_, i) => ({ note: `small ${i}`, comes: from + i * 20, lasts: 600, says: 60, cpus, gb }));
  /** 3 runs that hold a slot when the others come, all past their time; the last one ends at 900 s. */
  const before = (cpus: number, gb?: number): Due[] => [300, 600, 900].map((end, i) => ({ note: `before ${i}`, comes: -100, lasts: 100 + end, says: 60, cpus, gb }));
  test.each<[string, Due[], Record<string, number>, boolean?]>([
    ["CPUs", [...before(2), { note: "large", comes: 0, lasts: 600, says: 600, cpus: 5 }, ...small(1)], { large: 900 }],
    ["memory", [...before(0, 20), { note: "large", comes: 0, lasts: 600, says: 600, cpus: 0, gb: 55 }, ...small(0, 10)], { large: 900 }],
    ["2 large ones", [...before(2), { note: "large", comes: 0, lasts: 600, says: 600, cpus: 5 }, { note: "large too", comes: 10, lasts: 600, says: 600, cpus: 5 }, ...small(1)], { large: 900, "large too": 1500 }],
    ["the whole machine", [...before(2), { note: "large", comes: 0, lasts: 600, says: 600, cpus: 8 }, ...small(1)], { large: 900 }, false],
    ["more than the machine has", [...before(2), { note: "large", comes: 0, lasts: 600, says: 600, cpus: 100 }, ...small(1)], { large: 900 }, false],
  ])("runs that last longer than expected, and small ones that go on coming: a large one starts at the latest when those before it have ended (%s)", (_, due, latest, room = true) => {
    const started = play(due, { until: Object.keys(latest) });
    for (const [note, at] of Object.entries(latest)) expect([note, started.get(note)! <= at]).toEqual([note, true]);
    expect([...started].some(([note, at]) => note.startsWith("small") && at < latest.large)).toBe(room); // they use what it cannot use yet, and would not lack
  });
  test("made-up lines, every time wrong by chance: each run starts at the latest when those have ended that held a slot or stood before it when it came", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647), upTo = (x: number) => Math.floor(rnd() * x);
    let passed = 0;
    for (let k = 0; k < 40; k++) {
      const memory = k % 2 === 1, due = Array.from({ length: 25 }, (_, i): Due => {
        const lasts = 20 + upTo(rnd() < 0.2 ? 3000 : 300);
        return { note: `${i}`, comes: i < 3 ? -10 : i * 10 + upTo(300), lasts, says: rnd() < 0.5 ? lasts : upTo(400), cpus: memory ? 1 : 1 + upTo(rnd() < 0.2 ? 8 : 3), gb: memory ? 5 + upTo(rnd() < 0.2 ? 80 : 20) : undefined };
      }).sort((a, b) => a.comes - b.comes);
      due.slice(0, 3).forEach((d) => Object.assign(d, { cpus: 2, gb: memory ? 20 : undefined }));
      const started = play(due), end = (d: Due) => (d.comes < 0 ? d.comes : started.get(d.note)!) + d.lasts;
      due.forEach((d, i) => {
        if (d.comes < 0) return;
        const latest = Math.max(d.comes, ...due.slice(0, i).map(end));
        expect([k, d.note, started.get(d.note)! <= Math.ceil(latest / 10) * 10]).toEqual([k, d.note, true]);
        if (due.slice(0, i).some((x) => x.comes >= 0 && started.get(x.note)! > started.get(d.note)!)) passed++;
      });
    }
    expect(passed).toBeGreaterThan(100); // the order is not the arrival alone
  }, LIMIT);
  test("a waiter that does not fit on an empty pool either keeps nobody waiting; from when it would, it has its place again", () => {
    const large: Due = { note: "large", comes: 0, lasts: 600, says: 600, cpus: 0, gb: 55 }, full = 1800;
    const started = play([large, ...small(0, 10)], { outside: (t) => (t < full ? 60 : 0), until: ["large"] }), when = [...started].filter(([n]) => n.startsWith("small")).map(([, t]) => t);
    expect(when.filter((t) => t < full).length).toBe(9); // 3 at a time for 30 minutes: what programs outside the pool leave is used
    expect(started.get("large")).toBeGreaterThanOrEqual(full);
    expect(started.get("large")).toBeLessThanOrEqual(full + 600); // those that went on then have ended
    expect(play([{ ...large, gb: 120 }, ...small(0, 10)], { until: ["small 20"] }).get("small 20")).toBeLessThan(3600); // more than there is
  });
  /** What a run is that holds 3 of the 8 CPUs since T0 + 60 s and is past its time, to one that needs 5 and waits since T0 + 30 s. */
  test.each<[string, Partial<PoolRun["owner"]>, string | null]>([
    ["came before it and had waited", { since: T0 }, null],
    ["came after it", { since: T0 + 40 * S }, "H"],
    ["does not say when it came (an older vixtab): when it started", {}, "H"],
    ["does not say, and started before it came", { at: new Date(T0).toISOString() }, null],
  ])("the bound: a run that %s", (_, owner, who) => {
    const run = { ...holds("heavy-1", 3, 0), endsAt: T0 + 61 * S, owner: { pid: 1, host: "h", at: new Date(T0 + 60 * S).toISOString(), note: "", ...owner } };
    const at = T0 + 200 * S, me = { capMB: 0, cpus: 1, declared: true, endsAt: at + 10 * S };
    expect(putsOff(me, [waits(needs(5), "H", 30 * S)], [run], idle(100_000, 200 * S), at)?.note ?? null).toBe(who);
  });
  test("the bound counts a run that passed at the most that is expected of it, not at what it takes now; not known: at its cap", () => {
    // 100 GB, 5 of them kept: a run of 60 leaves 35. One that passed takes 1 GB by now, and may take 30.
    const large = waits(takes(60, 600)), young = (gb: number, at: number, more: Partial<PoolRun> = {}): PoolRun => ({ ...held("heavy-1", gb, at, 900 * S), useMB: 1 * G, ...more });
    const s = (r: PoolRun) => promised(0, [r], 300 * S), now = T0 + 300 * S, by = (r: PoolRun, gb: number) => putsOff({ capMB: 90 * G, cpus: 0, declared: false, endsAt: now + 1 * S }, [large], [r], s(r), now, { peaksMB: [gb * G] })?.note ?? null;
    expect([by(young(30, 200 * S), 5), by(young(30, 200 * S), 6)]).toEqual([null, "H"]);
    expect([by(young(30, 10 * S), 5), by(young(30, 10 * S), 6)]).toEqual([null, "H"]); // it has gone on for 290 s
    // By the limits alone (nothing is measured of the large one): 60 of cap must fit beside what the others may take.
    const limited = waits(needs(null, { slots: 50, capMB: 60 * G })), gb = 100 * G;
    const byCap = (cap: number) => putsOff({ capMB: 5 * G, cpus: 0, declared: false, endsAt: now + 1 * S }, [limited], [young(0, 10 * S, { capMB: cap * G, owner: { ...young(0, 10 * S).owner, peaksMB: undefined } })], { ...idle(gb - G, 300 * S), at: now }, now)?.note ?? null;
    expect([byCap(35), byCap(36)]).toEqual([null, "H"]);
  });
  test("an empty pool: a run whose memory cannot be read gives back nothing when it ends, else others that hold the rest would count as the pool", () => {
    // 128 GB, 40 held by other programs for good: a cap of 100 never fits. 3 runs of an older vixtab, 10 GB of cap each, go on.
    const never = waits(needs(null, { slots: 50, capMB: 100 * G })), old = [1, 2, 3].map((i) => holds(`heavy-${i}`, 0, 900 * S, { declared: false, capMB: 10 * G, useMB: null }));
    expect(putsOff({ capMB: 10 * G, cpus: 0, declared: false, endsAt: T0 + 60 * S }, [never], old, idle(85 * G), T0)).toBeNull();
  });
  test("memory of other programs that comes and goes: a run passes none that would have fitted within as long as it is expected to take", () => {
    const large = waits(takes(60, 600)), full = promised(60, []); // 100 GB, 5 kept: it does not fit now
    const by = (forS: number, fell: number) => putsOff({ capMB: 90 * G, cpus: 0, declared: false, endsAt: T0 + forS * S }, [large], [], { ...full, less: (ms) => ({ commit: ms >= 300 * S ? fell * G : 0, ram: 0 }) }, T0, { peaksMB: [10 * G] })?.note ?? null;
    expect([by(300, 30), by(299, 30)]).toEqual(["H", null]); // 5 minutes ago the others held 30 GB less
    expect([by(300, 20), by(300, 40)]).toEqual([null, null]); // it did not fit then either; it did, beside this run, too
    expect(by(Infinity, 30)).toBeNull(); // not known how long: as if they had always held this much
  });
  test("how long a hold is expected to last: the median of those that lasted at least as long as it has by now", () => {
    const dir = join(root, "holds"), log = (project: string, note: string, sec: number) =>
      appendFileSync(heavyTimelineFile(dir), `${JSON.stringify({ v: 1, slot: "heavy-1", project, cpus: 2, declared: true, note, pid: 1, start: new Date(T0).toISOString(), end: new Date(T0 + sec * S).toISOString() })}\n`);
    mkdirSync(dir, { recursive: true });
    for (const sec of [10, 20, 30, 400, 900]) log("p", `build ${sec}`, sec);
    for (const sec of [5, 2000]) log("p", "other", sec);
    log("q", "third", 9000);
    const h = new Holds(dir), of = (age?: number, note = "build 7", project = "p") => h.of(project, note, age);
    expect([of(), of(20 * S), of(31 * S), of(401 * S)]).toEqual([30 * S, 400 * S, 900 * S, 900 * S]);
    expect([of(901 * S), of(2001 * S), of(9001 * S)]).toEqual([2000 * S, 9000 * S, null]); // its project's, the machine's, none
    expect([of(0, "never seen"), of(0, "never seen", "r")]).toEqual([30 * S, 400 * S]);
    const at = (age: number, expectMs?: number) => {
      const r = holds("heavy-1", 2, 0, { command: "build 7", owner: { pid: 1, host: "h", at: new Date(T0 - age).toISOString(), note: "", expectMs } });
      return (h.endOf(r, T0) - T0) / S;
    };
    expect([at(0), at(100 * S), at(9001 * S)]).toEqual([30, 800, -T0 / S]); // the last: not known
    expect([at(100 * S, 150 * S), at(100 * S, 60 * S), at(100 * S, 0)]).toEqual([50, 800, -100]); // by what it said; once that has passed, by the others; it gives way: at once
  });

  test("runs are not all at their highest at once: each takes what one of its last runs took, the turn that takes most counts", () => {
    // 6 runs, each of which took 11 GB once in 19 times and 1 GB else; 30 GB are left beside the 5 of the reserve and the 1 of this run.
    const peaksMB = (high: number) => Array.from({ length: EARLIER }, (_, i) => (i === high ? 11 : 1) * G);
    const going = (peaks: (i: number) => number[]): PoolRun[] => Array.from({ length: 6 }, (_, i) => {
      const r = held(`heavy-${i + 1}`, 1, -600 * S, 600 * S);
      return { ...r, owner: { ...r.owner, peaksMB: peaks(i) } };
    });
    const at = (runs: PoolRun[]) => startsAt(takes(1, 60), runs, promised(64 - 6, runs), T0);
    expect(at(going(() => [11 * G]))).toBe(T0 + 600 * S); // 6 × 10 GB more, were they all at their highest
    expect(at(going(() => peaksMB(0)))).toBe(T0); // the same thing 6 times: another one of its runs for each
    expect(at(going((i) => peaksMB(i + 1)))).toBe(T0 + 600 * S); // and here 1 turn has them all at their highest
  });
});

describe("the line with real slots (8 CPUs)", () => {
  const repo = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    if (Bun.spawnSync(["git", "init", "-q"], { cwd: dir }).exitCode !== 0) throw new Error("git init");
    writeFileSync(join(dir, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 4 } }));
    return loadConfig(dir);
  };
  const P = repo("p"), Q = repo("q");
  const open: (() => void)[] = [];
  afterEach(() => {
    for (const r of open.splice(0)) r();
    rmSync(machine, { recursive: true, force: true });
  });
  type Take = { got: HeavyRelease | null; reasons: string[]; done: Promise<HeavyRelease> };
  const take = (c: typeof P, note: string, cpus: number, expectMs?: number): Take => {
    const t: Take = { got: null, reasons: [], done: null as never };
    t.done = takeHeavySlot(c, { capMB: 1, note, claim: { cpus }, expectMs, pollMs: 50, onWait: (r) => t.reasons.push(r) }).then((r) => (open.push(r), (t.got = r)));
    return t;
  };
  const until = (ok: () => boolean) => waitFor(String(ok), ok);

  test("a small run of another project waits behind a big one, says so, and starts after it", async () => {
    const A = await take(P, "A", 6).done;
    const big = take(P, "big", 8);
    await until(() => heavyWaiters().length === 1);
    const small = take(Q, "small", 2);
    await until(() => small.reasons.length > 2);
    expect(big.reasons[0]).toBe("CPUs: 6/8 held, this run needs 8");
    expect(small.reasons.at(-1)).toMatch(new RegExp(`^its turn comes after .*${P.repo.split("/").at(-1)}: big \\(waiting for \\S+, CPUs: 6/8 held, it needs 8\\)$`));
    expect(heavySlotLines().slice(-4).map((l) => l.trim())).toEqual([
      expect.stringMatching(/^waiting 1: .*: big · pid \d+ for \S+ · needs 8 CPUs, /), "CPUs: 6/8 held, this run needs 8",
      expect.stringMatching(/^waiting 2: .*: small · .* · needs 2 CPUs, /), "lets waiting 1 go first",
    ]);
    A();
    const b = await big.done;
    expect(small.got).toBeNull();
    expect(small.reasons.length).toBeGreaterThan(0);
    b();
    await small.done;
    expect(heavySlots().map((h) => h.command)).toEqual(["small"]);
    expect(heavyWaiters()).toEqual([]);
  }, LIMIT);

  test("one that ends before the big one can start passes: by its own estimate, or by the earlier holds of the same command", async () => {
    await take(P, "A", 3, 600_000).done;
    await take(P, "B", 3, 900_000).done;
    const big = take(P, "big", 5); // when A has ended
    await until(() => heavyWaiters().length === 1);
    (await take(Q, "quick", 2, 5_000).done)();
    // No estimate: the machine's timeline says what the same command took (another job count and commit), the median of 3.
    const hold = (project: string, note: string, sec: number) =>
      appendFileSync(heavyTimelineFile(machine), `${JSON.stringify({ v: 1, slot: "heavy-1", project, cpus: 2, declared: true, note, pid: 1, start: new Date(T0).toISOString(), end: new Date(T0 + sec * S).toISOString() })}\n`);
    for (const sec of [20, 30, 7200]) hold(native(Q.repo), `cargo build -j ${sec} at 0ad830${sec}`, sec);
    for (const sec of [7200, 7300, 7400]) hold(native(P.repo), "cargo build -j 8 at 0ad830c", sec);
    (await take(Q, "cargo build -j 8 at 9316803", 2).done)();
    const long = take(P, "cargo build -j 8 at 9316803", 2);
    await until(() => long.reasons.length > 2);
    expect([long.got, big.got, long.reasons.at(-1)]).toEqual([null, null, expect.stringContaining("its turn comes after")]);
    for (const r of open.splice(0)) r();
    (await big.done)();
    await long.done;
  }, LIMIT);

  test("a run that gives its slot back when somebody waits counts as ending any moment, whatever is left of it", async () => {
    const v = new YieldingSlot(P, { capMB: 1, note: "verify", waited: () => false });
    v.rest = 600_000;
    open.push(() => v.release());
    await v.take({ cpus: 6 });
    const { expectMs, since, at } = heavySlots()[0].owner;
    expect([expectMs, Math.abs(since! - Date.parse(at)) < 60_000]).toEqual([0, true]); // it did not stand in the line: it came when it took the slot
    const big = take(P, "big", 8);
    await until(() => heavyWaiters().length === 1);
    expect(v.needed()).toContain("gives way to 1 waiting run");
    const small = take(Q, "small", 2, 5_000); // over long before the 10 minutes, but it would keep the big one waiting
    await until(() => small.reasons.length > 2);
    expect(small.got).toBeNull();
    v.release();
    (await big.done)();
    await small.done;
  }, LIMIT);

  test("runs that last longer than they said: the large one starts when the one before it has ended, however many small ones come", async () => {
    const A = await take(P, "A", 5, 1).done; // expected to be over at once
    const big = take(P, "big", 6);
    await until(() => heavyWaiters().length === 1);
    const one = await take(Q, "small 1", 2, 1).done; // both fit beside the large one
    const more = [2, 3, 4].map((i) => take(i % 2 ? P : Q, `small ${i}`, 1, 1));
    await until(() => more.every((t) => t.reasons.length > 2));
    expect([big.got, ...more.map((t) => t.got)]).toEqual([null, null, null, null]); // 1 CPU is free, and the 2 beside the large one are taken
    expect(more[0].reasons.at(-1)).toMatch(/^its turn comes after .*: big \(waiting for \S+, CPUs: 7\/8 held, it needs 6\)$/);
    expect(heavySlots().map((h) => typeof h.owner.since)).toEqual(["number", "number"]);
    A();
    (await big.done)();
    one();
    for (const t of more) await t.done;
  }, LIMIT);

  test("a run that one waits for from inside a slot has the place of that one: not behind a large run that came between them", async () => {
    const A = await take(P, "A", 4, 600_000).done, came = heavySlots()[0].owner.since!; // it will end once the verification has
    const big = take(P, "big", 8);
    await until(() => heavyWaiters().length === 1);
    let place = Infinity;
    const v = new YieldingSlot(Q, { capMB: 1, note: "verify", waited: () => true, place: () => place }), got = v.take({ cpus: 2 }).then(() => (open.push(() => v.release(true)), true));
    await until(() => heavyWaiters().length === 2);
    expect(heavyWaiters().map((w) => w.note.split(": ").at(-1))).toEqual(["big", "verify"]);
    place = came;
    expect(await got).toBe(true);
    expect([big.got, heavySlots().map((h) => [h.command, h.owner.since])]).toEqual([null, [["A", came], ["verify", came]]]);
    v.release(true);
    A();
    await big.done;
  }, LIMIT);

  test("a run of an older vixtab in the line (no needs) holds nobody back", async () => {
    await take(P, "A", 6).done;
    const old = machineLocks().standInLine("heavy", "an older vixtab");
    open.push(old.remove);
    await take(Q, "small", 2).done;
    expect(heavySlots().map((h) => h.command)).toEqual(["A", "small"]);
  }, LIMIT);
});
