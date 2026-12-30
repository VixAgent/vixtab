// Linux memory caps for `vixtab heavy` (and headless runs, when `headless.mem` is set): which mechanism applies on this
// machine, and the command line that uses it. In order of preference ("auto"):
//   systemd scope : `systemd-run --user --scope -p MemoryMax=…` in a systemd user session (as root: the system manager's
//                   `systemd-run --scope`). The whole run, children included, is one unit; only it is killed (exit 137).
//   cgroup v2     : no user session, but this process sits in a cgroup v2 subtree delegated to its user (a systemd system
//                   service with Delegate=yes, a container with a writable cgroupfs): each run gets a child cgroup with
//                   memory.max and moves itself in before it starts. Same strength as a scope.
//   prlimit       : neither: `prlimit --as` limits the address space of each process. Weaker: every child gets its own limit
//                   (the run as a whole is not summed), and allocations beyond it fail instead of the run being killed. The
//                   limit is twice the cap: runtimes reserve far more address space than they use (Bun maps ~70 GB at idle
//                   and, under --as=6G, could allocate only 2.7 GB; under 12G, 5.7 GB), so --as=cap would be much tighter
//                   than the cap; under 512M Bun does not even start.
//   none          : no prlimit either, or turned off with heavy.cap "none". Runs are not capped.
// `heavy.cap` (VIXTAB_HEAVY_CAP) forces one of them; a forced one that is not available here means none, with the reason.
// Everything is computed from a CapHost so tests can describe a machine (a fake cgroup tree in a temp folder, probes).
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { which } from "../core/program.ts";
import { run } from "../core/run.ts";
import type { CapHit } from "./types.ts";

export const CAP_MODES = ["auto", "systemd", "cgroup", "prlimit", "none"] as const;
export type CapMode = (typeof CAP_MODES)[number];

export type CapPlan =
  | { kind: "systemd"; user: boolean }
  /**
   * parent: the cgroup folder that holds one child per run. split: our own cgroup, which still has processes in it; they move
   * into its leaf `vixtab-service` first so memory can be enabled for its children (cgroup v2 allows no processes in a cgroup
   * that hands controllers down). After that one split, later runs find the delegated cgroup as the parent.
   */
  | { kind: "cgroup"; parent: string; split: boolean }
  | { kind: "prlimit"; bin: string }
  | { kind: "none"; why: string };

export type CapHost = {
  uid: number;
  /** Where cgroup v2 is mounted (/sys/fs/cgroup). */
  cgroupRoot: string;
  /** Contents of /proc/self/cgroup, null when unreadable. */
  selfCgroup: string | null;
  /** `systemd-run --user --scope` really runs a command in a scope. */
  userScope(): boolean;
  /** `systemd-run --scope` (the system manager) works; only asked for root. */
  systemScope(): boolean;
  read(path: string): string | null;
  /** Owner uid of a file or folder, null when it does not exist. */
  owner(path: string): number | null;
  writable(path: string): boolean;
  which(name: string): string | null;
};

const SWAP_MAX_MB = 4096; // memory.swap.max of a run's cgroup, as MemorySwapMax=4G of a scope
export const PRLIMIT_FACTOR = 2; // address space allowed per MB of cap (see the top of this file)
export const SERVICE_LEAF = "vixtab-service";
export const RUN_PREFIX = "vixtab-run-";
const SWEEP_AFTER_MS = 60_000;

const words = (s: string | null) => (s ?? "").trim().split(/\s+/).filter(Boolean);

/** The cgroup v2 path of this process ("/system.slice/runner.service"), null on cgroup v1 or when unknown. */
export function ownCgroupPath(selfCgroup: string | null): string | null {
  const m = /^0::(\/.*)$/m.exec(selfCgroup ?? "");
  return m ? m[1].trim() : null;
}

/**
 * A cgroup folder we may manage: writable, its cgroup.procs too, and delegated to us. Owned by our uid (Delegate=yes hands the
 * folder to the service's user) — for root, ownership tells nothing, so only the root of a cgroup namespace counts (a container).
 */
function ours(h: CapHost, dir: string, nsRoot: boolean): boolean {
  if (!h.writable(dir) || !h.writable(join(dir, "cgroup.procs"))) return false;
  return h.uid === 0 ? nsRoot : h.owner(dir) === h.uid;
}

