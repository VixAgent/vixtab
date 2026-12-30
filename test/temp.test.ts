// What a run of the tests leaves (temp.ts, setup.ts): nothing, also when it was killed, once the next one has started; and never something of a run that goes on.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { alive } from "../src/core/proc.ts";
import { STAY, runningIn } from "./temp.ts";
import { LIMIT, until } from "./wait.ts";

const dir = mkdtempSync(join(tmpdir(), "vixtab-temp-")), base = join(dir, "base");
mkdirSync(base);
writeFileSync(join(dir, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(join(import.meta.dir, "setup.ts"))}]\n`);
/** Test files: one starts 2 programs that outlive it, one that waits for it (waitWhile) and one that just runs, and goes on until it is stopped; one is red; one is green. */
writeFileSync(join(dir, "stays.test.ts"), `import { spawn } from "node:child_process";
import { test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("stays", async () => {
  const at = mkdtempSync(join(tmpdir(), "stays-")), run = (code, cwd) => spawn(process.execPath, ["-e", code], { cwd, env: { ...process.env }, stdio: "ignore", detached: true, windowsHide: true }).pid;
  mkdirSync(join(at, "in"));
  const pids = [run(${JSON.stringify(STAY)}, process.env.OUT), run("setInterval(() => {}, 1000)", join(at, "in"))];
  writeFileSync(join(process.env.OUT, process.env.NAME + ".json"), JSON.stringify({ pids, at }));
  await Bun.sleep(600_000);
}, 600_000);
`);
writeFileSync(join(dir, "red.test.ts"), 'import { expect, test } from "bun:test";\nimport { mkdtempSync } from "node:fs";\nimport { tmpdir } from "node:os";\nmkdtempSync(tmpdir() + "/x-");\ntest("red", () => expect(1).toBe(2));\n');
writeFileSync(join(dir, "green.test.ts"), 'import { test } from "bun:test";\ntest("green", () => {});\n');

const start = (file: string, name = file) =>
  Bun.spawn([process.execPath, "test", `./${file}.test.ts`], { cwd: dir, env: { ...process.env, TEMP: base, TMP: base, TMPDIR: base, OUT: dir, NAME: name }, stdout: "ignore", stderr: "pipe" });
const facts = async (name: string) => {
  await until(`${name} has started its programs`, () => existsSync(join(dir, `${name}.json`)), { dir });
  await Bun.sleep(100); // written whole
  return JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as { pids: number[]; at: string };
};
const folders = () => readdirSync(base).map((f) => Number(/^vixtab-tests-(\d+)-/.exec(f)?.[1]));

test("a killed run leaves a folder and programs: gone after the next run, which leaves another one that goes on alone; a red run leaves nothing", async () => {
  const goesOn = start("stays", "on"), on = await facts("on");
  const killed = start("stays", "killed"), was = await facts("killed");
  killed.kill("SIGKILL");
  await killed.exited;
  const asks = (pids: number[]) => until("the program that asks has ended by itself", () => !alive(pids[0]));
  await asks(was.pids);
  expect([alive(was.pids[1]), existsSync(was.at), folders().sort()]).toEqual([true, true, [goesOn.pid, killed.pid].sort()]);
  const red = start("red");
  expect([await red.exited, await new Response(red.stderr).text()]).toEqual([1, expect.stringContaining("(fail) red")]);
  expect([was.pids.some(alive), folders(), on.pids.every(alive), existsSync(on.at)]).toEqual([false, [goesOn.pid], true, true]);
  goesOn.kill("SIGKILL");
  await goesOn.exited;
  await asks(on.pids);
  expect(await start("green").exited).toBe(0);
  expect([on.pids.some(alive), folders()]).toEqual([false, []]);
}, LIMIT);

test("this run has a folder of its own, and what it starts belongs to it", () => {
  expect(basename(tmpdir())).toStartWith(`vixtab-tests-${process.pid}-`);
  const p = Bun.spawn([process.execPath, "-e", STAY], { cwd: dir, env: { ...process.env }, stdio: ["ignore", "ignore", "ignore"] });
  expect(runningIn([tmpdir()]).map((x) => x.pid)).toContain(p.pid);
  p.kill();
});
