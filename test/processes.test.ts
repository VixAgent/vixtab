// The process list and the swap in use, read in process on Windows and compared with what PowerShell (CIM) says at the same
// moment; a list that is not whole is refused, never read as "nothing runs here". And git's folders read from .git, compared
// with what git says.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { foldersOf, insideAny, killRefusal } from "../src/commands/procs.ts";
import { processesInside } from "../src/core/proc.ts";
import { gitDirs, gitOk } from "../src/core/run.ts";
import { native, norm, pathKey } from "../src/core/util.ts";
import { type Proc, platform } from "../src/platform/index.ts";
import { cimProcesses, cimSwapMB, ntProcesses, ntSwapMB, wholeList } from "../src/platform/windows.ts";
import { LIMIT } from "./wait.ts";

const onWindows = test.skipIf(process.platform !== "win32");
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "vixtab-processes-")));
const kids: { kill(): void; exited: Promise<number> }[] = [];
afterAll(async () => {
  for (const k of kids) k.kill();
  await Promise.all(kids.map((k) => k.exited));
  rmSync(root, { recursive: true, force: true });
});
/** A process that sleeps in `cwd` with `args` on its command line, once it runs. */
async function sleeper(cwd: string, ...args: string[]) {
  const p = Bun.spawn([process.execPath, "-e", "console.log('up'); setTimeout(() => {}, 300000)", ...args], { cwd, stdout: "pipe" });
  kids.push(p);
  await p.stdout.getReader().read();
  return p;
}
const me: Proc = { pid: process.pid, ppid: 0, name: "bun", cmdline: "", cwd: null, started: 1 };

describe("the process list", () => {
  onWindows("in process and from PowerShell: the same pids, parents, names, start times, command lines and folders", async () => {
    const p = await sleeper(root, "a b", 'say "hi"', "x\\");
    // CIM's list is taken between 2 of ours: what is in both of those, the same process, ran when CIM looked.
    const before = ntProcesses(), cim = new Map(cimProcesses().map((x) => [x.pid, x])), after = new Map(ntProcesses().map((x) => [x.pid, x]));
    const steady = before.filter((x) => after.get(x.pid)?.started === x.started);
    expect(steady.length).toBeGreaterThan(20);
    // PowerShell writes its output in the console's code page: only command lines in ASCII can be compared.
    const ascii = (x?: Proc) => (/^[\x20-\x7e]*$/.test(x?.cmdline ?? "") ? x?.cmdline : "(not ASCII)");
    const shown = (x: Proc | undefined, ours: Proc) => x && { pid: x.pid, ppid: x.ppid, name: x.name, cmdline: ascii(ours) === "(not ASCII)" ? "(not ASCII)" : ascii(x), cwd: x.cwd };
    // A process may change its folder, or start to exit (its memory is gone, it is still listed), between the looks.
    const moving = (x: Proc) => after.get(x.pid)!.cwd !== x.cwd || after.get(x.pid)!.cmdline !== x.cmdline;
    const differ = steady.filter((x) => !moving(x) && !Bun.deepEquals(shown(cim.get(x.pid), x), shown(x, x)));
    expect(differ.map((x) => [shown(x, x), shown(cim.get(x.pid), x)])).toEqual([]);
    expect(steady.filter((x) => Math.abs(cim.get(x.pid)!.started - x.started) > 1)).toEqual([]);
    const mine = before.find((x) => x.pid === p.pid)!;
    expect([mine.ppid, pathKey(mine.cwd!)]).toEqual([process.pid, pathKey(root)]);
    expect(mine.cmdline).toEndWith('"a b" "say \\"hi\\"" x\\');
    expect(Math.abs(mine.started - platform.startedAt(p.pid))).toBeLessThanOrEqual(1);
  }, LIMIT);

  onWindows("no PowerShell is started for the list or for the swap in use", () => {
    const real = Bun.spawnSync, started: unknown[] = [];
    (Bun as any).spawnSync = (...a: any[]) => (started.push(a[0]), (real as any)(...a));
    try {
      expect(platform.processes().some((p) => p.pid === process.pid)).toBe(true);
      expect(platform.swapUsedMB()).toBeGreaterThanOrEqual(0);
    } finally {
      (Bun as any).spawnSync = real;
    }
    expect(started).toEqual([]);
  }, LIMIT);

  onWindows("a long command line is read whole", async () => {
    const long = "y".repeat(30_000), p = await sleeper(root, long);
    expect(platform.processes().find((x) => x.pid === p.pid)?.cmdline.endsWith(` ${long}`)).toBe(true);
  }, LIMIT);

  test("the first way that gives a whole list is used; one that fails, or lacks this process, is not", () => {
    const other = { ...me, pid: process.pid + 1 }, fails = () => {
      throw new Error("no such call");
    };
    expect(wholeList([() => [me], fails])).toEqual([me]);
    expect(wholeList([fails, () => [other, me]])).toEqual([other, me]);
    expect(wholeList([() => [other], () => [me]])).toEqual([me]);
    expect(() => wholeList([fails, () => []])).toThrow("cannot be listed (no such call; 0 processes, without this one)");
  });

  test("a process inside a folder is found by its folder or its command line; a list without this process is refused", async () => {
    const dir = join(root, "inside"), away = join(root, "away");
    for (const d of [dir, away]) mkdirSync(d);
    const [a, b, c] = [await sleeper(dir), await sleeper(away, join(dir, "server.js")), await sleeper(away)];
    const list = platform.processes();
    // This process's own children are never listed: look with another process as this one's parent.
    const seen = list.map((p) => ([a.pid, b.pid, c.pid].includes(p.pid) ? { ...p, ppid: 0 } : p));
    expect(processesInside(norm(dir), seen).map((p) => p.pid).sort()).toEqual([a.pid, b.pid].sort());
    expect(() => processesInside(norm(dir), list.filter((p) => p.pid !== process.pid))).toThrow("is not known");
    expect(() => processesInside(norm(dir), [])).toThrow("the process list is not whole");
  }, LIMIT);
});

