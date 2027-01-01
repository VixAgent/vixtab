// vixtab ticket list | new | show | ready | claim | merge | done | finish | release | ask | answer | overlap | usage
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { type Args, type Options, has, parseArgs, specOf, str } from "../core/args.ts";
import {
  STATUS, addQuestion, addRow, blockersOf, modelArg, modelOrDefault, parseRows, questionsOf, readyRows,
  renderTicket,
} from "../core/board.ts";
import {
  boardDir, boardFiles, boardWhere, commitOnBoard, isLegacy, readBoard, syncBoard, ticketFile,
  ticketOnBoard,
} from "../core/boardstore.ts";
import {
  type Config, branchOf, claimDir, defaultBranch, formatId, idNumber, idPattern, isId, isOwnId, loadConfig, mainRef, requireId,
  ticketNumber, worktreeOf,
} from "../core/config.ts";
import { requireConfig } from "../core/confignow.ts";
import {
  type Claim, changedFilesOfActive, holderOf, isDone, readClaim, statusEdit,
} from "../core/claims.ts";
import { emitEvent } from "../core/events.ts";
import { fmtDuration } from "../core/format.ts";
import { ensureWorker, readHandOver, withdraw } from "../core/handover.ts";
import { markAsked, runOf } from "../core/headless-runs.ts";
import { fetchMain } from "../core/maingit.ts";
import { barsOn, gateLine, nameFor, projectProgress } from "../core/progress.ts";
import { PRIVATE_ENV, privateEnv, privateEnvText } from "../core/ports.ts";
import { git, gitOk, gitRemote, refAt } from "../core/run.ts";
import { formatUsage, ticketUsage } from "../core/ticketusage.ts";
import { unlockHalfMade } from "../core/gitleft.ts";
import { excludeFromGit } from "../core/exclude.ts";
import { removeWorktree, stopInside } from "../core/ticketwt.ts";
import { VixError, fail, isReservedName, native, nowIso, sleep, orSay, slugify, tidy, today, writeAtomic } from "../core/util.ts";
import { doneTicket, requireAnswer } from "./ticketdone.ts";
import type { FinishResult } from "./ticketmerge.ts";
import { type ResumeWhy, lastSessionHeadless, resumeHeadless, resumeOptions, resumePrompt } from "./session.ts";

