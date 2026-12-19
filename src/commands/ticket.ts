// vixtab ticket list | new | show | ready | claim | merge | done | finish | release | ask | answer | overlap | usage
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { type Args, has, parseArgs, str } from "../core/args.ts";
import {
  ANSWER_PLACEHOLDER, STATUS, addQuestion, addRow, blockersOf, countQuestions, modelArg, modelOrDefault, parseRows, questionsOf, readyRows,
  renderTicket, setRowStatus, setTicketStatus,
} from "../core/board.ts";
import {
  boardDir, boardFiles, boardWhere, codeOnly, commitOnBoard, isLegacy, readBoard, syncBoard, ticketFile, ticketFileName,
  ticketOnBoard, writeStatusIn,
} from "../core/boardstore.ts";
import {
  type Config, branchOf, labelName, claimDir, compareIds, defaultBranch, formatId, idNumber, idPattern, isId, isOwnId, loadConfig, mainRef, requireId,
  ticketNumber, worktreeOf,
} from "../core/config.ts";
import { type SessionEntry, type Tokens, addTokens, noTokens, registry, resultTokens, messageTokens, transcriptPath, transcriptTokens } from "../core/claude.ts";
import { emitEvent } from "../core/events.ts";
import { markAsked, runOf, runsOf } from "../core/headless-runs.ts";
import { type TabEvent, readTabLog } from "../core/tabs.ts";
import {
  ConflictError, type PushHooks, TEST_TIMEOUT_EXIT, fetchMain, gateTests, newTimings, pushFromWorktree, rebasing, timingSeconds, timingsLine,
} from "../core/mainline.ts";
import { newQueueInfo } from "../core/mergequeue.ts";
import { pickPort } from "../core/ports.ts";
import { printProcesses, processesInside, stopPids } from "../core/proc.ts";
import { deleteTree, stayedWarning } from "../core/rmtree.ts";
import {
  NETWORK_EXIT, commandAfterDashes, git, gitOk, gitRemote, gitRemoteOk, remoteFailure, shellCommand, unreachable, withPipefail,
} from "../core/run.ts";
import { IS_WIN, VixError, fail, fmtLimit, isInside, isReservedName, native, nowIso, parseDurationSec, sleep, slugify, today } from "../core/util.ts";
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
  ticket claim <id> [--as <session>] [--takeover] [--ignore-after] [--branch <name>] [--from <ref>]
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
  ticket merge <id> [--no-pre] [--test-timeout <dur>] [--no-heavy] [-- <test command…>]
                                               rebase on main, test, push (red tests are never pushed). With a test
                                               command, first WITHOUT the merge lock (tickets test at once): fetch,
                                               rebase, tests; then in line for the lock: fetch again and push — the tests
                                               run again under the lock only when main or the branch moved meanwhile.
                                               The tests get VIXTAB_PHASE (pre | locked), VIXTAB_BASE (the main commit
                                               just rebased on), VIXTAB_TESTED (the commit that passed pre; set in a
                                               locked re-test) and VIXTAB_CHANGED_FILES (a file: the ticket's changed
                                               files against VIXTAB_BASE, one per line, deleted and renamed included);
                                               a pre run also gets VIXTAB_LOCKED_ESTIMATE, a file where it may write
                                               how long its run under the lock would take (15, 15s, 2m).
                                               The line for the lock is shortest expected locked run first (the pre
                                               phase's time, or what it declared; config merge.shortFirst: false =
                                               arrival order); a merge that has waited longer than merge.aging (2) x
                                               the recent median locked run is no longer passed. Waiting prints the
                                               place and expected wait; vixtab session queue shows the whole line.
                                               While waiting, each time main moves (and right before taking the
                                               lock) git merge-tree checks the branch against it: a conflict leaves
                                               the line without the lock, exit 4 (merge.watchConflicts: false: off);
                                               merged again within 30 min, it keeps its place.
                                               --no-pre (config merge.pre: false): one phase, all under the lock.
                                               --test-timeout 45m | 2h | 900s | 0 (config merge.testTimeout, default 30m;
                                               VIXTAB_MERGE_TEST_TIMEOUT): a longer test run is stopped with every
                                               process it started, nothing pushed, exit 124. Each test run first waits
                                               for a heavy slot of this machine (shared by every project, as vixtab
                                               heavy) and holds it until it ends; waiting prints one line with the
                                               reason (slots busy, RAM, CPU). The pre phase waits without a lock; the
                                               locked phase takes a reserved slot at once (merge.lockedSlot: false:
                                               it waits holding merge-main). --no-heavy (config merge.heavy: false,
                                               VIXTAB_MERGE_HEAVY=0): start at once. The pre phase runs at low CPU
                                               priority, the locked one at normal (merge.lockedPriority: low); not
                                               memory-capped unless merge.mem is set ("8G",
                                               VIXTAB_MERGE_MEM: heavy.cap's mechanism). Do not wrap merge in vixtab
                                               heavy. Ends with one line of merge timings (wait-slot, tests-pre,
                                               wait-lock, tests-locked, push, total; also in the merged / failed event,
                                               with queue: place at entry, expected run, who passed it and why, left).
                                               Fetch and push are tried again (3 times, 1 s, 2 s, 4 s) while the remote
                                               cannot be reached; every failed git step stops merge with the command and
                                               git's message, nothing pushed. Exit 4: rebase conflict; exit 9: the remote
                                               could not be reached (run merge again); exit 124: the tests timed out;
                                               red tests: the tests' exit code
  ticket done <id> [--force]                   commit the Answer + ✅ DONE, stop processes in the worktree, remove it.
                                               Refused (exit 2) while the branch has commits that are not on
                                               <remote>/<branch> (run merge first), and when main cannot be fetched (exit
                                               9). --force: ✅ DONE without a push, the branch is kept
  ticket finish <id> [--push-branch] [--json] [--no-pre] [--test-timeout <dur>] [--no-heavy] [-- <test command…>]
                                               for the program that started a headless session, after it exits: merge
                                               (as ticket merge, same flags), then done. --push-branch: push the ticket's
                                               branch to <remote> instead of main (tests, if given, run without a rebase),
                                               then done. Red tests: the branch is pushed anyway, main and the ticket stay
                                               as they are (exit 3); tests that timed out count as red ("tests-failed",
                                               timed_out: true, message "Tests timed out after …", exit 3). A
                                               rebase conflict leaves the worktree mid-rebase for a session that resolves
                                               it (exit 4). --json prints { result: merged | pushed | tests-failed |
                                               conflict, id, branch, commits: [{ sha, title, files, added, deleted }] }
                                               (merged: the SHAs as on main; an error: result "error", message; exit 9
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

/** A claim: who holds the ticket since when, and the branch of its worktree (absent in claims of 0.10.0 and older). */
type Claim = { session: string; at: string; host: string; branch?: string };
export function readClaim(c: Config, id: string): Claim | null {
  try {
    return JSON.parse(readFileSync(join(claimDir(c, id), "claim.json"), "utf8"));
  } catch {
    return null;
  }
}
export const isDone = (c: Config, id: string) => existsSync(join(claimDir(c, id), "done"));
/** No `ticket done` is under way here: its done marker is written, or the ticket was never claimed on this machine. */
export const settled = (c: Config, id: string) => isDone(c, id) || !existsSync(claimDir(c, id));
/** In ticket order: readdir follows the file system's own order (hash order on ext4), and overlap prints this order. */
export function activeTickets(c: Config): string[] {
  const d = join(c.locks, "tickets");
  return existsSync(d)
    ? readdirSync(d).filter((id) => isId(c, id) && !isDone(c, id) && existsSync(worktreeOf(c, id))).sort((x, y) => compareIds(c, x, y))
    : [];
}

const clean = (W: string) => gitOk(W, "status", "--porcelain", "--untracked-files=no").trim() === "";

export function excludeLocally(W: string, name: string): void {
  const ex = join(gitOk(W, "rev-parse", "--path-format=absolute", "--git-common-dir").trim(), "info", "exclude");
  const cur = existsSync(ex) ? readFileSync(ex, "utf8") : "";
  if (!cur.split(/\r?\n/).includes(name)) appendFileSync(ex, (cur && !cur.endsWith("\n") ? "\n" : "") + name + "\n");
}

async function stopInside(W: string, listOnly = false, quiet = false): Promise<boolean> {
  const ps = processesInside(W);
  if (!ps.length) {
    if (!quiet) console.log(`No process runs inside ${native(W)}.`);
    return true;
  }
  console.log(`${listOnly ? "" : "Stopping "}${ps.length} process(es) running inside ${native(W)}:`);
  printProcesses(ps);
  return listOnly ? true : await stopPids(ps.map((p) => p.pid));
}

/** What stayed of a worktree folder that could not be deleted completely (the done event's `leftover`). */
export type Leftover = { files: number; bytes: number };
export const LEFTOVER_FIX =
  "Close what holds them (vixtab procs list <folder> shows the processes inside; a shell or editor standing in it counts too), then run: vixtab worktree prune";

/**
 * Remove a ticket's worktree, its folder and (unless keepBranch) its branch. The caller has decided it can go — done checked
 * its work is on main (or --force), release that it holds nothing unmerged, prune that it is a leftover — so whatever git's
 * remove leaves (it can stop half way on Windows: a file still locked, a path too long) is deleted here too, links unlinked,
 * never followed. Returns what stayed when the folder could not be deleted completely (its warning printed), else null.
 * keepBranch: the worktree goes, its branch stays (done --force of a branch that is not on main). attempts: of git worktree
 * remove, 2 s apart, while it fails before deleting anything (worktree prune gives up sooner).
 */
export async function removeWorktree(c: Config, W: string, id: string, keepBranch = false, attempts = 15): Promise<Leftover | null> {
  // Windows cannot delete a folder that is the current directory of any process — this one included.
  if (isInside(process.cwd(), W)) process.chdir(c.repo);
  if (IS_WIN && process.env.PWD && isInside(process.env.PWD, W))
    console.log(`Warning: the calling shell stands inside ${native(W)}; the folder stays until the shell leaves (run done/release from the repository root).`);
  (await stopInside(W)) || console.log(`Warning: processes still run inside ${native(W)} (see above) — removing the worktree anyway.`);
  // Deep node_modules paths pass 260 characters: git for Windows needs core.longpaths to delete them.
  const longpaths = IS_WIN ? ["-c", "core.longpaths=true"] : [];
  for (let attempt = 1; ; attempt++) {
    const r = git(c.repo, ...longpaths, "worktree", "remove", "--force", W);
    if (r.code === 0) break;
    const why = r.err.trim().split("\n")[0];
    // A remove that failed half way deletes the worktree's .git file and git's record of it: git no longer knows the worktree
    // ("is not a working tree"), or refuses it ("validation failed … .git does not exist"). The rest is deleted below.
    if (/is not a working tree|validation failed/.test(r.err)) {
      console.log(`Warning: the worktree was half removed (${why}) — deleting the rest.`);
      break;
    }
    if (attempt >= attempts) {
      console.log(`Warning: git worktree remove ${native(W)} failed ${attempts} times (${why}) — deleting the folder.`);
      break;
    }
    // Files stay locked a moment after a process exits, or a watcher respawned: stop what runs inside again now and then.
    if (attempt % 3 === 0) await stopInside(W);
    await sleep(2000);
  }
  // Even a remove that exits 0 can leave a junction it could not delete (bun's node_modules links on Windows).
  const left = await deleteTree(W, { between: () => stopInside(W, false, true) });
  git(c.repo, "worktree", "prune");
  const branch = branchOf(c, id);
  if (!keepBranch) git(c.repo, "branch", "-q", "-D", branch);
  if (!left.gone) {
    console.log(stayedWarning(W, left, LEFTOVER_FIX));
    console.log(keepBranch ? `Branch ${branch} is kept.` : `Removed branch ${branch}.`);
    return { files: left.stayed, bytes: left.bytes };
  }
  console.log(keepBranch ? `Removed the worktree; branch ${branch} is kept.` : `Removed worktree and branch ${branch}.`);
  return null;
}

/** Board edit (commitOnBoard): status cell + ticket status line (+ optional extra edit of the ticket text). */
function statusEdit(c: Config, id: string, cell: string, line: string, more?: (t: string) => string) {
  return (read: (p: string) => string | null) => {
    const files: Record<string, string> = {};
    const readme = read("README.md");
    if (readme !== null) {
      const next = setRowStatus(c, readme, id, cell);
      if (next !== null) files["README.md"] = next;
    }
    const f = ticketFileName(c, id);
    if (f) {
      const t = read(f);
      if (t !== null) files[f] = (more ?? ((x: string) => x))(setTicketStatus(t, line));
    }
    return files;
  };
}

function holderOf(c: Config, id: string): string {
  return readClaim(c, id)?.session ?? "unknown";
}

/** The commits base..HEAD of worktree W, oldest first, for the merged event (at most 50; titles cut at 120 characters). */
function commitsOf(W: string, base: string): { sha: string; title: string }[] {
  if (!base) return [];
  return git(W, "log", "--reverse", "--format=%H%x09%s", `${base}..HEAD`).out.split("\n").filter(Boolean).slice(-50).map((l) => {
    const [sha, ...t] = l.split("\t");
    return { sha, title: t.join("\t").slice(0, 120) };
  });
}

/** A commit as `ticket finish --json` lists it: the files it changes and its added/deleted lines (binary files count 0). */
type FinishCommit = { sha: string; title: string; files: string[]; added: number; deleted: number };

/** The commits base..head of worktree W, oldest first, each with its files and line counts. */
function commitDetails(W: string, base: string, head = "HEAD"): FinishCommit[] {
  if (!base) return [];
  const r = git(W, "-c", "core.quotePath=false", "log", "--reverse", "--no-renames", "--numstat", "--format=%x00%H%x09%s", `${base}..${head}`);
  return r.out.split("\0").filter((x) => x.trim()).map((chunk) => {
    const [first, ...lines] = chunk.split("\n");
    const [sha, ...t] = first.split("\t");
    const out: FinishCommit = { sha, title: t.join("\t"), files: [], added: 0, deleted: 0 };
    for (const l of lines) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l);
      if (!m) continue;
      out.files.push(m[3]);
      out.added += Number(m[1]) || 0;
      out.deleted += Number(m[2]) || 0;
    }
    return out;
  });
}

