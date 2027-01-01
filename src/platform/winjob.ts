// What a run needs of Windows (core/run.ts): how it ended, and to end all of it. Apart from windows.ts, which itself needs run.ts.
//   The tree under its pid is not all of it: when a shell of Git Bash starts a program of Git Bash, a process in between ends at
// once, and no parent leads from the run to the program any more. Git Bash's own process list still knows whose it is.
//   A job object around each run from its start would know as well, but it changes what a run may leave behind: bun holds each
// child in a job that ends with vixtab, and lets go what the child starts, unless that is in another job too.
let k32: any, ptr: any;
function kernel() {
  if (k32) return k32;
  const { dlopen, FFIType: T, ptr: at } = require("bun:ffi");
  ptr = at;
  return (k32 = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [T.ptr, T.ptr], returns: T.ptr },
    GetExitCodeProcess: { args: [T.ptr, T.ptr], returns: T.bool },
    GetModuleHandleW: { args: [T.ptr], returns: T.ptr },
    FormatMessageW: { args: [T.u32, T.ptr, T.u32, T.u32, T.ptr, T.u32, T.ptr], returns: T.u32 },
    OpenProcess: { args: [T.u32, T.bool, T.u32], returns: T.ptr },
    AssignProcessToJobObject: { args: [T.ptr, T.ptr], returns: T.bool },
    IsProcessInJob: { args: [T.ptr, T.ptr, T.ptr], returns: T.bool },
    TerminateJobObject: { args: [T.ptr, T.u32], returns: T.bool },
    TerminateProcess: { args: [T.ptr, T.u32], returns: T.bool },
    GetProcessId: { args: [T.ptr], returns: T.u32 },
    GetProcessTimes: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.bool },
    GetSystemTimeAsFileTime: { args: [T.ptr], returns: T.void },
    CreateToolhelp32Snapshot: { args: [T.u32, T.u32], returns: T.ptr },
    Process32FirstW: { args: [T.ptr, T.ptr], returns: T.bool },
    Process32NextW: { args: [T.ptr, T.ptr], returns: T.bool },
    CloseHandle: { args: [T.ptr], returns: T.bool },
  }).symbols);
}

/**
 * The process that was just started with this pid, held for how it ends: the function gives its exit code, all 32 bits, once it has
 * ended, and lets go of it. Null: it cannot be opened, or asked. Called later, the pid may be another process's.
 */
export function exitReader(pid: number): (() => number | null) | null {
  const k = kernel(), h = k.OpenProcess(0x1000, false, pid), code = new Uint32Array(1); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!h) return null;
  return () => {
    const ok = k.GetExitCodeProcess(h, ptr(code));
    k.CloseHandle(h);
    return ok ? code[0] : null;
  };
}
/** What Windows itself says of an NTSTATUS code, 1 sentence, in English when it has it; "" when it has none. */
export function statusText(code: number): string {
  const k = kernel(), { dlopen, FFIType: T } = require("bun:ffi");
  const nt = dlopen("ntdll.dll", { RtlNtStatusToDosError: { args: [T.u32], returns: T.u32 } }).symbols;
  const module = k.GetModuleHandleW(ptr(Buffer.from("ntdll.dll\0", "utf16le"))), buf = new Uint16Array(2048);
  const say = (from: number, id: number) => {
    for (const language of [0x409, 0]) {
      const n = k.FormatMessageW(from | 0x200, module, id, language, ptr(buf), buf.length, null); // FORMAT_MESSAGE_IGNORE_INSERTS
      if (n) return Buffer.from(buf.buffer, 0, 2 * n).toString("utf16le").replace(/\{.*?\}/g, "").trim();
    }
    return "";
  };
  // Some have places for an address or a name, which nobody fills in here: then the text of the Win32 error that stands for it.
  const own = say(0x800, code), text = /%/.test(own) ? say(0x1000, nt.RtlNtStatusToDosError(code)) : own; // FORMAT_MESSAGE_FROM_HMODULE, _FROM_SYSTEM
  return text.split(/[\r\n]+/).at(-1)!.replace(/\.(\s.*)?$/, "");
}

