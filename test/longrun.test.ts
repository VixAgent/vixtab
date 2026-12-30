// A merge worker, and a verification of main in the background, is of one config and one build of VixTab (src/core/longrun.ts): when one of them is
// another before the next piece of work, a new process takes over, with the lock never free. Through the CLI, but for the lock itself.
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, loadConfig } from "../src/core/config.ts";
import { YieldingSlot, heavyWaiters } from "../src/core/heavy.ts";
import { Locks } from "../src/core/locks.ts";
import { LongRun } from "../src/core/longrun.ts";
import { alive } from "../src/core/proc.ts";
import { projectProgress } from "../src/core/progress.ts";
import { native } from "../src/core/util.ts";
import { readVerify } from "../src/core/verifystate.ts";
import { AREAS, FILES, type Project, STEPS, area, handRepo, verified } from "./handrepo.ts";
import { LIMIT } from "./wait.ts";

const { root, project: made } = handRepo("vixtab-longrun-");
/** Each test file waits also while it is held with the value that a ticket gives its area: a new test command has all of them run again. */
const HELD = { ...FILES, ...Object.fromEntries(AREAS.map((x) => [`test/${x}.test.ts`, `${area(x)}await waitWhile(() => existsSync(process.env.RUNS_LOG! + ".hold-${x}-" + v), 50);\n`])) };
const project = (name: string) => made(name, {}, HELD);

/** A new ticket in its area, whose tests are held. */
const ticket = async (p: Project, name: string) => {
  p.hold(`${name}-2`);
  return (await p.worked({ [`src/${name}.ts`]: "export const v = 2;\n" })).id;
};
const go = (p: Project, name: string) => p.go(`${name}-2`);
/** The tests of ticket `id` run now; the worker that runs them. */
const batch = async (p: Project, id: string) => {
  const runs = () => projectProgress({ home: p.H } as Config).find((r) => r.kind === "merge" && r.phase === "tests-pre" && r.id === id)?.pid ?? 0;
  await p.until(`the tests of ${id} run`, () => runs() > 0 && runs() === p.worker());
  return p.worker();
};

/** The project's config, changed as a whole; `rule`: a test command that says in <dir>/rules.log which one it is, once for each run. */
const config = (p: Project) => {
  const file = join(p.H, "vixtab.config.json"), log = join(p.dir, "rules.log");
  const write = (text: string) => (writeFileSync(`${file}.new`, text), renameSync(`${file}.new`, file));
  const set = (more: Record<string, unknown>) => write(JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...more }));
  return {
    write, set, text: () => readFileSync(file, "utf8"),
    rule: (name: string) => set({ tests: { steps: [{ ...STEPS.steps[0], run: `echo ${name} >> "${log.replaceAll("\\", "/")}" && ${STEPS.steps[0].run}` }] } }),
    rules: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => l.trim()) : []),
  };
};
/** Every worker's own words, the last one's log and the one before it. */
const logs = (p: Project, name = "merge") => [`${name}.1.log`, `${name}.log`].map((f) => join(p.H, "logs", f)).map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""));
const times = (text: string, what: string) => text.split(what).length - 1;
/** Holds the machine's only slot while <dir>/runs.log.full is there. */
const FULL = "while (require('fs').existsSync(process.env.RUNS_LOG + '.full')) await Bun.sleep(50)";
const count = (xs: string[]) => Object.fromEntries([...new Set(xs)].sort().map((x) => [x, xs.filter((y) => y === x).length]));

