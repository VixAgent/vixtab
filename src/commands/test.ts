// vixtab test — run the project's tests in the current worktree; a test already green on identical inputs does not run again
// (src/core/testcache.ts). Each step that runs something takes a heavy slot of the machine, like vixtab heavy. It reports its
// progress (src/core/progress.ts, kind "test"): one phase per step that runs something, its files done of those to run (as
// the runner's output names them), and the time those files took in their last green runs as the estimate, its end moved as
// they run (the rest of their times); a retry of a step's timeouts under load (merge.retry) is the phase <step>-retry. While
// a step waits for its heavy slot the phase is wait-slot (why, and the place in the line), and its time starts after it.
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { loadConfig, mainRef } from "../core/config.ts";
import { labelOf, progress } from "../core/progress.ts";
import { git } from "../core/run.ts";
import { explainTests, runCachedTests, worktreeRoot } from "../core/testcache.ts";
import { dailyTestHints, statsLines, suggestDeps, suggestLines, testStats } from "../core/teststats.ts";
import { changedSince } from "../core/ticketwt.ts";

export const HELP = `vixtab test [--explain] [--no-cache] [--step <name>]
vixtab test --stats [--step <name>] [--json]
vixtab test --suggest-deps [--step <name>] [--json]

Runs the steps of "tests" in vixtab.config.json in order, in the current worktree, and stops at the first failing step
(exit code = its code). Consecutive steps of one "group" run at the same time, sharing the run's CPUs (VIXTAB_HEAVY_CPUS),
their output prefixed "[<step>] "; the first red one stops the others. A step with "split": N deals its files to run into
at most N parts by what each took in its last green run (longest first into the lightest part), which run at the same time
the same way ("[<step>#<k>] ", VIXTAB_TEST_PART=<k>/<N>); the step is green only when every part is. A red part says so at
once and the others finish, so their green files are recorded ("stopOnRed": true: it stops them,
as it does in the tests of a batch under the merge lock). "split": "auto" (or
{ "max": N, "cpusPerPart": C }) chooses N per run: min(max or CPUs / cpusPerPart (4), sum of the times / the slowest
file), and says so ("auto: 2901 s / slowest 249 s ⇒ 12, capped at 8 by 44 CPUs / 5 per part"). After a split or group
run, "floor: <file> <s>" names a file that takes at least half the longest part: more parts cannot go below it. "order": "fail-fast"
runs first the steps with nothing to run, then those that failed most often per minute of run time (within groups, and never a
step before one that it builds on and that has something to run), and prints the order. "after" names the steps that a step builds on: one without "files" that is green already runs
again when what builds on it runs in a worktree where it has not run on these inputs. Not said: every step without "files" above it;
[] = none, worth it on a test step below a type check. A unit (a step, or each file of a step with
"files") that already passed on identical inputs — same command, same version of the programs it starts, platform, contents of its inputs and of the files it depends
on — does not run again. With {report}, only a file that the report shows passed is recorded green; the files that a run with
exit 0 does not name in it run again at once, each alone. The green records live in <home>/test-cache/, shared by every worktree of the project. No "tests": the "test" command runs as one
step keyed on the whole tree. Each step that runs something takes a heavy slot of the machine (none inside one, e.g.
under vixtab heavy; it holds the CPUs the step used in its recent runs, unless heavy.cpus is set) and runs capped at
heavy.mem, so do not wrap vixtab test in vixtab heavy. ticket merge uses the same records: a merge on what vixtab test just found green
runs nothing again.
Experimental, off by default: a step with "observe": true whose command runs bun or node traces its runs. Each file's green
run also records what the tracer saw it and every process it started load, read, look up and list in the worktree, and
once a file has such a record it runs again only when one of those changed, or its static parts (inputs, imports, deps).
The tracer can miss a use, and a test that should run is then skipped wrongly. Its files get one process each when that
adds under 10 % to the step (VIXTAB_OBSERVE_ISOLATE=1|0 forces it), else each is traced inside its batch.

  --explain       run nothing: per step, which units would run and why (what changed, no green record, wide: …),
                  which deps entry made them run ('46 through deps "test/**" → "extension/**" (… changed)'), the
                  parts of a split step with their files and expected seconds, and its floor; for an observed
                  step, the reasons counted and how many files of each deps entry the traced files used
  --stats         run nothing: per step, its slowest files (last green time, median of their recent green times),
                  the sum, the longest part of its split (or of what "auto" would choose now) and its floor
  --suggest-deps  run nothing: per deps entry, which test files reference each target (an import, require or string
                  literal naming it in the test file or its import closure), and a narrowed "deps" object to paste
                  (a target read by more than half the files, or that the CLI the tests start is built from, stays);
                  of an observed step, what a file used at run time counts too
  --json          with --stats or --suggest-deps: the same as JSON
  --no-cache      run every unit, and refresh the records: what is red loses its green one, so the next run runs it too
  --step <name>   only that step, after the steps without "files" that it builds on ("after") and that have not run in this
                  worktree on the same inputs ("build runs first: unit builds on it")

Before the steps it prints one line when test files of the project are in no step's files (it does not fail the run;
tests.testFiles names the test files, [] turns the check off), and once a day a line for a step with files and no split
that takes over 3 minutes ('add "split": "auto"') and one for a deps target that fewer than half the test files read
('run vixtab test --suggest-deps'); vixtab doctor shows the same.

Prints per step "::vixtab-step <i>/<n> <name>", one summary line ("unit: 3/29 files to run (26 already green on identical
inputs)"), the command's output, then "::vixtab-step-done <name> <seconds> ok|fail|cached". Its progress (vixtab progress,
the status bar): a phase per step that runs something, with its files done as the runner's output names them and an
estimate from their last green runs that follows them. A step that waits for its heavy slot shows as wait-slot with the
reason and the place in the line; its own time starts once it has the slot. Under Claude Code (CLAUDECODE=1) a step whose command runs bun test
runs without CLAUDECODE, so that bun prints every file's path, and its output is passed on as bun would have printed it
with CLAUDECODE (VIXTAB_TEST_BUN_PATHS=0: CLAUDECODE stays, the output as it is).
A step red only because tests timed out while the machine was under load runs those tests once more (merge.retry, the
same rule as the merge gate): the line before says why ("2 test(s) timed out under load (cpu 94 % avg) — retrying the 2
file(s) once: …"), the line after "passed on retry" or "failed again on retry"; what passed only on retry is not recorded
green, and each retried test goes to <home>/flaky.jsonl (vixtab flaky).
The README's "Incremental tests" section explains the config (steps, files, inputs, deps, {files}, {report}).`;

