// Windows 10/11 (x64). Uses bun:ffi for what Windows only exposes through Win32: the process list, command lines and working
// directories (PEB), memory and page file status, processor groups and the one a run is placed in, and Job Objects for memory
// caps. The process list and the swap in use fall back to PowerShell (CIM), which takes a second or two.
import { cpus, setPriority } from "node:os";
import { statfsSync } from "node:fs";
import { join, toNamespacedPath } from "node:path";
import { projectEnv } from "../core/dotenv.ts";
import { spawnOwn } from "../core/program.ts";
import { processText, run, runInherit } from "../core/run.ts";
import { HOME, VixError, native } from "../core/util.ts";
import { folderByLstat } from "./folder.ts";
import type { CapHit, CpuGroup, FolderEntry, Platform, Proc, ProcMem } from "./types.ts";
import { parents, startedAt } from "./winjob.ts";

const ps = (script: string) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);

let k32: any, ntdll: any, ffiPtr: any;
function ffi() {
  if (k32) return;
  const { dlopen, FFIType, ptr } = require("bun:ffi");
  ffiPtr = ptr;
  k32 = dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
    ReadProcessMemory: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.bool },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
    GlobalMemoryStatusEx: { args: [FFIType.ptr], returns: FFIType.bool },
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    OpenJobObjectW: { args: [FFIType.u32, FFIType.bool, FFIType.ptr], returns: FFIType.ptr },
    TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.bool },
    SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.bool },
    AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    QueryInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.bool },
    CreateEventW: { args: [FFIType.ptr, FFIType.bool, FFIType.bool, FFIType.ptr], returns: FFIType.ptr },
    OpenEventW: { args: [FFIType.u32, FFIType.bool, FFIType.ptr], returns: FFIType.ptr },
    SetEvent: { args: [FFIType.ptr], returns: FFIType.bool },
    WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    GetCurrentProcess: { args: [], returns: FFIType.ptr },
    GetActiveProcessorGroupCount: { args: [], returns: FFIType.u16 },
    GetActiveProcessorCount: { args: [FFIType.u16], returns: FFIType.u32 },
    GetProcessAffinityMask: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    GetProcessGroupAffinity: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i64 },
    GetFileInformationByHandleEx: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.bool },
    InitializeProcThreadAttributeList: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.bool },
    UpdateProcThreadAttribute: { args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    DeleteProcThreadAttributeList: { args: [FFIType.ptr], returns: FFIType.void },
    CreateProcessW: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.bool, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
    GetLastError: { args: [], returns: FFIType.u32 },
  }).symbols;
  ntdll = dlopen("ntdll.dll", {
    NtQueryInformationProcess: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    NtSetInformationProcess: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    NtQuerySystemInformation: { args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    NtQuerySystemInformationEx: { args: [FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
}

const ALL_PROCESSOR_GROUPS = 0xffff;
/** SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION (x64, 48 bytes per CPU): IdleTime @0, KernelTime @8 (idle included), UserTime @16. */
function groupTimes(group: number): CpuGroup | null {
  const n = k32.GetActiveProcessorCount(group);
  if (!n) return null;
  const b = new Uint8Array(48 * n), dv = new DataView(b.buffer), which = new Uint16Array([group]), len = new Uint32Array(1);
  if (ntdll.NtQuerySystemInformationEx(8, ffiPtr(which), 2, ffiPtr(b), b.length, ffiPtr(len)) !== 0 || len[0] !== b.length) return null;
  let idle = 0, all = 0;
  for (let o = 0; o < b.length; o += 48) {
    idle += Number(dv.getBigInt64(o, true));
    all += Number(dv.getBigInt64(o + 8, true) + dv.getBigInt64(o + 16, true));
  }
  return { cpus: n, busy: all - idle, all };
}

/** The processor group of the process behind handle h; null when its threads are in several. */
function groupOf(h: any): number | null {
  const n = new Uint16Array([8]), at = new Uint16Array(8);
  return k32.GetProcessGroupAffinity(h, ffiPtr(n), ffiPtr(at)) && n[0] === 1 ? at[0] : null;
}
/**
 * Set the affinity of the process behind handle h to every CPU of a group: its threads move there, and what it starts from then
 * on is born there with the same affinity, and so on down (Windows chooses a group for the children of a process whose affinity
 * was never set). It is where threads start, not a limit: one that asks for a CPU of another group gets it. Returns the group
 * the process is in then, read back: a job object with a group list around it wins, though the call succeeds, and an affinity to
 * some CPUs that somebody gave it (start /affinity) is left alone. null: refused, or there are no groups.
 *   A process keeps one trace of the group it was born in: the threads Bun's pool adds later start there, and the children of
 * a process with threads in 2 groups go to the first one. So only what a process starts right after this call is sure to be in
 * `group` — and that, being born there, is right for good (measured: 40 of 40, against 0 of 40 a moment later). Never use it on
 * a process that was just started: until its loader is done, its next threads still go to its old group.
 */
function intoGroup(h: any, group: number): number | null {
  const every = (g: number) => (1n << BigInt(k32.GetActiveProcessorCount(g))) - 1n;
  if (k32.GetActiveProcessorGroupCount() < 2 || !every(group)) return null;
  const at = groupOf(h), own = new BigUint64Array(2); // the process's mask, the system's
  if (at !== null && k32.GetProcessAffinityMask(h, ffiPtr(own), ffiPtr(own, 8)) && own[0] && own[0] !== every(at)) return at;
  // ProcessAffinityMask with a GROUP_AFFINITY (Mask @0, Group @8): not documented, but SetProcessAffinityMask knows no other group.
  if (ntdll.NtSetInformationProcess(h, 21, ffiPtr(new BigUint64Array([every(group), BigInt(group)])), 16) !== 0) return null;
  return groupOf(h);
}

/** MEMORYSTATUSEX (64 bytes): ullAvailPhys @16, ullTotalPageFile @24 (commit limit), ullAvailPageFile @32. */
function memStatus() {
  ffi();
  const b = new Uint8Array(64), dv = new DataView(b.buffer);
  dv.setUint32(0, 64, true);
  if (!k32.GlobalMemoryStatusEx(ffiPtr(b))) return null;
  const mb = (o: number) => Number(dv.getBigUint64(o, true) / 1048576n);
  return { availPhys: mb(16), commitLimit: mb(24), commitAvail: mb(32) };
}

/** Working directory of the process behind handle h: PEB → ProcessParameters (+0x20) → CurrentDirectory.DosPath (+0x38). x64 only. */
function cwdOf(h: any): string | null {
  const pbi = new BigUint64Array(6);
  if (ntdll.NtQueryInformationProcess(h, 0, ffiPtr(pbi), 48, null) !== 0) return null;
  const read = (addr: bigint, n: number) => {
    const b = new Uint8Array(n);
    return k32.ReadProcessMemory(h, addr, ffiPtr(b), n, null) ? b : null;
  };
  const pp = read(pbi[1] + 0x20n, 8);
  if (!pp) return null;
  const us = read(new DataView(pp.buffer).getBigUint64(0, true) + 0x38n, 16);
  if (!us) return null;
  const dv = new DataView(us.buffer);
  const s = read(dv.getBigUint64(8, true), dv.getUint16(0, true));
  return s ? new TextDecoder("utf-16le").decode(s) : null;
}

/** What Windows wrote into a buffer of ours, with the buffer's address: the strings in it are pointers into it. */
type Filled = { b: Uint8Array; dv: DataView; at: number; len: number };
/** The UNICODE_STRING (Length @0, Buffer @8) at offset o of f, whose text is in f as well. */
function textAt(f: Filled, o: number): string {
  const n = f.dv.getUint16(o, true);
  if (!n) return "";
  const from = Number(f.dv.getBigUint64(o + 8, true)) - f.at;
  if (from < 0 || from + n > f.b.length) throw new Error("a string outside its buffer");
  return Buffer.from(f.b.buffer, from, n).toString("utf16le");
}

/** The buffer that the last answer of a class needed: a call with too small a one takes as long as one that answers. */
const fits = new Map<number, number>();
/** NtQuerySystemInformation of one class, in a buffer that grows until the answer fits. */
function systemInfo(cls: number, size: number): Filled {
  ffi();
  const len = new Uint32Array(1);
  size = Math.max(size, fits.get(cls) ?? 0);
  for (let i = 0; i < 10; i++) {
    const b = new Uint8Array(size), at = ffiPtr(b), status = ntdll.NtQuerySystemInformation(cls, at, size, ffiPtr(len));
    if (status === 0) return { b, dv: new DataView(b.buffer), at, len: len[0] };
    if (status !== (0xc0000004 | 0)) throw new Error(`NtQuerySystemInformation(${cls}): 0x${(status >>> 0).toString(16)}`); // STATUS_INFO_LENGTH_MISMATCH
    size = Math.max(size, len[0]) + 262_144; // more processes may start before the next call
    fits.set(cls, size);
  }
  throw new Error(`NtQuerySystemInformation(${cls}): the answer keeps growing`);
}

/** Command line (ProcessCommandLineInformation) and working directory of a process; empty and null when it denies access. */
function detailsOf(pid: number, f: Filled): { cmdline: string; cwd: string | null } {
  // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ: what CIM needs too. Less would be enough for the command line, and would show
  // those of elevated processes, which this list never had.
  const h = pid ? k32.OpenProcess(0x0410, false, pid) : null;
  if (!h) return { cmdline: "", cwd: null };
  try {
    // A few programs have a NUL in their command line: cut there, as CIM does.
    const cmdline = ntdll.NtQueryInformationProcess(h, 60, f.at, f.b.length, null) === 0 ? processText(textAt(f, 0).split("\0")[0]) : "";
    return { cmdline, cwd: cwdOf(h) };
  } finally {
    k32.CloseHandle(h);
  }
}

/**
 * Every process, from one snapshot of the system. SYSTEM_PROCESS_INFORMATION (x64): NextEntryOffset @0, CreateTime @32,
 * ImageName @56, UniqueProcessId @80, InheritedFromUniqueProcessId @88.
 */
export function ntProcesses(): Proc[] {
  const s = systemInfo(5, 1 << 21), out: Proc[] = [];
  const line = new Uint8Array(65_536 + 16), f: Filled = { b: line, dv: new DataView(line.buffer), at: ffiPtr(line), len: 0 }; // the longest UNICODE_STRING
  for (let o = 0; ; ) {
    const pid = Number(s.dv.getBigUint64(o + 80, true)), created = s.dv.getBigInt64(o + 32, true);
    out.push({
      pid, ppid: Number(s.dv.getBigUint64(o + 88, true)), name: pid ? textAt(s, o + 56) : "System Idle Process", ...detailsOf(pid, f),
      started: created > 0n ? unixMs(created) : 0,
    });
    const next = s.dv.getUint32(o, true);
    if (!next) return out;
    o += next;
  }
}

/** The same list from PowerShell. */
export function cimProcesses(): Proc[] {
  const r = ps(
    "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; c = $_.ParentProcessId; n = $_.Name; l = $_.CommandLine; " +
      "t = $(if ($_.CreationDate) { [long]($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds } else { 0 }) } } | ConvertTo-Json -Compress",
  );
  const list: any[] = JSON.parse(r.out || "[]");
  ffi();
  const cwd = (pid: number) => {
    const h = k32.OpenProcess(0x0410, false, pid);
    if (!h) return null;
    try {
      return cwdOf(h);
    } finally {
      k32.CloseHandle(h);
    }
  };
  return list.map((x) => ({ pid: x.p, ppid: x.c, name: x.n ?? "", cmdline: processText(x.l ?? ""), cwd: cwd(x.p), started: Number(x.t) || 0 }));
}

/**
 * The first of `ways` that gives a whole process list: one without this very process is not. Throws when none does — an empty
 * list would say that nothing runs in a folder about to be deleted.
 */
export function wholeList(ways: (() => Proc[])[]): Proc[] {
  const why: string[] = [];
  for (const way of ways) {
    try {
      const list = way();
      if (list.some((p) => p.pid === process.pid)) return list;
      why.push(`${list.length} processes, without this one`);
    } catch (e) {
      why.push((e as Error).message.split("\n")[0]);
    }
  }
  throw new VixError(`the processes of this machine cannot be listed (${why.join("; ")})`);
}

/** Page file space in use, MB. SYSTEM_PAGEFILE_INFORMATION (x64), one per file: NextEntryOffset @0, TotalInUse @8 (4 KB pages). */
export function ntSwapMB(): number {
  const s = systemInfo(18, 4096);
  let mb = 0;
  for (let o = 0; s.len; ) {
    mb += Math.floor(s.dv.getUint32(o + 8, true) / 256);
    const next = s.dv.getUint32(o, true);
    if (!next) break;
    o += next;
  }
  return mb;
}
/**
 * How much Windows may still enlarge its page files, MB: up to each one's maximum, as far as its disk has room (files on one disk
 * share it). SYSTEM_PAGEFILE_INFORMATION_EX (x64), one per file: NextEntryOffset @0, TotalSize @4, PageFileName @16, MaximumSize
 * @36 (4 KB pages). `roomMB`: the free space of a drive ("D:\\").
 */
export function pageFileGrowth(roomMB = (drive: string) => ((s) => (s.bavail * s.bsize) / 1048576)(statfsSync(drive))): number {
  const s = systemInfo(144, 4096), left = new Map<string, number>();
  let mb = 0;
  for (let o = 0; s.len; ) {
    const name = textAt(s, o + 16), drive = /([a-z]:)\\[^\\]*$/i.exec(name)?.[1].toUpperCase();
    const more = Math.floor((s.dv.getUint32(o + 36, true) - s.dv.getUint32(o + 4, true)) / 256);
    if (drive && more > 0 && !/swapfile\.sys$/i.test(name)) { // that one holds suspended store apps, it does not raise the limit
      const room = left.get(drive) ?? Math.floor(roomMB(`${drive}\\`)), grows = Math.max(0, Math.min(more, room));
      left.set(drive, room - grows);
      mb += grows;
    }
    const next = s.dv.getUint32(o, true);
    if (!next) break;
    o += next;
  }
  return mb;
}
export const cimSwapMB = () => Number(ps("(Get-CimInstance Win32_PageFileUsage | Measure-Object CurrentUsage -Sum).Sum").out.trim()) || 0;

/** A FILETIME (100 ns since 1601) as ms since the epoch. */
const unixMs = (t: bigint) => Number(t / 10000n) - 11_644_473_600_000;

/** What a job object holds ends with the last handle to it, so with this process; with `capMB` it has that much memory together. */
function limitJob(job: any, capMB?: number | null): boolean {
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (x64, 144 bytes): LimitFlags @16 = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, with a cap
  // also JOB_OBJECT_LIMIT_JOB_MEMORY and JobMemoryLimit @120.
  const info = new Uint8Array(144), dv = new DataView(info.buffer);
  dv.setUint32(16, 0x2000 | (capMB ? 0x200 : 0), true);
  if (capMB) dv.setBigUint64(120, BigInt(Math.round(capMB)) * 1048576n, true);
  return k32.SetInformationJobObject(job, 9, ffiPtr(info), 144);
}
function intoJob(job: any, pid: number): boolean {
  const h = k32.OpenProcess(0x0101, false, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
  const ok = !!h && k32.AssignProcessToJobObject(job, h);
  if (h) k32.CloseHandle(h);
  return ok;
}
/** Take all that `outer` holds besides this process into `inner` too: what a command started before it was in there. False: not all of it. */
function gather(outer: any, inner: any): boolean {
  const pids = (job: any) => {
    const b = new BigUint64Array(1025); // JOBOBJECT_BASIC_PROCESS_ID_LIST: 2 x 4 bytes, the second the number of pids in the list @8
    k32.QueryInformationJobObject(job, 3, ffiPtr(b), b.byteLength, null);
    return [...b.subarray(1, 1 + Number(b[0] >> 32n))].map(Number);
  };
  for (;;) {
    const have = pids(inner), left = pids(outer).filter((p) => p !== process.pid && !have.includes(p));
    if (!left.length) return true;
    if (!left.filter((p) => intoJob(inner, p)).length) return false;
  }
}
/**
 * Whether an allocation was refused in a job for its JobMemoryLimit: only then is its PeakJobMemoryUsed above that, as Windows counts the refused one in
 * (measured on Windows 10: in every run with a refused allocation, in no other one).
 */
function hitOf(job: any): CapHit | null {
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (x64, 144 bytes): LimitFlags @16, JobMemoryLimit @120, PeakJobMemoryUsed @136.
  const info = new Uint8Array(144), dv = new DataView(info.buffer);
  if (!k32.QueryInformationJobObject(job, 9, ffiPtr(info), 144, null) || !(dv.getUint32(16, true) & 0x200)) return null;
  const limit = dv.getBigUint64(120, true), peak = dv.getBigUint64(136, true);
  return peak > limit ? { peakMB: Number(peak) / 1048576 } : null;
}

/** A NUL-terminated UTF-16 string for the W functions. */
const wide = (s: string) => new Uint8Array(Buffer.from(`${s}\0`, "utf16le"));
/** One argument as CommandLineToArgvW and the C runtime read it back: backslashes count double only before a quote. */
const quoted = (a: string) => (a && !/[\s"]/.test(a) ? a : `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`);
/** An environment as CreateProcessW takes it: NAME=value strings sorted by name, a NUL after each and one at the end. */
const envBlock = (env: Record<string, string | undefined>) => {
  const vars = new Map(Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => [k.toUpperCase(), `${k}=${v}\0`])); // names ignore case
  return wide([...vars.keys()].sort().map((k) => vars.get(k)).join("") || "\0");
};
/** JOBOBJECT_MEMORY_USAGE_INFORMATION (Windows 10): JobMemory, PeakJobMemoryUsed, in bytes; also of a job without a limit. MB. */
function jobMemory(job: any): { now: number; peak: number } | null {
  const b = new BigUint64Array(2), mb = (x: bigint) => Math.ceil(Number(x) / 1048576);
  return k32.QueryInformationJobObject(job, 28, ffiPtr(b), 16, null) ? { now: mb(b[0]), peak: mb(b[1]) } : null;
}
/** Job objects made by contain(), open for the life of this process (closing the last handle stops what is left in them). */
const jobs = new Map<string, any>();

/** A FILETIME at `o` as ms since 1970. */
const fileTime = (dv: DataView, o: number) => Number(dv.getBigInt64(o, true) - 116_444_736_000_000_000n) / 10_000;
let listing: { buf: Buffer; dv: DataView; at: number } | null = null;
/**
 * A folder's listing with the change times in it: 1 call for many files, where a look at each file opens it (50 000 files: 0.5 s instead of 3.8 s). What NTFS
 * has in a listing is of the last time that a file was closed under this name.
 */
function folderListing(dir: string, each: (e: FolderEntry) => void): number {
  ffi();
  if (!listing) {
    const buf = Buffer.alloc(1 << 18);
    listing = { buf, dv: new DataView(buf.buffer, buf.byteOffset, buf.length), at: ffiPtr(buf) };
  }
  const { buf, dv, at } = listing, path = Buffer.from(`${toNamespacedPath(native(dir))}\0`, "utf16le");
  const h = Number(k32.CreateFileW(ffiPtr(path), 1, 7, null, 3, 0x02000000, null)); // FILE_LIST_DIRECTORY, shared, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS
  if (h === -1) throw new Error(`cannot open ${dir}`);
  try {
    if (!k32.GetFileInformationByHandleEx(h, 0, at, buf.length)) throw new Error(`cannot look at ${dir}`); // FileBasicInfo: ChangeTime @24
    const own = fileTime(dv, 24);
    // FileFullDirectoryInfo: next @0, ChangeTime @32, attributes @56, the name's length @60, the name @68.
    for (;;) {
      if (!k32.GetFileInformationByHandleEx(h, 14, at, buf.length)) {
        const why = k32.GetLastError();
        if (why === 18) return own; // ERROR_NO_MORE_FILES; whatever else it says, 0 too, the listing may be short of something
        throw new Error(`cannot list ${dir}: error ${why}`);
      }
      for (let o = 0, next = -1; next; o += next) {
        next = dv.getUint32(o, true);
        const attributes = dv.getUint32(o + 56, true), name = buf.toString("utf16le", o + 68, o + 68 + dv.getUint32(o + 60, true));
        if (name === "." || name === "..") continue;
        if (attributes & 0x400) each({ name, kind: "link", at: fileTime(dv, o + 32) }); // FILE_ATTRIBUTE_REPARSE_POINT
        else each(attributes & 0x10 ? { name, kind: "folder", at: 0 } : { name, kind: "file", at: fileTime(dv, o + 32) });
      }
    }
  } finally {
    k32.CloseHandle(h);
  }
}

export const windows: Platform = {
  id: "windows",
  claudeBinary: "claude.exe",
  exeSuffix: ".exe",

  folder(dir, each) {
    let given = false;
    try {
      return folderListing(dir, (e) => {
        given = true;
        each(e);
      });
    } catch (e) {
      if (given) throw e;
      return folderByLstat(dir, each); // no such call here, or a file system without it; what cannot be read at all throws there
    }
  },

  cpuCount() {
    try {
      ffi();
      return k32.GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) || cpus().length;
    } catch {
      return cpus().length;
    }
  },
  cpuGroups() {
    try {
      ffi();
      const n = k32.GetActiveProcessorGroupCount();
      if (n < 2) return null;
      const all = Array.from({ length: n }, (_, g) => groupTimes(g));
      return all.every((g): g is CpuGroup => !!g) ? all : null;
    } catch {
      return null;
    }
  },
  enterCpuGroup(group) {
    try {
      ffi();
      return intoGroup(k32.GetCurrentProcess(), group);
    } catch {
      return null;
    }
  },
  cpuGroupOf(pid) {
    try {
      ffi();
      const h = k32.OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
      if (!h) return null;
      try {
        return groupOf(h);
      } finally {
        k32.CloseHandle(h);
      }
    } catch {
      return null;
    }
  },
  startGate(name) {
    try {
      ffi();
      const gate = k32.CreateEventW(null, true, false, ffiPtr(wide(name)));
      return gate ? { open: () => void k32.SetEvent(gate), close: () => void k32.CloseHandle(gate) } : null;
    } catch {
      return null;
    }
  },
  passStartGate(name) {
    ffi();
    const gate = k32.OpenEventW(0x00100000, false, ffiPtr(wide(name))); // SYNCHRONIZE
    if (!gate) return false;
    // In turns: the wait would not end when the process that opens it is gone (our handle keeps the event).
    const from = process.ppid;
    try {
      for (;;) {
        if (k32.WaitForSingleObject(gate, 1000) === 0) return true;
        if (!this.startedAt(from)) return false;
      }
    } finally {
      k32.CloseHandle(gate);
    }
  },
  // An idle process that inherits what this one is held in, sent there and stopped. Only good for that question: the next
  // threads of a process that was just started still go to its old group (its loader's, for some ms), so a run is never placed so.
  reachableCpuGroup(group) {
    const probe = spawnOwn(["cmd.exe", "/d", "/c", "pause"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    try {
      ffi();
      const h = k32.OpenProcess(0x1200, false, probe.pid); // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION
      if (!h) return null;
      try {
        return intoGroup(h, group);
      } finally {
        k32.CloseHandle(h);
      }
    } catch {
      return null;
    } finally {
      probe.kill();
    }
  },

  freeRamMB: () => memStatus()?.availPhys ?? 0,
  swapUsedMB() {
    try {
      return ntSwapMB();
    } catch {
      return cimSwapMB();
    }
  },
  commitMB: () => {
    const m = memStatus();
    if (!m) return null;
    let growMB = 0;
    try {
      growMB = pageFileGrowth();
    } catch {} // not known: the present size counts
    return { used: m.commitLimit - m.commitAvail, limit: m.commitLimit, growMB };
  },
  // SYSTEM_PROCESS_INFORMATION (x64), as in ntProcesses: WorkingSetPrivateSize @8 and PrivatePageCount @200, in bytes.
  memoryUse() {
    const out: ProcMem[] = [];
    try {
      const s = systemInfo(5, 1 << 21), mb = (o: number) => Number(s.dv.getBigUint64(o, true)) / 1048576;
      for (let o = 0; ; ) {
        const pid = Number(s.dv.getBigUint64(o + 80, true)), created = s.dv.getBigInt64(o + 32, true);
        if (pid) out.push({ pid, ppid: Number(s.dv.getBigUint64(o + 88, true)), name: textAt(s, o + 56), started: created > 0n ? unixMs(created) : 0, commitMB: mb(o + 200), ramMB: mb(o + 8) });
        const next = s.dv.getUint32(o, true);
        if (!next) break;
        o += next;
      }
    } catch {
      return [];
    }
    return out;
  },
  memoryMeter(name) {
    try {
      ffi();
      const job = k32.CreateJobObjectW(null, ffiPtr(wide(name)));
      if (!job) return null;
      return {
        add(pid) {
          intoJob(job, pid);
        },
        end() {
          const most = jobMemory(job)?.peak;
          k32.CloseHandle(job);
          return most || null;
        },
      };
    } catch {
      return null;
    }
  },
  metered(runs) {
    ffi();
    return runs.map(({ name }) => {
      const job = k32.OpenJobObjectW(0x0004, false, ffiPtr(wide(name))); // JOB_OBJECT_QUERY
      if (!job) return null;
      const m = jobMemory(job);
      k32.CloseHandle(job);
      return m && m.now;
    });
  },

  startedAt,

  // Opened without leave for others to write: Windows refuses that while anybody has it open for writing, on a share on any machine.
  nobodyWrites(file) {
    ffi();
    const h = Number(k32.CreateFileW(ffiPtr(wide(toNamespacedPath(native(file)))), 0x80000000, 5, null, 3, 0x80, null)); // GENERIC_READ, FILE_SHARE_READ | _DELETE, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL
    if (h === -1) return false;
    k32.CloseHandle(h);
    return true;
  },

  startKey(pid) {
    return this.startedAt(pid);
  },

  parents,

  ancestorPids(pid, parents) {
    const parent = parents ?? this.parents();
    const out: number[] = [];
    for (let p = pid, s = this.startedAt(pid); out.length < 64; ) {
      const pp = parent.get(p);
      if (!pp || pp === p || out.includes(pp) || !parent.has(pp)) break; // a parent that has exited ends the chain too
      const ps = this.startedAt(pp);
      if (ps && s && ps > s) break;
      out.push(pp);
      [p, s] = [pp, ps];
    }
    return out;
  },

  processes: () => wholeList([ntProcesses, cimProcesses]),

  topProcesses: (n) =>
    ps(`Get-Process | Sort-Object WS -Descending | Select-Object -First ${n} | ForEach-Object { '{0} {1}MB {2}' -f $_.Id, [int]($_.WS/1MB), $_.ProcessName }`).out.trim(),

  memoryCapKind: () => "job object (JOB_OBJECT_LIMIT_JOB_MEMORY)",
  capsWhole: () => true,

  async runCapped(cmd, capMB, _mode, onLine, group) {
    // The command gets a job inside ours: under one limit with it this process would be refused memory too, and end before it can say so.
    // Ours has the limit until everything started is in the inner one, so nothing escapes the cap.
    ffi();
    const env = projectEnv(process.env); // first: reading a .env file starts a process
    const ours = k32.CreateJobObjectW(null, null), name = `vixtab-capped-${process.pid}`;
    if (!ours || !limitJob(ours, capMB) || !k32.AssignProcessToJobObject(ours, k32.GetCurrentProcess())) throw new Error("the memory cap could not be set (job object)");
    setPriority(10); // BELOW_NORMAL, inherited by children
    // Nothing but this between here and the start (intoGroup). Refused though reachableCpuGroup had it granted: said, not silent.
    if (typeof group === "number" && this.enterCpuGroup(group) !== group) console.error(`  vixtab: this run could not be placed in CPU group ${group}`);
    const code = await runInherit(cmd, undefined, env, false, onLine, (pid) => {
      if (this.contain(pid, name, capMB) && gather(ours, jobs.get(name))) limitJob(ours);
    });
    return { code, hit: code ? ((await this.capHit(name)) ?? hitOf(ours)) : null };
  },

  cappedArgv: () => null,
  async capHit(cap) {
    const job = jobs.get(cap);
    return job ? hitOf(job) : null;
  },

  // Not Bun.spawn: without `detached` its child is in a job that ends with this process, with it the child has no console.
  startBackground(cmd, { cwd, env, stdout, stderr }) {
    ffi();
    const failed = (what: string) => new VixError(`cannot start ${cmd[0]} in the background: ${what} failed (Windows error ${k32.GetLastError()})`);
    const inheritable = new BigUint64Array([24n, 0n, 1n]); // SECURITY_ATTRIBUTES: nLength, no descriptor, bInheritHandle
    const handles = new BigUint64Array(3), attrs = new BigUint64Array(16); // PROC_THREAD_ATTRIBUTE_LIST: 48 bytes with 1 attribute
    let n = 0, listed = false;
    const open = (path: string, access: number, how: number): bigint => {
      // Shared for reading, writing and deleting: a log is read, and renamed by the next start, while it is written.
      const h = k32.CreateFileW(ffiPtr(wide(path)), access, 7, ffiPtr(inheritable), how, 0x80, null); // FILE_ATTRIBUTE_NORMAL
      if (h === -1n) throw failed(`opening ${path}`);
      return (handles[n++] = h);
    };
    const NUL = "\\\\.\\NUL", READ = 0x80000000, WRITE = 0x40000000; // GENERIC_READ, GENERIC_WRITE
    const output = (file?: string) => (file === undefined ? open(NUL, WRITE, 3) : open(toNamespacedPath(native(file)), WRITE, 2)); // OPEN_EXISTING, CREATE_ALWAYS
    try {
      const stdin = open(NUL, READ, 3), out = output(stdout), err = stderr === stdout ? out : output(stderr);
      // It inherits these handles and no other: a pipe of ours that it held would never end for the one who reads it.
      const size = new BigUint64Array([BigInt(attrs.byteLength)]);
      listed = k32.InitializeProcThreadAttributeList(ffiPtr(attrs), 1, 0, ffiPtr(size));
      if (!listed || !k32.UpdateProcThreadAttribute(ffiPtr(attrs), 0, 0x20002, ffiPtr(handles), 8 * n, null, null)) throw failed("the handle list"); // PROC_THREAD_ATTRIBUTE_HANDLE_LIST
      // STARTUPINFOEXW (x64, 112 bytes): cb @0, dwFlags @60 = STARTF_USESTDHANDLES, the 3 standard handles @80, lpAttributeList @104.
      const si = new BigUint64Array(14), pi = new BigUint64Array(3); // PROCESS_INFORMATION: hProcess, hThread, dwProcessId @16
      si[0] = 112n;
      si[7] = 0x100n << 32n;
      si.set([stdin, out, err], 10);
      si[13] = BigInt(ffiPtr(attrs));
      const app = wide(native(cmd[0])), dir = wide(native(cwd)), block = envBlock(env);
      const start = (flags: number) =>
        k32.CreateProcessW(ffiPtr(app), ffiPtr(wide(cmd.map(quoted).join(" "))), null, null, true, flags, ffiPtr(block), ffiPtr(dir), ffiPtr(si), ffiPtr(pi));
      // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT, and CREATE_BREAKAWAY_FROM_JOB: out of the
      // caller's job object (a tool call of Claude Code may have one). Refused by a job that does not allow it.
      if (!start(0x09080400) && !start(0x08080400)) throw failed("CreateProcessW");
      k32.CloseHandle(Number(pi[0]));
      k32.CloseHandle(Number(pi[1]));
      return Number(pi[2] & 0xffffffffn);
    } finally {
      if (listed) k32.DeleteProcThreadAttributeList(ffiPtr(attrs));
      while (n) k32.CloseHandle(Number(handles[--n]));
    }
  },
  contain(pid, name, capMB) {
    ffi();
    const job = k32.CreateJobObjectW(null, ffiPtr(wide(name)));
    if (!job) return false;
    if (!limitJob(job, capMB) || !intoJob(job, pid)) {
      k32.CloseHandle(job);
      return false;
    }
    jobs.set(name, job);
    return true;
  },

  stopGroup(_pid, name, _force) {
    ffi();
    const own = jobs.get(name);
    const job = own ?? k32.OpenJobObjectW(0x0008, false, ffiPtr(wide(name))); // JOB_OBJECT_TERMINATE
    if (!job) return false;
    try {
      return !!k32.TerminateJobObject(job, 1); // console programs have no SIGTERM: stopped at once, exit code 1
    } finally {
      if (!own) k32.CloseHandle(job);
    }
  },

  cpuMeter(child) {
    try {
      ffi();
      const job = k32.CreateJobObjectW(null, null);
      if (!job) return () => null;
      if (!intoJob(job, child.pid)) {
        k32.CloseHandle(job);
        return () => null;
      }
      return () => {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (48 bytes): TotalUserTime @0, TotalKernelTime @8, in 100 ns; ended processes count.
        const b = new BigInt64Array(6), read = k32.QueryInformationJobObject(job, 1, ffiPtr(b), 48, null);
        k32.CloseHandle(job);
        return read ? Number(b[0] + b[1]) / 10_000 : null;
      };
    } catch {
      return () => null;
    }
  },

  rendererLoad() {
    const r = ps(
      `$ds = Get-CimInstance Win32_Process -Filter "Name='Code.exe'" | Where-Object { $_.CommandLine -match '--type=renderer' } | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
$a = @{}; foreach ($p in $ds) { foreach ($t in $p.Threads) { $a["$($p.Id):$($t.Id)"] = $t.TotalProcessorTime.TotalMilliseconds } }
Start-Sleep -Seconds 2
foreach ($p in $ds) { $q = Get-Process -Id $p.Id -ErrorAction SilentlyContinue; if (-not $q) { continue }; $m = 0; foreach ($t in $q.Threads) { $k = "$($q.Id):$($t.Id)"; if ($a.ContainsKey($k)) { $v = ($t.TotalProcessorTime.TotalMilliseconds - $a[$k]) / 20; if ($v -gt $m) { $m = $v } } }; "$($q.Id)=$([int]$m)" }`,
    );
    return r.out.split(/\r?\n/).map((l) => /^(\d+)=(\d+)$/.exec(l.trim())).filter((m): m is RegExpExecArray => !!m).map((m) => ({ pid: Number(m[1]), pct: Number(m[2]) }));
  },

  vscodeExtensionRoots: () => [".vscode/extensions", ".vscode-insiders/extensions"].map((d) => join(HOME, d)),

  addToUserPath(dir) {
    const win = dir.replace(/\//g, "\\");
    const r = ps(
      `$p = [Environment]::GetEnvironmentVariable('Path','User'); if (-not $p) { $p = '' }; ` +
        `if (($p -split ';') -notcontains '${win}') { [Environment]::SetEnvironmentVariable('Path', ($p.TrimEnd(';') + ';${win}').TrimStart(';'), 'User'); 'added' } else { 'present' }`,
    );
    return r.out.trim() === "added" ? `added ${win} to the user PATH (new terminals see it)` : `${win} already on the user PATH`;
  },
};
