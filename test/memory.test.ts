// The memory of the heavy pool: what a run takes and what the other programs may take more are measured (memory.ts, heavy.ts), and the gate weighs that
// against what is left (judge) instead of a fixed share of the machine. Nothing here fills the machine: the numbers are made up, the few real runs small.
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { type Config, loadConfig } from "../src/core/config.ts";
import { type CpuClaim, type PoolRun, type SlotWork, YieldingSlot, heavySlotLines, heavyWaiters, machineLocks, startsAt, takeHeavySlot } from "../src/core/heavy.ts";
import { lockHooks } from "../src/core/locks.ts";
import { EARLIER, type Look, less, noteOthers, readOthers, risen } from "../src/core/memory.ts";
import { heavyTimelineFile, readSlotLines } from "../src/core/phaselog.ts";
import { type Limits, type Room, type Sample, judge, mostHeld } from "../src/core/resources.ts";
import { native } from "../src/core/util.ts";
import { platform } from "../src/platform/index.ts";
import { pageFileGrowth } from "../src/platform/windows.ts";
import { type By, LIMIT, until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-memory-")), machine = join(root, "machine-locks");
const env: Record<string, string | undefined> = { VIXTAB_MACHINE_LOCKS: machine, VIXTAB_MACHINE_CPUS: "8", VIXTAB_CPU_SAMPLE_MS: "30", VIXTAB_HEAVY_SLOT: undefined, VIXTAB_HEAVY_CPUS: undefined };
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
const G = 1024, S = 1000, MIN = 60 * S;

describe("the gate, by the limits and by what is measured", () => {
  /** GB. free: RAM; used, limit, grow: commit (limit 0: the system has none); cap: of the run; need, going, beyond, others: what is measured (Room). */
  type Row = {
    is: string; free: number; used?: number; limit?: number; grow?: number; cap: number; need: number; going?: number; beyond?: number; others: number; othersRam?: number; set?: Partial<Room["set"]>;
    maxCommit?: number; today: "open" | "commit" | "ram"; measured: "open" | "commit" | "ram"; why: string;
  };
  const rows: Row[] = [
    // ── small: 16 GB of RAM ──
    { is: "small, a run that takes 1 GB of its cap of 6", free: 11, used: 12, limit: 20, cap: 6, need: 1, others: 1, today: "commit", measured: "open", why: "it is weighed by what it takes, not by its cap" },
    { is: "small, a run that takes all of its cap", free: 11, used: 14, limit: 20, cap: 6, need: 6, others: 1, today: "commit", measured: "commit", why: "the same: it does not fit" },
    { is: "small, no limit on commit (Linux)", free: 9, cap: 6, need: 2, others: 2, today: "ram", measured: "open", why: "cap + 4 GB are not needed: it takes 2 and the others 2 more" },
    { is: "small, no limit on commit, a neighbour that grows", free: 11, cap: 6, need: 2, others: 10, today: "open", measured: "ram", why: "the neighbour has taken 10 GB more within such a time" },
    // ── middle: 64 GB ──
    { is: "middle, quiet", free: 40, used: 40, limit: 72, cap: 6, need: 4, others: 3, today: "open", measured: "open", why: "the same: there is room" },
    { is: "middle, a neighbour that grows", free: 30, used: 54, limit: 72, cap: 6, need: 4, others: 20, today: "open", measured: "commit", why: "15 % of the machine are less than what the neighbour may take" },
    { is: "middle, a page file that may grow, with room on its disk", free: 30, used: 62, limit: 72, grow: 24, cap: 6, need: 4, others: 10, today: "commit", measured: "open", why: "the page file gives 24 GB more when they are needed" },
    { is: "middle, a page file that may grow, its disk full", free: 30, used: 62, limit: 72, grow: 0, cap: 6, need: 4, others: 10, today: "commit", measured: "commit", why: "the same: nothing is left to give" },
    { is: "middle, much promised, little of it used: RAM is free", free: 50, used: 70, limit: 72, cap: 6, need: 4, others: 1, othersRam: 1, today: "commit", measured: "commit", why: "the same: a promise that cannot be kept is refused, whatever RAM is free" },
    // ── large: 256 GB ──
    { is: "large, 15 % of it idle", free: 110, used: 236, limit: 282, grow: 10, cap: 6, need: 4, others: 30, today: "commit", measured: "open", why: "56 GB are left, 34 are needed" },
    { is: "large, many runs that have not grown yet", free: 120, used: 225, limit: 282, grow: 10, cap: 6, need: 4, going: 50, others: 30, today: "open", measured: "commit", why: "what the runs that go on will take is counted until they have it, not for 90 s" },
    { is: "large, runs that go past what is expected of them", free: 110, used: 250, limit: 282, grow: 10, cap: 6, need: 4, beyond: 12, others: 30, today: "commit", measured: "commit", why: "the same: 38 GB would fit, not 50" },
    { is: "large, a person has set heavy.maxCommit", free: 110, used: 236, limit: 282, grow: 10, cap: 6, need: 4, others: 30, set: { commit: true }, today: "commit", measured: "commit", why: "the same: what a person has set holds" },
    { is: "large, a person has set heavy.headroomMB", free: 9, used: 100, limit: 282, cap: 6, need: 1, others: 1, set: { ram: true }, today: "ram", measured: "ram", why: "the same: what a person has set holds" },
    { is: "large, a person has turned the commit check off", free: 110, used: 281, limit: 282, cap: 6, need: 4, others: 30, set: { commit: true }, maxCommit: 10, today: "open", measured: "open", why: "the same: off" },
  ];
  const answer = (g: { missing: string[]; memory: string | null }) => (g.missing.length ? g.memory : "open");
  for (const r of rows)
    test(`${r.is}: ${r.today === r.measured ? "" : `${r.today} by the limits, ${r.measured} by what is measured: `}${r.why}`, () => {
      const s: Sample = { at: 0, freeMB: r.free * G, swapMB: 0, commit: r.limit ? { used: r.used! * G, limit: r.limit * G, growMB: (r.grow ?? 0) * G } : null, load: { cpu: 0, groups: null } };
      const limits: Limits = { minFreeMB: (r.cap + 4) * G, maxCommit: r.maxCommit ?? 0.85, maxCpu: 0.85, needCommitMB: r.cap * G };
      const room: Room = { needMB: r.need * G, goingMB: (r.going ?? 0) * G, beyondMB: (r.beyond ?? 0) * G, others: { commit: r.others * G, ram: (r.othersRam ?? r.others) * G }, set: { commit: false, ram: false, ...r.set } };
      expect([answer(judge(s, limits)), answer(judge(s, limits, 0, 0, room))]).toEqual([r.today, r.measured]);
      // Either lets it start. A miss is kept free beside other runs only: here 1 that may take what the runs that go on may.
      const going: PoolRun[] = r.going || r.beyond ? [{ name: "heavy-1", project: "", command: "", capMB: 0, cpus: 1, declared: false, endsAt: 9e9, useMB: 0, owner: { pid: 1, host: "", at: new Date(-9e6).toISOString(), note: "", peaksMB: [room.goingMB] } }] : [];
      const needs = { slots: 2, claim: null, defaultCpus: 1, capMB: r.cap * G, headroomMB: 4 * G, maxCommit: limits.maxCommit, maxCpu: 0.85, peaksMB: [room.needMB], lastsMs: MIN, set: room.set };
      expect(startsAt(needs, going, { ...s, risen: () => room.others, beyond: () => room.beyondMB }, 0) === 0).toBe(r.today === "open" || r.measured === "open");
    });

  const large: Sample = { at: 0, freeMB: 120 * G, swapMB: 0, commit: { used: 225 * G, limit: 282 * G, growMB: 10 * G }, load: { cpu: 0.1, groups: null } };
  const limits: Limits = { minFreeMB: 10 * G, maxCommit: 0.85, maxCpu: 0.85, needCommitMB: 6 * G };
  test("a closed gate says how much is missing, of what, and what is expected; commit (promised) and RAM (in use) are told apart", () => {
    const room: Room = { needMB: 4 * G, goingMB: 50 * G, beyondMB: 2 * G, others: { commit: 30 * G, ram: 28 * G }, set: { commit: false, ram: false } };
    expect(judge(large, limits, 0, 0, room).missing).toEqual([
      "commit 19G short: 225G of 292G commit promised, 120G of RAM free; expected: this run 4.0G, the runs that go on 50G more, other programs 30G, runs that go past it 2.0G",
    ]);
    expect(judge({ ...large, commit: null, freeMB: 64 * G }, limits, 0, 0, room).missing).toEqual([
      "RAM 20G short: 64G of RAM free; expected: this run 4.0G, the runs that go on 50G more, other programs 28G, runs that go past it 2.0G",
    ]);
    expect(judge({ ...large, commit: { used: 240 * G, limit: 280 * G } }, limits).missing).toEqual(["commit 8.0G short: 240G of 280G promised to programs and 6.0G for this run, at most maxCommit 85% (120G of RAM free)"]);
    // The shares as they were read: whoever wrote 2 for "off" sees why nothing starts.
    expect(judge({ ...large, freeMB: 9 * G }, { minFreeMB: 20 * G, maxRam: 0.92, maxCommit: 0.02, maxCpu: 0.02 }).missing).toEqual([
      "RAM 11G short: 9.0G free, 20G must be (at most maxRam 92% in use)", "commit 219G short: 225G of 282G promised to programs, at most maxCommit 2% (9.0G of RAM free)", "CPU 10% > maxCpu 2%",
    ]);
    expect(judge({ ...large, commit: null, freeMB: 9 * G }, limits, 2 * G).missing).toEqual(["RAM 3.0G short: 9.0G free, 2.0G of it for what has just started, 10G must be"]);
  });
  test("memory is named as the only thing that is short only when it is", () => {
    const busy = { ...large, commit: { used: 280 * G, limit: 280 * G }, load: { cpu: 0.99, groups: null } };
    expect([judge(busy, limits).memory, judge(busy, limits).missing.length]).toEqual([null, 2]);
    expect(judge({ ...busy, load: { cpu: 0, groups: null } }, limits).memory).toBe("commit");
    expect(judge(large, limits).memory).toBeNull();
  });
});

test("how much less the other programs held at the least within a time (less)", () => {
  const looks = [[0, 10, 5], [60, 40, 9], [120, 30, 2], [180, 50, 8]].map(([s, commit, ram]): Look => ({ at: s * 1000, commit, ram })), at = (s: number) => less(looks, s * 1000, 180_000);
  expect([at(200), at(130), at(60), at(10)]).toEqual([{ commit: 40, ram: 6 }, { commit: 20, ram: 6 }, { commit: 20, ram: 6 }, { commit: 0, ram: 0 }]);
  expect([less([], 1000), less(looks, 1000, 900_000)]).toEqual([{ commit: 0, ram: 0 }, { commit: 0, ram: 0 }]); // nobody looked
});

describe("how much the other programs may take more (risen)", () => {
  /** A look every 10 s; `mb` of the time in minutes. */
  const looks = (minutes: number, mb: (min: number) => number): Look[] => Array.from({ length: minutes * 6 + 1 }, (_, i) => ({ at: i * 10 * S, commit: mb(i / 6), ram: mb(i / 6) / 2 }));
  test("the greatest rise within the time asked about, over 19 times as long; what falls or lies further back is no matter", () => {
    const step = looks(100, (m) => (m < 50 ? 1000 : 6000));
    expect(risen(step, 4 * MIN)).toEqual({ commit: 5000, ram: 2500 });
    expect(risen(step, 2 * MIN)).toEqual({ commit: 0, ram: 0 }); // 38 minutes back: the step is 50 back
    expect(risen(looks(100, (m) => 9000 - m), 4 * MIN)).toEqual({ commit: 0, ram: 0 });
    const slope = looks(100, (m) => m * 100);
    expect([1, 2, 5].map((m) => Math.round(risen(slope, m * MIN)!.commit))).toEqual([100, 200, 500]); // the longer the run, the larger
    expect(Math.round(risen(slope, 5 * S)!.commit)).toBe(100); // never less than a minute: the looks are too far apart for that
  });
  test("a rise from any low within the span counts, not only from its start", () => {
    expect(risen(looks(100, (m) => (m === 60 ? 500 : m === 61 ? 4500 : 3000)), 4 * MIN)!.commit).toBe(4000);
  });
  test("too few looks: not known, and the limits decide", () => {
    expect(risen([], MIN)).toBeNull();
    expect(risen(looks(EARLIER - 1, () => 1), MIN)).toBeNull();
    expect(risen(looks(EARLIER, () => 1), MIN)).toEqual({ commit: 0, ram: 0 });
  });
  test("time that nobody looked does not count, nor does what rose in it", () => {
    const a = looks(15, () => 1000), b = looks(15, () => 90_000).map((l) => ({ ...l, at: l.at + 600 * MIN }));
    expect(risen([...a, ...b], MIN)).toEqual({ commit: 0, ram: 0 });
    expect(risen([...a, ...b], 2 * MIN)).toBeNull(); // 30 of the 38 minutes
  });
  test("one line per 10 s, whoever looks", () => {
    const dir = join(root, "looks"), file = join(dir, "memory.jsonl");
    mkdirSync(dir);
    let asked = 0;
    const look = () => noteOthers(dir, () => ({ commit: ++asked * 1000.4, ram: 5 }));
    look();
    look();
    expect(readOthers(dir).map(({ commit, ram }) => ({ commit, ram }))).toEqual([{ commit: 1000, ram: 5 }]);
    utimesSync(file, new Date(Date.now() - 11 * S), new Date(Date.now() - 11 * S));
    look();
    expect([readOthers(dir).length, asked]).toEqual([2, 2]);
  });
});

describe("the config", () => {
  const conf = (heavy: object, sessions: object = {}) => {
    const dir = mkdtempSync(join(root, "conf-"));
    if (Bun.spawnSync(["git", "init", "-q"], { cwd: dir }).exitCode !== 0) throw new Error("git init");
    writeFileSync(join(dir, "vixtab.config.json"), JSON.stringify({ heavy, sessions }));
    return loadConfig(dir);
  };
  const LIMITS = ["VIXTAB_MAX_COMMIT", "VIXTAB_MAX_CPU", "VIXTAB_HEAVY_HEADROOM_MB", "VIXTAB_MIN_FREE_RAM_MB"], was = LIMITS.map((k) => process.env[k]);
  const without = <T>(f: () => T): T => {
    for (const k of LIMITS) delete process.env[k];
    try {
      return f();
    } finally {
      LIMITS.forEach((k, i) => (process.env[k] = was[i]));
    }
  };
  test("every share is read alike: 0.92 or 92; far above 100 a check is off", () => {
    without(() => {
      const c = conf({ maxCommit: 92, maxCpu: 80 }, { maxCommit: 0.9, maxCpu: 75, maxRam: 88 });
      expect([c.heavy.maxCommit, c.heavy.maxCpu, c.sessions.maxCommit, c.sessions.maxCpu, c.sessions.maxRam]).toEqual([0.92, 0.8, 0.9, 0.75, 0.88]);
      expect(conf({ maxCommit: 1, maxCpu: 1 }).heavy).toMatchObject({ maxCommit: 1, maxCpu: 1 });
    });
    // What the tests are given (setup.ts) keeps every gate open, however full the machine is.
    const { heavy } = conf({}), full: Sample = { at: 0, freeMB: 0, swapMB: 0, commit: { used: 1000, limit: 1000 }, load: { cpu: 1, groups: null } };
    expect(judge(full, { minFreeMB: heavy.memMB + heavy.headroomMB, maxCommit: heavy.maxCommit, maxCpu: heavy.maxCpu, needCommitMB: 1000 }).missing).toEqual([]);
  });
  test("which limits a person has set", () => {
    without(() => {
      expect(conf({}).heavy.set).toEqual({ commit: false, ram: false });
      expect(conf({ maxCommit: 0.85 }).heavy.set).toEqual({ commit: true, ram: false }); // the default, but said
      expect(conf({ headroomMB: 0 }).heavy.set).toEqual({ commit: false, ram: true });
    });
    expect(conf({}).heavy.set).toEqual({ commit: true, ram: true }); // the environment (setup.ts)
  });
});

describe("what is measured of real runs", () => {
  const dir = join(root, "p");
  for (const d of [dir, machine]) mkdirSync(d);
  if (Bun.spawnSync(["git", "init", "-q"], { cwd: dir }).exitCode !== 0) throw new Error("git init");
  const c = loadConfig(dir);
  /** What `p` gives. When it never ends, the test fails soon, and not at its limit. */
  const ended = <T>(what: string, p: Promise<T>, by?: By): Promise<T> => {
    let over = false;
    p.then(() => (over = true), () => (over = true));
    return Promise.race([p, until(what, () => over, by).then(() => p)]);
  };
  /** takeHeavySlot, waited for like that. With an onWait it is the test that keeps it waiting, and ends that: then each round is a sign that it gets on. */
  const slot = (c: Config, o: Parameters<typeof takeHeavySlot>[1]) => {
    let why = "", rounds = 0;
    const onWait = (reason: string) => ((why = reason), rounds++, o.onWait?.(reason));
    return ended(`a slot for ${o.note}`, takeHeavySlot(c, { ...o, onWait }), { say: () => why && `it is told: ${why}`, moved: o.onWait && (() => `${rounds}`) });
  };
  /** A process that holds `mb` until its stdin closes. */
  const holder = (mb: number) => Bun.spawn([process.execPath, "-e", `const b = Buffer.alloc(${mb} * 1048576, 1); console.log("up"); process.stdin.on("end", () => process.exit(b[0] - 1)).resume();`], { stdin: "pipe", stdout: "pipe" });
  const up = async (p: ReturnType<typeof holder>) => void (await ended("the program holds its memory", p.stdout.getReader().read()));
  const ends = (p: ReturnType<typeof holder>) => (p.stdin.end(), ended("the program ends with its stdin", p.exited));

  test("a run's commands are counted together, now and at their peak; the next run of the same thing is expected to take that, at most its cap", async () => {
    const release = await slot(c, { capMB: 900, note: "a thing 1", what: "thing", boundMB: 900 });
    const a = holder(60), b = holder(60);
    release.count(a.pid);
    release.count(b.pid);
    await Promise.all([up(a), up(b)]);
    const [mb] = platform.metered([{ name: owner().meter, pid: owner().pid }]);
    expect(mb).toBeGreaterThan(120);
    expect(heavySlotLines()[1]).toMatch(/, holds \d+M of 900M expected/);
    if (process.platform !== "win32") await Bun.sleep(1500); // there it is looked at every second
    await Promise.all([a, b].map(ends));
    release(true);
    const [line] = readSlotLines(machine);
    expect(line).toMatchObject({ what: "thing", ok: true, project: native(c.repo) });
    expect(line.needMB).toBeUndefined(); // never measured before: its cap was not expected to be reached
    expect(line.peakMB).toBeGreaterThanOrEqual(120);

    const again = await slot(c, { capMB: 900, note: "a thing 2", what: "thing" });
    expect(owner().peaksMB).toEqual([line.peakMB!]);
    again();
    expect(readSlotLines(machine)[1]).toMatchObject({ ok: false, needMB: line.peakMB }); // not said to be green
    const capped = await slot(c, { capMB: 900, note: "a thing 3", what: "thing", boundMB: 100 });
    expect(owner().peaksMB).toEqual([100]);
    capped();
    const other = await slot(c, { capMB: 900, note: "another", what: "other", boundMB: 300 });
    expect(owner().peaksMB).toEqual([300]); // never measured: its cap
    other();
    const unknown = await slot(c, { capMB: 900, note: "another", what: "other" });
    expect(owner().peaksMB).toBeUndefined(); // nothing is enforced: nobody knows
    unknown();
  }, LIMIT);
  /** The log of the machine's earlier runs of `what`, in MB, "8000 3/300": 3 of its 300 files; ! = red, stopped or gave way. A minute each, the last one over now. */
  const earlier = (what: string, runs: string[], more: object = {}) =>
    writeFileSync(heavyTimelineFile(machine), runs.map((r, i) => {
      const at = Date.now() - (runs.length - i) * MIN, [files, of] = r.match(/\d+(?=\/)|(?<=\/)\d+/g)?.map(Number) ?? [];
      return `${JSON.stringify({ v: 1, slot: "heavy-1", project: native(c.repo), cpus: 1, declared: false, note: what, pid: 1, start: new Date(at).toISOString(), end: new Date(at + MIN).toISOString(), what, files, of, peakMB: parseInt(r), ok: !r.endsWith("!"), ...more })}\n`;
    }).join(""));
  /** What a run of `what` with an enforced cap of 24 GB may take, MB: by the earlier ones, else the cap. */
  const expected = async (what: string, boundMB: number | null = 24 * G, size?: { files: number; of: number }) => {
    const release = await slot(c, { capMB: 6 * G, note: what, what, size, boundMB }), { peaksMB } = owner();
    release();
    return peaksMB;
  };
  test("a run that was red, stopped or gave way says nothing of what the next one takes, unless it took more than the green ones", async () => {
    earlier("w", ["85!"]); // red at once
    expect(await expected("w")).toEqual([24 * G]);
    expect(await expected("w", null)).toBeUndefined(); // nothing is enforced: not known
    earlier("w", ["85!", "2000", "90!", "1500"]);
    expect(await expected("w")).toEqual([2000, 1500]);
    earlier("w", ["85!", "2000", "9000!", "1500", "1800!"]);
    expect(await expected("w")).toEqual([2000, 9000, 1500]);
    // However many red ones came since: the green ones of before still count, as many as there are turns.
    earlier("w", ["7000", ...Array(EARLIER).fill("3000"), ...Array(40).fill("85!")]);
    expect(await expected("w")).toEqual(Array(EARLIER).fill(3000));
  }, LIMIT);

  test("a run of a few files, the others green already, says nothing of a whole one, and a whole one nothing of it once enough have run", async () => {
    const size = (files: number, of = 300) => expected("s", 24 * G, { files, of }), few = Array(25).fill("300 1/300");
    earlier("s", ["8000 300/300", ...few]);
    expect(await size(300)).toEqual([8000]);
    expect(await size(301, 301)).toEqual([8000]); // a test came to it: still a whole run
    expect(await expected("s")).toEqual([8000]); // one that does not say is a whole one, too
    expect(await size(1)).toEqual(Array(EARLIER).fill(300));
    expect(await size(2)).toEqual([8000]); // none had as many but the whole one
    earlier("s", few);
    expect(await size(300)).toEqual([24 * G]);
    earlier("s", ["8000 300/300", ...few, "9000 2/300", "9500 300/300!"]);
    expect(await size(300)).toEqual([8000, 9000, 9500]); // whoever took more counts, small or red
    expect(await size(299)).toEqual([8000, 9000, 9500]);
    expect(await size(1)).toEqual(Array(EARLIER).fill(300));
    // Of those with as many files the nearest, not the last: whole runs in between do not make every small one wait for their memory.
    earlier("s", ["9000 100/300", ...Array(EARLIER).fill("3000 100/300"), ...Array(EARLIER).fill("8000 300/300")]);
    expect(await size(40)).toEqual(Array(EARLIER).fill(3000));
    expect(await size(101)).toEqual(Array(EARLIER).fill(8000));
  }, LIMIT);

  /** A project whose limits are closed whatever is free, set by nobody: only what is measured can let a run in. */
  const measuredOnly = { ...c, heavy: { ...c.heavy, slots: 3, headroomMB: 9e9, maxCommit: 1, set: { commit: false, ram: false } } };
  test("1 run that went far past what was expected is kept free beside other runs, and keeps nobody out for ever", async () => {
    earlier("small", ["500"]);
    appendFileSync(heavyTimelineFile(machine), readFileSync(heavyTimelineFile(machine), "utf8").replace('"peakMB":500', '"needMB":10,"peakMB":70000').replaceAll("small", "huge"));
    writeFileSync(join(machine, "memory.jsonl"), Array.from({ length: 80 }, (_, i) => `${JSON.stringify({ at: Date.now() - (80 - i) * MIN / 2, commit: 0, ram: 0 })}\n`).join(""));
    const free = platform.freeRamMB, commit = platform.commitMB;
    platform.freeRamMB = () => 45 * G;
    platform.commitMB = () => null;
    try {
      const release = await slot(measuredOnly, { capMB: 500, note: "small", what: "small", boundMB: 500, expectMs: MIN, pollMs: 50, onWait: (r) => { throw new Error(`it waits: ${r}`); } });
      // Beside it the miss is kept free: the next one waits.
      const said = await slot(measuredOnly, { capMB: 500, note: "small", what: "small", boundMB: 500, expectMs: MIN, pollMs: 50, onWait: (r) => { throw new Error(r); } }).then(() => "started", (e) => e.message);
      release();
      expect(said).toMatch(/runs that go past it 68G/);
    } finally {
      Object.assign(platform, { freeRamMB: free, commitMB: commit });
    }
  }, LIMIT);

  test("a waiting run says what it needs by now: when others show that it takes more than there is, a small one behind it goes on", async () => {
    earlier("large", ["10240"]);
    const log = heavyTimelineFile(machine), first = readFileSync(log, "utf8"), { freeRamMB, commitMB } = platform, now = Date.now, stop = new Error("enough");
    appendFileSync(log, first.replaceAll("large", "small").replace("10240", "3072"));
    // The others always hold the same, and leave 12 GB.
    writeFileSync(join(machine, "memory.jsonl"), Array.from({ length: 80 }, (_, i) => `${JSON.stringify({ at: now() - (81 - i) * (MIN / 2), commit: 0, ram: totalmem() / 1048576 - 12 * G })}\n`).join(""));
    let off = -MIN / 2, rounds = 0, over = false, behind = "";
    Object.assign(platform, { freeRamMB: () => 12 * G, commitMB: () => null });
    Date.now = () => now() + off;
    const run = (what: string, slots: number, onWait: (r: string) => void) =>
      slot({ ...measuredOnly, heavy: { ...measuredOnly.heavy, slots } }, { capMB: 24 * G, note: what, what, pollMs: 50, onWait }).then((r) => (r(), "started"), (e) => e.message);
    const hold = machineLocks().tryTake("heavy-1", "cap=1 in elsewhere: it")!;
    try {
      const large = run("large", 1, () => {
        rounds++;
        if (over) throw stop;
      });
      await until("the large one waits", () => heavyWaiters().length === 1);
      appendFileSync(log, first.replace("10240", "40960"));
      off = MIN / 2 + 1; // the log is read again after a minute
      const was = rounds;
      await until("the large one has looked again", () => rounds > was + 2);
      hold();
      let looks = 0;
      const small = await run("small", 3, (r) => {
        behind = r;
        if (++looks > 40) throw stop;
      });
      over = true;
      expect([small, await large]).toEqual(["started", stop.message]);
    } finally {
      over = true;
      hold();
      Date.now = now;
      Object.assign(platform, { freeRamMB, commitMB });
    }
    expect(behind).toBe("");
  }, LIMIT);

  test("a slot kept for other work: its owner says what that may take, and what ran before has a line and a measure of its own", async () => {
    earlier("s", ["8000 300/300", "700 3/300"]);
    const work = (files: number) => ({ what: "s", size: { files, of: 300 }, boundMB: 24 * G }), ran = async (mb: number) => {
      const p = holder(mb);
      release.count(p.pid);
      await up(p);
      if (process.platform !== "win32") await Bun.sleep(1500); // there it is looked at every second
      await ends(p);
    };
    const release = await slot(c, { capMB: 1, note: "s", ...work(300) }), { pid, meter } = owner();
    expect(owner().peaksMB).toEqual([8000]);
    release.next(work(3)); // nothing has run yet: it was never held for the whole
    expect(owner()).toMatchObject({ pid, meter, peaksMB: [8000, 700] });
    release.next(work(300));
    await ran(300);
    release.next(work(3), true);
    expect(owner().meter).not.toBe(meter);
    await ran(1);
    release.next({ what: "t" }, false);
    expect(owner().peaksMB).toBeUndefined(); // nothing is known of it
    release(true);
    const [whole, few, none, ...more] = readSlotLines(machine).slice(2);
    expect([whole, few, none].map((l) => [l.what, l.files, l.ok, l.needMB])).toEqual([["s", 300, true, 8000], ["s", 3, false, 8000], ["t", undefined, true, undefined]]);
    expect([whole.peakMB! > 300, few.peakMB! < whole.peakMB! - 200, none.peakMB, more]).toEqual([true, true, undefined, []]);
    expect(machineLocks().owner("heavy-1")).toBeNull();
  }, LIMIT);

  test("what the runs took since the sample does not count as free: the memory is read again inside the gate", async () => {
    earlier("x", ["10"]);
    const free = platform.freeRamMB, commit = platform.commitMB, closed = { ...c, heavy: { ...c.heavy, headroomMB: 0, maxCommit: 1 } };
    let mb = 45 * G, asked = 0;
    platform.freeRamMB = () => (asked++, mb);
    platform.commitMB = () => null;
    const gate = await machineLocks().take("heavy-gate", Infinity, "the test");
    try {
      const said = slot(closed, { capMB: 40 * G, note: "large", pollMs: 50, onWait: (r) => { throw new Error(r); } }).then((r) => (r(), "started"), (e) => e.message);
      await until("it has looked", () => asked > 0);
      await Bun.sleep(300); // it stands at the gate
      mb = 5 * G;
      gate();
      expect(await said).toMatch(/^RAM 35G short: 5.0G free/);
    } finally {
      gate();
      Object.assign(platform, { freeRamMB: free, commitMB: commit });
    }
  }, LIMIT);

  test("no look at the others is written while a run that is measured cannot be read: what it holds would count as theirs", async () => {
    const file = join(machine, "memory.jsonl"), metered = platform.metered, some = { ...c, heavy: { ...c.heavy, slots: 3 } };
    rmSync(file, { force: true });
    const a = await slot(some, { capMB: 1, note: "a" });
    rmSync(file, { force: true });
    try {
      platform.metered = (runs) => runs.map(() => null);
      (await slot(some, { capMB: 1, note: "b" }))();
      expect(readOthers(machine)).toEqual([]);
      platform.metered = metered;
      (await slot(some, { capMB: 1, note: "b" }))();
      expect(readOthers(machine).length).toBe(1);
    } finally {
      platform.metered = metered;
      a();
    }
  }, LIMIT);

  test("measuring that fails neither keeps a run from starting nor ends it", async () => {
    earlier("x", ["10"]);
    rmSync(join(machine, "memory.jsonl"), { force: true });
    const some = { ...c, heavy: { ...c.heavy, slots: 3 } }, names = ["memoryUse", "metered", "memoryMeter"] as const, was = Object.fromEntries(names.map((k) => [k, platform[k]])), fails = () => { throw new Error("cannot be read"); };
    try {
      for (const k of ["memoryUse", "metered"] as const) platform[k] = fails;
      const a = await slot(some, { capMB: 1, note: "a" }), b = await slot(some, { capMB: 1, note: "b" }); // b looks at what a holds
      if (process.platform !== "win32") await Bun.sleep(1200); // its timer looks every second
      platform.memoryMeter = fails;
      const d = await slot(some, { capMB: 1, note: "d" });
      for (const r of [a, b, d]) r(true);
      expect(mostHeld("ram")).toBe("");
      expect(readSlotLines(machine).slice(-3).map((l) => l.note)).toEqual(["a", "b", "d"]);
    } finally {
      Object.assign(platform, was);
    }
  }, LIMIT);

  test("a slot that cannot be written ends the measuring that was begun for it, and holds up nobody", async () => {
    // Its own limits, which no machine is over: this is not about the gate.
    const meter = platform.memoryMeter, open = { ...c, heavy: { ...c.heavy, headroomMB: 0, maxCpu: 10, maxCommit: 10, set: { commit: true, ram: true } } };
    let ended = 0;
    platform.memoryMeter = () => ({ add() {}, end: () => (ended++, null) });
    lockHooks.write = (file) => {
      if (/heavy-\d+\.lock/.test(file)) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    };
    try {
      await expect(slot(open, { capMB: 1, note: "a" })).rejects.toThrow(/^the lock heavy-1 cannot be taken in .*: ENOSPC/);
      expect(ended).toBe(1);
    } finally {
      delete lockHooks.write;
      platform.memoryMeter = meter;
    }
    (await slot(open, { capMB: 1, note: "a" }))();
  }, LIMIT);

  test.skipIf(process.platform !== "win32")("a run is known by its name in every logon session", async () => {
    const release = await slot(c, { capMB: 1, note: "a" });
    expect(owner().meter).toMatch(/^Global\\/);
    expect(platform.metered([{ name: owner().meter, pid: owner().pid }])[0]).not.toBeNull();
    release();
  }, LIMIT);

  test("vixtab heavy says whether its command was green", async () => {
    rmSync(heavyTimelineFile(machine), { force: true });
    const heavy = async (code: number) => {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "heavy", "--", process.execPath, "-e", `process.exit(${code})`], { cwd: dir, env: { ...process.env, VIXTAB_HEAVY_POLL_MS: "100" }, stdio: ["ignore", "ignore", "ignore"] });
      try {
        return await ended("vixtab heavy ends", p.exited);
      } finally {
        p.kill();
      }
    };
    expect([await heavy(3), await heavy(0)]).toEqual([3, 0]);
    expect(readSlotLines(machine).map((l) => l.ok)).toEqual([false, true]);
  }, LIMIT);

  test("a verification's work is measured by its step: other work takes another slot; what was cut short or red is not said to be green", async () => {
    rmSync(heavyTimelineFile(machine), { force: true });
    const v = new YieldingSlot(c, { capMB: 1, note: "verify main", waited: () => false }), take = (claim: CpuClaim, work?: SlotWork) => ended("a slot for the verification", v.take(claim, work)), claim = { cpus: 1 }, types = { what: "verify types x1" }, unit = (files: number) => ({ what: "verify unit x4", size: { files, of: 9 } });
    await take(claim); // the setup
    const had = await take(claim, types);
    v.red();
    const next = await take(claim, unit(9));
    expect(next).not.toBe(had);
    expect(await take(claim, unit(5))).toBe(next); // more of the same
    v.release(); // somebody needs it
    await take(claim, unit(5));
    v.release(true);
    expect(readSlotLines(machine).map((l) => [l.what, l.files, l.ok])).toEqual([["verify main", undefined, true], ["verify types x1", undefined, false], ["verify unit x4", 9, false], ["verify unit x4", 5, true]]);
  }, LIMIT);
  const lockFile = () => JSON.parse(readFileSync(join(machine, "heavy-1.lock", "owner.json"), "utf8"));
  const owner = (): { peaksMB?: number[]; meter: string; pid: number } => lockFile();

  test("the first in line says what is short and who holds most, the others only that it is so for the first", async () => {
    // The line of the timeline says how long such a run takes, the looks that the others may take far more than there is.
    const at = Date.now(), line = { v: 1, slot: "heavy-1", project: native(c.repo), cpus: 1, declared: false, note: "x", pid: 1, start: new Date(at - MIN).toISOString(), end: new Date(at).toISOString(), what: "big", needMB: 10, peakMB: 10, ok: true };
    writeFileSync(heavyTimelineFile(machine), `${JSON.stringify(line)}\n`);
    writeFileSync(join(machine, "memory.jsonl"), Array.from({ length: 40 }, (_, i) => JSON.stringify({ at: at - (40 - i) * MIN / 2, commit: i === 30 ? 9e9 : 0, ram: i === 30 ? 9e9 : 0 })).join("\n") + "\n");
    const said: string[][] = [[], []], stop = new Error("enough");
    let over = false;
    const wait = (i: number) => slot(measuredOnly, { capMB: 10, note: `big ${i}`, what: "big", pollMs: 50, onWait: (r) => { said[i].push(r); if (over) throw stop; } }).then(() => null, (e) => e);
    const first = wait(0);
    await until("the first waits", () => said[0].length > 0);
    const second = wait(1);
    await until("the second waits", () => said[1].length > 0);
    const shown = heavySlotLines();
    over = true;
    expect(await Promise.all([first, second])).toEqual([stop, stop]);
    expect(said[0][0]).toMatch(/^RAM [\d.]+[GM] short: [\d.]+[GM] of RAM free; expected: this run 10M, the runs that go on 0M more, other programs [\d.]+[GM].* — .+ holds most: [\d.]+[GM] in \d+ process(es)?$/);
    expect(said[1][0]).toMatch(/^memory is short, for .*: big 0 too: it is first in line and says how much$/);
    expect(shown.find((l) => l.startsWith("    "))).toMatch(/RAM [\d.]+[GM] short: .* holds most: /);
    expect(shown.filter((l) => /short:/.test(l)).length).toBe(1);
    expect(shown.at(-1)).toBe("    memory is short, for waiting 1 too");
  }, LIMIT);

  test("who holds most: the programs by name, all processes of one together", () => {
    const all = platform.memoryUse(), me = all.find((p) => p.pid === process.pid)!;
    expect(me.ramMB).toBeGreaterThan(1);
    if (process.platform === "win32") expect(me.commitMB).toBeGreaterThan(1);
    expect(mostHeld("ram")).toMatch(/^ — .+ holds most: [\d.]+[GM] in \d+ process(es)?$/);
    expect(mostHeld(null)).toBe("");
  });

  test.skipIf(process.platform !== "win32")("page files count as far as their disks have room, those on one disk together", () => {
    const most = pageFileGrowth(() => 1e9), asked: string[] = [];
    expect(pageFileGrowth(() => 0)).toBe(0);
    expect(pageFileGrowth((d) => (asked.push(d), 1))).toBe(most ? new Set(asked).size : 0);
    expect(asked.length).toBe(new Set(asked).size); // each disk is asked once
    const { growMB } = platform.commitMB()!;
    expect(growMB).toBeGreaterThanOrEqual(0);
    expect(growMB).toBeLessThanOrEqual(most);
  });
});
