# Changelog

## 0.12.1 — 2026-12-18

- **The merge line no longer stalls next to an older vixtab.** A waiter of an older vixtab takes the lock in plain arrival order; the
  line now keeps everything up to the last waiter that said nothing about itself in arrival order, so a newer and an older merge
  can no longer wait on each other with the lock free. Behind that waiter the order is as before.
- **The expected wait counts waiters that said nothing.** The holder and each waiter from an older vixtab are counted at the recent
  median locked run (5 min with no history): `expected wait ~4m10s (2 from an older vixtab counted at the median)` instead of
  "at least 0s"; `vixtab session queue` shows `expects ? (older vixtab)` for them.

## 0.12.0 — 2026-12-18

- **The merge line is shortest first, with aging.** Merges waiting for `merge-main` are ordered by the locked run each one
  expects: as long as its `pre` phase took, or what its test command declared during the `pre` run in the file named by
  `VIXTAB_LOCKED_ESTIMATE` (`15`, `15s`, `2m`); without a `pre` phase the recent median, without a test command 10 s. While
  `main` is still the commit a merge's tests passed on (`testedOn` in its queue ticket), it only has to push: it expects no
  test run, and of such merges the one whose re-test that saves is the longest goes first. Every waiter ranks the line as of
  the current `main` (read from the ref file each second, and again right before it takes the lock), so a push reorders it at
  once. A merge that has waited longer than `merge.aging` (default `2`) × the median of the recent locked runs (at least 1 minute) is never
  passed again. Each locked phase is recorded in `<locks>/merge-main.history.json` (last 30). A waiting merge prints its place
  and expected wait (`== Waiting for the merge lock "merge-main": 3 of 5 in line, expected wait ~4m10s; this merge expects
  15s; holder: …`), again when its place changes, and once it has the lock each later merge that passed it and why. Board
  edits and other callers of the lock keep arrival order, ahead of merges that may still be passed. `merge.shortFirst: false`
  keeps arrival order for everyone. In a test repository, 4 tickets (tests of 20, 15, 3 and 1 s; the 2 short ones finished
  last) queued behind a busy lock: in arrival order the short ones took 38 s and 32 s from start to push and the lock waits
  added up to 81 s; shortest first, 16 s and 11 s, 44 s of waits, and the whole batch ended 5 s sooner (the 20 s ticket used
  the push-only turn).
- **A conflict shows up while waiting.** While a merge waits for the lock, each time `main` moves (a push from this
  repository updates the remote-tracking ref; a fetch every 60 s sees the others) and right before it takes the lock, `git
  merge-tree --write-tree` checks the branch against the new `main`. On a conflict the merge leaves the line without taking
  the lock, rebases and stops as before (exit 4, the worktree mid-rebase); the `failed` event has reason `conflict` and the
  conflicting `files` (also for a conflict found under the lock), and the error names them (`Rebase conflict in a.txt.
  Resolve it in …`). Merged again within 30 minutes, the ticket keeps the place it had. `merge.watchConflicts: false` turns
  the watch off; it needs git 2.38 or later and turns itself off on an older git.
