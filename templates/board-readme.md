# Tickets

This board is managed by [VixTab](https://github.com/VixAgent/vixtab). Each ticket is a self-contained task that one fresh
Claude Code session works on, in its own git worktree, while an orchestrator session dispatches tickets and closes finished tabs.
The board is private to this machine: a local git repository next to the ticket worktrees, never pushed and never part of the
project. Its git history records every claim, question, answer and status change.

**Protocol for the session that works on a ticket** (details: the `vixtab-ticket` skill):

1. Claim: `vixtab ticket claim <id> --as <session>` — locks the ticket, creates its worktree and branch, marks it ⏳ DOING, and
   prints the ticket file (on this board).
2. Work only inside that worktree. Commit only the files you changed (never `git add -A`).
3. Fill in `## Answer` in the ticket file on this board.
4. Hand over: `vixtab ticket hand-over <id>` (`-- <test command>` when the project has no `tests`) — the merge worker puts it on the
   newest `{{branch}}` together with the other tickets, tests them once, pushes, marks it ✅ DONE here and removes the worktree. Red
   tests are never pushed: the ticket that made them red comes back (⏳ RETURNED); fix it and hand it over again.
   (`vixtab ticket merge <id>` does the same and waits; then `vixtab ticket done <id>`.)
5. Stuck or unclear: `vixtab ticket ask <id> "<question>"` — ❓ ASK; the orchestrator answers.

Status values: ☐ TODO · ⏳ DOING (session) · ❓ ASK (session) · ⏳ HANDED OVER (session) · ⏳ RETURNED (session) · ✅ DONE (session). Do not edit the Status column by hand: VixTab
writes it under a lock, so tickets claimed or finished at the same moment never conflict. **After** lists tickets that must be
merged first.

<!-- vixtab:board -->
| Ticket | Title | After | Status |
|---|---|---|---|
<!-- /vixtab:board -->
