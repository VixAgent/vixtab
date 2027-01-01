// Linux (tested on Ubuntu 24.04/26.04, local VS Code and VS Code Remote SSH).
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { projectEnv } from "../core/dotenv.ts";
import { spawnOwn, which } from "../core/program.ts";
import { run, runInherit } from "../core/run.ts";
import { HOME } from "../core/util.ts";
import {
  type CapHost, type CapMode, type CapPlan, RUN_PREFIX, SCOPE_PROPERTIES, capIsStrong, cappedArgv, cgroupHit, describeCap, linuxHost, planCap, prepareCgroup, removeCgroup, scopeHit,
} from "./memcap.ts";
import { folderByLstat } from "./folder.ts";
import type { CapHit, Platform, Proc, ProcMem } from "./types.ts";

const meminfo = () => readFileSync("/proc/meminfo", "utf8");
const field = (t: string, k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(t)?.[1] ?? 0);

// The memory cap (see memcap.ts), probed once per process and mode.
let host: CapHost | undefined;
const plans = new Map<CapMode, CapPlan>();
function capPlan(mode: CapMode = "auto"): CapPlan {
  let p = plans.get(mode);
  if (!p) plans.set(mode, (p = planCap((host ??= linuxHost()), mode)));
  return p;
}

/** The file of a wrapper (nice, systemd-run). */
const found = (name: string) => which(name) ?? name;

let libc: any;
const F_SETSIG = 10, F_SETLEASE = 1024, F_RDLCK = 0, SIGURG = 23;

let named = 0;
/** The command line of one capped run and the name of its cap: "cgroup:<folder>", "user:<scope>", "system:<scope>". A cgroup that cannot be set up falls back to prlimit. */
function cappedRun(cmd: string[], capMB: number, mode: CapMode = "auto", low = true): { argv: string[]; cap: string | null } {
  const p = capPlan(mode), tag = `${process.pid}-${Date.now().toString(36)}-${++named}`;
  if (p.kind === "systemd") return { argv: cappedArgv(p, cmd, capMB, `${RUN_PREFIX}${tag}.scope`, low, found), cap: `${p.user ? "user" : "system"}:${RUN_PREFIX}${tag}.scope` };
  if (p.kind !== "cgroup") return { argv: cappedArgv(p, cmd, capMB, undefined, low, found), cap: null };
  try {
    const cgroup = prepareCgroup(p, capMB, tag);
    if (p.split) plans.set(mode, { ...p, split: false }); // done once
    return { argv: cappedArgv(p, cmd, capMB, cgroup, low, found), cap: `cgroup:${cgroup}` };
  } catch (e) {
    const next: CapPlan = mode === "auto" ? planCap(host!, "prlimit") : { kind: "none", why: "the cgroup could not be set up" };
    console.error(`  vixtab: cannot set up the cgroup cap (${(e as Error).message.split("\n")[0]}); using ${describeCap(next)}`);
    return { argv: cappedArgv(next, cmd, capMB, undefined, low, found), cap: null };
  }
}

/** systemd hears of a kill by a file event, right after the kernel: a scope that says nothing of one this long after its command ended has none to tell. */
const SCOPE_MS = 1000;
async function hitOfScope(user: boolean, unit: string): Promise<CapHit | null> {
  const ctl = ["systemctl", ...(user ? ["--user"] : [])];
  for (const until = Date.now() + SCOPE_MS; ; await Bun.sleep(50)) {
    const show = run([...ctl, "show", unit, "-p", SCOPE_PROPERTIES.join(",")]).out;
    // Not ended yet, for systemd: it is about to find out, or something that the command left behind runs on.
    if (/^ActiveState=(active|deactivating)$/m.test(show) && Date.now() < until) continue;
    if (/^ActiveState=failed$/m.test(show)) run([...ctl, "reset-failed", unit]); // kept only to be asked
    return scopeHit(show);
  }
}

