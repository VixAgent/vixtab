// Memory caps of `vixtab heavy` on Linux: the mechanism chosen for a described machine (a systemd user session, a system
// service with a delegated cgroup v2 subtree, neither) and the command line each one uses. The cgroup tree is a fake one in a
// temp folder: plain files, so this runs everywhere, and nothing on the machine is touched.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { VixError } from "../src/core/util.ts";
import { type CapHost, type CapPlan, SERVICE_LEAF, capIsStrong, cappedArgv, cgroupHit, describeCap, ownCgroupPath, planCap, prepareCgroup, scopeHit } from "../src/platform/memcap.ts";

const IS_WIN = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "vixtab-memcap-"));
/** What would win over the config of these projects; the test files after this one in the same process have it back. */
const saved = ["VIXTAB_REPO", "VIXTAB_HOME", "VIXTAB_HEAVY_CAP", "VIXTAB_HEADLESS_MEM"].map((k) => [k, process.env[k]] as const);
for (const [k] of saved) delete process.env[k];
afterAll(() => {
  for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

const CMD = ["bun", "test", "test/"];
const GB6 = 6144;

/** A fake cgroup v2 mount: { "system.slice/runner.service/cgroup.procs": "100\n" } → files under a new folder. */
function tree(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [f, text] of Object.entries({ "cgroup.controllers": "cpuset cpu io memory pids", "cgroup.subtree_control": "cpu memory pids", ...files })) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}

/** A machine: no systemd scope, no prlimit, nothing writable, unless the overrides say so. */
function host(o: Partial<CapHost> & { owners?: Record<string, number>; readOnly?: string[] } = {}): CapHost {
  const { owners = {}, readOnly = [], ...rest } = o;
  const cgroupRoot = rest.cgroupRoot ?? join(root, "no-cgroup");
  return {
    uid: 1001,
    cgroupRoot,
    selfCgroup: null,
    userScope: () => false,
    systemScope: () => false,
    read: (p) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
    owner: (p) => (existsSync(p) ? (owners[p] ?? 0) : null),
    writable: (p) => existsSync(p) && !readOnly.some((r) => p === r || p.startsWith(r + "/") || p.startsWith(r + "\\")),
    which: () => null,
    ...rest,
  };
}

describe("a systemd user session (unchanged behaviour)", () => {
  const h = host({ userScope: () => true, which: () => "/usr/bin/prlimit" });
  test("systemd-run --user --scope with MemoryMax, MemorySwapMax and nice, as before", () => {
    const p = planCap(h);
    expect(p).toEqual({ kind: "systemd", user: true });
    expect(describeCap(p)).toBe("systemd user scope (MemoryMax)");
    expect(cappedArgv(p, CMD, GB6)).toEqual(["systemd-run", "--user", "--scope", "-q", "-p", "MemoryMax=6144M", "-p", "MemorySwapMax=4G", "--nice=10", "--", ...CMD]);
    expect(capIsStrong(p)).toBe(true);
  });
  test("root without a user manager: the system manager's scope", () => {
    const p = planCap(host({ uid: 0, systemScope: () => true }));
    expect(p).toEqual({ kind: "systemd", user: false });
    expect(describeCap(p)).toStartWith("systemd system scope");
    expect(cappedArgv(p, CMD, 512).slice(0, 3)).toEqual(["systemd-run", "--scope", "-q"]);
    // A user that is not root never asks the system manager.
    expect(planCap(host({ systemScope: () => true })).kind).not.toBe("systemd");
  });
});

describe("a system service with cgroup v2 delegation (Delegate=yes), no user session", () => {
  test("its own cgroup still holds the service's processes: they move to a leaf, memory is enabled, a child per run", () => {
    const cg = tree("delegated", {
      "system.slice/cgroup.subtree_control": "cpu memory pids",
      "system.slice/runner.service/cgroup.controllers": "cpu memory pids",
      "system.slice/runner.service/cgroup.subtree_control": "",
      "system.slice/runner.service/cgroup.procs": "100\n200\n",
    });
    const own = join(cg, "system.slice", "runner.service");
    const h = host({ cgroupRoot: cg, selfCgroup: "0::/system.slice/runner.service\n", owners: { [own]: 1001 }, readOnly: [join(cg, "system.slice", "cgroup.procs")], which: () => "/usr/bin/prlimit" });
    const p = planCap(h);
    expect(p).toEqual({ kind: "cgroup", parent: own, split: true });
    expect(describeCap(p)).toStartWith("cgroup v2 (a child cgroup with memory.max per run");
    expect(capIsStrong(p)).toBe(true);

    const dir = prepareCgroup(p as Extract<CapPlan, { kind: "cgroup" }>, GB6, "4242-test");
    expect(existsSync(join(own, SERVICE_LEAF, "cgroup.procs"))).toBe(true); // the service's processes went there
    expect(readFileSync(join(own, "cgroup.subtree_control"), "utf8")).toBe("+memory");
    expect(dir).toBe(join(own, "vixtab-run-4242-test"));
    expect(readFileSync(join(dir, "memory.max"), "utf8")).toBe(String(GB6 * 1048576));

    const argv = cappedArgv(p, CMD, GB6, dir);
    expect(argv).toEqual(["sh", "-c", 'echo $$ > "$1/cgroup.procs" || exit 125; shift; exec "$@"', "vixtab-cap", dir, "nice", "-n", "10", ...CMD]);
    expect(() => cappedArgv(p, CMD, GB6)).toThrow(/prepareCgroup/);
  });

  test("its process already sits in a leaf (DelegateSubgroup=, or after the split): the delegated parent holds the runs", () => {
    const cg = tree("subgroup", {
      "system.slice/runner.service/cgroup.subtree_control": "memory pids",
      "system.slice/runner.service/cgroup.procs": "",
      "system.slice/runner.service/supervisor/cgroup.controllers": "memory pids",
      "system.slice/runner.service/supervisor/cgroup.procs": "100\n",
    });
    const svc = join(cg, "system.slice", "runner.service");
    const p = planCap(host({ cgroupRoot: cg, selfCgroup: "0::/system.slice/runner.service/supervisor", owners: { [svc]: 1001, [join(svc, "supervisor")]: 1001 } }));
    expect(p).toEqual({ kind: "cgroup", parent: svc, split: false });
  });

  test("each run sweeps empty run cgroups left behind, but not young ones (a headless run enters its own a moment later)", () => {
    const cg = tree("sweep", { "svc/cgroup.subtree_control": "memory", "svc/cgroup.procs": "" });
    const svc = join(cg, "svc");
    const old = join(svc, "vixtab-run-1-old"), young = join(svc, "vixtab-run-2-young"), other = join(svc, "someone-else");
    for (const d of [old, young, other]) mkdirSync(d, { recursive: true });
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(old, hourAgo, hourAgo);
    utimesSync(other, hourAgo, hourAgo);
    prepareCgroup({ kind: "cgroup", parent: svc, split: false }, 512, "3-new");
    expect(existsSync(old)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(other)).toBe(true); // not ours
    expect(existsSync(join(svc, "vixtab-run-3-new", "memory.max"))).toBe(true);
  });

  test("root in a container with a writable cgroupfs (its namespace root)", () => {
    const cg = tree("container", { "cgroup.subtree_control": "", "cgroup.procs": "1\n7\n" });
    const p = planCap(host({ uid: 0, cgroupRoot: cg, selfCgroup: "0::/" }));
    expect(p).toEqual({ kind: "cgroup", parent: cg, split: true });
  });

  test("not delegated (owned by root), memory not available, cgroup v1, or read-only: never touched", () => {
    const files = {
      "system.slice/runner.service/cgroup.controllers": "cpu memory pids",
      "system.slice/runner.service/cgroup.subtree_control": "",
      "system.slice/runner.service/cgroup.procs": "100\n",
    };
    const cg = tree("root-owned", files);
    const own = join(cg, "system.slice", "runner.service");
    const self = "0::/system.slice/runner.service";
    // Owned by root while we run as uid 1001; as root outside a namespace root (systemd owns that tree).
    expect(planCap(host({ cgroupRoot: cg, selfCgroup: self })).kind).toBe("none");
    expect(planCap(host({ uid: 0, cgroupRoot: cg, selfCgroup: self })).kind).toBe("none");
    // No memory controller handed down.
    const nomem = tree("no-memory", { ...files, "system.slice/runner.service/cgroup.controllers": "cpu pids" });
    expect(planCap(host({ cgroupRoot: nomem, selfCgroup: self, owners: { [join(nomem, "system.slice", "runner.service")]: 1001 } })).kind).toBe("none");
    // Read-only cgroupfs (a default Docker container).
    expect(planCap(host({ cgroupRoot: cg, selfCgroup: self, owners: { [own]: 1001 }, readOnly: [cg] })).kind).toBe("none");
    // cgroup v1: no 0:: line.
    expect(ownCgroupPath("4:memory:/user.slice\n1:name=systemd:/user.slice\n")).toBeNull();
    expect(ownCgroupPath("12:pids:/x\n0::/system.slice/a.service\n")).toBe("/system.slice/a.service");
  });
});

describe("no systemd user session and no delegated cgroup (WSL, containers): prlimit, and it says so", () => {
  test("prlimit --as caps the address space of each process, at twice the cap (runtimes reserve more than they use)", () => {
    const p = planCap(host({ which: (n) => (n === "prlimit" ? "/usr/bin/prlimit" : null) }));
    expect(p).toEqual({ kind: "prlimit", bin: "/usr/bin/prlimit" });
    expect(cappedArgv(p, CMD, GB6)).toEqual(["/usr/bin/prlimit", `--as=${2 * GB6 * 1048576}`, "--", "nice", "-n", "10", ...CMD]);
    expect(describeCap(p)).toStartWith("prlimit (address space of each process at 2× the cap, weaker");
    expect(capIsStrong(p)).toBe(false);
  });
  test("without prlimit: none, with the reasons; the command runs at low priority only", () => {
    const p = planCap(host());
    expect(p.kind).toBe("none");
    expect(describeCap(p)).toMatch(/^none: no systemd user session, no cgroup v2 at .*, no prlimit \(util-linux\) — runs are not capped$/);
    expect(cappedArgv(p, CMD, GB6)).toEqual(["nice", "-n", "10", ...CMD]);
  });
});

describe("heavy.cap", () => {
  const all = host({ userScope: () => true, which: () => "/usr/bin/prlimit" });
  test("forces one mechanism; one that is not available here means none, with the reason", () => {
    expect(planCap(all, "prlimit").kind).toBe("prlimit");
    expect(planCap(all, "none")).toEqual({ kind: "none", why: 'heavy.cap is "none"' });
    const p = planCap(all, "cgroup");
    expect(p.kind).toBe("none");
    expect(describeCap(p)).toStartWith('none: heavy.cap is "cgroup", but no cgroup v2 at');
    expect(planCap(host({ which: () => "/usr/bin/prlimit" }), "systemd")).toEqual({ kind: "none", why: 'heavy.cap is "systemd", but no systemd user session' });
  });

  function repo(name: string, config?: object): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const r = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    if (config) writeFileSync(join(dir, "vixtab.config.json"), JSON.stringify(config));
    return dir;
  }
  test("vixtab.config.json: heavy.cap (default auto) and headless.mem (default: headless runs not capped); env overrides", () => {
    const d = loadConfig(repo("cfg-default"));
    expect(d.heavy.cap).toBe("auto");
    expect(d.headless.memMB).toBeNull();
    const c = loadConfig(repo("cfg-set", { heavy: { cap: "prlimit" }, headless: { mem: "8G" } }));
    expect(c.heavy.cap).toBe("prlimit");
    expect(c.headless.memMB).toBe(8192);
    process.env.VIXTAB_HEAVY_CAP = "none";
    process.env.VIXTAB_HEADLESS_MEM = "512M";
    try {
      const e = loadConfig(repo("cfg-env", { heavy: { cap: "prlimit" } }));
      expect(e.heavy.cap).toBe("none");
      expect(e.headless.memMB).toBe(512);
    } finally {
      delete process.env.VIXTAB_HEAVY_CAP;
      delete process.env.VIXTAB_HEADLESS_MEM;
    }
    let code = 0;
    try {
      loadConfig(repo("cfg-bad", { heavy: { cap: "ulimit" } }));
    } catch (e) {
      code = e instanceof VixError ? e.code : -1;
    }
    expect(code).toBe(2);
  });
});