/** The test command after `--`, else the config's `test`, else none. */
const testOf = (c: Config, a: Args) => (a.rest.length ? commandAfterDashes(a.rest) : c.test ? shellCommand(c.test) : []);

/**
 * In a headless run (VIXTAB_HEADLESS=1, set by its supervisor) of a project whose runner merges (headless.merge = runner),
 * the session does not run merge or done: the program that started it runs ticket finish after it exits.
 */
function leftToRunner(c: Config, what: string): void {
  if (process.env.VIXTAB_HEADLESS === "1" && c.headless.merge === "runner")
    fail(`ticket ${what} is left to the runner here (a headless run, headless.merge = runner): commit your work, fill in ## Answer in the ticket file, then end — the runner runs vixtab ticket finish after you exit.`, 2);
}

function requireAnswer(c: Config, id: string, W: string): void {
  const tf = ticketFile(c, id, W);
  if (tf && readFileSync(tf, "utf8").includes(ANSWER_PLACEHOLDER))
    fail(`## Answer in the ticket is still empty — write commits, tests and notes in ${native(tf)}${isLegacy(c) ? ", commit" : ""}, then run done`, 2);
}

/** How a merge runs its tests: --no-pre, --test-timeout, --no-heavy (unset: the config's merge.pre, merge.testTimeout, merge.heavy). */
type MergeRun = Pick<PushHooks, "pre" | "timeoutSec" | "testsToStderr" | "heavy">;
function mergeRunOf(a: Args): MergeRun {
  const limit = valueOf(a, "test-timeout", "a duration such as 45m, 2h, 900s, or 0 for none");
  const timeoutSec = limit === undefined ? undefined : parseDurationSec(limit);
  if (timeoutSec === null) fail(`--test-timeout ${limit}: not a duration (45m, 2h, 900s, a number of seconds, 0 = none)`, 2);
  return { pre: has(a, "no-pre") ? false : undefined, timeoutSec, heavy: has(a, "no-heavy") ? false : undefined };
}