function cgroupPlan(h: CapHost): CapPlan | string {
  if (h.read(join(h.cgroupRoot, "cgroup.controllers")) === null) return "no cgroup v2 at " + h.cgroupRoot;
  const path = ownCgroupPath(h.selfCgroup);
  if (!path) return "not in a cgroup v2 hierarchy";
  const own = path === "/" ? h.cgroupRoot : join(h.cgroupRoot, path);
  // Our cgroup is a leaf inside a delegated one that already hands memory down (DelegateSubgroup=, or an earlier split).
  if (path !== "/") {
    const parent = dirname(own);
    const nsRoot = parent === h.cgroupRoot;
    if (words(h.read(join(parent, "cgroup.subtree_control"))).includes("memory") && ours(h, parent, nsRoot)) return { kind: "cgroup", parent, split: false };
  }
  // Our cgroup itself is delegated and memory is available to its children once its processes move to a leaf.
  if (words(h.read(join(own, "cgroup.controllers"))).includes("memory") && ours(h, own, path === "/") && h.writable(join(own, "cgroup.subtree_control")))
    return { kind: "cgroup", parent: own, split: true };
  return `cgroup ${path} is not delegated to this user with the memory controller`;
}

/** Which cap applies here, for the configured mode. */
export function planCap(h: CapHost, mode: CapMode = "auto"): CapPlan {
  if (mode === "none") return { kind: "none", why: 'heavy.cap is "none"' };
  const reasons: string[] = [];
  if (mode === "auto" || mode === "systemd") {
    if (h.userScope()) return { kind: "systemd", user: true };
    if (h.uid === 0 && h.systemScope()) return { kind: "systemd", user: false };
    reasons.push("no systemd user session");
  }
  if (mode === "auto" || mode === "cgroup") {
    const c = cgroupPlan(h);
    if (typeof c !== "string") return c;
    reasons.push(c);
  }
  if (mode === "auto" || mode === "prlimit") {
    const bin = h.which("prlimit");
    if (bin) return { kind: "prlimit", bin };
    reasons.push("no prlimit (util-linux)");
  }
  return { kind: "none", why: (mode === "auto" ? "" : `heavy.cap is "${mode}", but `) + reasons.join(", ") };
}

/** One line for `heavy` and `doctor`: the kind first ("systemd user scope", "cgroup v2", "prlimit", "none"), then the detail. */
export function describeCap(p: CapPlan): string {
  switch (p.kind) {
    case "systemd":
      return `systemd ${p.user ? "user" : "system"} scope (MemoryMax)`;
    case "cgroup":
      return `cgroup v2 (a child cgroup with memory.max per run, in ${p.parent}${p.split ? `; this service's processes move to ${SERVICE_LEAF} first` : ""})`;
    case "prlimit":
      return `prlimit (address space of each process at ${PRLIMIT_FACTOR}× the cap, weaker: children are not summed, allocations past it fail; no systemd user session or delegated cgroup v2)`;
    case "none":
      return `none: ${p.why} — runs are not capped`;
  }
}

/** Kinds that cap the run as a whole (doctor: OK); prlimit and none get a warning. */
export const capIsStrong = (p: CapPlan) => p.kind === "systemd" || p.kind === "cgroup";

/**
 * The command line that runs `cmd` capped and at low CPU priority (`low` = false: at the priority of this process, the
 * locked phase of a merge). `at`: the run's child cgroup (from `prepareCgroup`), or the name its scope gets. Each wrapper execs the
 * next, so the PID of the started process stays the PID of the run. `found`: the file of a wrapper.
 */
export function cappedArgv(p: CapPlan, cmd: string[], capMB: number, at?: string, low = true, found = (name: string) => name): string[] {
  const inner = low ? [found("nice"), "-n", "10", ...cmd] : cmd;
  switch (p.kind) {
    case "systemd":
      return [found("systemd-run"), ...(p.user ? ["--user"] : []), "--scope", "-q", ...(at ? [`--unit=${at}`] : []), "-p", `MemoryMax=${capMB}M`, "-p", "MemorySwapMax=4G", ...(low ? ["--nice=10"] : []), "--", ...cmd];
    case "cgroup":
      if (!at) throw new Error("cappedArgv: a cgroup plan needs the run's cgroup (prepareCgroup)");
      // The shell moves itself into the cgroup, then becomes the command: nothing runs outside the cap.
      return [found("sh"), "-c", 'echo $$ > "$1/cgroup.procs" || exit 125; shift; exec "$@"', "vixtab-cap", at, ...inner];
    case "prlimit":
      return [p.bin, `--as=${capMB * PRLIMIT_FACTOR * 1048576}`, "--", ...inner];
    case "none":
      return inner;
  }
}