export const HELP = `vixtab ticket — the board of tickets that parallel sessions work on

The board is private: a local git repository in <home>/board (vixtab init), never pushed; its history is the audit log.
A board made by older versions is a folder on <remote>/<branch>: it keeps working there, with a warning, until
vixtab board migrate moves it into the private board.

  ticket list [--json]                         the board + who holds each ticket
  ticket new "<title>" [--id <ID>] [--body-file F] [--area "files/functions"] [--after T-001,T-002] [--model <m>]
                                               add a ticket (next free id) to the board; prints id= and file=.
                                               --id keeps an id given by another system (JOB-12: capitals or digits, "-",
                                               a number); an id already on the board exits 5. The own numbering goes on.
                                               --model (sonnet, haiku, claude-sonnet-5-5…) writes "- **Model:** <m>": the
                                               ticket's tab runs on that model (session open); without it, the default
  ticket show <id> [--questions]               print a ticket as it is on the board
  ticket ready [--json]                        tickets that can start now (TODO, every After ticket ✅ DONE) and the ones
                                               that wait, with what they wait for
  ticket claim <id> [--as <session>] [--takeover [--no-resume]] [--ignore-after] [--branch <name>] [--from <ref>]
                                               lock + worktree + branch vixtab/<id> + ⏳ DOING; prints the ticket file
                                               (on the board: the session writes its ## Answer there); refused (exit 8)
                                               while a ticket in its After list is not ✅ DONE.
                                               --branch: the worktree's branch is <name> (recorded with the claim, used by
                                               merge, done and release); when <remote> has <name>, the worktree starts from
                                               it (earlier work goes on). --from: a new branch starts from <ref> (a branch
                                               or commit; <remote>/<b> is fetched first) instead of main. merge still
                                               rebases on and pushes to main.
                                               --takeover without --as, of a ticket whose last session was a headless run
                                               that has ended: that session goes on (claude --resume, as session resume)
                                               instead of a new one; its session= line follows. Not inside a headless run
                                               (VIXTAB_HEADLESS=1); --no-resume: the claim alone
  ticket hand-over <id> [--test-timeout <dur>] [--no-heavy] [--full] [-- <test command…>]
                                               give the finished ticket to the merge worker and go on (or end the session): it
                                               needs a filled ## Answer and a clean worktree. First the tests that the ticket's own
                                               changes reach by imports or learned dependencies run here (red: not handed over, the
                                               tests' exit code); the worker runs what else is due. Prints "handed over, NOT on main
                                               yet"; the board says ⏳ HANDED OVER. Then either it is on main and ✅ DONE, its worktree
                                               gone (no ticket done), or it comes back: ⏳ RETURNED with why, a failed event, and
                                               vixtab wait prints "returned <id> <reason> <log>"; a headless session goes on by
                                               itself, once for the same red tests. Fix it and hand it over again. A conflict
                                               with main is found at once (exit 4). Not with a board on main (exit 2: ticket merge)
  ticket merge <id> [--test-timeout <dur>] [--no-heavy] [--full] [-- <test command…>]
                                               the same, and wait: exit 0 = it is on main, then run ticket done. Never pushed
                                               untested or red. Waiting prints what the worker does (vixtab progress).
                                               The merge worker is one background process per project, started by whoever hands
                                               over and by any later vixtab ticket list, status or wait when it is missing; nothing
                                               is lost when it is killed. It puts everything handed over on main's newest commit,
                                               tests it ONCE and pushes it; what comes while it tests is the next batch. Red: the red
                                               files alone say which ticket made them red; that one comes back, the others go on. A
                                               run that names no test file: each of them in its own worktree. A ticket that conflicts with main
                                               comes back (exit 4); one that conflicts with a ticket before it waits for the next
                                               batch. A test that is red on main too stops nobody. The merge lock is held only for the
                                               push; when main moved meanwhile, the tests that this makes due run under it.
                                               Batches are tested in <home>/wt-merge, a clean checkout, as soon as 2 tickets wait with
                                               the same tests; once a run was green there or main is verified, a single ticket too (tests that
                                               name no files and are never verified: only when that is timed to be faster). A red there
                                               says nothing about a ticket, as the checkout lacks what git ignores: each of the batch is tested
                                               in its own worktree, which decides (test files that the config's tests name are asked one by one instead). When all are
                                               green there, tickets are tested one at a time in their own worktrees for as long again as it has
                                               been red, or until the setup, the test command, the config or a lockfile changes; status and
                                               doctor say why and until when. Config merge.gateWorktree: true: all of it passes in a clean
                                               checkout, a red batch is halved there; false: never there.
                                               A ticket's own worktree is made like wt-merge, from its commit and the project's setup: what
                                               the tests need beside the files in git belongs in the setup, then both have it.
                                               wt-merge is cleaned except merge.gateKeep (["target",
                                               "node_modules"]); the setup runs there for every commit with other files than its last
                                               green run, so it must be able to run again in the same folder, and when the cleaning took
                                               away something that it had made; after one that failed, from nothing. Files that git
                                               holds and that it changes are put back.
                                               The tests get VIXTAB_PHASE (pre | locked: under the merge lock), VIXTAB_BASE (the main
                                               commit they are on), VIXTAB_TESTED (the commit that passed before, on a run after main
                                               moved), VIXTAB_TRAIN (the ids of a batch of several tickets) and
                                               VIXTAB_CHANGED_FILES (a file: the changed files against VIXTAB_BASE, one per line,
                                               deleted and renamed included).
                                               --test-timeout 45m | 2h | 900s | 0 (config merge.testTimeout, default 30m;
                                               VIXTAB_MERGE_TEST_TIMEOUT): a longer test run is stopped with every process it started,
                                               nothing pushed, exit 124. A run first waits for a heavy slot of this machine (shared by
                                               every project, as vixtab heavy), without a lock, and says why (slots busy, RAM, CPU).
                                               --no-heavy (config merge.heavy: false, VIXTAB_MERGE_HEAVY=0): start at once. Not
                                               memory-capped unless merge.mem is set ("8G", VIXTAB_MERGE_MEM: heavy.cap's mechanism).
                                               Do not wrap merge in vixtab heavy. Tickets handed over with other flags or another test
                                               command are not tested together.
                                               The test cache (as vixtab test): with "tests" in the config and no command after --,
                                               the steps of tests are the gate and a unit already green on identical inputs (in the
                                               session, another worktree, an earlier batch) does not run again. Else the test command
                                               (test, or after --) is keyed on the whole tree: on the exact tree already green it does
                                               not run. --full runs everything and refreshes the records.
                                               Config merge.select (ignore, docs, full, workspace, owners, affected): each run tests
                                               only what the change needs — no tests or the docs command for ignored files, the affected
                                               workspace packages (VIXTAB_SELECTION, VIXTAB_AFFECTED_PACKAGES, VIXTAB_AFFECTED_DIRS), or
                                               the full test command; vixtab gate --explain shows the choice. What merges skip runs on
                                               main afterwards, in the background (vixtab verify --help).
                                               Config merge.final: a command run once per batch after its tests (not when the change is
                                               docs only), with VIXTAB_FINAL=1; red or timed out: nothing pushed. The steps of tests without
                                               "files" run again before it where they have not run; { "run": "…", "after": ["build"] }
                                               names the ones that it builds on ([] = none).
                                               A run red only on timeouts while the machine was under load runs the timed-out files once
                                               more (merge.retry: every failure a timeout in the step's {report}, cpu >= 80 % avg or
                                               1.5x the usual time; whole commands only with merge.retry.whole), never cached green
                                               (vixtab flaky). Any other red file runs again alone before a ticket comes back for it;
                                               green alone, the same run is made once more, and only when that is green is it flaky.
                                               Ends with one line of merge timings (wait-batch, wait-slot, tests-pre, tests-locked,
                                               tests-find, final, push, total; also in the merged / failed event).
                                               --no-pre is accepted and changes nothing any more. ticket merge --background is the worker
                                               itself: it ends when nothing is handed over; when the config or VixTab has
                                               changed, a new one takes over before the next batch.
                                               Exit 4: rebase conflict, left in the worktree to resolve; exit 75: the remote could not be
                                               reached (tried 3 times, 1 s, 2 s, 4 s; run merge again; what was handed over stays and is
                                               merged once the remote answers); exit 124: the tests timed out; red tests: the tests'
                                               exit code
  ticket done <id> [--force]                   commit the Answer + ✅ DONE, stop processes in the worktree, remove it.
                                               Refused (exit 2) while the branch has commits that are not on
                                               <remote>/<branch> (run merge first), and when main cannot be fetched (exit
                                               75). --force: ✅ DONE without a push, the branch is kept
  ticket finish <id> [--push-branch] [--json] [--test-timeout <dur>] [--no-heavy] [--full] [-- <test command…>]
                                               for the program that started a headless session, after it exits: merge
                                               (as ticket merge, same flags), then done. --push-branch: push the ticket's
                                               branch to <remote> instead of main (tests, if given, run without a rebase),
                                               then done. Red tests: the branch is pushed anyway, main and the ticket stay
                                               as they are (exit 3); tests that timed out count as red ("tests-failed",
                                               timed_out: true, message "Tests timed out after …", exit 3), so
                                               do tests out of memory (out_of_memory: true). A
                                               rebase conflict leaves the worktree mid-rebase for a session that resolves
                                               it (exit 4). --json prints { result: merged | pushed | tests-failed |
                                               conflict, id, branch, commits: [{ sha, title, files, added, deleted }] }
                                               (merged: the SHAs as on main; an error: result "error", message; exit 75
                                               when the remote could not be reached, nothing pushed). With
                                               "headless": { "merge": "runner" }, a headless session (VIXTAB_HEADLESS=1)
                                               cannot run merge or done (exit 2): it commits, writes its Answer and ends
  ticket release <id> [--reason "…"]           give the ticket back (keeps a worktree that has unmerged work)
  ticket ask <id> "<question>"                 ❓ ASK + the question in the ticket (a headless run then ends its turn)
  ticket answer <id> "<answer>" [--no-resume]  record the answer, back to ⏳ DOING. When the ticket's last session was a
                                               headless run that asked, it goes on with the answer as its prompt (claude --resume, a
                                               new run through the gate, as session resume; its session= line follows). A
                                               run still ending gets a minute (then exit 5); exit 6 = gate closed: the
                                               answer stays recorded, resume later with vixtab session resume <id>
  ticket overlap [<id>…]                       files that two or more active tickets change (exit 1 if any)
  ticket usage <id> [--json]                   tokens of every session of the ticket (input, output, cache creation,
                                               cache read, turns), per session and in total: tabs from their transcripts
                                               (sub-agents included), headless runs from the result line of stream.jsonl.
                                               Counts only, never any text
`;

