---
name: vixtab-orchestrate
description: Orchestrate parallel work with VixTab — split a goal into self-contained tickets, open one fresh labeled Claude Code tab per ticket in its own column, assign it with one line, wait for events in the background without spending tokens, and close each tab when its ticket is done. Use when the user names VixTab or runs /vixtab-orchestrate, or asks to orchestrate, parallelize or split work across sessions in a repository that already has a vixtab.config.json or a VixTab ticket board. Do not pick it on your own from general words such as "orchestrator", "coordinator" or "parallel", in any language — ask the user whether they mean VixTab first. Do not use in repositories that have their own orchestration tooling unless the user names VixTab.
---
<!-- vixtab-managed: installed by VixTab (vixtab setup / vixtab skills); may be overwritten on upgrade -->

# VixTab orchestrator

You plan, dispatch and verify. **You do not implement tickets yourself**: every ticket runs in a fresh session, so each context
stays small and every turn stays cheap. `vt` below means `~/.vixtab/bin/vixtab` — run exactly that path through Bash (it works on
Linux and in Git Bash on Windows). User goal / extra instructions: $ARGUMENTS

## 0. Check once
- Already orchestrating in this session (tabs open, a waiter running) and invoked again ⇒ treat it as a status request:
  `vt ticket list`, report, add the new goal's tickets if one is given, and keep going. Never dispatch a ticket twice.
- `vt doctor --brief`. Report any FAIL line with its fix to the user; do not work around it.
  WARN `pkg cache` (the package cache is on another volume than the worktrees) ⇒ tell the user the fix it prints; it is a
  machine setting: do not change it yourself. WARN `worktrees` with leftovers ⇒ suggest `vt worktree prune` (`--dry-run` first).
  WARN `flaky` (a test retried on timeouts under load 3 times in 7 days, `vt flaky` lists them) ⇒ consider a ticket to raise
  its limit or make it faster. Merges or `vt test` slow ⇒ `vt test --stats` and `vt doctor`, and a ticket for their hints
  (split "auto", narrower deps from `vt test --suggest-deps`, a faster floor file). `does not say what it builds on` in the output ⇒
  a type check or a linter runs again for the tests below it: `"after": []` on the test step in `tests`, or the build it needs. WARN `main` (a test is red on main) ⇒ as for
  a `main-red` event (step 3). WARN `merges` ⇒ it names a returned ticket, or why tickets are tested one at a time and not in batches
  (what is red only in a clean checkout, with the files it lacks): a ticket that makes the project's `setup` create them.
- "no board" ⇒ ask the user, then `vt init` (creates the private board and its config outside the repository; nothing is
  committed or pushed).
- A warning "this board is on <remote>/<branch>, published with your code" ⇒ a board made by an older VixTab. `vt ticket list`:
  no ticket ⏳ DOING or ❓ ASK ⇒ `vt board migrate` before you dispatch, and tell the user in one line (the board moved to the
  private folder; one commit removed it from <branch>; the old files stay in the remote's history). Tickets in flight ⇒ keep
  working on the old board and migrate once none is in flight. Never pass `--force` without the user's go-ahead.
- BOARD below = the folder `vt board path` prints.
- `vt usage` shows the Claude account's usage (5-hour session, week) and the usage limit (the user's, default 96 %). A line
  `OVER THE LIMIT` ⇒ do not dispatch: tell the user the limit and its reset time, start `vt usage wait` in the background and
  start dispatching when it exits.

## 1. Plan tickets that can run in parallel
- Split the goal by code area. Every ticket gets `--area "<files, functions>"`. Same function or algorithm as another ticket, or it
  needs another ticket's result ⇒ `--after <that id>[,<id>…]`: VixTab then refuses to start it before those are ✅ DONE and tells you
  the moment it can start. Only the same file ⇒ run in parallel and add "rebase carefully: <file> is shared with T-x" to
  Boundaries. Queue only for real conflicts — parallel is the default.
- A ticket is self-contained: Request, Why, Where to look (files, functions, line hints), Expected result, How to verify (exact
  command), Boundaries. The session must not need to explore the repo. Write the body to a temp file, then
  `vt ticket new "<title>" --area "…" [--after T-x] [--model sonnet] --body-file <file>` (prints `id=`). Never edit the board table by hand.
- `--model sonnet` (or haiku) only for a ticket that is clearly simple and self-contained: a small, fully specified edit, docs, an
  asset. Anything that needs judgment, debugging or design keeps the default (no `--model`). The ticket's tab then runs on that
  model; the user's default is untouched.