/**
 * The steps of `ticket merge`: tests before the merge lock, then under it a push (tests again when main moved), the merged
 * event; a timings line at the end, pushed or not, and the same numbers in the merged / failed event, with what happened in
 * the line for the lock (`queue`: place at entry, expected run, overtakes, leaving on a conflict). Returns main before the push.
 */
async function mergeTicket(c: Config, id: string, W: string, test: string[], step: string, how: MergeRun = {}, rebased?: (base: string) => void): Promise<string> {
  let base = "";
  const timings = newTimings(), queue = newQueueInfo();
  // The line only for a merge that got into it (not one whose pre phase failed).
  const inLine = () => (timings.waitLock !== null ? { queue } : {});
  try {
    await reportingFailure(
      c, id, step,
      () =>
        pushFromWorktree(c, W, test, {
          ...how,
          timings,
          queue,
          afterRebase: () => {
            base = git(W, "rev-parse", mainRef(c)).out.trim();
            rebased?.(base);
          },
          afterPush: () =>
            emitEvent(c, "merged", id, { branch: branchOf(c, id), commits: commitsOf(W, base), pushed_to: `${c.remote}/${c.branch}`, timings: timingSeconds(timings), queue }),
        }),
      () => ({ timings: timingSeconds(timings), ...inLine() }),
    );
  } finally {
    console.log(timingsLine(timings));
  }
  return base;
}

