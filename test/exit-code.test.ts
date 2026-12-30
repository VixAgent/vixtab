// How a run ended (endOf in src/core/run.ts): only a full 0 is green. bun keeps 8 of the 32 bits of an exit code on Windows, which
// made 0 of 0x100 and of a shell that a signal ended, and of a crash a small number that says nothing.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { prepareGateWorktree } from "../src/core/gatewt.ts";
import { startInGroup } from "../src/core/ingroup.ts";
import { runTestCommand } from "../src/core/mainline.ts";
import { endOf, runBounded, runInherit, shellCommand, shellExit } from "../src/core/run.ts";
import { TestStore, cacheRun, runCachedTests } from "../src/core/testcache.ts";
import { platform } from "../src/platform/index.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const WIN = process.platform === "win32", root = mkdtempSync(join(tmpdir(), "vixtab-exit-code-"));
const ENV: Record<string, string | undefined> = { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined };
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
beforeAll(() => setEnv(ENV));
afterAll(() => {
  setEnv(saved);
  rmSync(root, { recursive: true, force: true });
});

/** A program of Windows that ends with `code`, and what counts of it. */
const program = (code: number) => ["cmd.exe", "/d", "/c", `exit ${code | 0}`];
const CODES: [number, number][] = [[0xc0000005, 139], [0xc0000409, 139], [0xc000013a, 130], [0x100, 1], [0x103, 3], [3, 3], [0, 0]];
/** Lines of which bash itself does not see the end: a signal ends it, or what took its place. */
const LINES: [string, number][] = [["kill $$", 143], ["kill -9 $$", 137], ["exec bash -c 'kill -SEGV $$'", 139], ["exit 3", 3], ["true", 0]];

test("an exit code of 32 bits as one of 8: never 0 for another one", () => {
  expect(CODES.map(([code]) => shellExit(code))).toEqual(CODES.map(([, as]) => as));
  expect([0xf00, 0xb00, 0x8b00, 0x100].map((c) => shellExit(c, true))).toEqual([143, 139, 139, 129]);
  expect([0xffffffff, 0xe0434352, 0x80004005, 0x80000000, 0x10000].flatMap((c) => [shellExit(c), shellExit(c, true)]).every((c) => c > 0 && c < 256)).toBe(true);
});

