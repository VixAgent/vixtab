// platform.startBackground: a process that outlives the one that starts it, with its own pid, its arguments, environment and
// folder unchanged and its output in files. On Windows: what it starts, however deep and however carelessly, shows no window.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive } from "../src/core/proc.ts";
import { IS_WIN, samePath, sleep } from "../src/core/util.ts";
import { platform } from "../src/platform/index.ts";
import { fixture } from "./background-fixture.ts";
import { LIMIT, until } from "./wait.ts";

const root = mkdtempSync(join(realpathSync.native(tmpdir()), "vixtab-background-"));
const started: number[] = []; // every process started here or by a parent of here, stopped by pid
afterAll(async () => {
  for (const p of started) {
    try {
      process.kill(p);
    } catch {}
  }
  // What they started ends a moment after them, and Windows keeps a folder that is still somebody's current folder.
  for (const end = Date.now() + 5000; ; await sleep(50)) {
    try {
      return rmSync(root, { recursive: true, force: true });
    } catch (e) {
      if (Date.now() > end) throw e;
    }
  }
});


/** A background process of the fixture and the parent that starts it, which runs in a terminal of its own with `terminal`. */
async function start(name: string, o: { args?: string[]; env?: Record<string, string>; terminal?: boolean; before?: (parent: number) => void } = {}) {
  const dir = join(root, name), cwd = join(dir, "fōlder ẇith áccents"), log = join(dir, "out.log");
  mkdirSync(cwd, { recursive: true });
  const at = (f: string) => join(dir, f), read = (f: string) => readFileSync(at(f), "utf8");
  writeFileSync(at("start.json"), JSON.stringify({ cmd: [process.execPath, fixture, "background", dir, ...(o.args ?? [])], cwd, env: o.env ?? {}, stdout: log, stderr: log }));
  // Given in full: without `env` Bun passes on the environment that this process started with, not the one it has now, which
  // the test files that ran before in this process may have changed.
  const given = { ...process.env };
  const parent = Bun.spawn([process.execPath, fixture, "parent", dir], { env: given, ...(o.terminal ? { terminal: { cols: 80, rows: 24 } } : { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true }) });
  started.push(parent.pid);
  o.before?.(parent.pid);
  writeFileSync(at("go"), "");
  await until("the background process is started", () => existsSync(at("started")));
  const pid = Number(read("started"));
  started.push(pid);
  await until("everything runs", () => existsSync(at("background.up")) && existsSync(at("child.up")));
  return {
    parent, pid, cwd, given, facts: JSON.parse(read("facts.json")) as { pid: number; args: string[]; env: Record<string, string>; cwd: string },
    /** Let it end; its output. */
    async end() {
      writeFileSync(at("release"), "");
      await until("the background process ended", () => !alive(pid));
      return read("out.log");
    },
  };
}
/** Every line the fixture writes, wherever it comes from (git's is the name of an empty blob). */
const OUTPUT = ["background", "child"].flatMap((who) => [
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", `bash of the ${who}`, ...(IS_WIN ? [`cmd of the ${who}`] : []), `the ${who} is done`, `the ${who} is done (stderr)`,
]).sort();
const lines = (text: string) => text.split(/\r?\n/).filter(Boolean).sort();

test.concurrent("it runs under the pid returned, with its arguments, environment and folder unchanged", async () => {
  const args = ["", " ", "a b", 'say "hi"', "C:\\dir\\", "C:\\my dir\\", 'a\\"b', '\\\\"', "Añy ẇōrd, 日本語 🙂", "%PATH%", "^&|<>", "*.ts", "'x'", "2\nlines", "tab\there", "--", "--help"];
  const env = { VIXTAB_T_EMPTY: "", VIXTAB_T_SPACES: "  a  b ", VIXTAB_T_QUOTES: `"'\\`, VIXTAB_T_TEXT: "Añy ẇōrd, 日本語 🙂", VIXTAB_T_EQUALS: "a=b=c", VIXTAB_T_LONG: "x".repeat(20_000), vixtab_t_lower: "1" };
  const b = await start("as-given", { args, env });
  expect(b.facts.pid).toBe(b.pid);
  expect(b.facts.args).toEqual(args);
  expect(b.facts.env).toMatchObject(env);
  // Nothing else is lost or added: it has its parent's environment as well.
  const mine = Object.keys(b.given).map((k) => k.toUpperCase()), its = Object.keys(b.facts.env).map((k) => k.toUpperCase());
  expect(its.filter((k) => !mine.includes(k)).sort()).toEqual(Object.keys(env).map((k) => k.toUpperCase()).sort());
  expect(mine.filter((k) => !its.includes(k))).toEqual([]);
  expect(samePath(b.facts.cwd, b.cwd)).toBe(true);
  expect(lines(await b.end())).toEqual(OUTPUT);
}, LIMIT);

test("a program that does not exist is an error, not a pid", () => {
  expect(() => platform.startBackground([join(root, "no-such-program")], { cwd: root, env: process.env })).toThrow();
});