/**
 * The commits of worktree W's branch that are not on main (fetched), as "<sha> <title>". On a legacy board a commit that
 * changes only board files does not count: it is the session's Answer, which done pushes with the ✅ DONE status.
 */
export function unmergedCommits(c: Config, W: string): string[] {
  const legacy = isLegacy(c), code = codeOnly(c);
  return gitOk(W, "log", "--format=%x01%h %s", "--name-only", `${mainRef(c)}..HEAD`)
    .split("\x01")
    .map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean))
    .filter((lines) => lines.length && (!legacy || lines.slice(1).some(code)))
    .map((lines) => lines[0]);
}

/**
 * The steps of `ticket done` (its checks of the worktree and the Answer are the caller's): ✅ DONE on the board, the worktree
 * and its branch removed, the done marker and event. `pushedBranch`: the work went to that branch on the remote, not to main
 * (ticket finish --push-branch) — the status is written without a push to main and without the merged check.
 * Otherwise main is fetched and the branch's head must be on it (every commit merged); a fetch that fails or a commit that
 * is not on main stops done, unless `force`: then the ticket is marked done without a push and its branch is kept.
 */
async function doneTicket(c: Config, id: string, W: string, pushedBranch?: string, force = false): Promise<void> {
  const legacy = isLegacy(c);
  const who = holderOf(c, id), branch = branchOf(c, id);
  let notMerged = pushedBranch ? `, branch \`${pushedBranch}\` pushed, not merged` : "";
  if (!pushedBranch) {
    const fetch = ["fetch", "-q", c.remote, c.branch];
    const f = gitRemote(c.repo, ...fetch);
    if (f.code !== 0 && !force) {
      const after = `${id} is NOT done: whether branch ${branch} is on ${mainRef(c)} cannot be checked. Run done again${unreachable(f) ? ` when ${c.remote} can be reached` : ""} (--force marks it done without the check, and keeps the branch).`;
      await reportingFailure(c, id, "done", () => Promise.reject(remoteFailure(c.repo, fetch, f, after)));
    }
    const missing = f.code === 0 ? unmergedCommits(c, W) : null;
    if (missing?.length && !force) {
      const list = missing.slice(0, 5).join("; ") + (missing.length > 5 ? "; …" : "");
      fail(`${id} is not merged: branch ${branch} has ${missing.length} commit(s) that are not on ${mainRef(c)} (${list}). Run vixtab ticket merge ${id} first — done never pushes untested code (--force marks it done anyway, without a push, and keeps the branch).`, 2);
    }
    if (missing === null || missing.length) {
      notMerged = `, done --force: branch \`${branch}\` ${missing ? `not on ${mainRef(c)}` : "not checked"}, kept`;
      console.log(`--force: ${id} is marked done without a push; branch ${branch} is kept${missing ? ` (${missing.length} commit(s) not on ${mainRef(c)})` : ` (${mainRef(c)} could not be fetched)`}.`);
    }
  }
  const line = `${STATUS.done(who)} — session **${who}**${notMerged} (${today()})`;
  // Private board (or nothing to push): ✅ DONE, and the session's Answer still uncommitted there, under the "board" lock only.
  // The code is already on main (checked above), so done never waits in line behind the merges for a push that does nothing.
  if (notMerged || !legacy) await reportingFailure(c, id, "done", () => commitOnBoard(c, `tickets: ${id} done`, statusEdit(c, id, STATUS.done(who), line)));
  else {
    // Legacy board: the status cells ride on the worktree branch, written after its rebase, pushed under the merge lock.
    await reportingFailure(c, id, "done", () =>
      pushFromWorktree(c, W, [], {
        afterRebase: () => {
          const files = writeStatusIn(c, W, id, STATUS.done(who), line);
          if (files.length) {
            gitOk(W, "add", "--", ...files);
            git(W, "commit", "-q", "-m", `tickets: ${id} done`);
          }
        },
      }),
    );
  }
  // The done marker is written LAST, once the worktree is gone (or its removal failed): `vixtab wait` reports "done" from it
  // and the orchestrator then closes this session's tab, so nothing may still be running here at that point. The done
  // event follows the marker, for the same reason.
  // A folder that could not be deleted completely does not stop done (the ticket IS done): the event says what stayed.
  let leftover: Leftover | null = null;
  try {
    leftover = await removeWorktree(c, W, id, !pushedBranch && !!notMerged);
  } finally {
    writeFileSync(join(claimDir(c, id), "done"), nowIso() + "\n");
    emitEvent(c, "done", id, { session: who, ...(leftover ? { leftover } : {}) });
  }
}