- **The locked phase never waits for a heavy slot and runs at normal priority.** Holding `merge-main`, the tests take a
  reserved slot at once (`heavy-locked-<n>` in the machine's lock folder, outside the shared slots, listed by `vixtab heavy
  --show` and `vixtab status`, counted in the RAM the gate keeps for runs that just started; a `vixtab heavy` inside it takes
  no second slot), and run at normal CPU priority (Windows NORMAL, Linux without `nice`). The `pre` phase still waits for a
  shared slot at low priority. `merge.lockedSlot: false` and `merge.lockedPriority: "low"` restore the old behaviour.
- **`merged` and `failed` events carry `queue`:** the place and line length at entry (`position`, `waiting`), the expected
  locked run (`expectSec`), the aging limit (`agingSec`), `order`, `keptPlace`, the merges that passed it with the reason
  (`overtaken`), and `left: "conflict"` when it left the line early; `vixtab events` without `--json` shows it as
  `queue=place:2/4,overtaken:1,left:conflict`. `vixtab session queue` adds the merge line: the holder (for how long, what it
  expects, what it is doing), each waiting merge in order with its expected run, time in line and expected wait, and the
  recent locked runs' median.
- The holder's fetch under the lock is tried again when another fetch of the repository holds the ref lock for a moment, as
  the `pre` phase's already was.

## 0.11.0 — 2026-12-09

- **`ticket done` no longer leaves `node_modules` behind on Windows; run `vixtab worktree prune` once to reclaim the space
  of worktrees left by older versions.** When `git worktree remove` stopped half way (a file still locked, a path past 260
  characters), done kept every real file of the worktree: measured on one machine, 97 folders and about 25 GB, most of it
  `node_modules`. Now `git worktree remove` runs with `core.longpaths` on Windows, and whatever it leaves is deleted too
  (`ticket done`, `ticket release` of a clean worktree, `worktree prune`): links and junctions unlinked, never followed (their
  targets in the package cache or the main checkout stay intact), `\\?\` paths, read-only files made writable, locked files
  tried again for a few rounds (processes inside stopped again, 2 s apart). A missing `.git` file ("validation failed") counts
  as a half remove instead of 30 s of retries and an error. What still stays is one WARNING: the folder, the files and size
  that stayed, the first 3 failing paths with their error codes (EBUSY, EPERM, ENAMETOOLONG…), and the fix. `ticket done`
  still succeeds; its `done` event gets `leftover: { files, bytes }`.
- **`ticket merge` tests in a heavy slot of the machine.** Each test run of a merge (the `pre` and the `locked` phase, and
  `ticket finish`, `--push-branch` included) first waits for a heavy slot of the machine-wide pool that `vixtab heavy` uses,
  and holds it until the run ends: green, red, timed out or on an error. A burst of finished tickets of every project no
  longer starts more test runs than the machine holds. Waiting prints one line with the reason (`== Waiting for a heavy slot
  of this machine (no lock held): all 2 slot(s) of this machine busy (…)`, or RAM, CPU); the `locked` phase waits holding
  `merge-main` and says so. The time goes into the timings line (`wait-slot 1m10s`, left out of `tests-pre` and
  `tests-locked`) and the events' `timings.waitSlot`. The slot's admission counts the run at `merge.mem`, else `heavy.mem`.
  `--no-heavy` on `ticket merge` and `ticket finish`, `"merge": { "heavy": false }` or `VIXTAB_MERGE_HEAVY=0` start at once.
- **The merge's tests run at low CPU priority; `merge.mem` caps them.** No memory cap by default (a gate that passed before
  must not start failing because of a cap). `"merge": { "mem": "8G" }` (`VIXTAB_MERGE_MEM`) caps each test run with
  `heavy.cap`'s mechanism: Linux the systemd scope, delegated cgroup or `prlimit` wrappers, which keep the run's process group;
  Windows a job object with the memory limit. `merge.testTimeout` still stops the whole run (the job object is terminated
  first on Windows).
- **`VIXTAB_HEAVY_SLOT`: no second slot inside a slot.** `vixtab heavy` and a merge's test run tell their command which slot
  they hold (`<slot> <pid> <lock folder>`). A `vixtab heavy` or a `ticket merge` started inside it, while that slot is still
  held, takes no slot of its own (the cap still applies): with every slot held by runs waiting for one more, none would ever
  start. Do not wrap `ticket merge` in `vixtab heavy`. `playground demo board` runs its merges without slots.
- **Light worktrees: `vixtab doctor` finds what makes every worktree heavy, `vixtab worktree` lists and prunes them.**
  doctor (also `--brief`) warns when bun's cache (`BUN_INSTALL_CACHE_DIR`, `[install.cache] dir` in the project's
  `bunfig.toml` then `~/.bunfig.toml`, else `~/.bun/install/cache`) or pnpm's store (`pnpm store path`) is on another volume
  than the worktrees: every worktree then gets a full copy of its packages (measured 606 MB instead of about 11 MB
  hardlinked). The fix names a folder on the worktrees' volume (`[install.cache] dir = "E:/cache/bun"`, `pnpm config set
  store-dir`). In a Rust project it warns when neither `CARGO_TARGET_DIR` nor `RUSTC_WRAPPER` is set (environment, cargo's
  config, the config's `"env"`). Both only detect and explain; no setting is changed. A new line counts the ticket worktrees
  and names the leftovers. **`vixtab worktree list [--json]`**: each `wt-*` folder with ticket, board status, merged or
  not, uncommitted changes, size (each file once, by file id), the space removing it frees (files with no link outside it),
  build folders (`node_modules`, `target`, `.next`, `dist`, `build`, `.turbo`, `coverage`), and a total.
  **`vixtab worktree prune [--dry-run] [--build]`**: removes worktrees of tickets ✅ DONE, of unclaimed tickets whose every
  commit is on main, and folders git does not know; never a ticket ⏳ DOING or ❓ ASK, nor uncommitted or unmerged work. A
  worktree with locked files loses at least its build folders. `--build` also deletes the (git-ignored) build folders of the
  worktrees that stay.
- **Heavy slots are machine-wide.** `vixtab heavy` takes its slots (`heavy-<n>`) and the `heavy-gate` lock in one folder per
  machine, `~/.vixtab/locks` (`VIXTAB_MACHINE_LOCKS` for tests), instead of each project's locks folder: the heavy runs of
  every project on the machine share one elastic pool. A run starts only while fewer than its own project's `heavy.slots`
  runs hold a slot on the machine and the RAM/CPU/commit gate admits it (unchanged). Before, each of 10 projects running at
  once could start its own max(2, CPUs/4) heavy runs. Each slot's owner note names the project (`cap=<MB> in <repo>:
  <command>`); `vixtab heavy --show` and a new `heavy` line in `vixtab status` (and `--json`) list who holds a slot,
  from which project; `vixtab lock heavy-<n> --show` looks in the machine folder. `playground demo heavy` uses slots of its
  own. **During an upgrade**, a session still running an older CLI takes its slots in the project's folder: the two pools do
  not see each other, so for that short transition the machine can run more heavy steps than the slots allow.
- **`ticket merge` tests outside the `merge-main` lock.** With a test command, the merge (and `ticket finish`) first fetches,
  rebases on main and runs the tests without the lock (the `pre` phase), so tickets test in parallel and red tests never
  queue. Under the lock it fetches again and pushes at once when main is still the commit the tests ran on and the branch has
  not moved; otherwise it rebases on the new main and tests again under the lock (the `locked` phase), as before. The pushed
  commit has always passed the tests on top of the exact main it lands on. `--no-pre` or `"merge": { "pre": false }` keeps
  the single locked phase; without a test command nothing changes.
- **The test command gets `VIXTAB_PHASE`, `VIXTAB_BASE`, `VIXTAB_TESTED` and `VIXTAB_CHANGED_FILES`**: the phase (`pre` or
  `locked`), the main commit just rebased on, the commit that passed `pre` (set when the locked phase tests again), and a
  file that lists the files the ticket changes against that base, one per line (deleted and renamed ones included; kept in the
  worktree's git folder), so a project's gate can test less.
- **Test timeout.** `merge.testTimeout` (default `30m`; `45m`, `2h`, `900s`, a number of seconds, `0` = none),
  `VIXTAB_MERGE_TEST_TIMEOUT`, `--test-timeout <dur>` on `ticket merge` and `ticket finish`. A longer test run is stopped
  with every process it started (Windows: `taskkill /T /F`; elsewhere its own process group, SIGTERM then SIGKILL after 5 s);
  the merge prints `Tests timed out after <dur> (<phase>) — NOT pushed to <branch>.`, releases the lock and exits **124**. The
  `failed` event has `reason: "timeout"`; `ticket finish --json` reports `tests-failed` with `"timed_out": true` (exit 3, the
  branch pushed for a look, as for red tests).
- **Merge timings.** Every merge ends with one line, e.g. `merge timings: tests-pre 12m04s, wait-lock 3m12s, tests-locked
  skipped (main unchanged), push 4s, total 15m22s`, and the `merged` / `failed` events carry `timings: { pre, waitLock,
  locked, push, total }` in seconds (`null` for a step that did not run).
- **The `merge-main` lock is first come, first served.** `ticket merge`, `ticket done` on a legacy board, legacy-board edits
  and `board migrate` take a place in line (the queue `session open` already uses) instead of polling: the lock goes to the
  longest waiter, and the stderr line says the place (`2 of 7 in line`), again when it changes (at most once a minute). Only
  the first in line checks the lock 10 times a second; the others check their place once a second. An older CLI that only
  polls is still kept out by the lock itself. **`ticket done` on the private board no longer takes `merge-main`:** after it
  has checked that the branch is on main, it writes ✅ DONE under the `board` lock only, so finished tickets (and the tickets
  waiting for them) are no longer held up for hours behind running merges.
- **`ticket merge` fails loudly on network errors and tries again first.** Fetch and push (also of `ticket finish
  --push-branch` and of board edits on a legacy board) are tried again 3 times, after 1, 2 and 4 s, while the remote cannot be
  reached (name resolution, a connection refused, reset or timed out, a 502/503/504); each retry is said on stderr. If it
  still fails, the command prints the git command and git's message, releases the `merge-main` lock, pushes nothing and exits
  **9**; the `failed` event has `reason: "network"`. A rebase that fails without a conflict is reported with git's message
  (exit 1) instead of as a conflict. `ticket claim` warns when it cannot fetch main instead of starting silently from an old one.
- **`ticket done` checks that the branch is on main.** It fetches main (exit 9 when it cannot) and refuses (exit 2) while the
  ticket's branch has commits that are not on it, listing them; before, it compared changed files against whatever main was
  last fetched. `done --force` marks the ticket done anyway, without a push, and keeps its branch.
- **Headless orchestrator: `vixtab orchestrator run --headless`.** One long-lived orchestrator session without VS Code. The
  first turn runs `claude -p` with the `vixtab-orchestrate` skill (new section "Headless orchestrator") and `--prompt` as the
  goal, or `--prompt-file`; each event after that is one `claude -p --resume <session id>` turn with the event as the
  prompt: a line on stdin, an event of `vixtab wait` for the board's open tickets (`--wait`), or a line of `vixtab events`
  (`--events`). No event, no turn. Each turn prints one JSON line on stdout (`seq`, `event`, `answer`, `kind`, `source`,
  `session_id`, `context_tokens`, `error`). When the context (from the session's transcript) reaches `--handover-at`
  (default 120000), the session writes a hand-over note and a new session continues from it. No turn starts at the usage
  limit; a closed resource gate delays a turn up to `--wait-gate`. SIGTERM, SIGINT and `vixtab orchestrator stop` stop it
  cleanly, keeping the event of a stopped turn queued; the next run goes on with the same session (`--new` for a new one).
  `vixtab orchestrator status` shows the session, turns and queue.
- **Jobs offered to your machine, in VS Code.** The extension's watch now runs `vixtab remote watch --json --jobs`, and every
  window reads `offers.json`. Each new offer brings one notification (title, repository) with **Open** (`vixtab remote
  accept`: ticket, worktree on the job's branch, a labeled tab with the job's prompt in the input box, not sent), **Later**
  and **Decline** (an optional reason, then `vixtab remote decline`, which tells the job source once); a marker file per offer
  lets one window show it, once per machine, the focused window first. Offered jobs are listed at the top of the **Remote
  jobs** group until accepted or declined (repository, branch, finish, prompt; Open, Decline and Open on the web on the row).
  New commands **VixTab: Open a remote job offered to run here** and **VixTab: Decline a remote job offered to run here**;
  `vixtab.remote.notify` covers these notifications too. The extension still never reads the token.
- **`remote open` and `remote accept --no-gate`.** Both open the tab even when the resource gate is closed (CPU, RAM, the usage
  limit); without it they stop with exit 6 (`NOT OPENED`). The extension asks *Open anyway* on that refusal, since the
  developer asked for this one tab, as Start orchestrator does.
- **Remote jobs in VS Code.** While a job source is connected, the extension keeps one `vixtab remote watch --json` running
  per machine: the first window that finds none starts it with the new `--parent <pid>` (the watch stops once that window's
  extension host is gone, closed or crashed), restarts it when it exits (5 s, doubling up to 5 min), and another window takes
  over within 30 s when that window closes; the other windows read the jobs cache. The VixTab panel gets a **Remote jobs**
  group: the jobs of the last 14 days with a state icon, result and branch; expanding one shows its summary, commits (short
  SHA, title, files), pull request, tokens, duration, sessions and decisions (`remote show --json`). Each job has **Open
  result** (`vixtab remote open`, asking for a clone to allow when none matches and for folder trust when Claude Code needs
  it), **Open on the web** and **Show log** (an output channel `VixTab: <id>` fed by `remote log --follow` while the job runs).
  A notification comes when a job is `done`, `failed` or `cancelled` (rejected too), or its result becomes `needs-answer`,
  with *Open result* and *Open on the web*; a marker file per change lets one window show it, the focused one first. Setting
  **`vixtab.remote.notify`** (on by default). The extension never reads the token: everything goes through the CLI.
- **`remote open` and `remote accept` open the tab in a window of the clone**, whichever window or terminal runs them: the
  clone's main window, else its ticket windows or a new one (Claude Code opens only sessions of a window's own folder, so the
  caller's window of another project failed with exit 2). **`--trust`** answers Claude Code's folder trust prompt once, like
  `session open --trust`.
- **`vixtab remote open` resumes the job's own session in your tab.** When the job's work session has `transcript: true`,
  `remote open` asks the job source for it (`POST`, then `GET jobs/<id>/sessions/<s>/transcript` every 5 s, at most 3 min;
  gzip with `X-Content-SHA256`, see [docs/remote-protocol.md](docs/remote-protocol.md)), checks the SHA-256, imports it as a
  session of the clone and opens the tab on it, with a pre-filled prompt that says the worktree path changed. Any step that
  fails falls back to the `.vixtab-result.md` tab, with the reason in the output. **`vixtab session import <file.jsonl[.gz]>
  --cwd <folder> --label <label> [--id <uuid>]`** does the import alone: a new session id, `sessionId` and `cwd` rewritten on
  every line, new line uuids (references follow), the title set to the label, the conversation kept in its order (thinking
  blocks included), the runner's metadata left out (title, account, API requests, file backups, costs, modes) and summaries
  of other sessions dropped. The `sdk-cli` entry point of a `claude -p` session becomes `cli`: the Claude Code panel in VS
  Code does not list programmatic sessions, so a tab could not open them. **`vixtab doctor`** imports a sample transcript and
  resumes it with `claude --resume` in a pseudo-terminal (no prompt sent), once per Claude Code version. Checked with Claude
  Code 2.1.332 (Windows): a transcript of another folder, session and account resumes, and a follow-up question is answered
  from its history.
- **Headless questions and resumes: `vixtab session resume <id> [--prompt T]`.** A headless session runs with
  `VIXTAB_HEADLESS=1`, and the `vixtab-ticket` skill ends it right after `vixtab ticket ask`. `vixtab ticket answer <id> "…"`
  then resumes it when the ticket's last session was a headless run that asked: `claude -p --resume <session id> --output-format
  stream-json --verbose` with the answer as the prompt, through the same gate, and prints its `session=` line
  (`resumed=answer`; `--no-resume` only records the answer). `session resume` does the same with any prompt, and
  `ticket claim <id> --takeover` without `--as` resumes the run instead of waiting for a new session. A resume runs in the
  folder its session ran in, on the model and limits of the run it continues. Each run of a name now has a number and its
  own folder, `<home>/headless/<id>/<run>/` (the last 10 are kept); the `session=` line and `session list` show `run=<n>`.
- **A headless run that stops at the usage limit resumes by itself, once.** VixTab sees the stop in the stream's result
  line (or stderr), waits as `vixtab usage wait` does (state `waiting (usage limit)`, `vixtab events` gets `usage_wait`),
  then resumes the run through the gate. A second stop is `failed usage`; `vixtab wait` reports it as
  `exit <id> <code> failed usage`, and runs that VixTab stopped as `exit <id> <code> <how>` (`max-minutes`, `closed`,
  `failed`, `lost`).
- **Runner-side merge: `vixtab ticket finish <id> [--push-branch] [--json] -- <test command>`.** With
  `"headless": { "merge": "runner" }` in `vixtab.config.json` (`VIXTAB_HEADLESS_MERGE`; default `session`), a headless
  session only commits and writes its Answer. `ticket merge` and `ticket done` refuse to run in it (exit 2), its claim
  says the runner merges, and the `vixtab-ticket` skill tells it to end there. The program that started the session runs
  `ticket finish` after it exits: the steps of `ticket merge` (rebase on main, tests after the rebase, push), then those of
  `ticket done`. `--push-branch` pushes the ticket's branch to the remote instead of main, then marks the ticket done. Red
  tests push the ticket's branch anyway and leave main and the ticket as they are (exit 3); a rebase conflict leaves the
  worktree mid-rebase for a session that resolves it (exit 4). `--json` prints `{ result: merged | pushed | tests-failed |
  conflict, id, branch, commits: [{ sha, title, files, added, deleted }] }`, the SHAs as on main after a merge. A branch
  tip on the remote is replaced only by a tip that has all of its changes. `vixtab events` gets `pushed` (`branch`,
  `pushed_to`) and `failed` with `step: finish`. Tab sessions behave as before.
- **`vixtab ticket usage <id> [--json]`: the tokens each session of a ticket used.** Input, output, cache creation, cache
  read and turns, per session and in total. A headless run counts from the `result` line of its `stream.jsonl`; a tab from
  its Claude Code transcript, sub-agent transcripts included (the tabs VixTab opened for the ticket and the ones running
  with its label). Read only; counts, never any text. The JSON shape is in the README.
- **Headless sessions: `vixtab session open <id> --headless`.** A machine without VS Code (a server, a WSL distro, a
  container) runs a ticket the same way a tab does. VixTab starts `claude -p --output-format stream-json --verbose` in the
  background, in the repository, with the line a tab gets, the ticket and `--prompt` as the prompt, and prints
  `session=<uuid> name=<id> pid=<pid> label=<label> mode=headless model=<model> dir=<folder>`. `--model` (else the ticket's
  Model line), `--max-turns` and `--permission-mode` are passed to `claude`; `--max-minutes N` stops the run after N minutes.
  The gate is the tabs' one (RAM, swap, commit, CPU, `sessions.max`, usage limit, `--wait-gate`) plus `headless.max` in
  `vixtab.config.json` (default 2, `VIXTAB_HEADLESS_MAX`; exit 6 when reached); a second run of a name that is alive exits
  5. Each run keeps `pid`, `session_id` (from the stream's `system/init` line), `stream.jsonl`, `stderr.log` and `exit`
  (code and reason) in `<home>/headless/<id>/<run>/`. `vixtab wait` reports `exit <id> <code>`, `vixtab events` gets
  `session_started` (`mode: headless`) and `exit`, and `session list`, `session count` and `vixtab tabs` show the runs.
  `vixtab session close <id>` stops a run by its recorded PID only (its process group on Linux, its job object on Windows)
  and waits for it to exit. `headless.mem` caps each run's memory (on Windows through that job object). Tabs behave as
  before.
- **Jobs offered to run on your machine: `vixtab remote watch --jobs`, `remote accept`, `remote decline`.** A job source can
  offer a job to run on the developer's own machine with their own Claude account (`GET jobs/next`, a long poll that
  returns each offered job after the last one returned; see [docs/remote-protocol.md](docs/remote-protocol.md)).
  `remote watch --jobs [--json]` lists each offered job once (`{"type":"job", …}` lines with `--json`) and keeps them in
  `~/.cache/vixtab/remote/offers.json`; it starts nothing. `remote accept <id>` creates the ticket `<id>` in the matching
  clone with the job's prompt as its request, claims it on the job's branch from `<remote>/<base>` and opens a tab labeled
  `<prefix>-<id>` with the prompt pre-filled (not sent) and how to finish (`merge`, `pr` or `push-branch`). While the tab
  lives, `remote watch` reports `busy` and `idle`, `merged` with the commits, `pushed`, `usage` (the token totals of the tab's
  session and its sub-agents) and `closed`. `remote decline <id> [--reason "…"]` reports `declined` once. `remote status`
  lists the offered jobs.
- **`vixtab heavy` caps memory without a systemd user session too** (WSL, containers, system services), where it used to
  run uncapped. Inside a cgroup v2 subtree delegated to vixtab's user (a systemd system service with `Delegate=yes`, a
  container with a writable cgroupfs), each run gets a child cgroup with `memory.max` and moves itself into it before the
  command starts; the service's own processes move into a leaf `vixtab-service` once, as cgroup v2 requires. Otherwise
  `prlimit --as` limits the address space of each process at twice the cap, a weaker cap that `heavy` and `doctor` name
  as such. As root without a user manager, the system manager's `systemd-run --scope` is used. `vixtab doctor` reports the
  kind (`systemd user scope`, `cgroup v2`, `prlimit`, `none`): OK for a cap on the whole run, a warning for `prlimit` and
  `none`. New settings: `heavy.cap` (`auto`, `systemd`, `cgroup`, `prlimit`, `none`; `VIXTAB_HEAVY_CAP`) forces or turns
  off the mechanism, and `headless.mem` (`VIXTAB_HEADLESS_MEM`) caps headless runs the same way. Hosts with a systemd user
  session behave as before.
- **`vixtab remote`: follow jobs that a job source runs elsewhere, and open their results here.** A job source is a web app
  that runs jobs for you on another machine; [docs/remote-protocol.md](docs/remote-protocol.md) is the protocol it implements
  (`updates` long poll with a cursor, job detail, log pages, `opened`/`closed` events; bearer token, JSON). `remote connect
  <url>` reads the token from stdin (not shown when typed), checks it with one call and stores it in `~/.vixtab/remote.json`,
  readable by the current user only (mode 600; on Windows an ACL for that user only); no command prints or logs it.
  `remote status [--json]`, `remote disconnect`. `remote repo add|list|remove` lists the local clones jobs may open; a job's
  repository is matched to a clone by its git remote URL (https and ssh alike, with or without `.git`). `remote watch
  [--json]` runs once per machine (a second one exits 5 with the first one's PID), stores its cursor after each answer so a
  restart gets what it missed, backs off from 5 s to 5 min on errors, and keeps the jobs of the last 14 days in
  `~/.cache/vixtab/remote/jobs.json` for other programs. `remote show <id> [--json]`, `remote log <id> [--follow]`.
  `remote open <id> [--no-tab]` creates and claims the ticket `<id>` in the matching clone on the job's branch (from its last
  commit when it was merged), writes `.vixtab-result.md` in the worktree (state, summary, commits, last 50 log lines; ignored
  by git there) and opens a tab labeled `<prefix>-<id>` with a prompt pre-filled; the job source hears `opened`, and
  `closed` when that tab closes. HTTPS only (http for localhost), no redirects followed.
- **`vixtab events [--since <seq>] [--follow] [--json]`: machine-readable events.** Every change of a ticket or session
  appends one JSON line to `<home>/events.jsonl`: `{ seq, at, type, id, … }` with the types `claimed`, `session_started`
  (`session_id`, `model`, `mode`), `ask` and `answered` (the question's number), `merged` (`branch`, `commits` with their
  SHAs on main), `pushed` (`branch`), `done`, `failed` (`step`, `reason`: `conflict`, `tests-failed` or `error`), `exit`
  (`code`) and `released`. A program that reports progress to another system reads this instead of the board's markdown.
  Appends from several processes hold a short lock, so `seq` grows by 1 with no gap or duplicate. The file rotates at
  10 MB, keeping 1 older file (`events.1.jsonl`); `--since` and `--follow` read across both. An event that cannot be
  written prints a warning; the command itself goes on.
- **`vixtab doctor --headless` and `vixtab status --headless`** for a runner without VS Code (chosen automatically when
  VS Code is not installed). They skip the extension, tab, trust and skills checks, which do not apply there, and check
  instead: the `claude` CLI runs (`--version`), it is logged in (the usage reading works), the board and worktree folders
  are writable, `git fetch` from the remote works, and the cap kind of `vixtab heavy`. Exit code 0 only when every check
  passes, also with `--json`. `VIXTAB_CLAUDE_BIN` may be a wrapper that runs `claude` as another OS user (`sudo -u`,
  `runuser -u`, `su - <user> -c`): doctor runs it and reports that user, and the CLI VixTab starts keeps the `VIXTAB_*`
  variables the wrapper may need. Output with VS Code installed and without `--headless` is unchanged.
- **Ticket ids and branches from another system.** `vixtab ticket new "<title>" --id JOB-12` keeps an id given by another
  system (a capital letter, capitals or digits, `-`, a number) instead of the next `T-NNN`; an id already on the board, or
  claimed on this machine, exits 5. Board rows, After lists, `ticket list`, `wait` and tab labels (`VE-JOB-12`) take such
  ids; the own numbering ignores them. `vixtab ticket claim JOB-12 --branch job/abc-12 --from origin/dev` puts the worktree
  on that branch: continued from the remote's branch of that name when there is one (earlier work goes on), else a new
  branch from `--from` (a branch or commit; `<remote>/<b>` is fetched first) instead of `main`. The branch is recorded with
  the claim, and `merge`, `done` and `release` use it. An outside id gets a stable port number from 1000 to 9999.
- **`claim --takeover` continues a worktree that `release` kept** (one with unmerged work). It was refused, because the
  release had removed the claim.

## 0.10.0 — 2026-11-22

- **Opening a tab no longer takes minutes: no window is asked any more.** Measured on a machine with 20 registered VS Code
  windows: one `session open` held the project's open lock for 5.5 minutes, nearly all of it spent asking windows for their
  tabs, one after the other, 60 s each, while 7 of them never answered. Now each window keeps its own count: the extension
  writes its Claude tabs (count, labels, layout, its tab cap) to `~/.cache/vixtab/window-tabs/<pid>.json` at every tab
  change, after every open and close, and every 15 s. `session open`, `session close`, `session count` and
  `tab windows` read those files, plus the tabs other openers are about to put in each window. A window that still runs an
  older extension (until it is reloaded) is counted from its processes: every Claude tab runs a CLI below the window's
  extension host. A window whose file stopped beating, or whose last command timed out, gets no new tab. The window still
  counts its tabs once more right before it opens one. Registrations whose pid now belongs to another process (a window
  that closed without removing its file) are ignored, and finding the caller's window no longer lists every process (3 s on
  Windows, now under 0.1 s). `tab windows` over 12 windows: 0.65 s.
- **Openers work side by side.** The `session-open` lock now covers only the resource gate and the RAM reservation, a few
  seconds. Creating the session (with its model turn), choosing the window, opening the tab and waiting for its CLI run
  outside it. One label is opened by one command at a time (exit 5 otherwise), each window still counts its tabs right
  before opening one, and a new ticket window opens under its own lock after one more look, so openers side by side do not
  each open one. Openers wait in line first come, first served, wake as soon as the lock is free and say their place and who
  holds it. `--wait <s>` sets how long (default 600; it was a fixed 180).
- **`--wait-gate[=<s>]`.** When RAM, swap, commit or CPU is short, `session open` waits for the gate to open (default
  15 minutes, checked every 10 s) instead of exiting 6. The usage limit still exits 6 at once.
- **Several tickets in one command.** `vixtab session open T-001 T-002 T-003` opens them all, up to `--parallel 3` at a
  time, prints one `session=` line per tab and `batch: opened=… not_opened=…`. The orchestrator skill now opens every
  ready ticket this way, in the background, with no sleep-and-retry loops.
- **`vixtab session queue`** shows who checks the gate now and what it waits for, who is in line, the tabs being opened and
  their step, how long recent opens took, and the windows that do not answer. `--timings` prints how long each step took;
  the tab history keeps the same numbers.
- **Interrupted opens.** Exit 5 (label already open) also prints the tab's `session=… existing=yes` line when it is this
  project's tab, so a caller that was stopped in the middle of an open can carry on with it.
- Locks recognize an owner whose pid now belongs to a younger process (Windows reuses pids quickly) and take them over.

## 0.9.1 — 2026-11-09

- **Session labels carry the project's prefix.** `vixtab session open T-001` now labels the tab `VE-T-001` in a folder named
  `Vixtab-extension`: the prefix is `sessionPrefix` in `vixtab.config.json` (or `VIXTAB_SESSION_PREFIX`), by default the
  initials of the folder name's words (`my-web-app` → `MWA`) or the first 3 letters of a one-word name (`recipes` → `REC`).
  Two projects with a ticket `T-001` no longer open tabs with the same name, and `vixtab session close <id>` only searches the
  windows of its own project, so it never closes another project's tab. Pass the bare id as before (`session open T-001`,
  `session close T-001`); a full label is accepted too, and tabs opened by 0.9.0 (bare `T-001`) are still found. The
  *Start orchestrator* button opens `VE-Orchestrator`. Exit 5 says when the label is held by another project.
- **RAM gate as a share of RAM in use: 92 %.** A new tab opens while RAM in use, counting the RAM reserved for tabs opened in
  the last 90 s, stays at or below `sessions.maxRam` (default 0.92; `92` works too; `VIXTAB_MAX_RAM`). It replaces the old
  default of free RAM ≥ total/8 (4–16 GB); an explicit `sessions.minFreeRamMB` still sets a fixed amount instead. The reason
  reads `RAM in use 93% > 92%`, and the gate line shows `ram=<n>%`.

## 0.9.0 — 2026-10-29

- **Usage guard for your Claude plan.** VixTab reads the usage of the account Claude Code is logged in with, the numbers of
  `/usage`: the 5-hour session, the week (all models), the week of single models and extra usage, each with its reset time.
  It uses the login Claude Code already keeps on the machine (`<claude dir>/.credentials.json`) and never refreshes or
  rewrites it; reading costs no usage, and nothing else needs to be installed. New commands: `vixtab usage [--json]`,
  `vixtab usage limit [<percent>]`, `vixtab usage wait` (sleeps until the account is below the limit, then exits) and
  `vixtab watch usage` (exits with `ALERT usage: …` when the 5-hour session or the week reaches the limit; it reads every
  240 s, every 120 s within 10 points of the limit). One reading is shared by every project and window (cached in
  `~/.cache/vixtab/usage.json`); the server rate-limits readings, so after a failure VixTab waits 1 to 15 minutes before
  asking again and shows the last reading (at most 15 minutes old), marked as such.
- **Usage limit setting.** *VixTab: Usage Limit* (`vixtab.usageLimit`, default 96 %), kept in `~/.vixtab/config.json` for
  every project on the machine (`VIXTAB_USAGE_LIMIT` overrides it). The orchestrator skill starts `vixtab watch usage` with
  `vixtab watch ram`; on an alert it pauses: no new tabs, each ticket tab closed without releasing its ticket (still ⏳ DOING,
  the work stays in its worktree), a handover note on the board, then `vixtab usage wait` in the background, and it reopens
  each ticket with `claim --takeover` once the limit has reset. `session open` exits 6 with `usage: …` while the account is
  at the limit; `session count` and `doctor` show the usage. An unknown usage (no claude.ai login, no network, an expired
  access token) never blocks anything.
- **Claude usage in the panel.** A **Claude usage** row shows `5h n % · week n %` (yellow within 10 points of the limit, red
  at it), the reset times and the account in its tooltip; click it (or *VixTab: Show Claude usage*) to read it again.

## 0.8.1 — 2026-10-26

- **Max tabs per window, in the settings.** New setting *VixTab: Max Tabs Per Window* (`vixtab.maxTabsPerWindow`, default
  6): the most Claude tabs VixTab opens in one VS Code window, the orchestrator's tab included. Ticket windows now take 6
  tabs too (they took 5). Each time a tab opens, VixTab counts the Claude tabs every window holds at that moment, so closed
  tabs free their place and tabs you opened yourself count; the chosen window counts once more right before opening, and
  VixTab chooses again if it filled up in between. A full window is never used: in `columns` mode, with
  `VIXTAB_EXT_HOST_PID`, or when no ticket window can open, `session open` exits 6 (queue the ticket) instead of adding a
  column. *Start orchestrator* (`--here`) ignores the cap. `"tabs"` `inWindowMax` / `perWindowMax` in `vixtab.config.json`
  still override the setting for one project. `vixtab session count` prints `claude_tabs=<n>/<cap>` for each window.

## 0.8.0 — 2026-10-25

- **Model per ticket.** `vixtab ticket new … --model <m>` writes a `- **Model:** <m>` line, and `vixtab session open <ID>
  [--model <m>]` opens the tab on that model (`--model`, else the ticket's Model line, else your default). `<m>` is an alias
  (`sonnet`, `opus`, `haiku`) or a model id. The model is set for that session only: the bootstrap CLI runs with `--model` and
  answers one short prompt, and Claude Code keeps a resumed session's model. No settings file changes. `session open` prints
  `model=<m>` or `model=default`; the orchestrator skill gives `--model` only to clearly simple tickets.
- **The ticket board is private.** `vixtab init` creates it in `<home>/board` (next to the ticket worktrees, by default
  `<repo>.vixtab/board`): a local git repository whose history records every claim, question, answer and status change, never
  pushed. The config goes to `<home>/vixtab.config.json`; a `vixtab.config.json` in the repository is still used when there
  is one. Nothing is committed in the project and only code reaches `<remote>/<branch>`. `--push` is ignored. Sessions write
  their Answer in the ticket file on the board (claim prints its path) and `ticket done` commits it. Boards already on the main
  branch keep working there, with a warning (also in `vixtab status` and `vixtab doctor`) until `vixtab board migrate` moves them.
- **Tabs overview.** The VixTab panel has a **Tabs** section: every Claude tab running on this machine, in every project,
  grouped by VS Code window (main or ticket window, number of Claude tabs, renderer load with ⚠ from 90 %), each with its
  state (busy, idle, asking) and for how long, its ticket's status and the model VixTab opened it on; a summary line from the
  resource gate (free RAM, CPU, can a new tab open); and *Finished and closed*, the tabs VixTab opened that have closed (last
  50, collapsed, with *Clear*). It refreshes every 5 s while the panel is visible, renderer load at most once a minute. New
  command `vixtab tabs [--json] [--load]` (and `tabs clear`); `session open` and `session close` record each tab in
  `~/.cache/vixtab/tabs.jsonl`.
- **`vixtab board migrate [--dry-run] [--keep-on-main] [--force]`** moves a board made by 0.7.0 or older (`tickets/` and
  `vixtab.config.json` on `<remote>/<branch>`) into the private board: every file is copied into `<home>/board` in one
  "import from <remote>/<branch> at <sha>" commit, the config into `<home>/vixtab.config.json`, then one commit on the main
  branch ("Move the VixTab board out of the repository") removes both. It is refused while a ticket is ⏳ DOING or ❓ ASK, runs
  under the merge lock, and a second run has nothing to do. The files stay in the remote's git history; VixTab never rewrites
  it. `vixtab board path` prints the board folder and `vixtab board write <name> --file F` commits an extra file there; the
  orchestrator skill writes its HANDOVER.md that way and migrates an old board before dispatching when nothing is in flight.
- The extension icon has a transparent background: only the window shape shows in the Extensions view.
- `vixtab wait` never reports `ready <id>` before the `done` of the watched ticket that unblocks it (a done marker written
  while a pass was reading the board could cause that), and it also waits until every other ticket in the After list has
  finished `ticket done` on this machine. Folders spelled with Windows 8.3 short names (`C:\Users\RUNNER~1\…`) now match
  their long form.
- `vixtab ticket merge`, `vixtab heavy` and `vixtab lock` accept the command after `--` as one quoted line
  (`-- "bun run typecheck && bun test test/"`): it runs through bash with pipefail instead of failing with `ENOENT`.

## 0.7.0 — 2026-10-25

- **The extension is now `vixagent.vixtab`** (VixAgent brand), in the Marketplace and in *Settings ▸ Extensions*
  (`@ext:vixagent.vixtab`). Up to 0.6.0 it was `phanthaitrung.vixtab`. VS Code sees a new extension, so the old one is removed:
  `vixtab setup --extension` (and the one-line installers) uninstall it; in a window that still runs it, the new one removes it,
  stays inactive and offers *Reload Window*, so the two never answer the same commands. Settings (`vixtab.*`) are kept.
- `vixtab status` and `vixtab doctor` name the extension and warn while `phanthaitrung.vixtab` is still installed. Installed
  versions are read from VS Code's own list (`extensions.json`), not from folders VS Code leaves behind until a restart.

## 0.6.0 — 2026-10-25

- **No folder-trust prompt.** VixTab creates sessions only for folders open in a VS Code window where it runs — VS Code
  runs extensions only in workspaces it trusts, and the Claude Code tab there has no trust prompt of its own. The short bootstrap
  CLI (it only types `/rename` and `/exit`) now starts with Claude Code's `CLAUDE_CODE_SANDBOXED` switch instead of stopping at
  *Do you trust the files in this folder?*. Nothing is written to `~/.claude.json`. `--trust` remains for other folders.
- **The orchestrator's own window first.** A new tab goes into the orchestrator's window until it holds 6 Claude tabs (new
  columns up to 3, then stacked in the last column); then into the ticket window with the fewest tabs (5 each); a new ticket
  window opens only when every existing one is full. New settings `inWindowMax` (6) and `columnsMax` (3) in `"tabs"`.
- **Ticket windows close themselves** as soon as they hold no Claude tab, however the tabs were closed (by VixTab, by hand, by
  Claude Code), 5 s later, never while a tab is being opened in them.
- `vixtab doctor` reports folder trust from VS Code instead of warning about the CLI prompt.

## 0.5.1 — 2026-10-24

- Ticket windows say which project opened them: the title is `[<project>] VixTab tickets N — …` and the workspace file
  `<project>-tickets-N.code-workspace`.
- Upgrading while an orchestration runs: `vixtab setup` no longer stops when an earlier, renamed copy of the program is still
  running (Windows cannot delete it); it is left for the next upgrade.
- `vixtab status` in a folder that is not a git repository says whether its sessions see the skills, and that a board needs git.
- `ticket done` writes its done marker last, after the worktree is removed, so `vixtab wait` reports `done` (and the orchestrator
  closes the tab) only when the session has nothing left to clean up; `ready` events never come before the `done` that causes
  them (a race seen once in CI-like runs).

## 0.5.0 — 2026-10-24

- **VixTab in the Activity Bar.** A VixTab icon in VS Code's left bar, like Claude Code's, opens the VixTab panel: *Start
  orchestrator*, whether this project can use VixTab (and the skills version) or a one-click set-up, the board's tickets with
  their status (click one to read it; refreshed every minute while the panel is open), versions, playground, doctor, settings.
- **`vixtab status`**: is VixTab set up for this project, and which versions — the CLI (this program and `~/.vixtab/bin`), the
  VS Code extension (installed, and what each open window runs; a window keeps its version until reopened), the skills (scope,
  copies, version) and the board. `--json` for scripts. In VS Code: *VixTab: Show status*, and the VixTab button's tooltip.
- Every installed skill file carries the version that wrote it (`<!-- vixtab-managed v0.4.1: … -->`).

## 0.4.0 — 2026-10-24

- **Choose where VixTab applies: every project (default) or only the projects you choose.** The skills scope is saved in
  `~/.vixtab/config.json` and kept by later setups and upgrades.
  - Every project: the skills live in `~/.claude/skills`; any Claude Code session on the machine can use VixTab.
  - Only chosen projects: the 0.3.1 behaviour — the skills go into `<repo>/.claude/skills` (kept out of git) of the
    repositories where you click VixTab or run `vixtab init` / `vixtab skills install`.
  - Choose it in the first-run notification, in *Settings ▸ VixTab: Skills Scope* (applies at once), with
    `vixtab skills scope global|project`, `vixtab setup --scope …`, or `VIXTAB_SKILLS_SCOPE` for the one-line installers.
  - `vixtab doctor` and `vixtab skills status` report the scope and check the matching copies.
- The orchestrator skill no longer starts on its own from a general word such as "orchestrator" or "parallel": Claude asks
  whether you mean VixTab.
- The scripted playground demo installs no skills; the end-to-end test runs with an isolated Claude config.

## 0.3.1 — 2026-10-24

- **VixTab is per project.** Up to 0.3.0, `vixtab setup` put the skills in `~/.claude/skills`, so every Claude Code session of
  every project on the machine listed them, and a session in an unrelated project could pick VixTab up on its own. Now:
  - `vixtab setup` installs only the CLI, and removes the user-level copies older versions left (only files that carry the
    VixTab marker; a copy you edited is kept). `--global-skills` restores the old behaviour, for those who want it.
  - The skills go into the repository being orchestrated, `<repo>/.claude/skills/vixtab-*`, kept out of git through
    `.git/info/exclude`: the VixTab button, `vixtab init` and `vixtab playground create` do it; `vixtab skills install
    [--commit] | remove [--global] | status` by hand.
  - `vixtab doctor` checks the repository's skills and warns about user-level copies.

## 0.3.0 — 2026-10-24

- **Sessions wait for each other, only when they must.** A ticket's After list is now enforced: `ticket claim` refuses
  (exit 8) while an After ticket is not ✅ DONE (`--ignore-after` overrides); `vixtab ticket ready` lists what can start and what
  the others wait for; `vixtab wait` reports `ready <id>` the moment a ticket's last dependency is done. A ticket session can wait
  for another ticket by itself (`vixtab wait --as T-005 T-003`). The playground demo checks all of it (19 checks).
- Orchestrator skill, from a real run on Windows: restart the waiter before handling events; handle several events per wake-up;
  dispatch on `ready`; a second `/vixtab-orchestrate` during a run is a status request, never a second dispatch; at the end stop
  `watch ram`, pull and run the tests on the result. The board folder is named explicitly.
- Extension page and README: a tour of every feature, with a new hand-drawn figure of the ways sessions wait for each other.
- Windows: answering Claude Code's folder-trust prompt with `--trust` works. ConPTY repaints only the cells that change, so the
  pointer position cannot be read back from later redraws; VixTab now reads the option order from the first drawing and presses
  the arrow key the right number of times.
- Release builds run on Windows as well as Linux: Bun runtimes for cross-compiling are downloaded from npm and checked against
  the registry's sha512 (`bun build --compile` could not extract Linux runtimes on Windows); `.tar.gz` archives are written by
  the build script with proper modes (the Linux program keeps its executable bit when built on Windows); no `zip` needed.
- x64 builds use Bun's baseline runtime (CPUs without AVX2 too). `install.sh` marks the program executable.

## 0.2.0 — 2026-10-24

- **Ticket windows.** All Claude tabs of one VS Code window share one renderer thread (14 visible columns: 102 % of a core,
  every session frozen; 7 stacked tabs: 91 %). New `"tabs"` policy: `auto` (default — 3 columns next to the orchestrator,
  then ticket windows with 5 stacked tabs each), `windows`, `columns`. Ticket windows open from
  `<repo>/.vixtab/windows/tickets-N.code-workspace` (inside the trusted repo, excluded from git). `session close` finds tabs in
  every window; a ticket window closes itself after its last Claude tab; `session count` lists windows, their Claude tabs and the
  busiest renderer thread; `tab join`, `tab new-window`; `VIXTAB_ORCHESTRATOR_WINDOW` for driving VixTab from outside VS Code.
- Test commands always run with `pipefail` (`bash -o pipefail`; Ubuntu dash has none); `-- bash -c …` / `-- sh -c …` too.
- Worktree removal on Windows: leaves the worktree first, stops processes again between attempts (15 tries), unlinks leftover
  junctions without following them, keeps real files and reports them.
- `session open` waits up to 45 s for the tab Claude process on a busy machine.

## 0.1.0 — 2026-10-24

First public release.

- Ticket board on the main branch: `ticket list/new/show/claim/merge/done/release/ask/answer/overlap`; atomic locks, one
  worktree and branch per ticket, serialized merge queue with tests after rebase, status written after rebase, board-only edits
  committed with git plumbing.
- `session open/close/count/list` and `tab layout/even/open/close/windows`: fresh labeled Claude Code tabs in their own column,
  created without a model turn; resource gate (free RAM with reservation, swap, commit, CPU) instead of a fixed cap.
- `wait`: background waiter with `done`, `ask`, `rebase` and `gone` events, per-orchestrator state.
- `heavy` (elastic memory-capped slots: cgroup scope on Linux, Job Object on Windows), `watch ram`, `procs`, `lock`.
- `setup`, `doctor`, `init`, `playground` (sandbox + scripted demos), Claude Code skills `vixtab-orchestrate` and `vixtab-ticket`,
  Claude Code plugin manifest.
- VS Code extension `phanthaitrung.vixtab`: file-command bridge, status-bar button, set-up and playground commands; tab actions
  run one at a time; an empty tab opened instead of the session is detected and retried.
- Linux (x64, arm64) and Windows (x64) builds with the runtime included.
