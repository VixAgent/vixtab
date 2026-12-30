// The log of the merge worker (src/core/bglog.ts) belongs to the worker that holds the lock: a second start, at the same time or
// while one lives, moves nothing.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimLog, lastOutput, startLog } from "../src/core/bglog.ts";
import type { Config } from "../src/core/config.ts";
import { startWorker } from "../src/core/handover.ts";
import { Locks } from "../src/core/locks.ts";
import { alive } from "../src/core/proc.ts";
import { handRepo } from "./handrepo.ts";
import { LIMIT } from "./wait.ts";

const { project } = handRepo("vixtab-worker-log-");

const before = { ...process.env };
afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
  Object.assign(process.env, before);
});

test("2 starts at once, and more while the worker lives: its lines stay in merge.log, the log before it whole in merge.1.log", async () => {
  const p = await project("p"), logs = join(p.H, "logs"), c = { repo: p.P, home: p.H, locks: join(p.H, "locks") } as Config;
  const text = (f: string) => (existsSync(join(logs, f)) ? readFileSync(join(logs, f), "utf8") : "");
  const held = new Locks(c.locks).tryTake("merge-worker", "the test")!; // the hand-over starts no worker
  const t = await p.worked({ "src/a.ts": "export const v = 2;\n" });
  p.hold("a");
  await p.ok("ticket", "hand-over", t.id);
  held();
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "merge.log"), "the log before\n");
  // The workers started here get this process's environment: the project's, as its commands set it.
  Object.assign(process.env, { RUNS_LOG: join(p.dir, "runs.log"), VIXTAB_MACHINE_LOCKS: join(p.dir, "machine-locks"), VIXTAB_HEAVY_POLL_MS: "100", VIXTAB_PROGRESS_SEC: "0" });
  const both = [startWorker(c), startWorker(c)];
  await p.running("a");
  await p.until("1 of the 2 workers has given way", () => both.filter(alive).length === 1);
  for (let i = 0; i < 3; i++) {
    const said = text("merge.log"), late = startWorker(c);
    await p.until("the late worker has given way", () => !alive(late));
    expect(said).not.toBe("");
    expect(text("merge.log").startsWith(said)).toBe(true);
    expect(text("merge.1.log")).toBe("the log before\n");
  }
  p.go("a");
  await p.idle();
  await p.until("the worker has ended", () => !both.some(alive));
  expect(text("merge.log")).toContain(t.id);
  expect(text("merge.1.log")).toBe("the log before\n");
  expect(readdirSync(logs).filter((f) => f.startsWith("merge.start-"))).toEqual([]);
}, LIMIT);

/** A log folder with a worker's log and the file of 1 crashed start, each written at the given second. */
function folder(logAt: number, crashAt: number) {
  const dir = mkdtempSync(join(tmpdir(), "vixtab-bglog-")), log = join(dir, "merge.log"), crash = join(dir, "merge.start-1000-1.log");
  for (const [f, at] of [[log, logAt], [crash, crashAt]] as const) {
    writeFileSync(f, "x\n");
    utimesSync(f, at, at);
  }
  return { dir, log, crash };
}

test("where to look is what was written last: an old crash does not hide the log", () => {
  const old = folder(2000, 1000), fresh = folder(1000, 2000);
  expect(lastOutput(old.log)).toBe(old.log);
  expect(lastOutput(fresh.log)).toBe(fresh.crash);
  for (const f of [old, fresh]) rmSync(f.dir, { recursive: true, force: true });
});

test("the one that gets the lock removes what starts before it left, of its own log only", () => {
  const f = folder(1000, 1000), other = join(f.dir, "verify.start-1000-1.log"), own = startLog(f.log, {}).file, later = join(f.dir, "merge.start-9999999999999-1.log");
  for (const x of [other, own, later]) writeFileSync(x, "y\n");
  process.env.VIXTAB_START_LOG = own;
  claimLog(f.log);
  expect(readdirSync(f.dir).sort()).toEqual(["merge.1.log", "merge.log", "merge.start-9999999999999-1.log", "verify.start-1000-1.log"]);
  expect(readFileSync(f.log, "utf8")).toBe("y\n");
  rmSync(f.dir, { recursive: true, force: true });
});