/** What `ticket finish` did; --json prints it. message: why it stopped (tests-failed, conflict). */
type FinishResult = {
  result: "merged" | "pushed" | "tests-failed" | "conflict"; id: string; branch: string; commits: FinishCommit[];
  /** tests-failed: whether the branch reached the remote (false: its push was refused, see message). */
  branch_pushed?: boolean;
  /** tests-failed because the test command ran past merge.testTimeout and was stopped (message: "Tests timed out …"). */
  timed_out?: boolean;
  message?: string;
};
/** Exit codes of ticket finish (2: it could not start — no worktree, uncommitted changes, an empty Answer; 1: other errors). */
export const FINISH_CODES: Record<FinishResult["result"], number> = { merged: 0, pushed: 0, "tests-failed": 3, conflict: 4 };

/** console.log to stderr while `run` runs (--json: stdout carries the JSON alone). */
async function stdoutToStderr<T>(on: boolean, run: () => Promise<T>): Promise<T> {
  if (!on) return run();
  const log = console.log;
  console.log = (...x: unknown[]) => console.error(...x);
  try {
    return await run();
  } finally {
    console.log = log;
  }
}

/**
 * Push worktree W's HEAD to <remote>/<branch>: a fast-forward, or over a branch tip whose every change HEAD already has (the
 * branch as it was before a rebase onto main). Never over commits that HEAD lacks: those are reported, not replaced.
 */
function pushBranch(c: Config, W: string, branch: string): void {
  const ref = `refs/heads/${branch}`, tracking = `refs/remotes/${c.remote}/${branch}`;
  // --exit-code: 2 = no such branch on the remote, 0 = found.
  const ask = ["ls-remote", "--exit-code", c.remote, ref], notPushed = `Branch ${branch} NOT pushed to ${c.remote}.`;
  const r = gitRemote(W, ...ask);
  if (r.code !== 0 && r.code !== 2) throw remoteFailure(W, ask, r, notPushed);
  let lease: string | null = null;
  if (r.code === 0) {
    gitRemoteOk(W, ["fetch", "-q", c.remote, `+${ref}:${tracking}`], notPushed);
    const tip = gitOk(W, "rev-parse", tracking).trim();
    if (git(W, "merge-base", "--is-ancestor", tip, "HEAD").code !== 0) {
      const missing = gitOk(W, "cherry", "HEAD", tip).split("\n").filter((l) => l.startsWith("+"));
      if (missing.length) fail(`${c.remote}/${branch} has ${missing.length} commit(s) that the worktree does not have — not replaced`);
      lease = tip;
    }
  }
  gitRemoteOk(W, ["push", "-q", ...(lease ? [`--force-with-lease=${ref}:${lease}`] : []), c.remote, `HEAD:${ref}`], `Branch ${branch} NOT pushed to ${c.remote} (or not confirmed).`);
  console.log(`Pushed branch ${branch} to ${c.remote}${lease ? ` (replacing ${lease.slice(0, 10)}, its changes are in the new tip)` : ""}.`);
}

/**
 * `ticket finish`: what the program that started a headless session runs after the session exits. Default: the steps of
 * `ticket merge`, then those of `ticket done`. pushOnly (--push-branch): the tests (if any) without a rebase, the branch pushed
 * to the remote, then done. Red tests: the branch is pushed anyway, main and the ticket stay as they are. A rebase conflict:
 * the worktree is left mid-rebase for a session that resolves it.
 */
