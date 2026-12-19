---
name: vixtab-ticket
description: Work on one VixTab ticket end to end in its own git worktree — claim it, implement, merge through the test-gated merge queue, fill in the Answer, mark it done, and print the closing line. Use when told to work on or continue a ticket with the vixtab-ticket skill or with VixTab (for example "Work on ticket T-001 with the vixtab-ticket skill").
---
<!-- vixtab-managed: installed by VixTab (vixtab setup / vixtab skills); may be overwritten on upgrade -->

# Work on a VixTab ticket

Ticket and instructions: $ARGUMENTS (or the message you received). `vt` = `~/.vixtab/bin/vixtab`, run exactly that path via Bash.

1. **Name.** Your session name is the first line of ListAgents ("This session is <name>"); if unavailable, use the ticket id.
2. **Claim.** `vt ticket claim <ID> --as <name>` (add `--takeover` only when told to continue a ticket). It prints the worktree
   and the ticket file. All work happens in that worktree: `cd` there and `source .vixtab.env` (your private port is
   `$VIXTAB_PORT`). Never edit the main checkout.
3. **Read only what you need:** the ticket file, then the files it points to. Do not scan the repo.
4. **Implement.** Heavy steps (full test suite, E2E, bundler build, browser) go through `vt heavy -- <command>`, which waits for
   free resources and caps memory. One dev server and one browser at most. Commit only files you changed (`git add <files>`,
   never `git add -A`).
5. **Merge.** Headless run (`VIXTAB_HEADLESS=1` in your environment) whose claim printed `merge : by the runner`? Then skip
   `ticket merge` and `ticket done`: commit your work, fill in the Answer (step 6) and end — the program that started you
   merges after you exit (`vixtab ticket finish`). Otherwise:
   `vt ticket merge <ID> -- <test command from the ticket>`, as words (`-- bun test test/`) or as one quoted line
   (`-- "bun run typecheck && bun test test/"`, run by bash with pipefail). Run that test command yourself first (heavy steps
   through `vt heavy -- …`), so a red result shows up before the merge. Merge rebases and tests WITHOUT the merge lock, then
   waits in line and pushes (it tests again under the lock only when main moved meanwhile). The tests get `VIXTAB_PHASE`
   (`pre` | `locked`), `VIXTAB_BASE` (main commit rebased on), `VIXTAB_TESTED` (commit that passed `pre`, on a locked
   re-test) and `VIXTAB_CHANGED_FILES` (file listing the ticket's changed files). Each test run first waits for a heavy slot
   of the machine and says why (slots busy, RAM, CPU): let it wait. Do not wrap `ticket merge` in `vt heavy`. The line for
   the lock is shortest expected run first (a pre run may write its locked re-run's length, e.g. `15s`, to the file
   `$VIXTAB_LOCKED_ESTIMATE`); a merge whose branch conflicts with a main that moved while it waits leaves the line (exit 4).
   Red tests ⇒ nothing is pushed: fix and merge again.
   Rebase conflict ⇒ resolve in the worktree, `git add <files>`, `GIT_EDITOR=true git rebase --continue`, merge again (within
   30 min it keeps its place in line).
   Trust only merge's exit code (do not pipe it through `tail`): exit 9 ⇒ the remote could not be reached, nothing was pushed:
   merge again in a minute; exit 124 ⇒ the tests timed out and were stopped: find what hangs (an open handle, a server, a
   transaction), do not just retry; never run `ticket done` before a merge exited 0.
   A message says main changed your files ⇒ rebase now (`git fetch -q && git rebase <remote>/<branch>`) and re-run the tests.
6. **Answer.** Replace the placeholder under `## Answer` in the ticket file that claim printed: commits, tests run, notes, open
   points. It is on the private board, outside the worktree: do not commit it (only when claim printed a path inside the
   worktree, an older board kept on main, commit it there). Then `cd` back to the repository root and run `vt ticket done <ID>`:
   it records the answer, marks ✅ DONE, stops processes in the worktree and removes it (Windows cannot delete a folder that is
   your shell's current directory).
7. **Stuck or unclear?** `vt ticket ask <ID> "<question>"`, then stop and wait: the answer arrives as a message. Continue from there.
   **Headless run** (`echo $VIXTAB_HEADLESS` prints `1`: `claude -p`, nobody reads this conversation): after `vt ticket ask`, end
   your turn at once with one line (the run exits; do not wait in the background). `vt ticket answer` resumes this conversation
   with the answer as your next prompt: continue from there, without claiming again.
   **Need another ticket's result first** (it is not on main yet)? Run `vt wait --as <ID> <other ID>` in the background, stop, and
   when it reports `done <other ID>`: `git fetch -q && git rebase <remote>/<branch>` and continue. Do not copy its code over.
8. **Last line** of your final message, exactly: `DONE — THIS SESSION CAN BE CLOSED (<ID>)`