/** What Windows says of a Win32 error, in the language of this machine; "": nothing. */
export function systemText(code: number): string {
  try {
    const k = kernel(), buf = new Uint16Array(2048), n = k.FormatMessageW(0x1200, null, code, 0, ptr(buf), buf.length, null); // _FROM_SYSTEM, _IGNORE_INSERTS
    return n ? Buffer.from(buf.buffer, 0, 2 * n).toString("utf16le").trim().replace(/\.$/, "") : "";
  } catch {
    return ""; // Windows' own functions cannot be called here
  }
}

/** A process for good: Windows gives the pid of one that has ended to another, but not with the same start. born: FILETIME, 100 ns since 1601. */
export type Started = { pid: number; born: bigint };
/** When the process behind a handle started; 0n: not known. */
function bornOf(h: any): bigint {
  const t = new BigInt64Array(4); // creation, exit, kernel, user
  return kernel().GetProcessTimes(h, ptr(t), ptr(t, 8), ptr(t, 16), ptr(t, 24)) ? t[0] : 0n;
}
/** The process that has this pid now; null: none, or it cannot be asked. */
export function started(pid: number): Started | null {
  const k = kernel(), h = k.OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!h) return null;
  const born = bornOf(h);
  k.CloseHandle(h);
  return born ? { pid, born } : null;
}
/** When a process started, ms since the epoch; 0: unknown or gone. */
export function startedAt(pid: number): number {
  const p = started(pid);
  return p ? Number(p.born / 10_000n) - 11_644_473_600_000 : 0;
}

/** pid → parent pid of every process; the parent may be gone, and its pid another process's by now. */
export function parents(): Map<number, number> {
  // PROCESSENTRY32W (x64, 568 bytes): dwSize @0, th32ProcessID @8, th32ParentProcessID @32.
  const k = kernel(), parent = new Map<number, number>();
  const snap = k.CreateToolhelp32Snapshot(0x2, 0); // TH32CS_SNAPPROCESS
  if (!snap || Number(snap) <= 0 || Number(snap) > 2 ** 48) return parent; // INVALID_HANDLE_VALUE, signed or not
  try {
    const e = new Uint8Array(568), dv = new DataView(e.buffer);
    dv.setUint32(0, 568, true);
    for (let ok = k.Process32FirstW(snap, ptr(e)); ok; ok = k.Process32NextW(snap, ptr(e))) parent.set(dv.getUint32(8, true), dv.getUint32(32, true));
  } finally {
    k.CloseHandle(snap);
  }
  return parent;
}

type Hold = { stop(): void; end(): void; has(h: any): boolean };
/** The process `p` itself, opened to be held and ended; null: it is gone, whoever has its pid now. */
function open(p: Started): any {
  const k = kernel(), h = k.OpenProcess(0x1101, false, p.pid); // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE
  if (h && bornOf(h) === p.born) return h;
  if (h) k.CloseHandle(h);
  return null;
}
/**
 * Hold a process that `open` gave, and all that it starts from now on, in a job object without limits; one that no job takes is held
 * alone. stop: end what is left of it, exit code 1; end: let go, until when no other process gets its pid; has: is this one of them.
 */
function hold(h: any): Hold {
  const k = kernel(), job = k.CreateJobObjectW(null, null), inside = new Int32Array(1);
  if (job && k.AssignProcessToJobObject(job, h))
    return { stop: () => void k.TerminateJobObject(job, 1), end: () => void (k.CloseHandle(job), k.CloseHandle(h)), has: (x) => !!k.IsProcessInJob(x, job, ptr(inside)) && inside[0] !== 0 };
  if (job) k.CloseHandle(job);
  const pid = k.GetProcessId(h);
  return { stop: () => void k.TerminateProcess(h, 1), end: () => void k.CloseHandle(h), has: (x) => k.GetProcessId(x) === pid };
}
/** hold, for a run that was just started; null when it is gone or that cannot be done here. */
export function holdRun(p: Started | null): Pick<Hold, "stop" | "end"> | null {
  try {
    const h = p && open(p);
    return h ? hold(h) : null;
  } catch {
    return null;
  }
}