async function finishTicket(c: Config, id: string, test: string[], pushOnly: boolean, how: MergeRun): Promise<FinishResult> {
  const W = worktreeOf(c, id), branch = branchOf(c, id);
  if (!existsSync(W)) fail(`no worktree ${native(W)} (claim the ticket first)`, 2);
  const res = (result: FinishResult["result"], commits: FinishCommit[], more: Partial<FinishResult> = {}): FinishResult => ({ result, id, branch, commits, ...more });
  const ownCommits = (head = "HEAD") => commitDetails(W, git(W, "merge-base", mainRef(c), head).out.trim(), head);
  if (rebasing(W)) {
    fetchMain(c);
    const message = `a rebase is still in progress in ${native(W)}: resolve it (git add <files>; GIT_EDITOR=true git rebase --continue), then finish again`;
    console.log(message);
    return res("conflict", ownCommits(`refs/heads/${branch}`), { message });
  }
  if (!clean(W)) fail("the worktree has uncommitted changes — the session commits its work before it ends", 2);
  requireAnswer(c, id, W);
  /** Red tests: the branch goes to the remote so a person can look; main and the ticket's status stay as they are. */
  const red = (commits: FinishCommit[], message: string, timedOut = false): FinishResult => {
    let pushed = true, why = "";
    try {
      pushBranch(c, W, branch);
      emitEvent(c, "pushed", id, { branch, pushed_to: `${c.remote}/${branch}` });
    } catch (e) {
      pushed = false;
      why = ` — the branch was not pushed: ${e instanceof Error ? e.message.split("\n")[0] : e}`;
      console.log(`Warning${why}`);
    }
    return res("tests-failed", commits, { branch_pushed: pushed, message: message + why, ...(timedOut ? { timed_out: true } : {}) });
  };
  if (pushOnly) {
    fetchMain(c);
    if (test.length) {
      // No rebase here: VIXTAB_BASE is where the branch leaves main.
      const base = git(W, "merge-base", mainRef(c), "HEAD").out.trim() || gitOk(W, "rev-parse", "HEAD").trim();
      const timeoutSec = how.timeoutSec ?? c.merge.testTimeoutSec;
      console.log(`== Tests: ${withPipefail(test).join(" ")}`);
      const { code, timedOut } = await gateTests(c, W, test, { phase: "pre", base, timeoutSec, toStderr: how.testsToStderr }, { heavy: how.heavy ?? c.merge.heavy });
      if (code !== 0 || timedOut) {
        const message = `${timedOut ? `Tests timed out after ${fmtLimit(timeoutSec)} (pre)` : `Tests failed (exit ${code})`} — branch ${branch} pushed for a look, the ticket stays open.`;
        emitEvent(c, "failed", id, { step: "finish", reason: timedOut ? "timeout" : "tests-failed", code: timedOut ? TEST_TIMEOUT_EXIT : code, message });
        return red(ownCommits(), message, timedOut);
      }
    }
    pushBranch(c, W, branch);
    emitEvent(c, "pushed", id, { branch, pushed_to: `${c.remote}/${branch}` });
    const commits = ownCommits();
    await doneTicket(c, id, W, branch);
    return res("pushed", commits);
  }
  let base = "";
  try {
    await mergeTicket(c, id, W, test, "finish", how, (b) => (base = b));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/^Rebase conflict/.test(message)) return res("conflict", ownCommits(`refs/heads/${branch}`), { message: message.split("\n")[0] });
    // Red in the pre phase: no rebase under the lock recorded a base — the commits are the branch's own.
    if (/^Tests (failed|timed out)/.test(message))
      return red(base ? commitDetails(W, base) : ownCommits(), message.split("\n")[0], /^Tests timed out/.test(message));
    throw e;
  }
  // The SHAs as they are on main, read before done removes the worktree.
  const commits = commitDetails(W, base);
  await doneTicket(c, id, W);
  return res("merged", commits);
}

/** A failed merge (or push of done) as a failed event (with `more`'s fields), then the error goes on. */
async function reportingFailure<T>(c: Config, id: string, step: string, run: () => Promise<T>, more: () => Record<string, unknown> = () => ({})): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const code = e instanceof VixError ? e.code : 1;
    const reason = /^Rebase conflict/.test(message)
      ? "conflict"
      : /^Tests failed/.test(message)
        ? "tests-failed"
        : /^Tests timed out/.test(message)
          ? "timeout"
          : code === NETWORK_EXIT
            ? "network"
            : "error";
    const files = e instanceof ConflictError ? { files: e.files } : {};
    emitEvent(c, "failed", id, { step, reason, code, message: message.split("\n")[0], ...files, ...more() });
    throw e;
  }
}

/** The value of --<k>, undefined without the flag; exits when the flag has no value. */
const valueOf = (a: Args, k: string, what: string) => (has(a, k) ? (str(a, k) ?? fail(`--${k} needs a value: ${what}`, 2)) : undefined);

function checkBranchName(c: Config, name: string): void {
  if (name.startsWith("-") || name.includes("@{") || git(c.repo, "check-ref-format", "--branch", name).code !== 0) fail(`--branch ${name}: not a valid branch name`, 2);
  if (name === c.branch) fail(`--branch ${name} is the main branch: a ticket works on a branch of its own`, 2);
}

/**
 * `git worktree add` arguments for a new worktree on `branch`: the local branch of that name as it is; else, for a branch named
 * with --branch, the remote's branch of that name (earlier work goes on); else a new branch from --from (default: main).
 */
