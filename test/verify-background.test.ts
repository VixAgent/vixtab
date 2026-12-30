// The verification of main as a merge starts it, in the background: it gives way to other runs, may be killed, and has a port and env values of its own.
import { describe, expect } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { heavyWaiters } from "../src/core/heavy.ts";
import { Locks } from "../src/core/locks.ts";
import { VERIFY_NUMBER } from "../src/core/ports.ts";
import { alive } from "../src/core/proc.ts";
import { loadConfig } from "../src/core/config.ts";
import { VERIFY_LOCK, readUnits, updateVerify } from "../src/core/verifystate.ts";
import { LIMIT, cli, concurrent } from "./e2e.ts";
import { WAIT } from "./temp.ts";
import { FILES, type Project, ran, verified, verifyRepo } from "./verifyrepo.ts";
import { until } from "./wait.ts";

const { env, sh, git, project } = verifyRepo("vixtab-verifybackground-");

describe("in the background", () => {
  /** A test file that waits while <log>.first is there when it is the first one to run, else while <log>.rest is. */
  const waits = (name: string) => `${ran(name)}import { existsSync, readFileSync } from "node:fs";
import { test } from "bun:test";
${WAIT}
const log = process.env.RUNS_LOG!, sign = log + (readFileSync(log, "utf8").trim().split("\\n").length > 1 ? ".rest" : ".first");
await waitWhile(() => existsSync(sign), 50);
test("${name}", () => {});
`;
  const WAITS = { "package.json": "{}\n", "notes.txt": "n\n", ...Object.fromEntries(["a", "b", "c", "d"].map((x) => [`test/${x}.test.ts`, waits(x)])) };
  const hold = (p: Project, which: "first" | "rest") => {
    writeFileSync(`${p.own.RUNS_LOG}.${which}`, "");
    return () => rmSync(`${p.own.RUNS_LOG}.${which}`);
  };
  /** vixtab verify --background as its own process, as a merge starts it. */
  const start = (p: Project) => Bun.spawn([process.execPath, cli, "verify", "--background"], { cwd: p.P, env: { ...env, ...p.own }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });

  concurrent("starts by itself after a merge, says once what it is, and verifies what was merged", async () => {
    const p = await project("auto"), auto = { ...p.own, VIXTAB_VERIFY: "1" };
    const merge = async (changes: Record<string, string>) => {
      const { id } = await p.worked(changes), r = await sh([process.execPath, cli, "ticket", "merge", id], p.P, auto);
      expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
      return r.out;
    };
    expect(await merge({ "notes.txt": "1\n" })).toContain(`"verify": false in vixtab.config.json turns it off`);
    const sha = await p.mainHead();
    const w = await p.vt(p.P, "verify", "--wait", sha);
    expect([w.code, w.err]).toEqual([0, expect.any(String)]);
    expect(await merge({ "notes.txt": "2\n" })).not.toContain(`"verify": false`);
    const newest = await p.mainHead();
    // The processes that hold its lock, to see them gone before their folder is deleted.
    const pids = new Set<number>(), L = new Locks(join(p.H, "locks"));
    await until("the second merge is verified", () => {
      for (const h of L.held("verify")) pids.add(h.owner.pid);
      return p.state().verified?.sha === newest;
    });
    await until("its processes ended", () => ![...pids].some(alive));
  });

  concurrent("waited for from inside a slot, it does not stand behind a run that came between them", async () => {
    const p = await project("inside", FILES, { heavy: { slots: 4, mem: "16M", headroomMB: 0, maxCpu: 10, maxCommit: 10 } });
    const machine = new Locks(p.own.VIXTAB_MACHINE_LOCKS), own = { ...env, ...p.own, VIXTAB_MACHINE_CPUS: "8", VIXTAB_HEAVY_POLL_MS: "200" };
    const spawn = (more: Record<string, string>, ...a: string[]) => Bun.spawn([process.execPath, cli, ...a], { cwd: p.P, env: { ...own, ...more }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    // This process holds 4 of the 8 CPUs, and its command waits for the verification of another process; a run that needs all 8 came before that one.
    const since = Date.now() - 60_000, holder = machine.tryTake("heavy-1", "cap=1 in elsewhere: cpus=4 holder", { since, expectMs: 3_600_000 })!;
    const large = spawn({}, "heavy", "--mem", "1G", "--cpus", "8", "--", process.execPath, "-e", "0");
    await until("the large run waits", () => heavyWaiters(machine).length === 1);
    const v = spawn({}, "verify");
    await until("the verification waits behind it", () => heavyWaiters(machine).length === 2);
    const inside = spawn({ VIXTAB_HEAVY_SLOT: `heavy-1 ${process.pid} ${p.own.VIXTAB_MACHINE_LOCKS}` }, "verify");
    expect(await v.exited).toBe(0);
    expect(await inside.exited).toBe(0);
    expect(large.exitCode).toBeNull();
    holder();
    expect(await large.exited).toBe(0);
  });

  concurrent("it finds a test red and ends right after that: whoever has waited for it takes its answer, and makes no round of its own", async () => {
    const p = await project("answered"), sha = await p.mainHead(), L = new Locks(join(p.H, "locks")), free = L.tryTake(VERIFY_LOCK, "vixtab verify --background")!;
    const waiting = p.vt(p.P, "verify");
    await until("it stands in line", () => L.waiters(VERIFY_LOCK).length > 0);
    await updateVerify(loadConfig(p.P), (s) => void (s.rounds++, (s.judged = sha), s.red.push({ step: "unit", unit: "test/a.test.ts", tests: ["a"], at: new Date().toISOString(), seen: sha, on: { sha, tests: ["a"] }, why: "no-base" })));
    free(); // at once: it looks for an answer every 100 ms, then for the lock
    const { code, out } = await waiting;
    expect([code, out]).toEqual([1, expect.stringMatching(/^red: test\/a\.test\.ts \("a"\) is red on /m)]);
    expect([p.state().rounds, existsSync(p.own.RUNS_LOG)]).toEqual([1, false]);
  });

  concurrent("gives way to a run that arrives, then goes on where it was", async () => {
    const p = await project("yield", WAITS), first = hold(p, "first"), rest = hold(p, "rest"), v = start(p);
    await until("the first test file runs", () => existsSync(p.own.RUNS_LOG));
    const run = p.vt(p.P, "heavy", "--", process.execPath, "-e", "console.log('ran')");
    await until("the run stands in line", () => heavyWaiters(new Locks(p.own.VIXTAB_MACHINE_LOCKS)).length === 1);
    first();
    const r = await run;
    expect([r.code, r.out]).toEqual([0, expect.stringContaining("ran")]);
    expect(v.exitCode).toBeNull(); // it has the rest of its files ahead of it
    rest();
    expect(await v.exited).toBe(0);
    expect(p.state().verified?.sha).toBe(await p.mainHead());
    expect(new Set(p.runs())).toEqual(new Set(["a", "b", "c", "d"]));
  });

  concurrent("killed in the middle: the next one starts from a clean checkout and runs what is left", async () => {
    const p = await project("killed", WAITS), rest = hold(p, "rest"), v = start(p), sha = await p.mainHead();
    await until("a test file passed", () => Object.values(readUnits({ home: p.H })).includes(sha));
    v.kill();
    await v.exited;
    rest();
    const done = Object.keys(readUnits({ home: p.H })).length, wt = join(p.H, "wt-verify");
    expect(done).toBe(1);
    writeFileSync(join(wt, "test", "d.test.ts"), "throw new Error('left behind');\n");
    writeFileSync(join(wt, "test", "e.test.ts"), "throw new Error('left behind');\n");
    p.runs();
    await verified(p);
    expect(p.state()).toMatchObject({ verified: { sha }, red: [] });
    expect(p.runs().filter((x, i, all) => all.indexOf(x) === i).length).toBeLessThanOrEqual(4 - done + 1); // the killed one's child may still have been running
    expect((await git(p.P, "worktree", "list")).split("\n").filter((l) => l.includes("wt-verify"))).toHaveLength(1);
  });
});

concurrent("its own port and env values, not those of the ticket's session it was started from: for the setup, the suite and the runs alone", async () => {
  const p = await project("own-env", {
    "package.json": "{}\n", "notes.txt": "n\n",
    "test/a.test.ts": `import { appendFileSync } from "node:fs";
import { expect, test } from "bun:test";
const e = process.env;
appendFileSync(e.RUNS_LOG!, ["test", e.VIXTAB_PORT, e.WEB_PORT, e.DEMO_DB, e.WHERE!.split("/").at(-1), e.VIXTAB_TICKET ?? "-"].join(" ") + "\\n");
test("red", () => expect(1).toBe(2));
`,
  }, {
    env: { WEB_PORT: "{port}", DEMO_DB: "db_{ticket}_{n}", WHERE: "{worktree}" },
    setup: `echo "setup $VIXTAB_PORT $WEB_PORT $DEMO_DB \${WHERE##*/} \${VIXTAB_TICKET:--}" >> "$RUNS_LOG"`,
  });
  const { W } = await p.worked({ "notes.txt": "1\n" });
  const mine = Object.fromEntries([...readFileSync(join(W, ".vixtab.env"), "utf8").matchAll(/^export (\w+)="(.*)"$/gm)].map((m) => [m[1], m[2]]));
  expect(mine).toMatchObject({ VIXTAB_TICKET: "T-001", WEB_PORT: mine.VIXTAB_PORT, DEMO_DB: "db_T-001_1" });
  const check = () => {
    const lines = p.runs(), port = Number(lines[0].split(" ")[1]);
    expect(port).toBeGreaterThanOrEqual(4000 + VERIFY_NUMBER);
    for (const l of lines) expect(l.replace(/^\w+ /, "")).toBe(`${port} ${port} db_verify_${VERIFY_NUMBER} wt-verify -`);
    return lines.map((l) => l.split(" ")[0]);
  };
  // By hand, from the ticket's session: the setup, the suite, then the red file alone.
  expect((await sh([process.execPath, cli, "verify"], p.P, { ...p.own, ...mine })).code).toBe(1);
  expect(check()).toEqual(["setup", "test", "test"]);
  // As a merge of that session starts it: the setup again, for the files of another commit.
  await p.pushed({ "notes.txt": "2\n" }, "Next");
  expect((await sh([process.execPath, cli, "verify", "--background"], p.P, { ...p.own, ...mine })).code).toBe(0);
  expect(new Set(check())).toEqual(new Set(["setup", "test"]));
}, LIMIT);