const clean = (W: string) => gitOk(W, "status", "--porcelain", "--untracked-files=no").trim() === "";
/**
 * In a headless run (VIXTAB_HEADLESS=1, set by its supervisor) of a project whose runner merges (headless.merge = runner),
 * the session does not run merge or done: the program that started it runs ticket finish after it exits.
 */
function leftToRunner(c: Config, what: string): void {
  if (process.env.VIXTAB_HEADLESS === "1" && c.headless.merge === "runner")
    fail(`ticket ${what} is left to the runner here (a headless run, headless.merge = runner): commit your work, fill in ## Answer in the ticket file, then end — the runner runs vixtab ticket finish after you exit.`, 2);
}

/**
 * While ticket `id` is being merged: "merge: tests 7/19 unit, 12m elapsed, ~18m left" (the progress record of the merge worker, or
 * of its own run); handed over and not in the batch that runs: since when it waits.
 */
function mergeProgressLines(c: Config, id: string, now = Date.now()): string[] {
  const runs = projectProgress(c).filter((r) => r.kind === "merge" && (r.label === id || r.ids?.includes(id)));
  if (runs.length) return runs.map((r) => `merge: ${gateLine(r, now, { bar: barsOn() })}${r.ids ? ` (${nameFor(r, id)})` : ""}`);
  const h = readHandOver(c, id);
  return h ? [`merge: handed over ${fmtDuration(now - h.since)} ago, waits for the merge worker`] : [];
}

function checkBranchName(c: Config, name: string): void {
  if (name.startsWith("-") || name.includes("@{") || git(c.repo, "check-ref-format", "--branch", name).code !== 0) fail(`--branch ${name}: not a valid branch name`, 2);
  if (name === c.branch) fail(`--branch ${name} is the main branch: a ticket works on a branch of its own`, 2);
}