function worktreeStart(c: Config, W: string, branch: string, from: string | undefined, named: boolean): { args: string[]; from: string } {
  if (git(c.repo, "rev-parse", "-q", "--verify", `refs/heads/${branch}`).code === 0) return { args: [W, branch], from: "the existing local branch" };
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

export async function ticket(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const a: Args = parseArgs(rest, ["as", "body-file", "area", "after", "reason", "model", "id", "branch", "from", "test-timeout"]);
  const c = loadConfig();
  switch (action) {
    case "list":
    case "ls": {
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
      const given = has(a, "id") ? (str(a, "id") ?? fail("--id needs a value, such as JOB-12", 2)) : undefined;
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
      const wanted = valueOf(a, "branch", "a branch name, such as job/abc-12"), from = valueOf(a, "from", "a branch or commit, such as origin/dev");
      if (wanted !== undefined) checkBranchName(c, wanted);
      if (from !== undefined && (from.startsWith("-") || /\s/.test(from))) fail(`--from ${from}: not a branch or commit`, 2);
      const dir = claimDir(c, id);
      const W = worktreeOf(c, id);
      mkdirSync(join(c.locks, "tickets"), { recursive: true });
      let created = true, prev: Claim | null = null;
      try {
        mkdirSync(dir);
      } catch {
        created = false;
        prev = readClaim(c, id);
        if (isDone(c, id)) fail(`${id} is already done (by ${prev?.session ?? "?"}).`, 5);
        if (!has(a, "takeover")) fail(`${id} is held by ${prev?.session ?? "?"} since ${prev?.at ?? "?"}. Pick another ticket (vixtab ticket list), or continue it with --takeover.`, 5);
      }
      // A refusal gives back the claim this command made.
      const refuse = (msg: string, code: number): never => {
        if (created) rmSync(dir, { recursive: true, force: true });
        return fail(msg, code);
      };
      const kept = existsSync(W);
      if (kept && !has(a, "takeover")) refuse(`worktree ${native(W)} already exists without a claim — inspect it, then claim with --takeover`, 5);
      // A worktree that is there keeps its branch: git knows it (release keeps a worktree with unmerged work, not its claim).
      const on = kept ? git(W, "symbolic-ref", "-q", "--short", "HEAD").out.trim() || prev?.branch || defaultBranch(id) : undefined;
      if (on !== undefined && wanted !== undefined && wanted !== on)
        refuse(`${id}'s worktree is on branch ${on}: --branch ${wanted} cannot move it (release the ticket first, or take it over without --branch)`, 2);
      const takeover = !created || kept;
      // The branch is recorded with the claim: merge, done and release use it (branchOf).
      const branch = on ?? wanted ?? prev?.branch ?? defaultBranch(id);
      writeFileSync(join(dir, "claim.json"), JSON.stringify({ session: who, at: nowIso(), host: hostname(), branch } satisfies Claim));
      let start: { args: string[]; from: string } | null = null;
      try {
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
        if (created) rmSync(dir, { recursive: true, force: true });
        throw e;
      }
      if (start) {
        const r = git(c.repo, "worktree", "add", "-q", ...start.args);
        if (r.code) fail(`claim ${id}: creating the worktree failed:\n${r.err}\nThe ticket stays locked for ${who}; fix the problem and run claim again with --takeover, or: vixtab ticket release ${id}`);
      } else if (from !== undefined) console.log(`  (--from ${from} is not used: the worktree already exists)`);
      excludeLocally(W, ".vixtab.env");
      const n = ticketNumber(c, id), port = await pickPort(c.ports.base, n);
      const vars: Record<string, string> = { VIXTAB_TICKET: id, VIXTAB_PORT: String(port), VIXTAB_WORKTREE: W };
      for (const [k, v] of Object.entries(c.env)) vars[k] = v.replaceAll("{port}", String(port)).replaceAll("{n}", String(n)).replaceAll("{ticket}", id).replaceAll("{worktree}", W);
      writeFileSync(join(W, ".vixtab.env"), `# Private resources of ${id} — load with: source .vixtab.env\n` + Object.entries(vars).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join("\n") + "\n");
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
        console.log(`  merge    : vixtab ticket merge ${id} -- <test command>${c.test ? `   (default: ${c.test})` : ""}`);
        console.log(`  finish   : fill in ## Answer in the ticket file${isLegacy(c) ? ", commit it" : " (on the board, not in the worktree)"}, then vixtab ticket done ${id}`);
      }
      if (takeover) await resumeOnTakeover(c, id, W, a);
      return;
    }

    case "merge": {
      const id = requireId(c, a._[0]);
      leftToRunner(c, "merge");
      const W = worktreeOf(c, id);
      if (!existsSync(W)) fail(`no worktree ${native(W)} (claim the ticket first)`, 2);
      if (!clean(W)) fail("the worktree has uncommitted changes — commit them first", 2);
      await mergeTicket(c, id, W, testOf(c, a), "merge", mergeRunOf(a));
      return;
    }

    case "done": {
      const id = requireId(c, a._[0]);
      leftToRunner(c, "done");
      const W = worktreeOf(c, id);
      if (!existsSync(W)) fail(`no worktree ${native(W)}`, 2);
      if (!clean(W)) fail("the worktree has uncommitted changes — commit them first", 2);
      requireAnswer(c, id, W);
      await doneTicket(c, id, W, undefined, has(a, "force"));
      return;
    }

    case "finish": {
      const id = requireId(c, a._[0]);
      const json = has(a, "json");
      let out: FinishResult;
      try {
        const how = { ...mergeRunOf(a), testsToStderr: json };
        out = await stdoutToStderr(json, () => finishTicket(c, id, testOf(c, a), has(a, "push-branch"), how));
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

/** For each active ticket: files changed since it forked from main (committed + uncommitted), a legacy board excluded. */
export function changedFilesOfActive(c: Config): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const code = codeOnly(c);
  for (const id of activeTickets(c)) {
    const W = worktreeOf(c, id);
    const base = git(W, "merge-base", mainRef(c), "HEAD").out.trim();
    if (!base) continue;
    out.set(id, git(W, "diff", "--name-only", base).out.split("\n").map((f) => f.trim()).filter(code));
  }
  return out;
}

export const countQuestionsOnBoard = (c: Config, id: string) => {
  const t = ticketOnBoard(c, id);
  return t ? countQuestions(t.text) : 0;
};

/** One session of a ticket and its tokens. source: where they were read (null: nothing found). */
export type SessionUsage = Tokens & {
  label: string; kind: "tab" | "headless"; sessionId: string | null; source: "transcript" | "result" | "stream" | null; subagents: number;
  /** Headless: the run's number (a resumed session has one run per resume, each with its own result line). */
  run?: number;
};
export type TicketUsage = { ticket: string; sessions: SessionUsage[]; total: Tokens };

/**
 * The tokens of every session of a ticket: each of its headless runs (<home>/headless/<id>/<run>/: the stream's result line,
 * else its assistant messages while it runs or when it stopped before one), and each tab session labeled with the ticket that VixTab
 * opened (tab log) or that runs now (session registry), from its transcript and its sub-agents' transcripts. A session's cwd
 * must be in the repository or in <home> (its worktrees), so another project's tab with the same label is never counted.
 */
export function ticketUsage(c: Config, id: string, o: { tabLog?: TabEvent[]; sessions?: SessionEntry[] } = {}): TicketUsage {
  const out: SessionUsage[] = [];
  const runs = runsOf(c, id);
  for (const run of runs) {
    const text = (() => {
      try {
        return readFileSync(join(run.dir, "stream.jsonl"), "utf8");
      } catch {
        return null;
      }
    })();
    const result = text === null ? null : resultTokens(text);
    const tokens = result ?? (text === null ? noTokens() : messageTokens(text));
    out.push({ label: run.meta.label, kind: "headless", sessionId: run.sessionId, source: result ? "result" : text === null ? null : "stream", subagents: 0, run: run.run, ...tokens });
  }
  const ours = (label: unknown, cwd: unknown) =>
    typeof label === "string" && typeof cwd === "string" && labelName(c, label) === id && (isInside(cwd, c.repo) || isInside(cwd, c.home));
  const tabs = new Map<string, { label: string; cwd: string }>();
  for (const e of o.tabLog ?? readTabLog()) if (e.ev === "open" && e.sessionId && ours(e.label, e.cwd)) tabs.set(e.sessionId, { label: e.label, cwd: e.cwd });
  for (const s of o.sessions ?? registry()) if (s.sessionId && ours(s.name, s.cwd) && !tabs.has(s.sessionId)) tabs.set(s.sessionId, { label: s.name!, cwd: s.cwd });
  for (const run of runs) if (run.sessionId) tabs.delete(run.sessionId);
  for (const [sessionId, t] of tabs) {
    const r = transcriptTokens(transcriptPath(t.cwd, sessionId));
    out.push({ label: t.label, kind: "tab", sessionId, source: r.found ? "transcript" : null, subagents: r.subagents, ...r.tokens });
  }
  const total = out.reduce((s: Tokens, x) => addTokens(s, { input: x.input, output: x.output, cacheCreation: x.cacheCreation, cacheRead: x.cacheRead, turns: x.turns }), noTokens());
  return { ticket: id, sessions: out, total };
}

export function formatUsage(u: TicketUsage): string {
  if (!u.sessions.length) return `${u.ticket}: no sessions found (no headless run, no tab of this ticket in the tab log or running)`;
  const num = (x: number) => x.toLocaleString("en-US");
  const cols = ["input", "output", "cacheCreation", "cacheRead", "turns"] as const;
  const head = ["Input", "Output", "Cache write", "Cache read", "Turns"];
  const rows = [
    ...u.sessions.map((s) => [
      `${s.label} ${s.kind}${s.run ? ` run ${s.run}` : ""} ${s.sessionId?.slice(0, 8) ?? "?"}${s.subagents ? ` +${s.subagents} sub-agent(s)` : ""}${s.source ? "" : " (no transcript)"}`,
      ...cols.map((k) => num(s[k])),
    ]),
    ["Total", ...cols.map((k) => num(u.total[k]))],
  ];
  const w0 = Math.max(7, ...rows.map((r) => r[0].length));
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i + 1].length)));
  const line = (r: string[]) => [r[0].padEnd(w0), ...r.slice(1).map((x, i) => x.padStart(w[i]))].join("  ");
  return [line(["Session", ...head]), ...rows.map(line)].join("\n");
}
