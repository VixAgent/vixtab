// Housekeeping never stops a run and never throws away what is still useful: tidy and afterWork (src/core/util.ts), and what
// the test cache keeps (TestStore.prune, src/core/testcache.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type GreenRecord, TestStore } from "../src/core/testcache.ts";
import { IS_WIN, afterWork, doAfterWork, tidy } from "../src/core/util.ts";
import { WAIT } from "./temp.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-housekeeping-"));
const CLI = join(import.meta.dir, "..", "src", "cli.ts"), DAY = 86_400_000, HOUR = 3_600_000;
const ENV = ["VIXTAB_PHASE", "VIXTAB_TEST_CACHE_MAX", "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_TICKET"], saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV) (saved[k] = process.env[k]), delete process.env[k];
});
afterAll(() => {
  for (const k of ENV) if (saved[k] !== undefined) process.env[k] = saved[k];
  rmSync(root, { recursive: true, force: true });
});

const sha256Of = (x: string) => new Bun.CryptoHasher("sha256").update(x).digest("hex");
const rec = (step = "s"): GreenRecord => ({ at: new Date().toISOString(), ms: 1, worktree: "w", head: "h", step, kind: "test" });
let n = 0;
/** A store with a record per entry of `ages` (name: days since its last use), and what it measured so far (`reuse`). */
type Measured = { sinceDays: number; days: Record<number, number> };
function store(ages: Record<string, number>, reuse?: Measured) {
  const s = new TestStore(join(root, `store-${++n}`)), key = (name: string) => sha256Of(name);
  mkdirSync(s.dir, { recursive: true });
  for (const [name, days] of Object.entries(ages)) {
    s.put(key(name), rec());
    age(join(s.dir, `${key(name)}.json`), days * DAY);
  }
  if (reuse) {
    const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
    const days = Object.fromEntries(Object.entries(reuse.days).map(([ago, d]) => [day(Number(ago)), d * DAY]));
    writeFileSync(join(s.dir, "reuse.json"), JSON.stringify({ v: 1, since: new Date(Date.now() - reuse.sinceDays * DAY).toISOString(), days }));
  }
  return { s, key, left: () => Object.keys(ages).filter((x) => existsSync(join(s.dir, `${key(x)}.json`))) };
}
const age = (file: string, ms: number) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
const measured = (s: TestStore) => Math.max(0, ...Object.values(JSON.parse(readFileSync(join(s.dir, "reuse.json"), "utf8")).days as Record<string, number>));