describe("which processes belong to a folder", () => {
  // Made-up processes beside this one: nothing real is looked at or stopped.
  const D = process.platform === "win32" ? "D:/x" : "/x";
  const found = (dir: string, cmdlines: string[], cwd: string | null = null) => {
    const list = cmdlines.map((cmdline, i): Proc => ({ pid: 1_000_000 + i, ppid: 0, name: "tool", cmdline, cwd, started: 1 }));
    const hits = new Set(processesInside(dir, [me, ...list]).map((p) => p.pid));
    return list.filter((p) => hits.has(p.pid)).map((p) => p.cmdline);
  };

  test("a path inside it on the command line, however it is given", () => {
    const yes = [
      `${D}/app/server.js`, `node ${D}/app/server.js`, `node "${D}/app/a b.js"`, `sh -c 'cd ${D}/app/web && run'`, `tool --out=${D}/app/out`, `tool ${D}/app`, `tool ${D}/app/`,
      `tool --cwd "${D}/app" serve`, `tool --cwd '${D}/app' serve`, `sh -c "cd \`${D}/app\`; run"`, `tool {"cwd":"${D}/app"}`,
      `cc -I${D}/app/include`, `cc -isystem${D}/app/include`, `tool file://${process.platform === "win32" ? "/" : ""}${D}/app/i.html`, `tool a:${D}/app/bin`, `curl @${D}/app/body`,
      ...(process.platform === "win32" ? ["node D:\\x\\app\\server.js", "node d:\\X\\APP\\server.js", "node \\\\?\\D:\\x\\app\\server.js", 'tool --cwd "D:\\x\\app" serve', "cl /FoD:\\x\\app\\obj\\"] : []),
    ];
    expect(found(`${D}/app`, yes)).toEqual(yes);
  });

  test("not a sibling with the same start or end, nor the same words further down another path", () => {
    const no = [
      `node ${D}/app-2/server.js`, `node ${D}/my-app/server.js`, `node ${D}/other-app`, `node ${D}/application`, `node "${D}/app 2/server.js"`, `node ${D}/app 2/server.js`, `node "${D}/app's/server.js"`, `tool "${D}/app-2" serve`, `node E${D}/app/server.js`,
      `node /mnt${process.platform === "win32" ? "/" : ""}${D}/app/server.js`, "node ./server.js", "node .\\server.js", "node app/server.js", "node ./app", "",
    ];
    expect(found(`${D}/app`, no)).toEqual([]);
    expect(found(`${D}/app`, ["a"], `${D}/app-2`)).toEqual([]);
    expect(found(`${D}/app`, ["a"], `${D}/app/web`)).toEqual(["a"]);
  });

  test("a path that is not absolute is refused", () => {
    for (const dir of [".", "..", "./", "", "app", "./app", ...(process.platform === "win32" ? ["/x/app", "D:", "D:app"] : ["D:/x"])]) expect(() => processesInside(dir, [me])).toThrow("is not an absolute path");
  });

  test("procs list and kill take a relative folder, a trailing slash or a link as the folder it is", async () => {
    const dir = join(root, "rel", "app"), link = join(root, "rel", "link");
    mkdirSync(dir, { recursive: true });
    symlinkSync(dir, link, "junction");
    const was = process.cwd(), real = norm(dir);
    try {
      process.chdir(dir);
      for (const d of [".", "./", "../app", "../app/", dir, `${dir}/`]) expect(foldersOf(d).map(pathKey)).toEqual([pathKey(real)]);
      expect(foldersOf("..").map(pathKey)).toEqual([pathKey(dirname(dir))]);
      expect(foldersOf("../link").map(pathKey)).toEqual([pathKey(link), pathKey(real)]);
    } finally {
      process.chdir(was);
    }
    const p = (pid: number, cmdline: string, cwd: string | null = null): Proc => ({ pid, ppid: 0, name: "tool", cmdline, cwd, started: 1 });
    const list = [me, p(1_000_001, "node ./server.js", join(root, "rel")), p(1_000_002, "a", dir), p(1_000_003, `node ${link}/x.js`), p(1_000_004, "a .\\b ./c")];
    expect(insideAny([norm(link), real], list).map((x) => x.pid).sort()).toEqual([1_000_002, 1_000_003]);
    // The command itself, listing only: run in the folder, it finds what runs there and not the "./" of its neighbour.
    const [inside, beside] = [await sleeper(dir), await sleeper(join(root, "rel"), "./server.js")];
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "procs", "list", "."], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const out = r.stdout.toString(), shown = [...out.matchAll(/^ {4}(\d+) /gm)].map((m) => Number(m[1]));
    expect([r.exitCode, out.split("\n")[0].toLowerCase()]).toEqual([0, expect.stringContaining(native(dir).toLowerCase())]);
    expect(shown).toContain(inside.pid);
    expect(shown).not.toContain(beside.pid);
  }, LIMIT);

  test("procs kill refuses a root, the home folder and what contains it; a folder in it is allowed", () => {
    const home = norm(homedir()), top = norm(parse(home).root);
    expect(killRefusal(top)).toContain("is a root");
    if (process.platform === "win32") expect(killRefusal("Z:/")).toContain("is a root");
    expect(killRefusal(home)).toContain("is your home folder");
    expect(killRefusal(`${home}/`)).toContain("is your home folder");
    expect(killRefusal(dirname(home))).toMatch(/is (a folder that contains your home folder|a root)/);
    expect(killRefusal(`${home}/project`)).toBeNull();
    expect(killRefusal(`${home}-2`)).toBeNull();
    expect(killRefusal(norm(join(root, "rel")), norm(join(root, "rel", "app")))).toContain("contains your home folder");
  });
});

