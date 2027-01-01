// Waits that end because of what happens (wait.ts), and the error of a test's own time limit.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "../src/platform/index.ts";
import { STAY } from "./temp.ts";
import { LIMIT, stillWaits, until, waits } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-wait-"));
const folder = (name: string) => (mkdirSync(join(root, name)), join(root, name));
const run = (code: string, cwd: string) => Bun.spawn([process.execPath, "-e", code], { cwd, env: { ...process.env }, stdio: ["ignore", "ignore", "ignore"] });
const why = (p: Promise<void>) => p.then(() => "it came", (e) => (e as Error).message);

test.concurrent("it comes, however late: as long as somebody is there who gets on", async () => {
  const dir = folder("comes"), from = Date.now(), p = run("await Bun.sleep(16_000)", dir);
  let n = 0;
  expect(await why(until("the end", () => p.exitCode !== null, { dir, moved: () => String(n++) }, 1000))).toBe("it came");
  expect(Date.now() - from).toBeGreaterThan(15_000);
}, LIMIT);

test.concurrent("nobody is there who could do it: it says so long before a time limit would, with what `say` knows; one of another folder is not asked", async () => {
  const dir = folder("gone"), other = run(STAY, folder("gone-too")), from = Date.now();
  expect(await why(until("the file", () => false, { dir, say: () => "its log" }))).toMatch(/^nobody is left who could do it: the file \(for \d+ s\)\nits log$/);
  expect(Date.now() - from).toBeLessThan(60_000);
  other.kill();
}, LIMIT);

test.concurrent("several wait at once: each looks for itself, again and again, before it says that nobody is left", async () => {
  const dir = folder("several"), looks = [0, 0, 0];
  const said = await Promise.all(looks.map((_, i) => why(until("the file", () => false, { dir, pids: () => (looks[i]++, []) }))));
  expect(said).toEqual(Array(3).fill(expect.stringMatching(/^nobody is left who could do it: the file /)));
  expect(looks.map((n) => n > 2)).toEqual([true, true, true]);
}, LIMIT);

test.concurrent("the last thing they did counts", async () => {
  let looks = false; // only while the wait looks for them: what is there then, only the question after its last look can find
  const pids = () => ((looks = true), queueMicrotask(() => (looks = false)), []);
  expect(await why(until("the file", () => looks, { pids }))).toBe("it came");
}, LIMIT);

test.concurrent("somebody is there and nothing moves", async () => {
  const dir = folder("still"), p = run(STAY, dir);
  await Bun.sleep(500);
  expect(await why(until("the file", () => false, { dir, moved: () => "" }, 6000))).toMatch(/^nothing has moved for \d+ s: the file /);
  expect(await why(until("the file", () => false, { pids: () => [p.pid] }, 6000))).toMatch(/^nothing has moved for \d+ s: the file /);
  expect(await why(until("the file", () => false, undefined, 100))).toMatch(/^not within 0\.1 s: the file /);
  p.kill();
}, LIMIT);

test("a look at the processes that takes long is 1 look all the same: that nobody was there says nothing yet", async () => {
  const real = platform.processes, dir = folder("slow");
  let looks = 0;
  platform.processes = () => (looks++ || Bun.sleepSync(8000), []); // a busy machine: with the wait before it, longer than nobody may be there
  try {
    expect(await why(until("the file", () => looks > 1, { dir }))).toBe("it came");
  } finally {
    platform.processes = real;
  }
}, LIMIT);

test("the error of a time limit names the waits of that test", async () => {
  const mine = new Set<() => string>();
  let come = false;
  const done = waits.run(mine, () => until("the worker", () => come, { say: () => "tests-pre 5s" }));
  expect(stillWaits(mine)).toBe("\nit still waits: the worker (for 0 s)\ntests-pre 5s");
  come = true;
  await done;
  expect(stillWaits(mine)).toBe("");
});
