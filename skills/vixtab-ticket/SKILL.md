---
name: vixtab-ticket
description: Work on one VixTab ticket end to end in its own git worktree — claim it, implement, fill in the Answer, hand it over to the merge worker (which tests it, puts it on main and marks it done), and print the closing line. Use when told to work on or continue a ticket with the vixtab-ticket skill or with VixTab (for example "Work on ticket T-001 with the vixtab-ticket skill").
---
<!-- vixtab-managed: installed by VixTab (vixtab setup / vixtab skills); may be overwritten on upgrade -->

# Work on a VixTab ticket

Ticket and instructions: $ARGUMENTS (or the message you received). `vt` = `~/.vixtab/bin/vixtab`, run exactly that path via Bash.

1. **Name.** Your session name is the first line of ListAgents ("This session is <name>"); if unavailable, use the ticket id.
2. **Claim.** `vt ticket claim <ID> --as <name>` (add `--takeover` only when told to continue a ticket). It prints the worktree
   and the ticket file. All work happens in that worktree: `cd` there and `source .vixtab.env` (your private port is
   `$VIXTAB_PORT`). Never edit the main checkout.
3. **Read only what you need:** the ticket file, then the files it points to. Do not scan the repo.
4. **Implement.** Test what you change with `vt test` (not the raw command, not `vt heavy -- <tests>`): tests already green on
   identical inputs are skipped, the rest take a heavy slot; `vt test --explain` shows what would run and why. You need not run
   the whole suite before you hand over: the merge worker runs everything that is due, once for all tickets of its batch. Other
   heavy steps (E2E, bundler build, browser) go through `vt heavy -- <command>`, which waits for free resources and caps memory.
   One dev server and one browser at most. Commit only files you changed (`git add <files>`, never `git add -A`).
5. **Answer.** Replace the placeholder under `## Answer` in the ticket file that claim printed: commits, tests run, notes, open
   points. It is on the private board, outside the worktree: do not commit it (only when claim printed a path inside the
   worktree, an older board kept on main, commit it there).
6. **Hand over.** Headless run (`VIXTAB_HEADLESS=1` in your environment) whose claim printed `merge : by the runner`? Then run
   neither hand-over, merge nor done: commit your work and end — the program that started you merges after you exit. Otherwise,
   from the repository root: `vt ticket hand-over <ID>`, without `--` when claim printed `merge : vixtab ticket merge <ID>` (the
   project's `tests` are the gate) or when the ticket's test command is the project's default; otherwise `… -- <test command
   from the ticket>`, as words (`-- bun test test/`) or as one quoted line (`-- "bun run typecheck && bun test test/"`).
   It first runs the tests that your own changes reach by imports; red ⇒ not handed over: fix, commit, hand over again. Do not
   wrap it in `vt heavy`. **"handed over, NOT on main yet" is not done**: the project's merge worker puts it on the newest main
   with the other tickets, tests them once and pushes. Do not touch the worktree any more. Then run `vt wait --as <ID> <ID>` in
   the background (run_in_background) and stop; it costs no tokens. It ends with one line:
   - `done <ID>`: on main, ✅ DONE, the worktree gone. Go to step 8 (no `ticket done`).
   - `returned <ID> <reason> <log>`: nothing of it is on main. `tests-failed`: read the log (the message names the files and the
     tickets it was tested with), fix, commit. `conflict`: in the worktree `git fetch -q && git rebase <remote>/<branch>`, resolve,
     `git add <files>`, `GIT_EDITOR=true git rebase --continue`. `timeout`: find what hangs (an open handle, a server, a
     transaction), do not just retry. `out-of-memory`: the tests came up against their memory cap (the message names it and what raises
     it) and left no report: maybe no red test, read the log. Take less memory, or ask whether the cap may go up. "no room on <drive>" at a hand-over ⇒ a drive is full, and nothing is wrong with your
     ticket: change nothing, `vt ticket ask` for room, and hand over again once there is some. `no-room`: your ticket, tested alone, took all the room
     of a drive that had enough (the message says how much): look for what writes without end or keeps its files, let it take less, or ask for room. "<drive> may have been full" in the reason: look for the system's error for a full drive in the log. There ⇒ your ticket may be fine:
     ask for room and hand over again. "It needs something that git ignores" ⇒ the test passes only with a file
     that is in your worktree and not in git: commit it, make the project's `setup` create it, or ask. "main was red in <step or file>
     at <commit>", or "<file> gave no result of its own on main" ⇒ your own run has to be green all the same. Your ticket mends that
     step: mend what it names in this ticket too ("which hid <test>": red before, unseen). Nothing of it is your ticket's: change
     nothing for it and stop until you are told that main is green (`vt verify status` lists what is red). Then hand over again
     and wait again. "nobody has looked on <commit> yet: hand over again once main is verified" ⇒ change
     nothing: run `vt verify --wait <commit>` in the background, and once it ends, red or green, hand over again.
   **Headless run** (claim did not say `by the runner`): after the hand-over end your turn, last line `HANDED OVER (<ID>)`; no
   `vt wait`. If the ticket comes back, this conversation goes on with the reason as its next prompt.
   **`vt ticket merge <ID>`** (same arguments) hands over and waits until it is on main: use it when the hand-over is refused with
   exit 2 because the board is on main, or when you need the result in this turn. Trust only its exit code (do not pipe it through
   `tail`): 0 ⇒ on main, then `vt ticket done <ID>` from the repository root; 4 ⇒ a rebase conflict to resolve in the
   worktree; 75 ⇒ the remote could not be reached, merge again in a minute; 124 ⇒ the tests timed out. Never `ticket done` before a
   merge exited 0.
   A message says main changed your files ⇒ before you hand over: `git fetch -q && git rebase <remote>/<branch>`, `vt test`.
7. **Stuck or unclear?** `vt ticket ask <ID> "<question>"`, then stop and wait: the answer arrives as a message. Continue from there.
   **Headless run** (`echo $VIXTAB_HEADLESS` prints `1`: `claude -p`, nobody reads this conversation): after `vt ticket ask`, end
   your turn at once with one line (the run exits; do not wait in the background). `vt ticket answer` resumes this conversation
   with the answer as your next prompt: continue from there, without claiming again.
   **Need another ticket's result first** (it is not on main yet)? Run `vt wait --as <ID> <other ID>` in the background, stop, and
   when it reports `done <other ID>`: `git fetch -q && git rebase <remote>/<branch>` and continue. Do not copy its code over.
8. **Last line** of your final message, once it is ✅ DONE, exactly: `DONE — THIS SESSION CAN BE CLOSED (<ID>)`