/** The parent is gone, its output has ended for the one who reads it, and the background process goes on to its end. */
async function outlives(b: Awaited<ReturnType<typeof start>>) {
  await until("the parent is gone", () => !alive(b.parent.pid));
  let open = 0;
  for (const pipe of [b.parent.stdout, b.parent.stderr]) if (pipe) open++, void new Response(pipe).text().then(() => open--);
  await until("its output has ended: nobody holds its pipes", () => !open);
  await sleep(300);
  expect(alive(b.pid)).toBe(true);
  expect(lines(await b.end())).toEqual(OUTPUT);
}

test.concurrent("it outlives a parent that is killed, holds none of its pipes, and its output still arrives", async () => {
  const b = await start("parent-killed");
  b.parent.kill("SIGKILL");
  await outlives(b);
}, LIMIT);

test.concurrent("it outlives a parent whose terminal is closed", async () => {
  const b = await start("terminal-closed", { terminal: true });
  b.parent.terminal!.close();
  await outlives(b);
}, LIMIT);

describe.skipIf(!IS_WIN)("Windows", () => {
  const { dlopen, FFIType, JSCallback, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const { u32, i32, bool } = FFIType, P = FFIType.ptr;
  const win = IS_WIN
    ? {
        ...dlopen("user32.dll", {
          EnumWindows: { args: [FFIType.function, P], returns: bool },
          IsWindowVisible: { args: [P], returns: bool },
          GetWindowThreadProcessId: { args: [P, P], returns: u32 },
        }).symbols,
        ...dlopen("kernel32.dll", {
          CreateJobObjectW: { args: [P, P], returns: P },
          SetInformationJobObject: { args: [P, i32, P, u32], returns: bool },
          AssignProcessToJobObject: { args: [P, P], returns: bool },
          TerminateJobObject: { args: [P, u32], returns: bool },
          OpenProcess: { args: [u32, bool, u32], returns: P },
        }).symbols,
      }
    : (null as never);

  /** The pids that own a visible top-level window now. */
  const withWindow = () => {
    const pids = new Set<number>(), pid = new Uint32Array(1);
    const each = new JSCallback((w: any) => (win.IsWindowVisible(w) && win.GetWindowThreadProcessId(w, ptr(pid)) && pids.add(pid[0]), true), { args: [P, P], returns: bool });
    win.EnumWindows(each.ptr, null);
    each.close();
    return pids;
  };
  /** pid and everything below it, with their names. */
  const treeOf = (pid: number) => {
    const all = platform.processes(), tree = all.filter((p) => p.pid === pid);
    for (const t of tree) tree.push(...all.filter((p) => p.ppid === t.pid && p.started >= t.started));
    return tree;
  };

  test.concurrent("everything it starts shares its console, which has no window", async () => {
    const b = await start("no-window");
    let tree: ReturnType<typeof treeOf> = [];
    await until("git, bash and cmd run, started by it and by its child", () => {
      const names = (tree = treeOf(b.pid)).map((p) => p.name.toLowerCase());
      return ["git.exe", "bash.exe", "cmd.exe"].every((n) => names.filter((x) => x === n).length >= 2);
    });
    // They all wait for their stdin now: a window that one of them has stays.
    const seen = new Set<string>();
    for (const end = Date.now() + 1000; Date.now() < end; await sleep(50)) {
      const shown = withWindow();
      for (const p of tree) if (shown.has(p.pid)) seen.add(p.name);
    }
    // conhost.exe is a console's host, a child of the process the console was made for.
    const consoles = treeOf(b.pid).filter((p) => p.name === "conhost.exe").map((p) => p.ppid);
    await b.end();
    expect([...seen]).toEqual([]);
    expect(consoles).toEqual([b.pid]);
  }, LIMIT);

  /** A job object with these limits, the process in it. */
  const jobWith = (limits: number, pid: number) => {
    const job = win.CreateJobObjectW(null, null), info = new Uint32Array(36), h = win.OpenProcess(0x0101, false, pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
    info[4] = limits; // JOBOBJECT_EXTENDED_LIMIT_INFORMATION: LimitFlags @16
    expect([win.SetInformationJobObject(job, 9, ptr(info), 144), win.AssignProcessToJobObject(job, h)]).toEqual([true, true]);
    return job;
  };

  test.concurrent("it leaves its parent's job object when the job allows that, and starts in it otherwise", async () => {
    let free: any, strict: any;
    const [a, b] = await Promise.all([
      start("job-left", { before: (p) => (free = jobWith(0x800, p)) }), // JOB_OBJECT_LIMIT_BREAKAWAY_OK, as a tool call's
      start("job-kept", { before: (p) => (strict = jobWith(0, p)) }),
    ]);
    win.TerminateJobObject(free, 1);
    await outlives(a);
    expect(alive(b.pid)).toBe(true);
    win.TerminateJobObject(strict, 1);
    await until("the job's processes are stopped", () => !alive(b.pid));
  }, LIMIT);
});