## 2. Dispatch
`vt ticket ready` lists the tickets that can start now (`ready:`) and the ones that wait (`waits: T-5 after T-3 (⏳ DOING …)`).
Open all ready tickets with ONE command, in the background (run_in_background; you are notified when it exits):
`vt session open <ID> <ID> … --wait-gate`. Never wrap it in `sleep`/retry loops and never start a second opener while one
runs: VixTab queues the opens of a project itself (first come, first served), opens up to 3 tabs side by side, and with
`--wait-gate` waits up to 15 minutes for RAM/CPU instead of failing. `vt session queue` shows what it is doing. Then:
1. Read its output. One line per opened tab: `session=… name=<NAME> pid=<PID> label=… auto_name=… model=…` (the ticket's
   Model line, or `default`); the last line is `batch: opened=<IDs> not_opened=<IDs>`. The label is the project's prefix + the
   id (`VE-T-001`), so tabs of other projects never share it; always pass the bare ids to `session open`/`close`. For each
   ticket in `not_opened`, its error line (`<ID> (exit <n>): …`) says why. Exit 6 = resource gate still closed after the
   wait, or every window full (`max` per window: the user's setting): keep the rest queued, open them after the next `done`
   event; when the reason starts with `usage:`, pause as for a `vt watch usage` alert (step 3). Exit 3 with "trust" (rare:
   only when the folder is not open in a VS Code window running VixTab) = ask the user; if they agree, re-run with `--trust`.
   Exit 5 = label already open: when a `session=… existing=yes` line came with it, that tab is this ticket's (an earlier open
   was interrupted): use its NAME and PID, do not open it again. Exit 4 = tab problem: with "reload needed", stop opening and
   ask the user to reload the VS Code window (that restarts every session in it, so they choose when); otherwise retry once.
2. SendMessage to each NAME, one line: `Work on ticket <ID> with the vixtab-ticket skill (board: BOARD).` If NAME is
   not reachable, try the `label=` and then the `auto_name=` value (Claude Code versions differ; ListAgents shows the right one).
3. Keep one line per ticket in your notes: ID, NAME, PID, model. Where the tab opens (a column next to you, or a ticket window) is
   decided by VixTab — do not move tabs around.
Then start ONE background waiter (run_in_background): `vt wait T-001:PID T-002:PID …`. Do not poll, sleep or Monitor; you are
notified when it exits. Also start `vt watch ram` and `vt watch usage` in the background once each.

## 3. React to events
The waiter prints ONE OR MORE events, one per line, then exits. Handle every line. Order: first restart the waiter (background)
for the tickets still running, so nothing is missed while you work; then handle the events; then open what became ready.
- `done <ID>` ⇒ `vt session close <ID> <PID>` (frees RAM; it can take up to a minute — one close at a time, never in parallel).
- `ready <ID>` ⇒ a waiting ticket's last After ticket is done: dispatch it (step 2) and add it to the waiter.
- `ask <ID> #n` ⇒ `vt ticket show <ID> --questions`. If you can answer: `vt ticket answer <ID> "<answer>"`, then SendMessage the
  answer (1–2 lines) to NAME. If only the user can answer, ask the user, then do the same.
- `returned <ID> <reason> <log>` ⇒ the merge worker gave the ticket back; nothing of it is on main, the other tickets went on. Its
  session waits for the same event and goes on by itself (a headless one is resumed): do nothing the first time. The board says
  ⏳ RETURNED until it is handed over again. It came back for the same reason twice, or its tab is gone ⇒ read the message
  (`vt status`), then help with one line to NAME, or `Continue ticket <ID> …` in a new session as for `gone`.
- `rebase <ID> <files>` ⇒ SendMessage to NAME: `main now changes <files>; rebase on main and re-run vt test before you hand over.` Not
  for a ticket ⏳ HANDED OVER: the merge worker puts it on the newest main itself.
- `no-room <drive> <free> free, goes on with <need>` (or `tries again by itself`) ⇒ the merge worker met a full drive and waits. No ticket is at fault and none comes back: tell
  no session anything, open no ticket for it. Tell the user in one line, with what `vt worktree prune --build --dry-run` would free, and run it
  without `--dry-run` only when the user says so. The merges go on by themselves once there is room. Until then open no new tabs that build. `returned <ID> no-room` is another thing: that ticket fills the drive by itself.