describe("the lock goes from one process to the next", () => {
  const dir = mkdtempSync(join(tmpdir(), "vixtab-give-")), locks = JSON.stringify(join(import.meta.dir, "..", "src", "core", "locks.ts"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const start = (code: string) => Bun.spawn([process.execPath, "-e", code], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });

  test("free at no moment: nobody else gets it, and the new one lets it go", async () => {
    const L = new Locks(dir), held = L.tryTake("work", "old")!;
    const child = start(`const { Locks } = await import(${locks}); const held = await new Locks(${JSON.stringify(dir)}).takeFrom("work", ${process.pid}, "new"); await Bun.stdin.text(); held(); process.exit(held ? 0 : 1)`);
    const given = held.give(child.pid);
    expect(L.owner("work")?.pid).toBe(child.pid);
    expect(L.tryTake("work")).toBeNull();
    expect(await given).toBe(true);
    expect(L.owner("work")).toMatchObject({ pid: child.pid, note: "new" });
    held(); // not its lock any more
    expect(L.tryTake("work")).toBeNull();
    child.stdin.end();
    expect(await child.exited).toBe(0);
    L.tryTake("work")!();
  }, LIMIT);

  test("a new one that ends first: the lock is there to be taken again; one that waits for a process that ends without giving gets it too", async () => {
    const L = new Locks(dir), dead = start("");
    expect(await L.tryTake("work", "old")!.give(dead.pid)).toBe(false);
    const again = L.tryTake("work", "old")!;
    again();
    expect((await L.takeFrom("work", dead.pid))!()).toBeUndefined();
    // The one that gives it ends in the middle of that: it is the new one's all the same.
    const slow = start("await Bun.stdin.text()"), giver = start(`const { Locks } = await import(${locks}); void new Locks(${JSON.stringify(dir)}).tryTake("work", "old").give(${slow.pid}); process.exit(0)`);
    await giver.exited;
    expect(L.owner("work")?.pid).toBe(slow.pid);
    slow.stdin.end();
    await slow.exited;
    const other = L.tryTake("work", "another")!;
    other.tell({ pid: process.ppid, started: 0 }); // a process that lives, and is neither
    expect(await L.takeFrom("work", dead.pid)).toBeNull();
    other();
  }, LIMIT);
});

describe("when a new process goes on, and when not", () => {
  const dir = mkdtempSync(join(tmpdir(), "vixtab-due-")), repo = join(dir, "project"), file = join(repo, "vixtab.config.json"), was = { ...process.env };
  mkdirSync(repo);
  afterAll(() => (Object.assign(process.env, was), ["VIXTAB_REPO", "VIXTAB_HOME"].forEach((k) => was[k] ?? delete process.env[k]), rmSync(dir, { recursive: true, force: true })));
  /** A process of the config with `test`, whose new ones end at once; what it says. */
  const made = async (test: string) => {
    Object.assign(process.env, { VIXTAB_REPO: repo, VIXTAB_HOME: join(dir, "home") });
    writeFileSync(file, JSON.stringify({ test }));
    const c = loadConfig(repo), said: string[] = [], started: string[] = [];
    const run = new LongRun(c, { lock: "work", note: "the test", log: join(dir, "work.log"), start: (env) => (started.push(env.VIXTAB_GOES_ON_FOR), Bun.spawnSync([process.execPath, "-e", ""]).pid) });
    expect(await run.take()).toBe(true);
    /** What it says while `act` goes on. */
    const says = async <T>(act: () => T | Promise<T>) => {
      const log = spyOn(console, "log").mockImplementation((x) => void said.push(String(x)));
      try {
        return await act();
      } finally {
        log.mockRestore();
      }
    };
    return { run, L: new Locks(c.locks), said, started, says };
  };

  test("a config that is not valid, or gone, is no reason, and is said once; it is looked at again before each piece of work", async () => {
    const { run, said, says } = await made("one");
    await says(() => {
      expect(run.due(true)).toBeNull();
      expect(said).toEqual([]);
      for (const spoil of [() => writeFileSync(file, "{ "), () => rmSync(file)]) {
        spoil();
        said.length = 0;
        for (const next of [true, false, false, true]) expect(run.due(next)).toBeNull();
        expect(said).toEqual([expect.stringContaining(`Goes on with the config and the build that it was started with: `)]);
      }
      expect(said[0]).toEndWith("vixtab.config.json is gone");
      writeFileSync(file, JSON.stringify({ test: "two" }));
      expect(run.due()).toEndWith("vixtab.config.json has changed");
    });
    run.release();
  });

  test("a new process that ends too early: the work and the lock stay here, also when the lock is not free at once, and it is tried again before the next piece only", async () => {
    const { run, L, said, started, says } = await made("one");
    writeFileSync(file, JSON.stringify({ test: "two" }));
    const removal = new Database(join(L.dir, "removal.sqlite"));
    await says(async () => {
      for (const n of [1, 2]) {
        const why = run.due(true)!;
        expect(why).toEndWith("vixtab.config.json has changed");
        removal.exec("BEGIN EXCLUSIVE"); // another process removes an abandoned lock at the moment, of any name
        setTimeout(() => removal.exec("COMMIT"), 400);
        expect(await run.passOn(why)).toBe(false);
        expect([started.length, run.over, L.owner("work")?.pid]).toEqual([n, false, process.pid]);
        expect(run.due()).toBeNull();
        writeFileSync(file, JSON.stringify({ test: `${n} more` })); // and again: this piece of work is done here
        expect(run.due()).toBeNull();
      }
    });
    removal.close();
    expect(said).toEqual([1, 2].map(() => expect.stringContaining("has changed, but the new process ended before it could go on")));
    run.release();
    // It says which config it is for: a process that reads another one, or none, does not touch the lock.
    process.env.VIXTAB_GOES_ON_FOR = started[0];
    rmSync(file);
    const late = new LongRun(loadConfig(repo), { lock: "work", note: "late", log: join(dir, "work.log"), start: () => 0 });
    expect(late.take()).rejects.toThrow("The config is gone since this process was started");
    expect(L.owner("work")).toBeNull();
  });

  test("a new process does the piece of work that it was started for, whatever the config is by then; while it waits, and before the next piece, it looks", async () => {
    const { run, started, says } = await made("one");
    writeFileSync(file, JSON.stringify({ test: "two" }));
    await says(async () => expect(await run.passOn(run.due(true)!)).toBe(false));
    run.release();
    process.env.VIXTAB_GOES_ON_FOR = JSON.stringify({ ...JSON.parse(started[0]), pid: Bun.spawnSync([process.execPath, "-e", ""]).pid });
    const next = new LongRun(loadConfig(repo), { lock: "work", note: "next", log: join(dir, "work.log"), start: () => 0 });
    await says(async () => {
      expect(await next.take()).toBe(true);
      writeFileSync(file, JSON.stringify({ test: "three" }));
      expect(next.due(true)).toBeNull();
      expect(next.due()).toEndWith("vixtab.config.json has changed");
      expect(next.due(true)).toEndWith("vixtab.config.json has changed");
    });
    next.release();
  });

  test("a verification that goes on for another one has waited for as long as that one had", () => {
    const slot = (gone?: number) => Object.assign(new YieldingSlot({ heavy: {} } as Config, { capMB: 1, note: "", waited: () => false }, gone), { rest: 1000 });
    expect([slot().givesWay(), slot(999).givesWay(), slot(1000).givesWay()]).toEqual([true, true, false]);
  });
});

test("the config changes while a batch runs, is not valid for a moment, and changes twice at once: each batch has the one that is there when it starts", async () => {
  const p = await project("config"), cfg = config(p), pids: number[] = [];
  await verified(p);
  const give = async (name: string) => {
    const id = await ticket(p, name);
    await p.ok("ticket", "hand-over", id);
    return async () => pids.push(await batch(p, id));
  };
  await (await give("a"))();
  const b = await give("b");
  cfg.rule("second");
  go(p, "a");
  await b();
  await p.until("its tests have started", () => cfg.rules().length === 1);
  expect(cfg.rules()).toEqual(["second"]); // the batch of a had the first one, to its end
  expect(pids[1]).not.toBe(pids[0]);
  expect(logs(p)[0]).toContain(`vixtab.config.json has changed: a new process goes on (pid ${pids[1]})`);
  expect(logs(p)[1]).toContain(`Goes on for pid ${pids[0]}: `);

  const c = await give("c"), good = cfg.text();
  cfg.write(good.slice(0, 40)); // somebody is writing it
  go(p, "b");
  await c();
  expect(pids[2]).toBe(pids[1]);
  expect(times(logs(p)[1], "Goes on with the config and the build that it was started with")).toBe(1);
  await p.until("its tests have started", () => cfg.rules().length === 2);
  expect(cfg.rules()).toEqual(["second", "second"]);

  cfg.write(good);
  const d = await give("d");
  cfg.rule("third");
  go(p, "c");
  await p.until("the worker after it is on its way", () => p.worker() !== pids[2]);
  cfg.rule("fourth");
  await d();
  const e = await give("e");
  go(p, "d");
  await e();
  go(p, "e");
  await p.idle();
  expect(cfg.rules()).toHaveLength(4);
  expect(cfg.rules().at(-1)).toBe("fourth");
  expect(count(p.events("merged").map((x) => x.id))).toEqual({ "T-001": 1, "T-002": 1, "T-003": 1, "T-004": 1, "T-005": 1 });
  expect(p.events("failed")).toEqual([]);
  await p.until("all workers have ended", () => !pids.some(alive));
}, LIMIT);

test("the config is away for a while: nothing is merged without its tests, by the worker that is there or by one that starts then", async () => {
  const p = await project("away"), file = join(p.H, "vixtab.config.json"), away = () => renameSync(file, `${file}.away`), back = () => renameSync(`${file}.away`, file);
  await verified(p);
  const red = async (name: string) => (await p.worked({ [`src/${name}.ts`]: "export const v = -1;\n" })).id;
  const a = await ticket(p, "a"), b = await red("b"), c = await red("c");
  await p.ok("ticket", "hand-over", a);
  await batch(p, a);
  await p.ok("ticket", "hand-over", b);
  away();
  go(p, "a");
  await p.idle();
  expect(p.returned(b)).toMatchObject({ reason: "tests-failed", files: ["test/b.test.ts"] });
  expect(p.log()).toContain("vixtab.config.json is gone");
  back();
  await p.until("the worker has ended", () => !p.worker());

  const held = new Locks(join(p.H, "locks")).tryTake("merge-worker", "the test")!; // the hand-over starts no worker
  await p.ok("ticket", "hand-over", c);
  const d = await red("d"), was = await p.status();
  held();
  away();
  const waiting = p.watched("wait", "--as", "S", "--every", "5", c);
  for (const args of [["merge", d], ["hand-over", d], ["finish", d], ["finish", d, "--push-branch"], ["merge", c]]) {
    const r = await p.vt(p.P, "ticket", ...args);
    expect([args[0], r.code, r.err]).toEqual([args[0], 2, expect.stringContaining(`vixtab.config.json is missing: it is neither in ${native(p.P)} nor in ${native(p.H)}, and this project has a board`)]);
  }
  expect(p.handed(d)).toBeNull();
  // Nor by a worker that finds none: whoever looks starts none, and one that is there by then ends.
  await p.ok("ticket", "list");
  expect((await p.ok("status")).out).toContain("merge worker: none runs, nothing is merged until the config can be used again: vixtab.config.json is missing");
  expect(await p.vt(p.P, "ticket", "merge", "--background")).toMatchObject({ code: 2 });
  await p.until("wait has said it", () => waiting.err().includes("nothing is merged until the config can be used again: "));
  expect([p.worker(), p.handed(c)?.id, await p.status(), await p.refs()]).toEqual([0, c, was, ["main"]]);
  back();
  await p.ok("ticket", "list"); // starts one
  await p.idle();
  expect(p.returned(c)).toMatchObject({ reason: "tests-failed" });
  expect(await waiting.end).toMatchObject({ code: 0, out: expect.stringContaining(`returned ${c}`) });
  expect(await p.subjects()).toEqual([`${a}: src/a.ts`]);
}, LIMIT);

test("a config that is not valid: a merge that waits for a worker, wait and status say so, and it goes on once it is valid", async () => {
  const p = await project("invalid"), cfg = config(p), good = cfg.text();
  await verified(p);
  const a = await ticket(p, "a"), merge = p.watched("ticket", "merge", a);
  const first = await batch(p, a), wait = p.watched("wait", "--as", "S", "--every", "5", a);
  await p.until("wait has looked once", () => existsSync(join(p.H, "locks", "wait-S.json")));
  cfg.write(good.slice(0, 40));
  await p.until("wait has said it", () => wait.err().includes("invalid JSON"));
  process.kill(first); // the worker that this test has had started
  await p.until("the merge has said it", () => merge.err().includes(`${a}: nothing is merged until the config can be used again: `));
  const { out } = await p.ok("status");
  expect(out).toMatch(/config +cannot be used, nothing is merged: .*vixtab\.config\.json: invalid JSON/);
  expect(p.worker()).toBe(0);
  go(p, "a");
  cfg.write(good);
  expect((await merge.end).code).toBe(0);
  expect(await p.subjects()).toEqual([`${a}: src/a.ts`]);
  await p.ok("ticket", "done", a);
  expect(await wait.end).toMatchObject({ code: 0, out: expect.stringContaining(`done ${a}`) });
}, LIMIT);

test("a config that changes all the time keeps nobody from testing", async () => {
  const p = await project("always"), cfg = config(p), machine = new Locks(join(p.dir, "machine-locks"));
  writeFileSync(join(p.dir, "runs.log.full"), "");
  const full = p.watched("heavy", "--", process.execPath, "-e", FULL);
  await p.until("the slot is taken", () => machine.held("heavy-1").length > 0);
  let n = 0;
  const changes = setInterval(() => {
    try {
      cfg.set({ hotFiles: [`notes-${++n}.txt`] });
    } catch {} // Windows: somebody reads it at the moment
  }, 100);
  try {
    const t = await p.worked({ "src/a.ts": "export const v = 2;\n" });
    await p.ok("ticket", "hand-over", t.id);
    await p.until("a worker waits for the slot", () => heavyWaiters(machine).length > 0);
    rmSync(join(p.dir, "runs.log.full"));
    await full.end;
    const at = n;
    await p.idle();
    expect(await p.subjects()).toEqual([`${t.id}: src/a.ts`]);
    expect(n).toBeGreaterThan(at);
  } finally {
    clearInterval(changes);
  }
}, LIMIT);

test("the config changes while a batch waits for its slot: a new worker waits for it at the same place, and nothing ran before", async () => {
  const p = await project("slot"), cfg = config(p), machine = new Locks(join(p.dir, "machine-locks"));
  writeFileSync(join(p.dir, "runs.log.full"), "");
  const full = p.watched("heavy", "--", process.execPath, "-e", FULL);
  await p.until("the slot is taken", () => machine.held("heavy-1").length > 0);
  const t = await p.worked({ "src/a.ts": "export const v = 2;\n" });
  await p.ok("ticket", "hand-over", t.id);
  const line = () => heavyWaiters(machine);
  await p.until("the batch waits for the slot", () => line().length === 1);
  const [was] = line();
  cfg.rule("second");
  await p.until("a new worker waits for it", () => line().some((w) => w.pid !== was.pid));
  expect(line().filter((w) => w.pid !== was.pid).map((w) => w.since)).toEqual([was.since]);
  rmSync(join(p.dir, "runs.log.full"));
  expect((await full.end).code).toBe(0);
  await p.idle();
  expect(cfg.rules()).toEqual(["second"]);
  expect(await p.subjects()).toEqual(["T-001: src/a.ts"]);
}, LIMIT);

test("another build of VixTab: one that does not start leaves the work with the worker that is there, the next one gets it", async () => {
  const p = await project("build"), src = join(root, "vixtab", "src"), main = join(src, "cli.ts");
  await verified(p);
  for (const d of ["src", "templates", "playground", "skills"]) cpSync(join(import.meta.dir, "..", d), join(src, "..", d), { recursive: true });
  const good = readFileSync(main, "utf8");
  /** As an upgrade does it: the file of before is renamed, the new one put in its place. */
  const install = (text: string) => (renameSync(main, `${main}.old`), writeFileSync(main, text));
  const a = await ticket(p, "a"), b = await ticket(p, "b"), c = await ticket(p, "c");
  expect(await p.other([process.execPath, main], "ticket", "hand-over", a)).toMatchObject({ code: 0 });
  const first = await batch(p, a);
  await p.ok("ticket", "hand-over", b);
  install("process.exit(3);\n");
  go(p, "a");
  expect(await batch(p, b)).toBe(first);
  expect(times(logs(p)[1], "the new process ended before it could go on")).toBe(1);
  await p.ok("ticket", "hand-over", c);
  install(good.replace("\n", '\nconsole.log("the third build");\n')); // below its first line, a hashbang
  go(p, "b");
  expect(await batch(p, c)).not.toBe(first);
  expect(logs(p)[1]).toContain("the third build");
  go(p, "c");
  await p.idle();
  expect(count(p.events("merged").map((x) => x.id))).toEqual({ "T-001": 1, "T-002": 1, "T-003": 1 });
}, LIMIT);

test("the verification of main in the background: a new one goes on where it was, or ends when it is turned off", async () => {
  const p = await project("verify"), cfg = config(p), machine = new Locks(join(p.dir, "machine-locks")), L = new Locks(join(p.H, "locks")), hold = join(p.dir, "runs.log.full");
  const owner = () => L.held("verify")[0]?.owner.pid ?? 0, state = () => readVerify({ home: p.H });
  /** The process that waits for the slot, giving way to everybody: it stands in no line. */
  const waits = () => wait()?.pid ?? 0, wait = () => projectProgress({ home: p.H } as Config).find((r) => r.kind === "verify" && r.phase === "wait-room");
  /** A verification waits for a slot that is taken; what follows, then the slot is free. */
  const waiting = async (then: (pid: number) => Promise<unknown>) => {
    writeFileSync(hold, "");
    const full = p.watched("heavy", "--", process.execPath, "-e", FULL);
    await p.until("the slot is taken", () => machine.held("heavy-1").length > 0);
    const v = p.watched("verify", "--background");
    await p.until("the verification waits", () => waits() > 0);
    await then(waits());
    rmSync(hold);
    await Promise.all([full.end, v.end]);
    await p.until("the verification has ended", () => !owner());
  };
  await waiting(async (pid) => {
    cfg.rule("second");
    await p.until("a new one waits", () => waits() !== pid && waits() === owner());
  });
  expect(cfg.rules()).toContain("second");
  expect(new Set(p.runs().map((r) => r.unit))).toEqual(new Set(["a", "b", "c", "d", "e"]));
  expect(state().verified?.sha).toBe(await p.mainHead());
  expect(logs(p, "verify")[1]).toContain("Goes on for pid ");

  const { id } = await p.worked({ "notes.txt": "more\n" });
  await p.ok("ticket", "merge", id);
  p.runs();
  await waiting(async (pid) => {
    // It has waited for as long as the last verification took, and gives way no more: nor does the one after it, from its start.
    await p.until("it gives way no more", () => !!wait() && !wait()!.detail.startsWith("gives way"));
    const said: string[] = [];
    cfg.rule("third");
    await p.until("a new one waits", () => {
      const w = wait();
      if (w && w.pid !== pid) said.push(w.detail);
      return said.length > 0 && w?.pid === owner();
    });
    expect(said.filter((x) => x.startsWith("gives way"))).toEqual([]);
    const now = owner();
    cfg.set({ verify: false });
    await p.until("it has ended", () => !owner() && !alive(now));
  });
  expect(p.runs()).toEqual([]);
  expect(state().verified?.sha).not.toBe(await p.mainHead());
}, LIMIT);
