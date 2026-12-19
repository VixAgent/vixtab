// Linux (tested on Ubuntu 24.04/26.04, local VS Code and VS Code Remote SSH).
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { run, runInherit } from "../core/run.ts";
import { HOME } from "../core/util.ts";
import { type CapHost, type CapMode, type CapPlan, cappedArgv, describeCap, linuxHost, planCap, prepareCgroup, removeCgroup } from "./memcap.ts";
import type { Platform, Proc } from "./types.ts";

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

/** The command line of one capped run, and its cgroup to remove afterwards. A cgroup that cannot be set up falls back to prlimit. */
function cappedRun(cmd: string[], capMB: number, mode: CapMode = "auto", low = true): { argv: string[]; cgroup?: string } {
  const p = capPlan(mode);
  if (p.kind !== "cgroup") return { argv: cappedArgv(p, cmd, capMB, undefined, low) };
  try {
    const cgroup = prepareCgroup(p, capMB, `${process.pid}-${Date.now().toString(36)}`);
    if (p.split) plans.set(mode, { ...p, split: false }); // done once
    return { argv: cappedArgv(p, cmd, capMB, cgroup, low), cgroup };
  } catch (e) {
    const next: CapPlan = mode === "auto" ? planCap(host!, "prlimit") : { kind: "none", why: "the cgroup could not be set up" };
    console.error(`  vixtab: cannot set up the cgroup cap (${(e as Error).message.split("\n")[0]}); using ${describeCap(next)}`);
    return { argv: cappedArgv(next, cmd, capMB, undefined, low) };
  }
}

export const linux: Platform = {
  id: "linux",
  claudeBinary: "claude",
  exeSuffix: "",

  freeRamMB: () => Math.floor(field(meminfo(), "MemAvailable") / 1024),
  swapUsedMB: () => {
    const t = meminfo();
    return Math.floor((field(t, "SwapTotal") - field(t, "SwapFree")) / 1024);
  },
  commitMB: () => null, // Linux overcommits; the OOM killer, not the commit limit, is what bites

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

  async runCapped(cmd, capMB, mode) {
    const r = cappedRun(cmd, capMB, mode);
    try {
      return await runInherit(r.argv);
    } finally {
      if (r.cgroup) removeCgroup(r.cgroup);
    }
  },

  // A background run (headless) outlives this process: its empty cgroup is removed by a later run's sweep.
  cappedArgv: (cmd, capMB, mode, low) => cappedRun(cmd, capMB, mode, low).argv,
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