onWindows("the swap in use, in process and from PowerShell", () => {
  const a = ntSwapMB(), cim = cimSwapMB(), b = ntSwapMB();
  expect(cim).toBeGreaterThanOrEqual(Math.min(a, b) - 64); // it moves while the machine works
  expect(cim).toBeLessThanOrEqual(Math.max(a, b) + 64);
}, LIMIT);

test("git's folders of a checkout, a linked worktree, a folder below the top and a bare repository, as git says them", () => {
  const P = join(root, "repo"), W = join(root, "linked tree"), bare = join(root, "bare.git");
  gitOk(root, "init", "-q", "-b", "main", P);
  writeFileSync(join(P, "a.txt"), "a\n");
  mkdirSync(join(P, "sub"));
  gitOk(P, "add", "a.txt");
  gitOk(P, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "a");
  gitOk(P, "worktree", "add", "-q", "--detach", W);
  gitOk(root, "init", "-q", "--bare", bare);
  for (const at of [P, W, join(P, "sub"), bare]) {
    const [dir, common] = gitOk(at, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").trim().split(/\r?\n/);
    const d = gitDirs(at);
    expect([pathKey(d.dir), pathKey(d.common)]).toEqual([pathKey(dir), pathKey(common)]);
  }
  expect(pathKey(gitDirs(W).dir)).not.toBe(pathKey(gitDirs(W).common));
  const none = join(root, "none");
  mkdirSync(none);
  expect(() => gitDirs(none)).toThrow("not a git repository");
});