/** Run `script` (it may import from src) in `count` processes that start their work at the same moment. */
async function together(script: string, count: number, ...args: string[]) {
  const dir = join(root, `together-${++n}`), file = join(dir, "work.ts"), src = pathToFileURL(join(import.meta.dir, "..", "src", "core")).href;
  mkdirSync(dir);
  writeFileSync(file, `import { existsSync, writeFileSync } from "node:fs";
import { TestStore } from "${src}/testcache.ts";
import { tidy } from "${src}/util.ts";
const [me, dir, ...args] = process.argv.slice(2);
writeFileSync(dir + "/ready-" + me, "");
${WAIT}
await waitWhile(() => !existsSync(dir + "/go"), 1);
${script}`);
  const ps = Array.from({ length: count }, (_, i) => Bun.spawn([process.execPath, file, String(i), dir, ...args], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" }));
  while (readdirSync(dir).filter((f) => f.startsWith("ready-")).length < count) {
    if (ps.some((p) => p.exitCode !== null)) break; // it failed to start: its error is in what it returns
    await Bun.sleep(5);
  }
  writeFileSync(join(dir, "go"), "");
  return Promise.all(ps.map(async (p) => {
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out.trim(), err: err.trim() };
  }));
}

/** Windows: hold `file` open without share-delete in another process; returns what lets it go. */
async function hold(file: string): Promise<() => Promise<void>> {
  const script = "$f = [System.IO.File]::Open($env:HOLD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Seconds 300";
  const p = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, HOLD_FILE: file }, stdout: "pipe", stderr: "pipe" });
  const reader = p.stdout.getReader();
  for (let seen = ""; !seen.includes("held"); ) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the holder exited: ${await new Response(p.stderr).text()}`);
    seen += new TextDecoder().decode(value);
  }
  return async () => {
    p.kill();
    await p.exited;
  };
}

describe("tidy and afterWork", () => {
  test("tidy: true when it is gone, also when it was not there; a folder only with recursive", () => {
    const dir = join(root, "tidy"), f = join(dir, "a.log");
    mkdirSync(dir);
    writeFileSync(f, "x");
    expect([tidy(f), existsSync(f), tidy(f)]).toEqual([true, false, true]);
    writeFileSync(f, "x");
    expect([tidy(dir), existsSync(f)]).toEqual([false, true]); // no error, and nothing deleted
    expect([tidy(dir, { recursive: true }), existsSync(dir)]).toEqual([true, false]);
  });

  test("4 processes delete the same 1500 files at once: none stops", async () => {
    const dir = join(root, "same-files");
    mkdirSync(dir);
    for (let i = 0; i < 1500; i++) writeFileSync(join(dir, `${i}.json`), "{}");
    const r = await together("for (let i = 0; i < 1500; i++) tidy(args[0] + '/' + i + '.json');\nconsole.log('done');", 4, dir);
    expect(r).toEqual(Array(4).fill({ code: 0, out: "done", err: "" }));
    expect(readdirSync(dir)).toEqual([]);
  }, LIMIT);

  test("afterWork: once per key, in order, and an error stops neither the others nor the command", async () => {
    const did: string[] = [];
    afterWork("a", () => did.push("a1"));
    afterWork("bad", () => {
      throw new Error("no");
    });
    afterWork("b", async () => void did.push("b"));
    afterWork("a", () => did.push("a2"));
    expect(did).toEqual([]);
    await doAfterWork();
    expect(did).toEqual(["a2", "b"]);
    await doAfterWork();
    expect(did).toEqual(["a2", "b"]);
  });
});

describe("what the test cache keeps", () => {
  test("a record used within the measured gap survives whatever the count; the limit is twice that gap", async () => {
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`r${i}`, 5.9]));
    const { s, left } = store({ ...many, old: 6.1, older: 29 }, { sinceDays: 10, days: { 1: 0.5, 6: 3 } });
    expect(await s.prune({ force: true })).toBe(2);
    expect(left()).toEqual(Object.keys(many));
  });

  test("the last green record of a unit stays 30 days, however rarely its step runs", async () => {
    const { s, key, left } = store({ rare: 29, replaced: 29, gone: 31, observed: 20 }, { sinceDays: 40, days: { 2: 1 } });
    const last = { at: new Date().toISOString(), run: "x", platform: "p" };
    s.putLast("nightly", "", { key: key("rare"), ...last });
    s.putLast("monthly", "", { key: key("gone"), ...last });
    s.putLast("unit", "a.test.ts", { key: key("static"), okey: key("observed"), ...last });
    expect(await s.prune({ force: true })).toBe(2);
    expect(left()).toEqual(["rare", "observed"]);
  });

  test("30 days until a whole week was measured, and for as long as the limit itself", async () => {
    const measures: (Measured | undefined)[] = [undefined, { sinceDays: 6, days: { 1: 0.1 } }, { sinceDays: 8, days: { 1: 5 } }, { sinceDays: 100, days: { 40: 2 } }];
    for (const reuse of measures) {
      const { s, left } = store({ a: 0, b: 11, c: 29, d: 31 }, reuse);
      expect(await s.prune({ force: true })).toBe(1);
      expect(left()).toEqual(["a", "b", "c"]);
    }
  });

  test("a use measures how long the record waited; a pause of the whole project counts too", async () => {
    const { s, key } = store({ a: 0.25, b: 0.5 });
    for (const x of ["b", "a", "b"]) expect(s.get(key(x))).not.toBeNull();
    await doAfterWork();
    expect(measured(s) / HOUR).toBeCloseTo(12, 1);
    expect(existsSync(join(s.dir, ".pruned"))).toBe(false); // nothing was recorded: no pass
    writeFileSync(join(s.dir, ".pruned"), "");
    age(join(s.dir, ".pruned"), 4 * DAY);
    await s.prune();
    expect(measured(s) / DAY).toBeCloseTo(4, 1);
  });

  test("VIXTAB_TEST_CACHE_MAX still limits the count, the longest unused first; without it there is no limit", async () => {
    const { s, left } = store({ a: 0, b: 1, c: 2, d: 3 });
    process.env.VIXTAB_TEST_CACHE_MAX = "2";
    try {
      expect(await s.prune({ force: true })).toBe(2);
    } finally {
      delete process.env.VIXTAB_TEST_CACHE_MAX;
    }
    expect(left()).toEqual(["a", "b"]);
  });
});

describe("prune beside other runs", () => {
  test("the first pass leaves its marker, so the next hour has none; leftover temporary files go after a day", async () => {
    const { s, left } = store({ a: 0, b: 40 });
    const tmp = (name: string, days: number) => (writeFileSync(join(s.dir, name), ""), age(join(s.dir, name), days * DAY));
    tmp("x.1.tmp", 2), tmp("y.2.tmp", 0);
    expect(await s.prune()).toBe(1);
    expect(Date.now() - statSync(join(s.dir, ".pruned")).mtimeMs).toBeLessThan(60_000);
    expect(readdirSync(s.dir).filter((f) => f.endsWith(".tmp"))).toEqual(["y.2.tmp"]);
    age(join(s.dir, readdirSync(s.dir).find((f) => /^[0-9a-f]{64}/.test(f))!), 40 * DAY);
    expect([await s.prune(), left()]).toEqual([0, ["a"]]);
    age(join(s.dir, ".pruned"), 2 * HOUR);
    expect([await s.prune(), left()]).toEqual([1, []]);
    expect(existsSync(join(s.dir, "prune.lock"))).toBe(false);
  });

  test("no store, no folder: prune makes none", async () => {
    const s = new TestStore(join(root, "never-used"));
    expect([await s.prune({ force: true }), existsSync(s.dir)]).toEqual([0, false]);
  });

  test("2 processes prune while a third records: no error, one does the work, nothing useful goes", async () => {
    const old = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`old${i}`, 31])), used = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`used${i}`, 1]));
    const { s, left } = store({ ...old, ...used });
    const r = await together(`const s = new TestStore(args[0]), key = (x) => new Bun.CryptoHasher("sha256").update(x).digest("hex");