// The cgroup wrapper for real: the shell writes its own PID into cgroup.procs, then execs the command, which keeps that PID.
test.skipIf(IS_WIN)("the cgroup wrapper moves the run's own process before the command starts", () => {
  const dir = join(root, "wrapper-cg");
  mkdirSync(dir, { recursive: true });
  const argv = cappedArgv({ kind: "cgroup", parent: root, split: false }, ["sh", "-c", "echo $$"], 512, dir);
  const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
  expect(readFileSync(join(dir, "cgroup.procs"), "utf8").trim()).toBe(r.stdout.toString().trim());
  // A cgroup it cannot enter: the run does not start (exit 125), nothing runs uncapped.
  const bad = cappedArgv({ kind: "cgroup", parent: root, split: false }, ["echo", "ran"], 512, join(root, "missing", "cg"));
  const b = Bun.spawnSync(bad, { stdout: "pipe", stderr: "pipe" });
  expect(b.exitCode).toBe(125);
  expect(b.stdout.toString()).not.toContain("ran");
});

describe("whether a run came up against its cap", () => {
  const events = (oom: number, kill: number) => `low 0\nhigh 0\nmax 41\noom ${oom}\noom_kill ${kill}\noom_group_kill 0\n`, MB = 1048576;
  test("a cgroup: only what failed at its own limit counts, not a kill because the machine had no memory; the most it held where the kernel says it", () => {
    const dir = tree("hit", { "a/memory.events": events(1, 1), "a/memory.peak": `${300 * MB}\n`, "b/memory.events": events(0, 1), "b/memory.peak": `${90 * MB}\n`, "c/memory.events": events(2, 2), "d/cgroup.procs": "" });
    expect(["a", "b", "c", "d", "gone"].map((x) => cgroupHit(join(dir, x)))).toEqual([{ peakMB: 300 }, null, { peakMB: null }, null, null]);
  });
  test("a systemd scope: its result is oom-kill, and it held as much as it may; an older systemd says nothing", () => {
    const show = (active: string, result: string, peak: string | null, max = String(300 * MB)) => scopeHit([`ActiveState=${active}`, `Result=${result}`, `MemoryMax=${max}`, ...(peak === null ? [] : [`MemoryPeak=${peak}`])].join("\n"));
    expect([
      show("failed", "oom-kill", String(300 * MB)), show("failed", "oom-kill", String(90 * MB)), show("failed", "oom-kill", "[not set]"), show("failed", "oom-kill", null),
      show("failed", "oom-kill", "18446744073709551615"), show("inactive", "success", "[not set]", "infinity"), scopeHit(""),
    ]).toEqual([{ peakMB: 300 }, null, { peakMB: null }, { peakMB: null }, { peakMB: null }, null, null]);
  });
  test("its scope gets a name, to be asked for by", () => {
    expect(cappedArgv({ kind: "systemd", user: true }, CMD, 300, "run-1.scope")).toEqual(["systemd-run", "--user", "--scope", "-q", "--unit=run-1.scope", "-p", "MemoryMax=300M", "-p", "MemorySwapMax=4G", "--nice=10", "--", ...CMD]);
  });
});