/**
 * `git worktree add` arguments for a new worktree on `branch`: the local branch of that name as it is; else, for a branch named
 * with --branch, the remote's branch of that name (earlier work goes on); else a new branch from --from (default: main).
 */
function worktreeStart(c: Config, W: string, branch: string, from: string | undefined, named: boolean): { args: string[]; from: string } {
  if (refAt(c.repo, `refs/heads/${branch}`)) return { args: [W, branch], from: "the existing local branch" };
  if (named) {
    // --exit-code: 2 = no such branch on the remote, 0 = found, anything else = the remote could not be asked.
    const r = git(c.repo, "ls-remote", "--exit-code", c.remote, `refs/heads/${branch}`);
    if (r.code === 0) {
      gitOk(c.repo, "fetch", "-q", c.remote, `+refs/heads/${branch}:refs/remotes/${c.remote}/${branch}`);
      return { args: ["-b", branch, W, `${c.remote}/${branch}`], from: `${c.remote}/${branch}` };
    }
    if (r.code !== 2) fail(`claim: cannot ask ${c.remote} whether branch ${branch} exists (${(r.err.trim().split("\n")[0] || `exit ${r.code}`)}) — retry when it can be reached`, 2);
  }
  const start = from === undefined ? mainRef(c) : resolveFrom(c, from);
  return { args: ["-b", branch, W, start], from: start };
}

/** --from: a branch or commit as git names it here (<remote>/<b> is fetched first), or a branch found only on the remote. */
function resolveFrom(c: Config, from: string): string {
  const known = (ref: string) => git(c.repo, "rev-parse", "-q", "--verify", `${ref}^{commit}`).code === 0;
  const fetchBranch = (b: string) => git(c.repo, "fetch", "-q", c.remote, `+refs/heads/${b}:refs/remotes/${c.remote}/${b}`).code === 0;
  if (from.startsWith(`${c.remote}/`)) fetchBranch(from.slice(c.remote.length + 1));
  if (known(from)) return from;
  if (fetchBranch(from)) return `${c.remote}/${from}`;
  return fail(`--from ${from}: no branch or commit of that name, here or on ${c.remote}`, 2);
}

/** Resume the ticket's last headless run; a failure says first what was done already (`what`). */
async function resumeWith(c: Config, id: string, why: ResumeWhy, prompt: string, what: string): Promise<void> {
  try {
    for (const l of await resumeHeadless(c, id, prompt, why, resumeOptions(c))) console.log(l);
  } catch (e) {
    if (!(e instanceof VixError)) throw e;
    throw new VixError(`${what}, but the headless run of ${id} was not resumed: ${e.message}${e.code === 6 ? ` — later: vixtab session resume ${id}` : ""}`, e.code);
  }
}

/** How long ticket answer waits for a headless run that has asked to end (it ends its turn right after asking). */
const ANSWER_WAIT_MS = 60_000;
/**
 * ticket answer: a ticket whose last session was a headless run that asked (ticket ask in that run) goes on there with the
 * answer as the prompt (claude --resume, a new run). A run that waits for the usage limit to reset reads the answer when it
 * resumes by itself.
 */
async function resumeOnAnswer(c: Config, id: string, question: number, answer: string): Promise<void> {
  let r = lastSessionHeadless(c, id);
  if (r?.asked?.id !== id) return;
  for (const until = Date.now() + ANSWER_WAIT_MS; r.alive && !r.waiting && Date.now() < until; ) {
    await sleep(500);
    r = runOf(c, id) ?? r;
  }
  if (r.waiting) return void console.log(`  headless : the run of ${id} waits for the usage limit to reset; it reads the answer when it resumes`);
  if (r.alive)
    fail(`the answer is recorded, but the headless run of ${id} still runs (${r.state}, pid ${r.pid ?? "?"}) a minute later: it was not resumed. Once it has ended: vixtab session resume ${id}`, 5);
  await resumeWith(c, id, "answer", resumePrompt(c, id, "answer", { answer, question }), "the answer is recorded");
}

/**
 * claim --takeover: a ticket whose last session was a headless run that has ended goes on in that session (claude --resume,
 * a new run) instead of a new one. Not from inside a headless run (VIXTAB_HEADLESS=1: that is the session), not with --as (a
 * session that continues the ticket itself names itself), not with --no-resume.
 */
async function resumeOnTakeover(c: Config, id: string, W: string, a: Args): Promise<void> {
  if (process.env.VIXTAB_HEADLESS === "1" || has(a, "as") || has(a, "no-resume")) return;
  const r = lastSessionHeadless(c, id);
  if (!r) return;
  if (r.alive) return void console.log(`  headless : the headless run of ${id} is alive (${r.state}, pid ${r.pid ?? "?"}): it goes on by itself`);
  if (!r.sessionId) return void console.log(`  headless : the last headless run of ${id} has no session id: a new session starts it again (vixtab session open ${id} --headless)`);
  console.log(`  resume   : the ticket's last session was headless (run ${r.run}, ${r.state}): it goes on there (claude --resume ${r.sessionId})`);
  await resumeWith(c, id, "takeover", resumePrompt(c, id, "takeover", { worktree: native(W) }), `${id} is taken over`);
}