if (me !== "2") console.log(await s.prune());
else for (let i = 0; i < 500; i++) s.put(key("new" + i), { at: new Date().toISOString(), ms: 1, worktree: "w", head: "h", step: "s", kind: "test" });`, 3, s.dir);
    expect(r.map((x) => [x.code, x.err])).toEqual(Array(3).fill([0, ""]));
    expect(r.slice(0, 2).map((x) => Number(x.out)).sort((a, b) => a - b)).toEqual([0, 1500]);
    expect(left()).toEqual(Object.keys(used));
    expect(s.list().length).toBe(1000);
  }, LIMIT);

  test.if(IS_WIN)("a record that cannot be deleted stays for the next pass and stops nothing", async () => {
    const { s, key, left } = store({ held: 40, free: 40 });
    const release = await hold(join(s.dir, `${key("held")}.json`));
    try {
      expect([await s.prune({ force: true }), left()]).toEqual([1, ["held"]]);
    } finally {
      await release();
    }
    expect([await s.prune({ force: true }), left()]).toEqual([1, []]);
  }, LIMIT);

  test("the CLI prunes when a run that recorded is over; a command inside a merge leaves it to the merge", async () => {
    const dir = join(root, "project"), home = join(root, "project.vixtab"), cache = join(home, "test-cache");
    mkdirSync(dir), mkdirSync(home);
    writeFileSync(join(home, "vixtab.config.json"), "{}");
    writeFileSync(join(dir, "a.txt"), "1");
    for (const a of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]]) expect(Bun.spawnSync(["git", ...a], { cwd: dir }).exitCode).toBe(0);
    const run = (name: string, env = {}) => Bun.spawnSync([process.execPath, CLI, "cache", "run", "--name", name, "--", "echo", "hi"], { cwd: dir, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
    expect(run("one", { VIXTAB_PHASE: "locked" }).exitCode).toBe(0);
    expect(existsSync(join(cache, ".pruned"))).toBe(false);
    expect(run("two").exitCode).toBe(0);
    expect(existsSync(join(cache, ".pruned"))).toBe(true);
    expect(existsSync(join(cache, "reuse.json"))).toBe(true);
  }, LIMIT);
});