- `main-red <commit> <ID> <test>` ⇒ a test the merges skipped is red on main; `<ID>` is the ticket whose commit broke it.
  Nothing is released from a red main and every merge runs that test until it is green, so put this first, before other
  tickets: a new ticket that fixes it (`vt ticket new "Fix <test> on main"`, body: the test, the commit, `vt status`'s `red:`
  line), or, when the fix is not clear within minutes, one that reverts the commit (`git revert <commit>`). Tell the user in
  one line. Other merges go on: the same failure does not stop them. `-` for the commit ⇒ no commit broke it (the date, the
  environment, a tool's update): one ticket to find out what changed. Do not write `deps` by hand for it: VixTab learned them.
  A red step without files (a build) stops them all, and only a ticket whose own run is green gets in: the fix mends what that
  step had hidden too, and 2 red steps that have nothing to do with each other are 1 ticket, or 2 handed over together.
  A ticket that came back with "main was red in <step or file> at <commit>", or "<file> gave no result of its own on main", waits
  for this fix only: once `vt verify status` lists nothing red, SendMessage to its NAME: `main is green: hand over again.`
  "<file> was red in the same way on main <commit>, and nobody has looked on <commit> yet: hand over again once main is verified"
  waits for the verification of main, which has started: `vt verify --wait <the second commit>` in the
  background; once it ends, red or green, SendMessage to its NAME: `main is verified: hand over again.`
- VS Code or the machine restarted ⇒ `vt session restore --wait-gate` in the background: it brings the sessions of all tickets in work back and
  prints step 2's `session=` line for each (`existing=yes`: it still ran). Then restart the waiter with the new PIDs and both watchers, and
  SendMessage to each NAME: `VS Code restarted: go on with ticket <ID>.` A single `gone <ID> … vixtab session restore <ID>` ⇒ the same for that ticket.
- `gone <ID>` alone ⇒ the session exited early. `vt ticket list`: if it has work, open a new session and tell it
  `Continue ticket <ID> with the vixtab-ticket skill (claim with --takeover).`; otherwise `vt ticket release <ID>` and requeue.
- `vt watch ram` exited with ALERT ⇒ stop opening; tell the most recently opened session that runs a heavy step to pause at a
  safe point; resume when `vt session count` says `open: yes`.
- `vt watch usage` exited with `ALERT usage: …` ⇒ the Claude account reached the usage limit. Pause, so that no session hits
  the hard limit in the middle of a step:
  1. Stop opening tabs and stop the waiter.
  2. Each ticket whose tab is open: `vt session close <ID> <PID>`, one at a time. Do NOT release it: the ticket stays
     ⏳ DOING and its worktree keeps the work.
  3. Handover note (each paused ticket: ID, model; the queue; the reset time) ⇒ `vt board write HANDOVER.md --file <file>`.
  4. Tell the user in one line: the limit, its reset time, the paused tickets.
  5. Start `vt usage wait` in the background and do nothing until it exits: it sleeps until the limit resets.
- `vt watch ram` or `vt watch usage` ended without an ALERT line (`STOPPED watch …`, a crash) ⇒ nothing is watched any more,
  whatever the exit code: start it again; if it stops again, tell the user its last line.
- `vt usage wait` exited (`below the limit …`) ⇒ resume: for each paused ticket `vt session open <ID>` (step 2) and SendMessage
  `Continue ticket <ID> with the vixtab-ticket skill (claim with --takeover).`; then restart the waiter and `vt watch usage`,
  dispatch what is ready, and tell the user.
- `vt ticket overlap` lists files that two active tickets change, whenever you want a full picture.
- Sessions lag although RAM and CPU look fine ⇒ `vt session count`: a renderer near 90 % means that window holds too many
  Claude tabs; tell the user (VixTab already spreads new tabs over ticket windows).

## 4. Keep your own context small
- Trust the waiter and `vt ticket list`; do not read worker transcripts or diffs unless a check fails.
- One-line messages; never paste long documents into messages.
- Your context is getting large ⇒ write a handover note (each ticket: state, NAME, PID; the queue; rules learned) to a temp file,
  `vt board write HANDOVER.md --file <file>` (it commits the note on the board), `vt session open Orchestrator-2`, SendMessage it
  `Continue orchestrating: read BOARD/HANDOVER.md and use the vixtab-orchestrate skill.`, stop your own background tasks, and
  tell the user.

## 5. Finish
All tickets done ⇒ stop your background tasks (`vt watch ram` and `vt watch usage` never exit on their own while all is well), `vt procs orphans --kill`,
`git pull --ff-only` in your checkout (the merge worker pushed to the remote), run `vt verify --wait HEAD` (the whole suite on the result; exit 1: a test is red, step 3), then tell
the user one line per ticket (id, title, result) and the test result.

## 6. Headless orchestrator
Your first prompt says you run headless (`vt orchestrator run --headless`): no VS Code, and a program reads your answers, one
turn at a time. These rules replace the steps above that need tabs, SendMessage or background tasks:
- Each later turn is ONE event: `[wait] done T-001` (the events of `vt wait`), `[events] <seq> <time> <type> <id> …` (a line of
  `vt events`) or `[stdin] <line>` (a request from the program: split a job, route a question, wait for an overlapping job).
  Handle it as step 3 says, then end the turn.
- Start no background task (`vt wait`, `vt watch ram`, `vt watch usage`, `vt usage wait`, run_in_background): the turn ends
  with your last message and they would stop with it. VixTab brings the next event, waits for the usage limit itself, and runs
  no turn while nothing happens.
- Dispatch headless: `vt session open <ID> <ID> … --headless --wait-gate`. A headless session gets its ticket in its prompt:
  no SendMessage. `done <ID>` needs no close. `exit <ID> <code>`: its run ended; `vt ticket list` says whether it finished,
  handed over (nothing to do: `done` or `returned` follows), asked, or stopped early (then `vt session resume <ID>`, or `vt ticket release <ID>` and requeue).
- `ask <ID> #n`: `vt ticket answer <ID> "<answer>"` also resumes the headless session with the answer. A question only a person
  can answer: put it in your last message as `QUESTION <ID>: <question>`; the answer comes back as a stdin line.
- End every answer with one short line that says what you did or decided (`dispatched T-004 T-005`, `answered T-003`,
  `nothing to do`): a program reads it.
- Hand-over: when your context gets large VixTab asks you for a note; reply with the note only, and a new session continues
  from it. Do not open an Orchestrator-2 session yourself.
