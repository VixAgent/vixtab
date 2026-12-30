// vixtab verify: main's newest commit through the whole test suite, without the cache (src/core/verify.ts).
import { type Options, has, parseArgs, specOf, str } from "../core/args.ts";
import { dropLog } from "../core/bglog.ts";
import { type Config, loadConfig, mainRef } from "../core/config.ts";
import { slotSince } from "../core/heavy.ts";
import { CPUS_ENV, SLOT_ENV } from "../core/heavyenv.ts";
import { LongRun } from "../core/longrun.ts";
import { fetchMain, locksOf, mainSeen } from "../core/maingit.ts";
import { progressLine, projectProgress } from "../core/progress.ts";
import { git, gitOk } from "../core/run.ts";
import { fail } from "../core/util.ts";
import { verifyMain, verifySteps } from "../core/verify.ts";
import { RUN_ENV, VERIFY_LOCK, askedOf, earlyLines, readLearned, readVerify, startVerification, verdictOn, verifyLines, verifyLog, waitsOn } from "../core/verifystate.ts";

export const HELP = `vixtab verify [--wait <commit>]
vixtab verify status [--json]

Runs the whole test suite (the config's tests, else test) on main's newest commit, in a worktree of its own
(<home>/wt-verify), without the test cache: what the merges skipped, and what no rule about files can see, is checked here.
VixTab does the same by itself, in the background, after every merge of a project whose merges may skip tests (tests, or
merge.select); "verify": false in vixtab.config.json turns that off.

  In the background it takes a heavy slot only while no other run needs one, and gives it back between two pieces of its work
  (it cannot be put off forever: once it has gone without a slot for as long as the rest of it takes, it keeps its slot).
  One round checks the newest commit; what is merged meanwhile is covered by the next one.

  A red test file runs again alone. Green then, the run that it was red in is made once more: green, a flaky test (vixtab
  flaky); red, it is red only together with other files, and that run is what is asked from here on. Red: VixTab goes back to
  the last commit it passed on, halves the commits since (running only that file) and reports a main-red event with the test,
  the commit and its ticket; vixtab wait and vixtab status show it until the test is green on main again. A commit where a step that the test
  builds on is red twice says nothing of the test: the search passes over it, and says that it may be that one.
  Merges keep running that file; its failing there as it fails on main does not stop them, once a run in a clean checkout has
  shown that on the very commit of main that they are on. Known of an earlier commit only, main is asked first: by the merge worker, or by
  the verification, which runs what is listed as red, and what a merge asks for, before the rest of the suite, and whose answers count at
  once for the merges on that commit. A merge that asks while the suite runs is answered between two pieces of it, and keeps its place in the line until then.
  A test that a merge has passed since runs here on the commit of that merge too. Red there as well, it is red in this worktree
  only: it is told once, with what the worktree lacks, stays listed until it is green here, and excuses nobody.
  The files that commit changed and no rule connects to the test become its dependencies (<home>/learned-deps.json, one entry
  per file; delete an entry to undo it): the next change of one of them runs the test before the merge.

  verify                 verify the newest commit now (or wait for the verification that runs); red files run again
  verify --wait <commit> wait until that commit of main is verified: for a release script. Starts the verification when none
                         runs, and then it gives way to nobody
  verify status          what is verified, the tests red on main, what the verification that runs has found red so far, and the
                         learned dependencies: how often a change of each made its test run, and how often the test was red then
  verify --background    what a merge starts: nothing when one runs already, and it gives way to every other run; a new process goes
                         on for it when the config or VixTab has changed
Exit codes: 0 verified · 1 a test is red on it, or the verification could not run · 2 bad arguments`;

export const OPTIONS: Options = { "": "--wait <commit> --background", status: "--json" };

const ANSWERED = Symbol();

function status(c: Config, json: boolean): void {
  const s = readVerify(c), learned = readLearned(c);
  const lines = [...verifyLines(c), ...earlyLines(s)];
  if (json) return void console.log(JSON.stringify({ ...s, learned, lines }, null, 1));
  console.log(lines.join("\n") || `${c.branch}: not verified ("verify": false, or no tests in vixtab.config.json)`);
  for (const d of learned) {
    const what = d.kind === "dir" ? `the names in ${d.path || "."}/` : d.path;
    console.log(`  learned: ${d.unit || `step ${d.step}`} depends on ${what} (from ${d.from.slice(0, 10)}${d.ticket ? `, ${d.ticket}` : ""}, ${d.at.slice(0, 10)}): ran ${d.runs} time${d.runs === 1 ? "" : "s"} because of it, red ${d.red}`);
  }
}