export const OPTIONS: Options = {
  "": "--explain --no-cache --step <name> --stats [--json] --suggest-deps [--json]",
};

export async function test(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  if (a._.length) return void ((process.exitCode = 2), console.error(`vixtab test takes no arguments (got ${a._.join(" ")})\n\n${HELP}`));
  const c = loadConfig(), W = worktreeRoot();
  const o = { noCache: has(a, "no-cache"), step: str(a, "step") };
  if (has(a, "explain")) return void console.log(explainTests(c, W, o).join("\n"));
  if (has(a, "stats")) {
    const st = testStats(c, W, o);
    return void console.log(has(a, "json") ? JSON.stringify({ steps: st }, null, 1) : statsLines(st).join("\n"));
  }
  if (has(a, "suggest-deps")) {
    const sd = suggestDeps(c, W, o);
    return void console.log(has(a, "json") ? JSON.stringify({ steps: sd }, null, 1) : suggestLines(sd).join("\n"));
  }
  if (!o.step) for (const l of dailyTestHints(c, W)) console.log(l);
  const p = progress(c, { kind: "test", label: labelOf(c, W), worktree: W, note: "vixtab test" });
  let result: "ok" | "fail" | "timeout" = "fail";
  try {
    let current = "";
    const r = await runCachedTests(c, W, {
      ...o,
      changed: () => {
        const base = git(W, "merge-base", mainRef(c), "HEAD").out.trim();
        return base ? changedSince(W, base) : undefined;
      },
      progress: {
        // Its own phase, so that the wait is no part of the step's time: the step's starts once it has its slot.
        wait: (reason) => (p.now().phase === "wait-slot" ? p.detail(reason) : p.phase("wait-slot", { detail: reason, quiet: true })),
        step: (s) => {
          const counted = s.files && s.toRun > 0;
          current = s.name;
          p.phase(s.name, { total: counted ? s.toRun : null, unit: counted ? "files" : null, expectedMs: s.expectedMs, quiet: !s.toRun });
        },
        done: (n) => p.tick(n),
        rest: (ms) => p.until(Date.now() + ms),
        parts: (list) => p.parts(list),
        retry: (s) =>
          s.start
            ? p.phase(`${s.name}-retry`, { total: s.files || null, unit: s.files ? "files" : null, expectedMs: s.expectedMs, detail: "timeouts under load" })
            : p.phase(current, { quiet: true }),
      },
    });
    process.exitCode = r.code;
    result = r.timedOut ? "timeout" : r.code ? "fail" : "ok";
  } finally {
    p.end(result); // the timeline (src/core/phaselog.ts) logs the last step's phase with it
  }
}
