// vixtab lock <name> [--wait <s>] -- <command…> · vixtab lock <name> --show — a portable replacement for flock.
import { join } from "node:path";
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { isHeavyLock, machineLocks } from "../core/heavy.ts";
import { locksOf } from "../core/maingit.ts";
import { alive } from "../core/proc.ts";
import { projectEnv } from "../core/dotenv.ts";
import { commandAfterDashes, runInherit } from "../core/run.ts";
import { fail, native } from "../core/util.ts";

export const HELP = `vixtab lock <name> [--wait <seconds>] -- <command…>   run a command while holding a named lock (exit code = the command's)
vixtab lock <name> --show                              who holds the lock
The command is an argv (-- bun test test/) or one quoted line (-- "bun run build && bun test"), run by bash with pipefail.
Locks live in the VixTab home of the repo, except heavy-gate and heavy-<n>: the heavy slots of vixtab heavy, shared by every
project, live in the machine's folder (~/.vixtab/locks). A lock whose owner died is taken over automatically.`;

export const OPTIONS: Options = {
  "": "--wait <seconds> --show",
};

export async function lock(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  const name = a._[0];
  if (!name || !/^[\w.-]+$/.test(name)) return void console.log(HELP);
  const L = isHeavyLock(name) ? machineLocks() : locksOf(loadConfig());
  if (has(a, "show")) {
    const o = L.owner(name), unreadable = L.unreadable(name);
    console.log(o ? `${name}: pid ${o.pid} (${alive(o.pid) ? "running" : "DEAD — the next caller takes it over"}) on ${o.host} since ${o.at} ${o.note}` : !unreadable ? `${name}: free` : `${name}: ${unreadable === "left" ? "its owner was never written — the next caller takes it over" : "held, but its owner cannot be read"} (${native(join(L.path(name), "owner.json"))})`);
    return;
  }
  if (!a.rest.length) fail("missing command after --", 2);
  const waitS = str(a, "wait");
  let release: () => void;
  try {
    release = await L.take(name, waitS ? Number(waitS) * 1000 : Infinity, a.rest.join(" ").slice(0, 120));
  } catch (e) {
    fail(String((e as Error).message), 75);
  }
  const code = await runInherit(commandAfterDashes(a.rest), undefined, projectEnv(process.env));
  release();
  process.exitCode = code;
}
