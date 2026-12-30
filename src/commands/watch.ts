// vixtab watch ram | usage — run in the background; each EXITS (so the background task notifies the orchestrator) when it
// alerts. An end without an ALERT line is not a normal one: after 10 failed looks in a row it says STOPPED and exits 1.
//   ram  : log free RAM/swap every 30 s; alert when free RAM stays below --min-free three times in a row, or swap is above
//          --max-swap. Prints the biggest processes.
//   usage: read the Claude account's usage every 240 s (every 120 s within 10 points of the limit: the server rate-limits
//          readings); alert when the 5-hour session or the week reaches the usage limit (default 96 %), with the reset time.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Options, parseArgs, str } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { noteMemory } from "../core/heavy.ts";
import { type Limit, localTime, overLimit, overLine, parseLimit, readUsage, usageLimit } from "../core/usage.ts";
import { sleep } from "../core/util.ts";
import { platform } from "../platform/index.ts";

/** After so many failed looks in a row a watch gives up: with the default interval of watch usage, 40 minutes without a reading. */
const FAILURES = 10;
/**
 * Look again and again: `look` gives the ms until the next look, or null when it alerted. One that throws is said and tried
 * again after `everyMs`. A watch that sees nothing for long must not seem to be running, nor to have ended well: STOPPED goes to
 * stdout, where the alert would be, and the exit code is 1.
 */
export async function keepWatching(what: string, everyMs: number, look: () => Promise<number | null>, nap: (ms: number) => Promise<void> = sleep): Promise<void> {
  for (let failed = 0; ; ) {
    let wait: number | null = everyMs;
    try {
      wait = await look();
      failed = 0;
    } catch (e) {
      const why = (e as Error)?.message ?? String(e);
      console.error(`${new Date().toTimeString().slice(0, 8)} watch ${what}: failed ${++failed} of ${FAILURES} times in a row: ${why}`);
      if (failed >= FAILURES) {
        console.log(`STOPPED watch ${what} (this is no alert): it failed ${failed} times in a row and no longer watches. Start it again. Last failure: ${why}`);
        return void (process.exitCode = 1);
      }
    }
    if (wait === null) return;
    await nap(wait);
  }
}

export const HELP = `vixtab watch ram [--min-free 1500] [--max-swap 32768] [--every 30]   (MB, seconds; run in the background)
vixtab watch usage [--limit <percent>] [--every 240]                 (default limit: vixtab usage limit; run in the background)

watch usage exits with "ALERT usage: <limit> <n> % ≥ <limit> %, resets …" when the Claude account's 5-hour session or week
reaches the limit. Then pause: close the ticket tabs without releasing the tickets, and run vixtab usage wait.
A look that fails is said on stderr and tried again at the next interval. After ${FAILURES} in a row the watch ends with
"STOPPED watch …" and exit code 1: nothing is watched any more, start it again.`;

export const OPTIONS: Options = {
  ram: "--min-free <MB> --max-swap <MB> --every <s>",
  usage: "--limit <percent> --every <s>",
};

export async function watch(argv: string[]): Promise<void> {
  const [what, ...rest] = argv;
  if (what === "usage") return watchUsage(rest);
  if (what !== "ram") return void console.log(HELP);
  const a = parseArgs(rest, OPTIONS.ram);
  const c = loadConfig();
  const minFree = Number(str(a, "min-free") ?? 1500), maxSwap = Number(str(a, "max-swap") ?? 32768), every = Number(str(a, "every") ?? 30) * 1000;
  mkdirSync(join(c.home, "logs"), { recursive: true });
  const log = join(c.home, "logs", "ram.log");
  let low = 0;
  await keepWatching("ram", every, async () => {
    const free = platform.freeRamMB(), swap = platform.swapUsedMB(), commit = platform.commitMB(), t = new Date().toTimeString().slice(0, 8);
    appendFileSync(log, `${t} free=${free}MB swap=${swap}MB${commit ? ` commit=${commit.used}/${commit.limit}MB` : ""}\n`);
    noteMemory();
    low = free < minFree ? low + 1 : 0;
    if (low >= 3 || swap > maxSwap) {
      console.log(`ALERT ${t}: free RAM ${free}MB, swap ${swap}MB. Biggest processes:`);
      console.log(platform.topProcesses(8));
      return null;
    }
    return every;
  });
}

async function watchUsage(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS.usage);
  const fixed = str(a, "limit") ? parseLimit(str(a, "limit")) : null;
  const every = Math.max(60, Number(str(a, "every") ?? 240)) * 1000;
  await keepWatching("usage", every, async () => {
    // The saved limit is read at every pass: a change in the settings applies to a running guard.
    const limit = fixed ?? usageLimit();
    const u = await readUsage({ maxAgeMs: 60_000 });
    const over: Limit[] = overLimit(u, limit);
    if (over.length) {
      console.log(over.map((l) => `ALERT usage: ${overLine(l, limit)}`).join("\n"));
      console.log(`(${u.account}, read ${localTime(u.at)}) Pause: stop opening tabs, close each ticket tab without releasing its ticket, then run vixtab usage wait in the background.`);
      return null;
    }
    const near = u.limits.some((l) => (l.kind === "session" || l.kind === "week") && l.percent >= limit - 10);
    return near ? Math.min(120_000, every) : every;
  });
}
