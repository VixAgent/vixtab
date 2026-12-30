// vixtab usage — the Claude account's plan usage (what /usage shows), the usage limit, and a waiter for the limit to reset.
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { type Config, loadConfig } from "../core/config.ts";
import { errorLine, intervalSecOf, progress } from "../core/progress.ts";
import {
  DEFAULT_LIMIT, type Usage, localTime, overLimit, overLine, parseLimit, pct, readUsage, resets, saveLimit, savedLimit, usageLimit, waitBelowLimit,
} from "../core/usage.ts";
import { VixError } from "../core/util.ts";

export const HELP = `vixtab usage — the Claude account's usage, read like Claude Code's /usage (no other tool needed)

  usage [--json] [--max-age <s>]     the 5-hour session, the week (all models), the week of single models, extra usage, each
                                     with its reset time, for the Claude Code login of this machine; a reading younger than
                                     --max-age (default 60 s) is reused. Reading costs no usage. The server rate-limits
                                     readings: after a failure the last reading (≤ 15 min old) is shown, marked as such.
                                     Exit 3 = usage unknown.
  usage limit [<percent>]            print or set the usage limit (default ${DEFAULT_LIMIT}; also the extension setting VixTab: Usage
                                     Limit, or VIXTAB_USAGE_LIMIT). At or above it on the 5-hour session or the week:
                                     vixtab watch usage alerts, session open exits 6, the orchestrator pauses its tickets.
  usage wait [--limit <percent>] [--every <s>]
                                     sleep until the account is below the limit again, then print the usage and exit (run
                                     it in the background after pausing: no tokens are spent while it waits). It sleeps
                                     until the limit resets, then reads every --every seconds (default 300). A progress
                                     line on stderr (time to the reset) at most every 10 minutes; vixtab progress shows it.

The usage of the account Claude Code is logged in with right now (switching accounts switches it).`;

const table = (u: Usage, limit: number) => {
  const rows = u.limits.map((l) => [l.label, pct(l), resets(l) + (l.severity && l.severity !== "normal" ? `  [${l.severity}]` : "")]);
  if (u.extra) rows.push(["extra usage", u.extra.enabled ? "on" : "off", u.extra.enabled && u.extra.percent !== null ? `${Math.floor(u.extra.percent)} % of the monthly cap used` : ""]);
  const w = [0, 1].map((i) => Math.max(...rows.map((r) => r[i].length)));
  return [
    `account  ${u.account}  ${u.plan}`,
    ...rows.map((r) => `  ${r[0].padEnd(w[0])}  ${r[1].padStart(w[1])}  ${r[2]}`.trimEnd()),
    `limit    ${limit} % — at or above it on the 5-hour session or the week, the orchestrator pauses its ticket sessions`,
  ].join("\n");
};

export const OPTIONS: Options = {
  "": "--json --max-age <s>",
  limit: "",
  wait: "--limit <percent> --every <s>",
};

export async function usage(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  if (action === "limit") {
    const v = rest[0];
    if (v === undefined) {
      const env = process.env.VIXTAB_USAGE_LIMIT;
      return void console.log(`limit=${usageLimit()} %${env ? " (VIXTAB_USAGE_LIMIT)" : savedLimit() ? "" : " (default)"}`);
    }
    const n = parseLimit(v);
    saveLimit(n);
    return void console.log(`limit=${n} % — saved in ~/.vixtab/config.json for every project on this machine`);
  }
  if (action === "wait") return waitBelow(rest);
  const a = parseArgs(argv, OPTIONS[""]);
  if (a._.length) return void console.log(HELP);
  const limit = usageLimit();
  const maxAgeMs = Number(str(a, "max-age") ?? 60) * 1000;
  try {
    const u = await readUsage({ maxAgeMs });
    if (has(a, "json")) return void console.log(JSON.stringify({ ...u, limit, over: overLimit(u, limit).map((l) => l.kind) }));
    console.log(table(u, limit));
    if (u.stale) console.log(`(the reading of ${localTime(u.at)}: a new one failed — ${u.stale})`);
    const over = overLimit(u, limit);
    if (over.length) console.log(over.map((l) => `OVER THE LIMIT: ${overLine(l, limit)}`).join("\n"));
  } catch (e) {
    if (!(e instanceof VixError) || !has(a, "json")) throw e;
    console.log(JSON.stringify({ error: e.message, limit }));
    process.exitCode = e.code;
  }
}

/**
 * Sleep until the 5-hour session and the week are below the limit. Without a reading after the reset time, assume it reset.
 * Its progress (phase wait-reset, expected until the reset) is recorded in the project it runs in, if any; its line comes at
 * most every 10 minutes (a wait of hours, often in the background of an orchestrator that reads its output).
 */
async function waitBelow(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS.wait);
  const limit = str(a, "limit") ? parseLimit(str(a, "limit")) : usageLimit();
  const every = Math.max(30, Number(str(a, "every") ?? 300)) * 1000;
  let c: Config | null = null;
  try {
    c = loadConfig();
  } catch {} // outside a project: progress lines only
  const sec = intervalSecOf(c);
  const p = progress(c, { kind: "usage", label: "limit", note: `usage wait, limit ${limit} %`, intervalSec: sec > 0 ? Math.max(sec, 600) : 0 });
  let started = false;
  try {
    console.log(await waitBelowLimit({
      limit, everyMs: every, say: (l) => console.log(l),
      onWait: (until, why) => {
        if (!started) p.phase("wait-reset", { detail: why });
        else p.detail(why);
        started = true;
        p.until(until);
      },
    }));
  } catch (e) {
    p.end("fail", errorLine(e));
    throw e;
  } finally {
    p.end();
  }
}
