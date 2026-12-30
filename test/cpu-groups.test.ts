// Processor groups (Windows with more than 64 logical CPUs): the whole machine's CPU share from per-group times, the gate's
// text, the group a heavy run is placed in, and — on a machine that has several — that a run and its children stay in it, that its
// programs still get threads in another one, and that vixtab itself does not move.
// The groups come from an injected reader; the placements go to a temp folder.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, getPriority, setPriority, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GROUP_ENV, type Placement, chooseGroup, cpuGroupsCheck, inCpuGroup, partPlacer, planGroup, youngPlacements } from "../src/core/cpugroups.ts";
import type { Config } from "../src/core/config.ts";
import { appendLine } from "../src/core/phaselog.ts";
import { type GroupReader, cpuBusy, cpuLoad, cpuOver, groupLoadNow, groupsText, loadBetween, machineCpus, readCpuClock } from "../src/core/resources.ts";
import { cpuAvgSince } from "../src/core/retry.ts";
import { startInGroup } from "../src/core/ingroup.ts";
import { type RunBox, type Start, runBounded } from "../src/core/run.ts";
import { cpuShare } from "../src/core/testcache.ts";
import { platform } from "../src/platform/index.ts";
import { LIMIT } from "./wait.ts";

const dir = mkdtempSync(join(tmpdir(), "vixtab-groups-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
// The made-up groups of these tests are all reachable, also on a machine where this process is held in one.
const reach = (group: number) => group;
const file = () => join(dir, `groups-${++files}.jsonl`);

/** A reader of groups of `size` CPUs that are busy at `shares`: each reading is 1000 time units per CPU later. */
function reader(shares: number[], size = 44): GroupReader {
  let t = 0;
  return () => (t++, shares.map((s) => ({ cpus: size, busy: s * 1000 * t * size, all: 1000 * t * size })));
}

/** "0", "1" or "0+1": the processor groups of a running process. */
function groupsOfPid(pid: number): string {
  const { dlopen, FFIType: T, ptr } = require("bun:ffi");
  const k = dlopen("kernel32.dll", { OpenProcess: { args: [T.u32, T.bool, T.u32], returns: T.ptr }, CloseHandle: { args: [T.ptr], returns: T.bool }, GetProcessGroupAffinity: { args: [T.ptr, T.ptr, T.ptr], returns: T.bool } }).symbols;
  const h = k.OpenProcess(0x1000, false, pid), n = new Uint16Array([8]), g = new Uint16Array(8);
  k.GetProcessGroupAffinity(h, ptr(n), ptr(g));
  k.CloseHandle(h);
  return [...g.slice(0, n[0])].join("+");
}

test("the whole machine's share comes from every group", async () => {
  const l = await cpuLoad(1, reader([1, 0.44]));
  expect(l.cpu).toBeCloseTo(0.72, 5);
  expect(l.groups!.map((x) => Math.round(x * 100))).toEqual([100, 44]);
  expect(await cpuBusy(1, reader([1, 0.44]))).toBeCloseTo(0.72, 5);
  // Groups of different sizes weigh by their CPUs.
  let t = 0;
  const uneven: GroupReader = () => (t++, [{ cpus: 64, busy: 64 * t, all: 64 * t }, { cpus: 16, busy: 0, all: 16 * t }]);
  expect(await cpuBusy(1, uneven)).toBeCloseTo(0.8, 5);
});

test("one group, a failing call and a call that fails halfway fall back to os.cpus()", async () => {
  expect(readCpuClock(reader([1])).groups).toBeNull();
  for (const read of [reader([1]), () => null] as GroupReader[]) {
    const l = await cpuLoad(300, read);
    expect(l.groups).toBeNull();
    expect(l.cpu).toBeGreaterThanOrEqual(0);
    expect(l.cpu).toBeLessThanOrEqual(1);
  }
  const one = (busy: number) => ({ busy, all: 100 + busy });
  const groups = [{ cpus: 1, busy: 0, all: 0 }, { cpus: 1, busy: 0, all: 0 }];
  expect(loadBetween({ one: { busy: 0, all: 0 }, groups }, { one: one(100), groups: null })).toEqual({ cpu: 0.5, groups: null });
  expect(loadBetween({ one: one(1), groups: null }, { one: one(1), groups: null })).toBeNull(); // no time passed
});

test("the gate names the groups when they differ a lot, and decides on the whole machine", () => {
  expect(groupsText([1, 0.44])).toBe(" (groups 100% / 44%)");
  expect(groupsText([0.7, 0.6])).toBe("");
  expect(groupsText(null)).toBe("");
  expect(cpuOver(0.72, 0, 0.85, [1, 0.44])).toBeNull();
  expect(cpuOver(0.9, 0, 0.85, [1, 0.8])).toBe("CPU 90% (groups 100% / 80%) > maxCpu 85%");
  expect(cpuOver(0.72, 0.25, 0.85, [1, 0.44])).toBe("CPU 72% (groups 100% / 44%) + 25% reserved > maxCpu 85%");
  expect(cpuOver(0.9, 0, 0.85, [0.9, 0.9])).toBe("CPU 90% > maxCpu 85%");
});

test("a red run's load is its own group's when that is higher than the machine's", () => {
  const at = (busy: number[]) => ({ one: { busy: 0, all: 0 }, groups: busy.map((b) => ({ cpus: 44, busy: b, all: 100 })) });
  const a = { one: { busy: 0, all: 0 }, groups: [0, 0].map(() => ({ cpus: 44, busy: 0, all: 0 })) }, saved = process.env.VIXTAB_RETRY_CPU;
  delete process.env.VIXTAB_RETRY_CPU;
  try {
    expect(cpuAvgSince(a, 0, at([100, 40]))).toBe(100);
    expect(cpuAvgSince(a, 1, at([100, 40]))).toBe(70);
    expect(cpuAvgSince(a, null, at([100, 40]))).toBe(70);
  } finally {
    if (saved !== undefined) process.env.VIXTAB_RETRY_CPU = saved;
  }
});

test("chooseGroup: the group with the most room, counting runs that just started", () => {
  const g = (...busy: number[]) => busy.map((b) => ({ cpus: 44, busy: b }));
  expect(chooseGroup(g(1, 0.44), [], 4)).toBe(1);
  expect(chooseGroup(g(0.3, 0.44), [], 4)).toBe(0);
  expect(chooseGroup(g(0.5), [], 4)).toBeNull(); // one group
  expect(chooseGroup(g(1, 0.44), [], 60)).toBeNull(); // larger than a group: Windows spreads it
  expect(chooseGroup([{ cpus: 64, busy: 0.9 }, { cpus: 16, busy: 0 }], [], 20)).toBe(0); // only one is large enough
  expect(chooseGroup(g(0.3, 0.44), [{ group: 0, cpus: 11 }], 4)).toBe(1); // 0.3 + 0.25 > 0.44
  expect(chooseGroup(g(0.3, 0.44), [{ group: 0, cpus: 4 }], 4)).toBe(0);
  // A full group hides what waits in it: promises to the other one do not send a run there, until that one is full too.
  expect(chooseGroup(g(0.99, 0.75), [{ group: 1, cpus: 12 }], 4)).toBe(1);
  expect(chooseGroup(g(0.99, 0.96), [{ group: 1, cpus: 12 }], 4)).toBe(0);
  expect(chooseGroup(g(0.99, 0.75), [{ group: 1, cpus: 40 }, { group: 1, cpus: 30 }], 4)).toBe(0); // far more promised than it has
});

test("the parts of one split step are balanced over the groups, and none goes to a full one while another has room", () => {
  const c = { heavy: { slots: 22 } } as Config, slot = (cpus: number, declared: boolean) => ({ marker: null, release: () => {}, cpus: { cpus, declared } });
  const parts = (weight: number, shares: number[]) => {
    const read = reader(shares), at = file();
    return [1, 2, 3, 4].map(() => planGroup(weight, { env: {}, read, file: at, reach }).pin);
  };
  // Undeclared: each part may use a quarter of the machine, but weighs a quarter of what the run holds (its slot's 4 CPUs).
  const undeclared = cpuShare(c, slot(4, false), 4, {}), declared = cpuShare(c, slot(40, true), 4, {});
  expect([undeclared.share, undeclared.weight]).toEqual([Math.floor(machineCpus() / 4), 1]);
  expect(declared).toEqual({ budget: 40, share: 10, weight: 10 });
  expect(parts(undeclared.weight, [0.1, 0.1])).toEqual([0, 1, 0, 1]);
  expect(parts(undeclared.weight, [0.99, 0.6])).toEqual([1, 1, 1, 1]);
  expect(parts(declared.weight, [0.1, 0.1])).toEqual([0, 1, 0, 1]);
});

test("placements count while they are young and their vixtab runs", () => {
  const f = file(), now = Date.now(), p = (o: Partial<Placement>) => appendLine(f, { group: 0, cpus: 4, at: now, pid: process.pid, ...o });
  p({});
  p({ at: now - 91_000 });
  p({ pid: 2 ** 30 });
  expect(youngPlacements(f, now)).toEqual([{ group: 0, cpus: 4, at: now, pid: process.pid }]);
  expect(youngPlacements(join(dir, "none.jsonl"))).toEqual([]);
});

test("a run inside a placed one is not placed again; off, one group, a run larger than a group and a failing call place nothing", () => {
  const read = reader([1, 0.44]), box = { argv: ["x"] };
  expect(planGroup(4, { env: { [GROUP_ENV]: "0" }, read, file: file() })).toEqual({ group: 0, pin: null });
  expect(inCpuGroup(box, 4, { env: { [GROUP_ENV]: "0" }, read, file: file() })).toEqual({ argv: ["x"], group: 0 });
  const f = file(), asked: number[] = [], spy = (g: number) => (asked.push(g), g);
  for (const o of [{ env: { [GROUP_ENV]: "off" }, read }, { env: {}, read: reader([1]) }, { env: {}, read: () => null }]) expect(inCpuGroup(box, 4, { ...o, file: f, reach: spy })).toBe(box);
  expect(inCpuGroup(box, 45, { env: {}, read, file: f, reach: spy })).toBe(box);
  expect(asked).toEqual([]); // Windows was not even asked
  // Refused: not placed, not noted as if it were, and said once.
  const said: string[] = [];
  for (const _ of [1, 2]) expect(inCpuGroup(box, 4, { env: {}, read, file: f, reach: () => null, say: (l) => said.push(l) })).toBe(box);
  expect(said).toEqual([expect.stringContaining("Windows refused to place this run in CPU group 1")]);
  expect(youngPlacements(f)).toEqual([]);
});

test("a placed run's box starts it through the process of its group and tells its command", () => {
  const via = (x: Start) => ({ ...x, argv: ["nice", ...x.argv] });
  const b = inCpuGroup({ via, env: { A: "1" } }, 4, { env: {}, read: reader([1, 0.44]), file: file(), reach });
  expect(b).toMatchObject({ group: 1, env: { A: "1", [GROUP_ENV]: "1" } });
  const s = b.via!({ argv: ["x", "a b"], cwd: "/w", env: { P: "q", BUN_OPTIONS: "--smol", GONE: undefined } });
  expect(s.argv.slice(-5)).toEqual(["_in-group", "1", "nice", "x", "a b"]);
  // What bun itself would read — the folder's .env and bunfig.toml, BUN_* — is kept for the command.
  expect(s.cwd).toBe(dirname(process.execPath));
  expect(Object.keys(s.env).sort()).toEqual(["P", "VIXTAB_IN_GROUP"]);
  expect(JSON.parse(s.env.VIXTAB_IN_GROUP!)).toMatchObject({ cwd: "/w", env: { BUN_OPTIONS: "--smol" }, priority: Math.max(10, getPriority()) });
});

test("the runs of one part share 1 placement while it is young (1 per test file would count its CPUs once per file), then are placed again", () => {
  const f = file(), asked: number[] = [];
  let now = 0;
  const place = partPlacer({ read: reader([0.1, 0.1]), file: f, now: () => now, reach: (g) => (asked.push(g), g) });
  const boxes = Array.from({ length: 12 }, (_, i) => ((now = i * 5_000), place({}, 4, {})));
  expect(youngPlacements(f)).toHaveLength(1);
  expect(new Set(boxes.map((b) => b.group))).toEqual(new Set([youngPlacements(f)[0].group]));
  expect(asked).toEqual([boxes[0].group!]);
  now = 90_000;
  expect(place({}, 4, {}).group).not.toBeUndefined();
  expect(youngPlacements(f)).toHaveLength(2);
  // Inside a placed run, nothing is placed again.
  expect(partPlacer({ read: reader([0.1, 0.1]), file: f })({}, 4, { [GROUP_ENV]: "1" })).toEqual({ group: 1 });
  expect(youngPlacements(f)).toHaveLength(2);
});

test("doctor: one INFO line with several groups, none with one", () => {
  expect(cpuGroupsCheck(reader([1, 0.44]), () => null)).toMatchObject({ status: "WARN", detail: expect.stringContaining("Windows refuses to place heavy runs") });
  expect(cpuGroupsCheck(reader([1, 0.44]), reach)).toMatchObject({ status: "INFO", detail: expect.stringContaining("88 CPUs in 2 processor groups (44 + 44), 72% busy (groups 100% / 44%)") });
  expect(cpuGroupsCheck(() => null)).toBeNull();
});

test("machineCpus: VIXTAB_MACHINE_CPUS wins, else every group's CPUs", () => {
  const saved = process.env.VIXTAB_MACHINE_CPUS;
  try {
    process.env.VIXTAB_MACHINE_CPUS = "7";
    expect(machineCpus()).toBe(7);
    delete process.env.VIXTAB_MACHINE_CPUS;
    const g = platform.cpuGroups();
    expect(machineCpus()).toBe(g ? g.reduce((s, x) => s + x.cpus, 0) : cpus().length);
  } finally {
    if (saved === undefined) delete process.env.VIXTAB_MACHINE_CPUS;
    else process.env.VIXTAB_MACHINE_CPUS = saved;
  }
});

test("a chosen group this process cannot leave: the run, its command and the placement take the real one", () => {
  const f = file(), b = inCpuGroup({}, 4, { env: {}, read: reader([1, 0.44]), file: f, reach: () => 0 });
  expect(b).toMatchObject({ group: 0, env: { [GROUP_ENV]: "0" } });
  expect(youngPlacements(f).map((p) => p.group)).toEqual([0]);
});

// Only on a machine with several groups. This test's own process may be kept in one already (a merge's tests are, or another
// tool's job object holds it): then a run it places stays there too, whatever group was chosen.
test.skipIf(!platform.cpuGroups())("a run and the children of its children stay in the group it was placed in", async () => {
  const where = join(dir, "where.ts");
  await Bun.write(where, `
import { dlopen, FFIType as T, ptr } from "bun:ffi";
const k = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: T.ptr }, GetProcessGroupAffinity: { args: [T.ptr, T.ptr, T.ptr], returns: T.bool } }).symbols;
const n = new Uint16Array([8]), g = new Uint16Array(8);
await Bun.sleep(100); // its loader's threads count too
k.GetProcessGroupAffinity(k.GetCurrentProcess(), ptr(n), ptr(g));
console.log("group " + [...g.slice(0, n[0])].join("+") + " told " + process.env.${GROUP_ENV});
const depth = Number(process.argv[2]);
if (depth) await Promise.all([1, 2].map(() => Bun.spawn([process.execPath, import.meta.path, String(depth - 1)], { stdio: ["ignore", "inherit", "inherit"] }).exited));
`);
  const run = async (shares: number[], group: number) => {
    const lines: string[] = [], env = { ...process.env, [GROUP_ENV]: undefined };
    const box = inCpuGroup({}, 4, { env, read: reader(shares), file: file() });
    const real = platform.reachableCpuGroup(group)!;
    expect(box.group).toBe(real);
    const r = await runBounded([process.execPath, where, "2"], dir, env, true, 60_000, box, undefined, { capture: (l) => lines.push(l) });
    expect(r.code).toBe(0);
    expect(lines.filter((l) => l.startsWith("group "))).toEqual(Array(7).fill(`group ${real} told ${real}`));
  };
  // The groups of what this process starts itself: both, unless it was born in a placed run or a job object holds it.
  const own = () => {
    const idle = Array.from({ length: 16 }, () => Bun.spawn(["cmd.exe", "/d", "/c", "pause"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" }));
    const at = new Set(idle.map((p) => groupsOfPid(p.pid)));
    for (const p of idle) p.kill();
    return [...at].sort();
  };
  const before = own();
  // As the 4 parts of a split step: started in the same moment, 2 for each group.
  await Promise.all([run([1, 0.44], 1), run([0.2, 0.9], 0), run([1, 0.44], 1), run([0.2, 0.9], 0)]);
  expect(own()).toEqual(before); // vixtab itself did not move
}, LIMIT);

const FFI = `
import { dlopen, FFIType as T, ptr } from "bun:ffi";
const k = dlopen("kernel32.dll", {
  GetCurrentThread: { args: [], returns: T.ptr }, GetCurrentProcess: { args: [], returns: T.ptr }, CloseHandle: { args: [T.ptr], returns: T.bool },
  SetThreadGroupAffinity: { args: [T.ptr, T.ptr, T.ptr], returns: T.bool }, GetThreadGroupAffinity: { args: [T.ptr, T.ptr], returns: T.bool },
  GetProcessAffinityMask: { args: [T.ptr, T.ptr, T.ptr], returns: T.bool },
  GetModuleHandleW: { args: [T.ptr], returns: T.ptr }, GetProcAddress: { args: [T.ptr, T.ptr], returns: T.ptr },
  InitializeProcThreadAttributeList: { args: [T.ptr, T.u32, T.u32, T.ptr], returns: T.bool },
  UpdateProcThreadAttribute: { args: [T.ptr, T.u32, T.u64, T.ptr, T.u64, T.ptr, T.ptr], returns: T.bool },
  CreateRemoteThreadEx: { args: [T.ptr, T.ptr, T.u64, T.ptr, T.u64, T.u32, T.ptr, T.ptr], returns: T.ptr },
  CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.ptr }, SetInformationJobObject: { args: [T.ptr, T.i32, T.ptr, T.u32], returns: T.bool },
  AssignProcessToJobObject: { args: [T.ptr, T.ptr], returns: T.bool },
}).symbols;
`;
/** A script's lines that start with "= ", run in `box`. */
async function said(name: string, script: string, box: RunBox = {}, ...args: string[]): Promise<string[]> {
  const path = join(dir, `${name}.ts`), lines: string[] = [];
  writeFileSync(path, script);
  const r = await runBounded([process.execPath, path, ...args], dir, { ...process.env, [GROUP_ENV]: undefined }, true, 60_000, box, undefined, { capture: (l) => lines.push(l) });
  expect(r.code).toBe(0);
  return lines.filter((l) => l.startsWith("= "));
}
const placedAt = (shares: number[]) => inCpuGroup({}, 4, { env: {}, read: reader(shares), file: file() });

// A placement is a preference: a program that places its own threads (one worker per CPU of group 0, whatever group it is in)
// gets them. What a run that is not placed is refused — a job object of another tool around this test — is not our doing.
test.skipIf(!platform.cpuGroups())("a placed run, and what it starts, gets threads in every group it asks for", async () => {
  const script = `${FFI}
if (process.argv[2] === "parent") process.exit(await Bun.spawn([process.execPath, import.meta.path], { stdio: ["ignore", "inherit", "inherit"] }).exited);
const sleep = k.GetProcAddress(k.GetModuleHandleW(ptr(Buffer.from("kernel32.dll\\0", "utf16le"))), ptr(Buffer.from("Sleep\\0")));
const groupOf = (thread) => { const a = new BigUint64Array(2); k.GetThreadGroupAffinity(thread, ptr(a)); return Number(a[1] & 0xffffn); };
for (let g = 0; g < ${platform.cpuGroups()?.length}; g++) {
  const first = new BigUint64Array([1n, BigInt(g)]); // CPU 0 of group g
  const list = new BigUint64Array(16), size = new BigUint64Array([128n]);
  k.InitializeProcThreadAttributeList(ptr(list), 1, 0, ptr(size));
  k.UpdateProcThreadAttribute(ptr(list), 0, 0x30003, ptr(first), 16, null, null); // PROC_THREAD_ATTRIBUTE_GROUP_AFFINITY
  const thread = k.CreateRemoteThreadEx(k.GetCurrentProcess(), null, 0, sleep, 50, 0, ptr(list), null);
  console.log("= new thread in " + g + ": " + (thread ? groupOf(thread) : "refused"));
  if (thread) k.CloseHandle(thread);
  console.log("= moved to " + g + ": " + (k.SetThreadGroupAffinity(k.GetCurrentThread(), ptr(first), null) ? groupOf(k.GetCurrentThread()) : "refused"));
}
`;
  const [free, ...placed] = await Promise.all([
    said("asks", script), said("asks", script, placedAt([1, 0.44])), said("asks", script, placedAt([0.2, 0.9])),
    said("asks", script, placedAt([1, 0.44]), "parent"), said("asks", script, placedAt([0.2, 0.9]), "parent"),
  ]);
  expect(free).toHaveLength(2 * platform.cpuGroups()!.length);
  for (const lines of placed) expect(lines).toEqual(free);
}, LIMIT);

// Its start takes long in a full group, so it is in the right one, and at a normal priority, from its first moment.
test.skipIf(!platform.cpuGroups())("a placed run gets its low priority once it is in its group", async () => {
  const seen: number[] = [], low = (pid: number) => (setPriority(pid, 10), void seen.push(getPriority(pid)));
  const box = inCpuGroup({ started: low }, 4, { env: {}, read: reader([1, 0.44]), file: file() }), started = box.started!;
  box.started = (pid) => {
    const ended = started(pid);
    seen.push(getPriority(pid));
    return ended;
  };
  expect(await said("priority", 'console.log("= " + require("node:os").getPriority());', box)).toEqual([`= ${Math.max(10, getPriority())}`]);
  expect(seen).toEqual([10, 0]);
}, LIMIT);

test.skipIf(!platform.cpuGroups())("a limit that is there already stays, and the group named is the one it holds the run in", async () => {
  const from = JSON.stringify(join(import.meta.dir, "..", "src", "platform", "index.ts")), here = platform.reachableCpuGroup(1)!, other = 1 - here;
  const say = `const m = new BigUint64Array(2); k.GetProcessAffinityMask(k.GetCurrentProcess(), ptr(m), ptr(m, 8));
console.log("= reach " + platform.reachableCpuGroup(${other}) + " enter " + platform.enterCpuGroup(${other}) + " all CPUs " + (m[0] === m[1]));`;
  // Another tool's job object with a group list (also an older vixtab's).
  const job = said("held", `${FFI}import { platform } from ${from};
const job = k.CreateJobObjectW(null, null);
k.SetInformationJobObject(job, 11, ptr(new Uint16Array([${here}])), 2); // JobObjectGroupInformation
k.AssignProcessToJobObject(job, k.GetCurrentProcess());
${say}`);
  // start /affinity: some CPUs of the group it is in, which the child tells. Inside a job object with a group list (this test's
  // own run may be in one) Windows ignores such a mask, though the call succeeds: then there is none to keep.
  const held = platform.reachableCpuGroup(0) === platform.reachableCpuGroup(1);
  const masked = said("masked", `${FFI}import { platform } from ${from};
if (!process.argv[2]) process.exit(await Bun.spawn(["cmd.exe", "/d", "/c", "start", "/affinity", "F", "/b", "/wait", process.execPath, import.meta.path, "x"], { stdio: ["ignore", "inherit", "inherit"] }).exited);
const a = new BigUint64Array(2); k.GetThreadGroupAffinity(k.GetCurrentThread(), ptr(a)); const at = Number(a[1] & 0xffffn), go = 1 - at;
const mask = () => { const m = new BigUint64Array(2); k.GetProcessAffinityMask(k.GetCurrentProcess(), ptr(m), ptr(m, 8)); return m[0].toString(16); };
const before = mask(), reach = platform.reachableCpuGroup(go), enter = platform.enterCpuGroup(go);
console.log("= stays " + (reach === at && enter === at) + " mask kept " + (mask() === before) + (before === "f" ? "" : " (none set)"));`);
  expect(await job).toEqual([`= reach ${here} enter ${here} all CPUs true`]);
  expect(await masked).toEqual([`= stays true mask kept true${held ? " (none set)" : ""}`]);
}, LIMIT);

// On every machine: with one group the process in between cannot place the run, says so and starts it all the same.
test("a run started through the process of its group sees what it would see without it", async () => {
  const w = join(dir, "a project"), show = join(dir, "show.ts"), pre = join(dir, "pre.ts");
  mkdirSync(w);
  writeFileSync(join(w, ".env"), "FROM_DOTENV=1\n");
  writeFileSync(join(w, "bunfig.toml"), 'preload = ["./project-preload.ts"]\n');
  writeFileSync(join(w, "project-preload.ts"), 'console.log("project preload " + process.argv[1]);\n');
  writeFileSync(pre, 'console.log("tracer " + process.argv[1]);\n');
  writeFileSync(show, `const { VIXTAB_CPU_GROUP: _, ...env } = process.env;
console.log(JSON.stringify([process.argv.slice(2), process.cwd(), Object.entries(env).sort()]));
console.error("err " + (await Bun.stdin.text()).length);
process.exit(7);`);
  const env = { ...process.env, BUN_OPTIONS: `--preload=${pre.replaceAll("\\", "/")}`, NODE_OPTIONS: "--no-warnings", EMPTY: "", ODD: 'a "b" \\ %PATH% é' };
  const bash = (await import("../src/core/run.ts")).shellCommand(`"${process.execPath.replaceAll("\\", "/")}" "${show.replaceAll("\\", "/")}" 'a "b" c' '\\' '' '%PATH%' | cat; exit \${PIPESTATUS[0]}`);
  // As many files as one run gets at most (batches: 24 000 characters), on a command line that is longer by our own part of it.
  const files = Array.from({ length: 800 }, (_, i) => `./test/some folder/${String(i).padStart(3, "0")}.test.ts`);
  expect(files.join(" ").length).toBeGreaterThan(24_000);
  for (const argv of [[process.execPath, show, 'a "b" c', "x\\", "", "%PATH%", "é"], bash, [process.execPath, show, ...files]]) {
    const run = async (via: (s: Start) => Start) => {
      const s = via({ argv, cwd: w, env }), p = Bun.spawn(s.argv, { cwd: s.cwd, env: s.env, stdio: [Buffer.from("typed"), "pipe", "pipe"] });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err: err.replace(/^ {2}vixtab: Windows refused .*\n/, ""), code };
    };
    const [plain, through] = await Promise.all([run((s) => s), run((s) => startInGroup(s, 0))]);
    expect(plain).toMatchObject({ code: 7, err: expect.stringContaining("err 5") });
    expect(plain.out).toContain("tracer ");
    expect(through).toEqual(plain);
  }
  const s = startInGroup({ argv: ["no-such-program-here"], cwd: w, env }, 0), p = Bun.spawn(s.argv, { cwd: s.cwd, env: s.env, stderr: "pipe" });
  expect(await new Response(p.stderr).text()).toContain("cannot start no-such-program-here");
  expect(await p.exited).toBe(127);
}, LIMIT);

test("groupLoadNow: a new sample when none is recent, null with one group", () => {
  expect(groupLoadNow(reader([1, 0.44]))!.map((g) => [g.cpus, Math.round(g.busy * 100)])).toEqual([[44, 100], [44, 44]]);
  expect(groupLoadNow(() => null)).toBeNull();
});