/**
 * Create the run's child cgroup with its limits (after the one-time split, and after removing empty run cgroups that earlier
 * runs left behind). Returns its folder; `removeCgroup` deletes it when the run is over.
 */
export function prepareCgroup(p: Extract<CapPlan, { kind: "cgroup" }>, capMB: number, tag: string): string {
  if (p.split) {
    const leaf = join(p.parent, SERVICE_LEAF);
    mkdirSync(leaf, { recursive: true });
    for (const pid of words(readFileSync(join(p.parent, "cgroup.procs"), "utf8"))) {
      try {
        writeFileSync(join(leaf, "cgroup.procs"), pid);
      } catch {} // exited meanwhile
    }
    writeFileSync(join(p.parent, "cgroup.subtree_control"), "+memory");
  }
  // Empty run cgroups left behind (the kernel refuses busy ones). Not young ones: a headless run's cgroup is made by
  // `session open` and entered a moment later by its supervisor.
  try {
    for (const d of readdirSync(p.parent)) {
      const old = join(p.parent, d);
      if (d.startsWith(RUN_PREFIX) && Date.now() - (statSync(old, { throwIfNoEntry: false })?.mtimeMs ?? 0) > SWEEP_AFTER_MS) removeCgroup(old);
    }
  } catch {}
  const dir = join(p.parent, `${RUN_PREFIX}${tag}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "memory.max"), String(capMB * 1048576));
  // Optional files: swap accounting may be off; oom.group kills the run as a whole, like a scope.
  for (const [f, v] of [["memory.swap.max", String(SWAP_MAX_MB * 1048576)], ["memory.oom.group", "1"]]) {
    try {
      if (existsSync(join(dir, f))) writeFileSync(join(dir, f), v);
    } catch {}
  }
  return dir;
}

/**
 * What the kernel counted in a run's cgroup. `oom`: how often an allocation was about to fail at this group's own limit. Not `oom_kill`: that one
 * also counts what was killed because the machine had no memory left.
 */
export function cgroupHit(dir: string): CapHit | null {
  try {
    if (!Number(/^oom (\d+)$/m.exec(readFileSync(join(dir, "memory.events"), "utf8"))?.[1])) return null;
  } catch {
    return null; // gone, or no memory controller
  }
  try {
    return { peakMB: Number(readFileSync(join(dir, "memory.peak"), "utf8")) / 1048576 || null };
  } catch {
    return { peakMB: null }; // Linux before 5.19
  }
}

/** The properties of a scope that scopeHit reads. */
export const SCOPE_PROPERTIES = ["ActiveState", "Result", "MemoryMax", "MemoryPeak"];
/**
 * What systemd says of a run's scope (`systemctl show`), which it keeps when the kernel killed something in it (systemd 253 and later; an older one
 * says nothing). A peak below the limit: the machine had no memory left, which is not the cap's.
 */
export function scopeHit(show: string): CapHit | null {
  const of = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(show)?.[1] ?? "", bytes = (k: string) => (/^\d+$/.test(of(k)) && Number(of(k)) < 2 ** 63 ? Number(of(k)) : null);
  const peak = bytes("MemoryPeak"), max = bytes("MemoryMax");
  return of("Result") !== "oom-kill" || (peak !== null && max !== null && peak < max) ? null : { peakMB: peak && peak / 1048576 };
}

/** Remove a run's cgroup; the kernel refuses while a process is still in it (that is fine: a later run sweeps it). */
export function removeCgroup(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {}
}

/** The real machine. */
export function linuxHost(): CapHost {
  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
  const scope = (user: boolean) => run(["systemd-run", ...(user ? ["--user"] : []), "--scope", "-q", "true"]).code === 0;
  return {
    uid: process.getuid?.() ?? -1,
    cgroupRoot: "/sys/fs/cgroup",
    selfCgroup: read("/proc/self/cgroup"),
    userScope: () => scope(true),
    systemScope: () => scope(false),
    read,
    owner: (p) => {
      try {
        return statSync(p).uid;
      } catch {
        return null;
      }
    },
    writable: (p) => {
      try {
        accessSync(p, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    which: (n) => which(n),
  };
}