/** Until main does not move, or a new process has taken over: one round after another, each holding the lock; somebody who waits in line for it takes over. */
async function background(c: Config): Promise<void> {
  const L = locksOf(c), run = new LongRun(c, { lock: VERIFY_LOCK, note: "vixtab verify --background", log: verifyLog(c), start: (env) => startVerification(c, env) });
  for (;;) {
    if (!(await run.take())) return dropLog(); // another one runs: it looks at main again after its last round
    try {
      if (!c.verify || !verifySteps(c).length) return; // since the one before it was started
      await verifyMain(c, { waited: () => L.waiters(VERIFY_LOCK).length > 0, run });
    } finally {
      run.release();
    }
    if (run.over) return;
    // A push between that last look and the release saw the lock held and started nobody.
    fetchMain(c);
    const main = mainSeen(c), s = readVerify(c);
    if (!askedOf(s, main).length && !waitsOn(s, main) && (s.judged === main || s.error?.sha === main)) return;
  }
}

export async function verify(argv: string[]): Promise<void> {
  const a = parseArgs(argv, specOf(argv, OPTIONS));
  const c = loadConfig();
  if (a._[0] === "status") return status(c, has(a, "json"));
  if (a._.length) fail(`vixtab verify: unknown argument '${a._[0]}'\n\n${HELP}`, 2);
  const inBack = has(a, "background");
  if (!inBack && !verifySteps(c).length) fail("no tests to run: set tests (or test) in vixtab.config.json", 2);
  // The environment of the session or merge this was started from is not the verification's (a slot it runs in is).
  for (const k of RUN_ENV) if (k !== SLOT_ENV && k !== CPUS_ENV) delete process.env[k];
  if (inBack) return background(c);

  const f = fetchMain(c), main = mainRef(c);
  if (f.code !== 0) console.log(`Warning: git fetch ${c.remote} ${c.branch} failed: ${main} as last fetched.`);
  const newest = mainSeen(c), asked = str(a, "wait"), rev = asked === undefined ? newest : git(c.repo, "rev-parse", "-q", "--verify", `${asked}^{commit}`).out.trim();
  if (!rev) fail(`${asked ?? main}: no such commit`, 2);
  if (rev !== newest && git(c.repo, "merge-base", "--is-ancestor", rev, main).code !== 0) fail(`${rev.slice(0, 10)} is not on ${main}`, 2);
  const before = readVerify(c).rounds, L = locksOf(c);
  /** The answer about `rev`: any for --wait; a red one of before this call is asked again without it. */
  const answer = () => {
    const v = verdictOn(c, rev);
    return v && (v.ok || has(a, "wait") || v.round > before) ? v : null;
  };
  let told = 0;
  for (let first = true; !answer(); first = false) {
    let release: () => void;
    try {
      release = await L.take(VERIFY_LOCK, Infinity, "vixtab verify", {
        queue: true,
        claim: { slotSince: slotSince() },
        onWait: () => {
          if (answer()) throw ANSWERED;
          if (Date.now() - told < 30_000) return;
          told = Date.now();
          const r = projectProgress(c).find((x) => x.kind === "verify");
          console.error(r ? progressLine(r) : `  … waiting for the verification of ${c.branch} that runs`);
        },
      });
    } catch (e) {
      if (e === ANSWERED) break;
      throw e;
    }
    try {
      // The one that this one has waited for may have answered right before it gave the lock back: onWait looks now and then only.
      // Whoever waits in line behind this one is served by it too.
      if (!answer()) await verifyMain(c, { waited: () => true, again: first && !has(a, "wait") });
    } finally {
      release();
    }
    if (!answer() && !first) fail(`${rev.slice(0, 10)} could not be verified: see the output above`, 1);
  }
  const v = answer()!;
  for (const l of v.lines) console.log(l);
  if (v.ok) console.log(`${rev.slice(0, 10)} (${gitOk(c.repo, "log", "-1", "--format=%s", rev).trim().slice(0, 80)}) is verified.`);
  else process.exitCode = 1;
}