/** Git Bash's list (`ps -e`): its own number of each process, of its parent and of the leader of its group, the pid that Windows knows, its terminal (? = none). */
const shellRows = (ps: string) =>
  [...ps.matchAll(/^[ A-Z]\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)/gm)].map((m) => ({ id: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), pid: Number(m[4]), tty: m[5] }));

/**
 * `from` and what descends from them: by the parents that Windows knows, by those that Git Bash knows (`ps`, its list), and by the
 * group that one of them leads, but not on a terminal: there the group is that of all that was started on it, other runs and the
 * user's shell too. `ids`: their numbers in Git Bash, those of an earlier list too. One that started after the lists were taken
 * may only have the pid of one in them (endRun).
 */
export function descendants(from: Started[], ps: string, ids = new Set<number>()): Started[] {
  const out = new Map<number, Started>(), all = new Map<number, Started | null>(), parent = parents(), rows = shellRows(ps);
  const now = (pid: number) => all.get(pid) ?? (all.set(pid, started(pid)), all.get(pid)!);
  for (const p of from) if (now(p.pid)?.born === p.born) out.set(p.pid, p);
  const add = (pid: number, by: Started) => {
    const p = out.has(pid) ? null : now(pid);
    if (p && p.born >= by.born) out.set(pid, p); // an older one had another parent, whose pid that was
  };
  for (let n = -1; out.size && n !== out.size + ids.size; ) {
    n = out.size + ids.size;
    for (const [pid, by] of parent) if (out.has(by)) add(pid, out.get(by)!);
    for (const r of rows) {
      if (ids.has(r.parent) || (r.tty === "?" && ids.has(r.group))) add(r.pid, from[0]);
      if (out.has(r.pid)) ids.add(r.id);
    }
  }
  return [...out.values()];
}

/**
 * End the run that started with the process `root`; nothing when that one is gone. `ps`: gives Git Bash's list of now, asked for at
 * most as long as is left of `limitMs`. Each process found is held first, so that what it starts from then on is held with it:
 * those that Windows' parents show at once, the others look by look. They end together, when a look finds only what is held or the
 * time is over. Not one before the other: a shell whose program ended goes on with the next one, and the list says whose the
 * others are only as long as their shell is there.
 */
export async function endRun(root: Started, ps: (ms: number) => Promise<string>, limitMs: number): Promise<void> {
  const k = kernel(), end = performance.now() + limitMs, time = new BigInt64Array(1), held: { p: Started; is: Hold }[] = [], ids = new Set<number>();
  const now = () => (k.GetSystemTimeAsFileTime(ptr(time)), time[0]);
  /** Hold what the list leads to; is there anything that was not held yet? `since`: when the list began to be taken. */
  const look = (list: string, since: bigint) => {
    let more = false;
    for (const p of descendants(held.length ? held.map((x) => x.p) : [root], list, ids)) {
      const h = open(p);
      if (!h) continue;
      const known = held.some((x) => x.is.has(h));
      if (!known) more = true;
      if (known || p.born >= since) k.CloseHandle(h); // started since the look began: is it the run's? The next look tells
      else held.push({ p, is: hold(h) });
    }
    return more;
  };
  try {
    look("", now());
    for (let more = held.length > 0; more; ) {
      const left = end - performance.now(), since = now();
      if (left <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const list = await Promise.race([ps(left), new Promise<null>((r) => (timer = setTimeout(r, left, null)))]);
      clearTimeout(timer);
      more = list !== null && look(list, since);
    }
  } finally {
    for (const { is } of held) is.stop();
    for (const { is } of held) is.end();
  }
}
