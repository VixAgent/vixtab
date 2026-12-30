// The log of a background process of which only one may live per project (merge worker, verification): it belongs to whoever
// holds that lock. A start writes to a file of its own, <name>.start-<time>-<pid>.log; the one that gets the lock moves the
// previous log to <name>.1.log and its own file to <name>.log, one that finds the lock taken removes only its own file.
// A process that dies before it has the lock leaves its file: that is where the output of a crash at the start is, until a
// later start gets the lock and removes it.
import { mkdirSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tidy } from "./util.ts";

/** Tells the started process which file its output goes to. */
const OWN = "VIXTAB_START_LOG";

/** For a start: the file its output goes to, and the variables that tell it so. */
export function startLog(log: string, env: Record<string, string | undefined>): { file: string; env: Record<string, string | undefined> } {
  mkdirSync(dirname(log), { recursive: true });
  const file = log.replace(/\.log$/, `.start-${Date.now()}-${process.pid}.log`);
  return { file, env: { ...env, [OWN]: file } };
}

/** The files of the starts of this log, oldest first: their names begin with the time of the start. */
function starts(log: string): string[] {
  const dir = dirname(log), prefix = basename(log).replace(/\.log$/, ".start-");
  try {
    return readdirSync(dir).filter((f) => f.startsWith(prefix)).sort().map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** The started process has the lock: its output is the log now, and what starts before it left is removed. Nothing when it has done this before, or was started by hand. */
export function claimLog(log: string): void {
  const own = process.env[OWN];
  if (!own) return;
  delete process.env[OWN];
  const all = starts(log), mine = all.findIndex((f) => basename(f) === basename(own));
  for (const f of all.slice(0, Math.max(mine, 0))) tidy(f);
  for (const [from, to] of [[log, log.replace(/\.log$/, ".1.log")], [own, log]]) {
    try {
      renameSync(from, to);
    } catch {} // no log before this one
  }
}

/** The started process did not get the lock: nothing it wrote is kept. */
export function dropLog(): void {
  const own = process.env[OWN];
  if (own) tidy(own);
  delete process.env[OWN];
}

/** Where the output of the last process is: the log, or the file of a start that never became it, whichever was written last. */
export function lastOutput(log: string): string {
  let last = log, at = 0;
  for (const f of [log, ...starts(log)]) {
    try {
      const s = statSync(f);
      if (s.size && s.mtimeMs > at) (last = f), (at = s.mtimeMs);
    } catch {} // gone meanwhile, or no log yet
  }
  return last;
}
