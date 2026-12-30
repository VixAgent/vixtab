// The temporary folder of the tests and the programs they start: neither outlives its run, whatever ended that (a red test, a time limit, a kill).
// Each `bun test` process has 1 folder with its pid in the name, and is told that this is the system's temporary folder (setup.ts): whatever the tests,
// their programs and the code under test make there goes with it at the end. What a killed run has left, folders and processes, goes when the next one
// starts, once that pid is gone: never by age, as another run may be using its own. A program that waits for a test asks waitWhile, which ends it when
// nobody is left to answer.
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { alive, ancestors, isProtected } from "../src/core/proc.ts";
import { sleep } from "../src/core/util.ts";
import { type Proc, platform } from "../src/platform/index.ts";

const NAME = /^vixtab-tests-(\d+)-(\w+)$/;

/** The folder of this process, from now on its temporary one; `end` removes it, and what still runs in it. */
export function ownFolder(base = tmpdir()): { dir: string; end: () => Promise<void> } {
  const swept = sweep(base), dir = mkdtempSync(join(base, `vixtab-tests-${process.pid}-`));
  Object.assign(process.env, { TEMP: dir, TMP: dir, TMPDIR: dir, TESTS_PID: String(process.pid), TESTS_DIR: dir });
  let ended: Promise<void> | null = null; // bun calls it a second time with --rerun-each
  return { dir, end: () => (ended ??= remove(dir).then(() => Promise.race([swept, sleep(30_000)]))) };
}

/**
 * Windows keeps a folder in which a process stands, or whose file one holds: those that end by themselves get a moment. One that had to be stopped is
 * named, as its test did not wait for it. What cannot be removed is left to the next run's sweep.
 */
async function remove(dir: string): Promise<void> {
  if (process.platform !== "win32") await stopIn([dir]);
  for (const from = Date.now(); ; await sleep(100))
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      const ms = Date.now() - from;
      if (ms > 60_000) return console.error(`${dir} is left: ${(e as Error).message}`);
      if (ms > 10_000) for (const p of await stopIn([dir])) console.error(`stopped at the end of the tests: ${p.pid} ${p.cmdline.replace(/\s+/g, " ").slice(0, 160)}`);
    }
}

/** The processes that stand in one of the folders `dirs` or name it on their command line, but for this one and those above it. A folder's own name will do: it is like no other. */
export function runningIn(dirs: string[], list = platform.processes()): Proc[] {
  const up = new Set([process.pid, ...ancestors(process.pid, list)]), names = dirs.map((d) => basename(d));
  return list.filter((p) => !up.has(p.pid) && !isProtected(p) && names.some((n) => `${p.cwd ?? ""}\n${p.cmdline}`.includes(n)));
}
async function stopIn(dirs: string[]): Promise<Proc[]> {
  const ps = runningIn(dirs);
  for (const p of ps) try { process.kill(p.pid, "SIGKILL"); } catch {} // it has just ended
  for (const until = Date.now() + 5000; ps.some((p) => alive(p.pid)) && Date.now() < until; ) await sleep(50);
  return ps;
}

/** What test processes that are gone have left in `base`: beside the tests of this one. */
async function sweep(base: string): Promise<void> {
  const dead = readdirSync(base).filter((f) => ((pid) => pid && !alive(pid))(Number(NAME.exec(f)?.[1] ?? 0))).map((f) => join(base, f));
  if (!dead.length) return;
  await stopIn(dead);
  for (const d of dead) {
    // Under this process's name it is nobody else's: other runs sweep too. Then it goes. What was stopped just now may hold it a moment longer.
    const own = join(base, `vixtab-tests-${process.pid}-${NAME.exec(basename(d))![2]}`);
    if (await soon(async () => renameSync(d, own), () => !existsSync(d))) await soon(() => rm(own, { recursive: true, force: true }));
  }
}
/** Do it as soon as nobody holds the folder; false: `other` has done it, or it is still held after a while (the next run tries again). */
async function soon(act: () => Promise<void>, other = () => false): Promise<boolean> {
  for (const until = Date.now() + 20_000; Date.now() < until && !other(); await sleep(100)) if (await act().then(() => true, () => false)) return true;
  return false;
}

/**
 * For the programs that tests start: wait while `is` holds, looking every `ms`. The program ends when the test process is gone, or its folder: then nobody
 * gives the sign any more. Needs nothing from outside itself: WAIT is its text, for programs that are written as one.
 */
export async function waitWhile(is: () => boolean, ms = 20): Promise<void> {
  const { existsSync } = require("node:fs"), { TESTS_PID: pid, TESTS_DIR: dir } = process.env;
  if (!pid || !dir) throw new Error("no TESTS_PID, TESTS_DIR: start this program with the environment of the tests (test/setup.ts)");
  const there = () => {
    try {
      return process.kill(Number(pid), 0), existsSync(dir);
    } catch (e) {
      return (e as { code?: string }).code === "EPERM";
    }
  };
  for (let next = 0; is(); await new Promise((r) => setTimeout(r, ms)))
    if (Date.now() > next) {
      if (!there()) process.exit(98);
      next = Date.now() + 500;
    }
}
export const WAIT = `const waitWhile = ${waitWhile.toString()};`;
/** `bun -e` with this stays until it is stopped, or the test process is gone. */
export const STAY = `${WAIT} await waitWhile(() => true, 200);`;
