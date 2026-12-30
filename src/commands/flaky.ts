// vixtab flaky — the test cases that needed a retry because they timed out under load (merge.retry), or were red and green on the same inputs, from
// <home>/flaky.jsonl.
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { flakyCases, flakyFile, flakyName, readFlaky } from "../core/retry.ts";
import { fmtDuration } from "../core/format.ts";
import { native } from "../core/util.ts";
import { sinceOf } from "./timeline.ts";

export const HELP = `vixtab flaky [--since <duration>|all] [--json]

The test cases that went red only because they timed out while the machine was under load, and were run again
(merge.retry: ticket merge / finish, vixtab gate, vixtab test), and those that were red and green on the same inputs
(noted once for the same inputs by vixtab test; by the merge worker and the verification of main when the test is green
alone), most retries first: how often each was retried, how often it passed on retry, or was green on the same inputs, and
how often it failed again, when last, in which tickets. From <home>/flaky.jsonl, one line per
retried test case (ticket, phase, step, file, test, limitMs, tookMs, cpuAvg, slowdown, signal, result), rotated at 10 MB
like events.jsonl. vixtab doctor warns about a test case retried 3 times or more in 7 days: raise its limit or make it
faster.

  --since <d>   only retries in the last <d> (7d, 24h, 90m) or all of them; default all
  --json        the test cases as a JSON array ({ step, file, test, retries, passed, failed, mixed, last, tickets }; mixed: red and green on the same inputs)`;

export const OPTIONS: Options = {
  "": "--since <duration> --json",
};

export async function flaky(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  const c = loadConfig(), since = sinceOf(str(a, "since") ?? "all");
  const cases = flakyCases(readFlaky(c.home), since ?? 0);
  if (has(a, "json")) return void console.log(JSON.stringify(cases, null, 1));
  if (!cases.length) return void console.log(`No test needed a retry${since === null ? "" : ` in the last ${str(a, "since")}`} (${native(flakyFile(c.home))}).`);
  for (const x of cases) {
    const ago = fmtDuration(Date.now() - Date.parse(x.last));
    const tickets = x.tickets.length ? ` in ${x.tickets.slice(0, 6).join(", ")}${x.tickets.length > 6 ? ` (+${x.tickets.length - 6})` : ""}` : "";
    console.log(`${String(x.retries).padStart(3)} retries (${x.passed} passed on retry, ${x.failed} failed again${x.mixed ? `; ${x.mixed} red and green on the same inputs` : ""}), last ${ago} ago — ${flakyName(x)} [${x.step}]${tickets}`);
  }
}