describe("a run", () => {
  const bounded = async (argv: string[], more = {}) => (await runBounded(argv, root, process.env, false, 0, {}, undefined, more)).code;

  test.skipIf(!WIN)("a program that vixtab starts itself is judged by its whole exit code", async () => {
    const want = CODES.map(([, as]) => as);
    expect(await Promise.all(CODES.map(([c]) => runInherit(program(c), undefined, process.env)))).toEqual(want);
    expect(await Promise.all(CODES.map(([c]) => bounded(program(c))))).toEqual(want);
    // ... as the words of a merge's test command
    const dir = repo("words", {});
    expect(await Promise.all(CODES.map(async ([c]) => (await runTestCommand(dir, program(c), { phase: "pre", base: "HEAD", timeoutSec: 60 })).code))).toEqual(want);
  }, LIMIT);

  test("a line whose shell a signal ends is red", async () => {
    expect(await Promise.all(LINES.map(([l]) => bounded(shellCommand(l))))).toEqual(LINES.map(([, as]) => as));
    expect(await Promise.all(LINES.map(([l]) => runInherit(shellCommand(l), undefined, process.env)))).toEqual(LINES.map(([, as]) => as));
  }, LIMIT);

  test.skipIf(!WIN)("the crash is named after the run's own output, in Windows' words", async () => {
    const said: string[] = [], text = async (code: number) => (await endOf(Bun.spawn(program(code)), program(code))).said;
    expect(await text(0xc0000005)).toBe("vixtab: cmd.exe ended with 0xC0000005 (Invalid access to memory location): exit 139");
    expect(await text(0xc0000374)).toMatch(/^vixtab: cmd\.exe ended with 0xC0000374 \(.*heap.*\): exit 139$/);
    expect(await text(0x100)).toBe("vixtab: cmd.exe ended with 0x00000100: exit 1");
    expect([await text(3), await text(0)]).toEqual([null, null]);
    const write = process.stderr.write;
    process.stderr.write = ((x: string) => (said.push(String(x)), true)) as typeof write;
    try {
      await bounded(["cmd.exe", "/d", "/c", "echo last 1>&2& exit -1073741819"], { prefix: "[unit] " });
    } finally {
      process.stderr.write = write;
    }
    expect(said.join("").replace(/\r/g, "").replace(/ +$/gm, "")).toMatch(/^\[unit\] last\n\[unit\] vixtab: cmd\.exe ended with 0xC0000005 .*\n$/);
  }, LIMIT);

  test.skipIf(!WIN)("when Windows cannot be asked, what bun has counts, and the first 0 of that kind is said", async () => {
    const gone = (code: number) => endOf({ pid: 0x7ffffff0, exited: Promise.resolve(code), signalCode: null } as Bun.Subprocess, ["C:\\x\\tool.exe"]);
    expect(await gone(5)).toEqual({ code: 5, said: null });
    expect(await gone(0)).toEqual({ code: 0, said: "vixtab: Windows did not say how tool.exe ended: exit 0 as bun has it, which keeps 8 of the 32 bits" });
    expect(await gone(0)).toEqual({ code: 0, said: null });
  });

  test.skipIf(!WIN)("started from a processor group it is handed on as it is", async () => {
    const group = platform.cpuGroupOf(process.pid) ?? 0;
    const via = async ([c]: [number, number]) => (await runBounded(program(c), root, process.env, false, 0, { via: (s) => startInGroup(s, group) })).code;
    expect(await Promise.all(CODES.map(via))).toEqual(CODES.map(([, as]) => as));
  }, LIMIT);

  test.skipIf(!WIN)("vixtab heavy ends with it", async () => {
    const cli = join(import.meta.dir, "..", "src", "cli.ts"), dir = repo("heavy", {});
    const run = async ([c]: [number, number]) => {
      const p = Bun.spawn([process.execPath, cli, "heavy", "--now", "--", ...program(c)], { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      return [await p.exited, /0x[0-9A-F]{8}/.exec(await new Response(p.stderr).text())?.[0]];
    };
    expect(await Promise.all(CODES.slice(0, 5).map(run))).toEqual([[139, "0xC0000005"], [139, "0xC0000409"], [130, "0xC000013A"], [1, "0x00000100"], [3, "0x00000103"]]);
  }, LIMIT);
});

const repo = (name: string, config: object) => {
  const dir = join(root, name), git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  mkdirSync(dir, { recursive: true }), mkdirSync(join(root, `${name}.vixtab`), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "a\n");
  writeFileSync(join(root, `${name}.vixtab`, "vixtab.config.json"), JSON.stringify(config));
  git("init", "-q", "-b", "main"), git("add", "-A"), git("commit", "-q", "-m", "init");
  return dir;
};

describe("nothing is recorded green", () => {
  const recorded = (dir: string) => new TestStore(join(loadConfig(dir).home, "test-cache")).list().length;

  test("a step whose shell a signal ended, a whole test command too", async () => {
    for (const [name, config] of Object.entries({ step: { tests: { steps: [{ name: "unit", run: "kill -SEGV $$" }] } }, whole: { test: "kill -SEGV $$" } })) {
      const dir = repo(name, config), r = await runCachedTests(loadConfig(dir), dir, { onLine: () => {}, heavy: false });
      expect({ name, code: r.code, recorded: recorded(dir) }).toEqual({ name, code: 139, recorded: 0 });
    }
  }, LIMIT);

  test("a setup whose shell a signal ended is red", async () => {
    const dir = repo("setup", { setup: "kill -SEGV $$" }), sha = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString().trim();
    expect((await prepareGateWorktree(loadConfig(dir), sha, { timeoutSec: 60, by: "T-001" })).setup?.code).toBe(139);
  }, LIMIT);

  test.skipIf(!WIN)("vixtab cache run of a program that ended with 0x100", async () => {
    const dir = repo("cache", {}), run = (code: number) => cacheRun(loadConfig(dir), { name: "gen", inputs: ["a.txt"], cmd: program(code), label: JSON.stringify(program(code)), cwd: dir });
    expect([await run(0x100), recorded(dir)]).toEqual([1, 0]);
    expect([await run(0), recorded(dir)]).toEqual([0, 1]);
  }, LIMIT);
});