export const OPTIONS: Options = {
  list: "--json",
  ls: "--json",
  new: "--id <id> --body-file <file> --area <text> --after <ids> --model <m>",
  show: "--questions",
  ready: "--json",
  claim: "--as <session> --takeover [--no-resume] --ignore-after --branch <name> --from <ref>",
  merge: "--no-pre --test-timeout <dur> --no-heavy --full --background",
  "hand-over": "--test-timeout <dur> --no-heavy --full",
  done: "--force",
  finish: "--push-branch --json --no-pre --test-timeout <dur> --no-heavy --full",
  release: "--reason <text>",
  ask: "",
  answer: "--no-resume",
  overlap: "",
  usage: "--json",
};

export async function ticket(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const a: Args = parseArgs(rest, specOf(argv, OPTIONS));
  const c = loadConfig();
  switch (action) {
    case "list":
    case "ls": {
      ensureWorker(c);
      syncBoard(c);
      const { rows } = readBoard(c);
      const out = rows.map((r) => {
        const cl = readClaim(c, r.id);
        return { id: r.id, title: r.title, status: r.status, after: r.after, holder: cl?.session ?? null, since: cl?.at ?? null, done: isDone(c, r.id), worktree: existsSync(worktreeOf(c, r.id)) ? worktreeOf(c, r.id) : null };
      });
      if (has(a, "json")) return void console.log(JSON.stringify(out, null, 1));
      if (!out.length) return void console.log(`(no tickets on the board — add one: vixtab ticket new "<title>")`);
      console.log(`${"Ticket".padEnd(8)} ${"Status".padEnd(28)} ${"After".padEnd(12)} Title`);
      for (const r of out) console.log(`${r.id.padEnd(8)} ${r.status.slice(0, 28).padEnd(28)} ${(r.after.join(",") || "—").padEnd(12)} ${r.title}`);
      return;
    }

    case "new": {
      const title = a._[0] ?? fail('usage: vixtab ticket new "<title>" [--body-file F] [--area …] [--after T-001] [--model <m>]', 2);
      const bodyFile = str(a, "body-file");
      const body = bodyFile ? readFileSync(bodyFile, "utf8") : undefined;
      const after = (str(a, "after") ?? "").split(/[,\s]+/).filter(Boolean);
      for (const x of after) requireId(c, x);
      const model = modelOrDefault(modelArg(a));
      // --id keeps an id given by an outside system (JOB-12) instead of the next own number.
      const given = str(a, "id");
      if (given !== undefined && !isId(c, given))
        fail(`--id ${given}: an id is capital letters or digits, "-", a number (JOB-12), starting with a letter`, 2);
      let id = "", file = "";
      syncBoard(c);
      await commitOnBoard(c, `tickets: add ${title.slice(0, 60)}`, (read) => {
        const readme = read("README.md") ?? fail(`no board: ${native(boardDir(c))} is missing (run: vixtab init)`, 2);
        const re = new RegExp(`^${idPattern(c)}`);
        const used = [
          ...parseRows(c, readme).map((r) => r.id),
          ...boardFiles(c).map((f) => re.exec(f)?.[0]).filter((x): x is string => !!x),
          ...(existsSync(join(c.locks, "tickets")) ? readdirSync(join(c.locks, "tickets")).filter((x) => isId(c, x)) : []),
        ];
        if (given !== undefined) {
          if (used.includes(given)) fail(`${given} already exists (on the board ${boardWhere(c)}, or claimed on this machine) — pick another id`, 5);
          id = given;
        } else id = formatId(c, Math.max(0, ...used.filter((x) => isOwnId(c, x)).map((x) => idNumber(c, x))) + 1);
        let slug = slugify(title);
        if (isReservedName(slug)) slug = `${slug}-task`;
        file = `${id}-${slug}.md`;
        return {
          [file]: renderTicket(id, title, { area: str(a, "area"), after, body, model }),
          "README.md": addRow(readme, { id, file, title, after }),
        };
      });
      console.log(`id=${id} file=${isLegacy(c) ? `${c.board}/${file}` : native(`${boardDir(c)}/${file}`)}`);
      return;
    }

    case "show": {
      const id = requireId(c, a._[0]);
      syncBoard(c);
      const t = ticketOnBoard(c, id) ?? fail(`${id} not found on the board (${boardWhere(c)})`, 2);
      console.log(has(a, "questions") ? questionsOf(t.text) : t.text);
      if (!has(a, "questions")) for (const l of mergeProgressLines(c, id)) console.log(l);
      return;
    }

    case "ready": {
      syncBoard(c);
      const { rows } = readBoard(c);
      const ready = readyRows(rows).map((r) => r.id);
      const waiting = rows.filter((r) => r.status.startsWith("☐") && !ready.includes(r.id)).map((r) => ({ id: r.id, waitsFor: blockersOf(rows, r) }));
      if (has(a, "json")) return void console.log(JSON.stringify({ ready, waiting }, null, 1));
      console.log(`ready: ${ready.join(" ") || "(none)"}`);
      for (const w of waiting) console.log(`waits: ${w.id} after ${w.waitsFor.map((b) => `${b.id} (${b.status})`).join(", ")}`);
      return;
    }

    case "claim": {
      const id = requireId(c, a._[0]);
      const who = str(a, "as") ?? id;
      const wanted = str(a, "branch"), from = str(a, "from");
      if (wanted !== undefined) checkBranchName(c, wanted);
      if (from !== undefined && (from.startsWith("-") || /\s/.test(from))) fail(`--from ${from}: not a branch or commit`, 2);
      const dir = claimDir(c, id);
      const W = worktreeOf(c, id);
      let created = false, prev: Claim | null = null;
      const file = join(dir, "claim.json"), writing = `${id} cannot be claimed`;
      /** What this command wrote into the claim; null: nothing yet. */
      let mine: string | null = null;
      const claimAs = (x: Claim) => (writeAtomic(file, JSON.stringify(x)), (mine = JSON.stringify(x)));
      orSay(writing, () => {
        mkdirSync(join(c.locks, "tickets"), { recursive: true });
        try {
          mkdirSync(dir);
          created = true;
        } catch (e: any) {
          if (e?.code !== "EEXIST") throw e;
        }
      });
      if (!created) {
        prev = readClaim(c, id);
        if (isDone(c, id)) fail(`${id} is already done (by ${prev?.session ?? "?"}).`, 5);
        if (!has(a, "takeover")) fail(`${id} is held by ${prev?.session ?? "?"} since ${prev?.at ?? "?"}. Pick another ticket (vixtab ticket list), or continue it with --takeover.`, 5);
      }
      /** The claim as it was before this command, unless it says something else than this command wrote: then it is another one's by now. */
      const giveBack = () => {
        let now: string | null = null;
        try {
          now = readFileSync(file, "utf8");
        } catch {}
        if (now !== mine) return;
        if (created) rmSync(dir, { recursive: true, force: true });
        else if (mine !== null) prev ? claimAs(prev) : tidy(file);
      };
      // A refusal gives back the claim this command made.
      const refuse = (msg: string, code: number): never => (giveBack(), fail(msg, code));
      if (!created && (await withdraw(c, id)) === "pushing") fail(`${id} is on its way to ${c.branch} right now: look again in a minute (vixtab ticket list)`, 5);
      const kept = existsSync(W);
      if (kept && !has(a, "takeover")) refuse(`worktree ${native(W)} already exists without a claim — inspect it, then claim with --takeover`, 5);
      // A worktree that is there keeps its branch: git knows it (release keeps a worktree with unmerged work, not its claim).
      const on = kept ? git(W, "symbolic-ref", "-q", "--short", "HEAD").out.trim() || prev?.branch || defaultBranch(id) : undefined;
      if (on !== undefined && wanted !== undefined && wanted !== on)
        refuse(`${id}'s worktree is on branch ${on}: --branch ${wanted} cannot move it (release the ticket first, or take it over without --branch)`, 2);
      const takeover = !created || kept;
      // The branch is recorded with the claim: merge, done and release use it (branchOf).
      const branch = on ?? wanted ?? prev?.branch ?? defaultBranch(id);
      let start: { args: string[]; from: string } | null = null;
      try {
        orSay(writing, () => claimAs({ session: who, at: nowIso(), host: hostname(), branch }));
        const f = gitRemote(c.repo, "fetch", "-q", c.remote, c.branch);
        if (f.code !== 0)
          console.error(`Warning: git fetch ${c.remote} ${c.branch} failed (${(f.err || f.out).trim().split("\n")[0] || `exit ${f.code}`}) — the worktree starts from the last fetched ${mainRef(c)}; merge rebases it on main.`);
        if (!ticketOnBoard(c, id)) fail(`${id} does not exist on the board (${boardWhere(c)}; create it with vixtab ticket new)`, 2);
        if (!takeover && !has(a, "ignore-after")) {
          const rows = readBoard(c).rows, row = rows.find((r) => r.id === id);
          const blockers = row ? blockersOf(rows, row) : [];
          if (blockers.length)
            fail(`${id} waits for ${blockers.map((b) => `${b.id} (${b.status})`).join(", ")}: every ticket in its After list must be ✅ DONE first. vixtab ticket ready lists what can start now (--ignore-after overrides).`, 8);
        }
        if (!kept) start = worktreeStart(c, W, branch, from, wanted !== undefined);
        await commitOnBoard(c, `tickets: ${id} claimed by ${who}`, statusEdit(c, id, STATUS.doing(who), `${STATUS.doing(who)} — session **${who}**, worktree \`wt-${id}\`, branch \`${branch}\` (${today()})`));
      } catch (e) {
        orSay(`${e instanceof Error ? e.message : e}\n${id}'s claim names ${who} now, and that could not be taken back${prev ? ` (it was ${prev.session}'s)` : ""}`, giveBack);
        throw e;
      }
      if (start) {
        if (unlockHalfMade(c.repo, W)) git(c.repo, "worktree", "prune"); // of a claim that ended in the middle; W is not there
        const r = git(c.repo, "worktree", "add", "-q", ...start.args);
        if (r.code) fail(`claim ${id}: creating the worktree failed:\n${r.err}\nThe ticket stays locked for ${who}; fix the problem and run claim again with --takeover, or: vixtab ticket release ${id}`);
      } else if (from !== undefined) console.log(`  (--from ${from} is not used: the worktree already exists)`);
      excludeFromGit(W, PRIVATE_ENV);
      const { port, vars } = await privateEnv(c, { ticket: id, n: ticketNumber(c, id), W });
      writeFileSync(join(W, PRIVATE_ENV), privateEnvText(id, vars));
      const tf = ticketFile(c, id, W);
      emitEvent(c, "claimed", id, { session: who, branch, worktree: native(W), takeover });
      console.log(`${takeover ? "Took over" : "Claimed"} ${id} for ${who}.`);
      console.log(`  worktree : ${native(W)}   (branch ${branch}${start ? `, from ${start.from}` : ""})`);
      console.log(`  ticket   : ${tf ? native(tf) : "?"}`);
      console.log(`  first    : cd ${JSON.stringify(W)} && source .vixtab.env${c.setup ? ` && ${c.setup}` : ""}`);
      console.log(`  port     : ${port}`);
      if (process.env.VIXTAB_HEADLESS === "1" && c.headless.merge === "runner") {
        console.log(`  merge    : by the runner after this run ends (headless.merge = runner) — commit your work; do not run ticket merge`);
        console.log(`  finish   : fill in ## Answer in the ticket file${isLegacy(c) ? ", commit it" : " (on the board, not in the worktree)"}, then end — no ticket done`);
      } else {
        if (c.tests) console.log(`  merge    : vixtab ticket merge ${id}   (the gate: the steps of "tests", through the test cache — vixtab test first)`);
        else console.log(`  merge    : vixtab ticket merge ${id} -- <test command>${c.test ? `   (default: ${c.test})` : ""}`);
        if (!isLegacy(c)) console.log(`  or       : fill in ## Answer, then vixtab ticket hand-over ${id}${c.tests ? "" : " -- <test command>"}   (the same without waiting: the merge worker puts it on ${c.branch} and marks it done, or returns it)`);
        console.log(`  finish   : fill in ## Answer in the ticket file${isLegacy(c) ? ", commit it" : " (on the board, not in the worktree)"}, then vixtab ticket done ${id} after a merge`);
      }
      if (takeover) await resumeOnTakeover(c, id, W, a);
      return;
    }

    case "merge": {
      if (has(a, "background")) return await (await import("./mergeworker.ts")).mergeWorker(c);
      requireConfig(c);
      const id = requireId(c, a._[0]);
      leftToRunner(c, "merge");
      const W = worktreeOf(c, id);
      if (!existsSync(W)) fail(`no worktree ${native(W)} (claim the ticket first)`, 2);
      const { howTested, mergeTicket, requireMergeable, takeBack } = await import("./ticketmerge.ts");
      await takeBack(c, id, W);
      requireMergeable(W, "commit them first");
      await mergeTicket(c, id, W, howTested(c, a));
      return;
    }

    case "hand-over": {
      requireConfig(c); // before the board says that it is handed over
      const id = requireId(c, a._[0]);
      leftToRunner(c, "hand-over");
      const W = worktreeOf(c, id);
      if (!existsSync(W)) fail(`no worktree ${native(W)} (claim the ticket first)`, 2);
      if (isLegacy(c)) fail(`the board is a folder on ${mainRef(c)}, which only ticket merge and done write: run vixtab ticket merge ${id} (or move the board: vixtab board migrate)`, 2);
      const { handOverTicket, howTested, requireMergeable, takeBack } = await import("./ticketmerge.ts");
      await takeBack(c, id, W);
      requireMergeable(W, "commit them first");
      requireAnswer(c, id, W);
      await handOverTicket(c, id, W, howTested(c, a, false));
      return;
    }

    case "done": {
      const id = requireId(c, a._[0]);
      leftToRunner(c, "done");
      const W = worktreeOf(c, id);
      if (!existsSync(W)) fail(`no worktree ${native(W)}`, 2);
      if (readHandOver(c, id)) {
        ensureWorker(c);
        fail(`${id} is handed over and not on ${c.branch} yet: the merge worker marks it done once it is (vixtab wait --as ${id} ${id})`, 2);
      }
      if (!clean(W)) fail("the worktree has uncommitted changes — commit them first", 2);
      requireAnswer(c, id, W);
      await doneTicket(c, id, W, undefined, has(a, "force"));
      return;
    }

    case "finish": {
      const id = requireId(c, a._[0]);
      const json = has(a, "json");
      const { FINISH_CODES, finishTicket, howTested, stdoutToStderr } = await import("./ticketmerge.ts");
      let out: FinishResult;
      try {
        out = await stdoutToStderr(json, () => finishTicket(c, id, has(a, "push-branch"), howTested(c, a), json));
      } catch (e) {
        if (json) console.log(JSON.stringify({ result: "error", id, branch: branchOf(c, id), commits: [], message: e instanceof Error ? e.message : String(e) }));
        throw e;
      }
      if (json) console.log(JSON.stringify(out));
      else console.log(`finish ${id}: ${out.result} (branch ${out.branch}, ${out.commits.length} commit(s))${out.message ? ` — ${out.message}` : ""}`);
      process.exitCode = FINISH_CODES[out.result];
      return;
    }

    case "release": {
      const id = requireId(c, a._[0]);
      const W = worktreeOf(c, id);
      const who = holderOf(c, id);
      if ((await withdraw(c, id)) === "pushing") fail(`${id} is on its way to ${c.branch} right now: look again in a minute (vixtab ticket list)`, 5);
      let kept = false;
      if (existsSync(W)) {
        fetchMain(c);
        const own = gitOk(W, "log", `${mainRef(c)}..HEAD`, "--oneline").split("\n").filter(Boolean);
        if (gitOk(W, "status", "--porcelain").trim() === "" && !own.length) await removeWorktree(c, W, id);
        else {
          kept = true;
          console.log(`Worktree ${native(W)} has unmerged work — kept for whoever continues (claim --takeover).`);
          await stopInside(W, true);
        }
      }
      syncBoard(c);
      const row = readBoard(c).rows.find((r) => r.id === id);
      const reason = str(a, "reason") ?? "released";
      if (row && !row.status.startsWith("✅"))
        await commitOnBoard(c, `tickets: ${id} released by ${who}`, statusEdit(c, id, STATUS.todo, `${STATUS.todo} — ${reason} by ${who} (${today()})`));
      rmSync(claimDir(c, id), { recursive: true, force: true });
      emitEvent(c, "released", id, { session: who, reason, worktree_kept: kept });
      console.log(`Released ${id}.`);
      return;
    }

    case "ask":
    case "answer": {
      const id = requireId(c, a._[0]);
      const text = a._.slice(1).join(" ").trim() || fail(`usage: vixtab ticket ${action} ${id} "<text>"`, 2);
      const who = holderOf(c, id);
      let count = 0;
      const asking = action === "ask";
      await commitOnBoard(
        c,
        `tickets: ${id} ${asking ? "question" : "answer"}`,
        statusEdit(c, id, asking ? STATUS.ask(who) : STATUS.doing(who), `${asking ? STATUS.ask(who) : STATUS.doing(who)} (${today()})`, (t) => {
          const r = addQuestion(t, asking ? `- **Q (${today()}, ${who}):** ${text}` : `  - **A (${today()}):** ${text}`);
          count = r.count;
          return r.text;
        }),
      );
      emitEvent(c, asking ? "ask" : "answered", id, { question: count, session: who, text });
      if (!asking) {
        console.log(`${id}: answer recorded, status ⏳ DOING.`);
        if (!has(a, "no-resume")) await resumeOnAnswer(c, id, count, text);
      } else if (process.env.VIXTAB_HEADLESS === "1") {
        markAsked(id, count);
        console.log(`${id}: question #${count} recorded, status ❓ ASK. You run headless: end your turn now with one line; ticket answer resumes this conversation with the answer.`);
      } else console.log(`${id}: question #${count} recorded, status ❓ ASK. Stop here and wait for the answer message.`);
      return;
    }

    case "overlap": {
      const only = a._.filter((x) => isId(c, x));
      fetchMain(c);
      const filesOf = changedFilesOfActive(c);
      const who = new Map<string, string[]>();
      for (const [id, fs] of filesOf) for (const f of fs) who.set(f, [...(who.get(f) ?? []), id]);
      for (const [id, fs] of filesOf) console.log(`${id}: ${fs.length} file(s)`);
      const both = [...who].filter(([, ids]) => ids.length > 1 && (!only.length || ids.some((x) => only.includes(x))));
      if (!both.length) return void console.log("No file is changed by two active tickets.");
      console.log(`OVERLAP (${both.length} file(s)) — merges stay serialized; the later ticket must rebase and re-run its tests:`);
      for (const [f, ids] of both.sort((x, y) => x[0].localeCompare(y[0]))) console.log(`  ${f}: ${ids.join(", ")}${c.hotFiles.includes(f) ? "  (hot file)" : ""}`);
      process.exitCode = 1;
      return;
    }

    case "usage": {
      const id = requireId(c, a._[0]);
      const u = ticketUsage(c, id);
      if (has(a, "json")) return void console.log(JSON.stringify(u, null, 1));
      console.log(formatUsage(u));
      return;
    }

    default:
      console.log(HELP);
      if (action && action !== "help") process.exitCode = 2;
  }
}