export const linux: Platform = {
  id: "linux",
  cpuCount: () => cpus().length,
  cpuGroups: () => null, // every CPU is in os.cpus()
  enterCpuGroup: () => null,
  cpuGroupOf: () => null,
  startGate: () => null,
  passStartGate: () => false,
  reachableCpuGroup: () => null,
  claudeBinary: "claude",
  exeSuffix: "",
  folder: folderByLstat,

  freeRamMB: () => Math.floor(field(meminfo(), "MemAvailable") / 1024),
  swapUsedMB: () => {
    const t = meminfo();
    return Math.floor((field(t, "SwapTotal") - field(t, "SwapFree")) / 1024);
  },
  commitMB: () => null, // Linux overcommits; the OOM killer, not the commit limit, is what bites
  memoryUse() {
    const out: ProcMem[] = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const st = readFileSync(`/proc/${d}/status`, "utf8");
        out.push({ pid: Number(d), ppid: field(st, "PPid"), name: /^Name:\s+(.*)$/m.exec(st)?.[1] ?? "", started: 0, commitMB: 0, ramMB: field(st, "RssAnon") / 1024 });
      } catch {}
    }
    return out;
  },
  memoryMeter(name) {
    let most = 0;
    const look = setInterval(() => {
      try {
        most = Math.max(most, this.metered([{ name, pid: process.pid }])[0] ?? 0);
      } catch {} // an error in a timer would end the process
    }, 1000);
    look.unref();
    return { add() {}, end: () => (clearInterval(look), most || null) };
  },
  // What the process that counts them started, itself left out. Those whose parent has ended are missed.
  metered(runs) {
    if (!runs.length) return [];
    const list = this.memoryUse(), below = Map.groupBy(list, (p) => p.ppid);
    const sum = (pid: number): number => (below.get(pid) ?? []).reduce((t, p) => t + p.ramMB + sum(p.pid), 0);
    return runs.map((r) => (list.length ? Math.round(sum(r.pid)) : null));
  },

  // The kernel gives a read lease on a file only while nobody has it open for writing, and none where it does not know. It ends with the close.
  nobodyWrites(file) {
    let fd = -1;
    try {
      const { dlopen, FFIType: T } = require("bun:ffi");
      libc ??= dlopen("libc.so.6", { fcntl: { args: [T.i32, T.i32, T.i64], returns: T.i32 } }).symbols;
      fd = openSync(file, "r");
      // Whoever opens it to write meanwhile waits for that end, and this process gets a signal: one that does nothing, instead of SIGIO, which ends it.
      return libc.fcntl(fd, F_SETSIG, SIGURG) === 0 && libc.fcntl(fd, F_SETLEASE, F_RDLCK) === 0;
    } catch {
      return false;
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  },

  startedAt(pid) {
    const k = this.startKey(pid);
    return k ? Date.now() - Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000 + k : 0;
  },

  startKey(pid) {
    try {
      const st = readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[19]) * 10; // clock ticks (USER_HZ 100) since boot, in ms
    } catch {
      return 0;
    }
  },

  parents() {
    const m = new Map<number, number>();
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const st = readFileSync(`/proc/${d}/stat`, "utf8");
        m.set(Number(d), Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]));
      } catch {}
    }
    return m;
  },

  ancestorPids(pid, parents?: Map<number, number>) {
    const ppid = (p: number) => {
      if (parents) return parents.get(p) ?? 0;
      try {
        const st = readFileSync(`/proc/${p}/stat`, "utf8");
        return Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]);
      } catch {
        return 0;
      }
    };
    const out: number[] = [];
    for (let p = pid, s = this.startKey(pid); out.length < 64; ) {
      const pp = ppid(p);
      if (!pp || pp === p || out.includes(pp)) break;
      const ps = this.startKey(pp);
      if (!ps || (s && ps > s)) break;
      out.push(pp);
      [p, s] = [pp, ps];
    }
    return out;
  },

  processes(): Proc[] {
    const out: Proc[] = [];
    const hz = 100;
    const boot = Date.now() - Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
    const uid = process.getuid!();
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        if (statSync(`/proc/${d}`).uid !== uid) continue; // only our own processes
        const st = readFileSync(`/proc/${d}/stat`, "utf8");
        const rest = st.slice(st.lastIndexOf(")") + 2).split(" ");
        let cwd: string | null = null;
        try {
          cwd = readlinkSync(`/proc/${d}/cwd`).replace(/ \(deleted\)$/, "");
        } catch {}
        out.push({
          pid: Number(d),
          ppid: Number(rest[1]),
          name: st.slice(st.indexOf("(") + 1, st.lastIndexOf(")")),
          cmdline: readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim(),
          cwd,
          started: boot + (Number(rest[19]) / hz) * 1000,
        });
      } catch {}
    }
    return out;
  },

  topProcesses: (n) =>
    run(["ps", "-u", String(process.getuid!()), "-o", "pid=,rss=,args=", "--sort=-rss"]).out
      .split("\n").filter(Boolean).slice(0, n)
      .map((l) => {
        const [pid, rss, ...a] = l.trim().split(/\s+/);
        return `${pid} ${Math.round(Number(rss) / 1024)}MB ${a.join(" ").slice(0, 150)}`;
      }).join("\n"),

  memoryCapKind: (mode) => describeCap(capPlan(mode)),
  capsWhole: (mode) => capIsStrong(capPlan(mode)),

  async runCapped(cmd, capMB, mode, onLine) {
    const { argv, cap } = cappedRun(cmd, capMB, mode);
    try {
      const code = await runInherit(argv, undefined, projectEnv(process.env), false, onLine);
      return { code, hit: code && cap ? await this.capHit(cap) : null };
    } finally {
      if (cap?.startsWith("cgroup:")) removeCgroup(cap.slice(7));
    }
  },

  // A background run (headless) outlives this process: its empty cgroup is removed by a later run's sweep.
  cappedArgv: cappedRun,
  async capHit(cap) {
    const [, kind, at] = /^(\w+):(.*)$/.exec(cap) ?? [];
    return kind === "cgroup" ? cgroupHit(at) : kind === "user" || kind === "system" ? hitOfScope(kind === "user", at) : null;
  },
  startBackground(cmd, { cwd, env, stdout, stderr }) {
    const fds: number[] = [], output = (file?: string) => (file === undefined ? "ignore" : fds[fds.push(openSync(file, "w")) - 1]);
    try {
      const out = output(stdout), err = stderr === stdout ? out : output(stderr);
      const p = spawnOwn(cmd, { cwd, env, stdin: "ignore", stdout: out, stderr: err, detached: true });
      p.unref();
      return p.pid;
    } finally {
      fds.forEach((fd) => closeSync(fd));
    }
  },
  contain: () => true, // spawned detached: setsid() made it the leader of its own process group

  stopGroup(pid, _name, force) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
      return true;
    } catch {
      return false; // no such group (ESRCH): every process of it has exited
    }
  },

  cpuMeter: (child) => () => {
    const us = child.resourceUsage()?.cpuTime.total;
    return us === undefined ? null : Number(us) / 1000;
  },

  rendererLoad() {
    const renderers = linux.processes().filter((p) => /--type=renderer/.test(p.cmdline) && /code|electron|cursor/i.test(p.name + p.cmdline));
    const ticks = (pid: number) => {
      const m = new Map<string, number>();
      try {
        for (const t of readdirSync(`/proc/${pid}/task`)) {
          const st = readFileSync(`/proc/${pid}/task/${t}/stat`, "utf8");
          const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
          m.set(t, Number(f[11]) + Number(f[12])); // utime + stime (fields 14, 15)
        }
      } catch {}
      return m;
    };
    const before = renderers.map((r) => ticks(r.pid));
    Bun.sleepSync(2000);
    return renderers.map((r, i) => {
      let max = 0;
      for (const [t, v] of ticks(r.pid)) max = Math.max(max, v - (before[i].get(t) ?? v));
      return { pid: r.pid, pct: Math.round(max / 2) }; // 100 ticks/s ⇒ ticks over 2 s / 2 = % of one core
    });
  },

  vscodeExtensionRoots: () =>
    [".vscode/extensions", ".vscode-server/extensions", ".vscode-insiders/extensions", ".vscode-server-insiders/extensions"].map((d) => join(HOME, d)),

  addToUserPath(dir) {
    const bin = join(HOME, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const link = join(bin, "vixtab");
    try {
      if (existsSync(link) || lstatSync(link, { throwIfNoEntry: false })) unlinkSync(link);
    } catch {}
    symlinkSync(join(dir, "vixtab"), link);
    const onPath = (process.env.PATH ?? "").split(":").includes(bin);
    return `linked ${link}${onPath ? "" : ` (add ${bin} to PATH, or log in again: ~/.profile adds it when it exists)`}`;
  },
};
