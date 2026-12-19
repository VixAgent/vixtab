<p align="center"><img src="docs/images/icon.svg" width="96" alt="VixTab"></p>

<h1 align="center">VixTab</h1>

<p align="center"><b>Run many Claude Code sessions in parallel on one repository — one fresh, labeled VS Code tab per ticket,<br>
conflict-free merges, and an orchestrator that keeps its own context small.</b></p>

<p align="center">
<a href="https://github.com/VixAgent/vixtab/actions/workflows/ci.yml"><img src="https://github.com/VixAgent/vixtab/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="https://github.com/VixAgent/vixtab/releases"><img src="https://img.shields.io/github/v/release/VixAgent/vixtab" alt="Release"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT"></a>
<img src="https://img.shields.io/badge/platforms-Linux%20%7C%20Windows-555" alt="Linux | Windows">
</p>

<p align="center">English · <a href="README.vi.md">Tiếng Việt</a></p>

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.svg"><img src="docs/images/hero.svg" alt="One orchestrator tab and one fresh tab per ticket, each in its own column" width="100%"></picture>

## Why VixTab

A single long Claude Code session gets slower and more expensive as it goes: every turn re-reads a context that keeps growing,
until it is compacted and details are lost. Splitting the work across several sessions by hand is tedious and risky: two
sessions edit the same files, push over each other, forget dev servers, and you spend your time copying prompts between tabs.

VixTab turns one Claude Code tab into an **orchestrator**. It splits your goal into self-contained tickets, opens a **fresh tab
for each ticket** in its own column, gives it a one-line assignment, sleeps until something happens, and closes the tab when
the ticket is done. Every ticket works in its own git worktree and lands on `main` through a test-gated merge queue.

## Features

- **Context-saving orchestration.** The orchestrator never implements tickets. Each ticket gets a new session that starts
  small and ends when the ticket is done; the orchestrator reads one-line results and waits on a background process, so it
  spends no tokens while nothing happens. [How it works ↓](#how-the-orchestration-saves-context)
- **A tab per ticket, and a renderer per window.** Each tab is labeled with the project's prefix and the ticket id
  (`VE-T-001` in `Vixtab-extension`), so a tab of another project never has the same name, and opens without stealing focus:
  in the orchestrator's own window first (up to 6 Claude tabs: 3 columns, then stacked), then stacked in **ticket windows** — separate VS Code
  windows, six Claude tabs each — because all tabs of one window share one renderer thread. The 6 is the setting
  *VixTab: Max Tabs Per Window*; the tabs are counted each time one opens. Creating a tab runs no model turn:
  it costs no tokens and the tab uses your default model. A simple ticket can run on a cheaper model instead
  (`ticket new … --model sonnet`): one short turn sets it for that tab only. [Why ↓](#one-renderer-per-window)
- **Parallel without conflicts.** Atomic locks, one git worktree and branch per ticket, and a serialized merge queue that
  rebases, runs the tests after the rebase and only then pushes. Red tests never land.
- **A private board.** Tickets, questions and answers live in a git repository on your machine, next to the project and
  never pushed: your remote receives only code. [Where ↓](#where-the-board-lives)
- **Sessions wait for each other, only when they must.** Parallel is the default. A ticket created `--after T-003` cannot be
  claimed before T-003 is done, and the orchestrator is woken with `ready T-005` the moment it can start; a session that asks a
  question waits for the answer; two tickets on the same file both run, and the later one is told to rebase when the first
  lands; tickets beyond the machine's room wait in the queue. [How ↓](#sessions-wait-for-each-other-only-when-they-must)
- **Resource gates instead of a fixed session cap.** A new tab opens only while RAM in use stays at or below 92 % (counting
  RAM reserved for tabs opened in the last 90 s) and swap, commit charge (Windows) and CPU have room. Heavy steps (full test suites, E2E, builds, browsers) go
  through elastic, memory-capped slots — a cgroup on Linux (also without a systemd user session), a Job Object on Windows.
- **A usage guard for your Claude plan.** VixTab reads the account's usage itself, like Claude Code's `/usage` (nothing else to
  install). When the 5-hour session or the week reaches your limit (default 96 %), the orchestrator closes its ticket tabs
  without releasing the tickets, waits for the reset without spending tokens, and reopens them where they stopped.
  [How ↓](#usage-guard)
- **Jobs that run elsewhere, followed here.** Connect a job source (a web app that runs jobs for you on another machine) and
  `vixtab remote` follows its jobs, shows their state, summary, log and commits, and opens a job's result in a worktree on its
  branch and a Claude tab, with your own account and no open port. A job it offers to run on your machine opens as a normal
  VixTab tab once you accept it, and the job source hears how it goes. [How ↓](#remote-jobs)
- **Questions without ping-pong.** A blocked session asks with `vixtab ticket ask`; the question lands in the ticket on
  the board, the orchestrator is woken up, answers once, and the session continues.
- **Clean-up you can trust.** `done` refuses to push untested code, stops processes left in the worktree (dev servers,
  browsers), and removes the worktree. Test commands always run with `pipefail`, so `… | tail` cannot hide a red test. Orphans are found later with `vixtab procs orphans`. VS Code, Claude Code, sshd and the
  desktop shell are never stopped. `vixtab worktree list` shows what each worktree holds and how much space it takes, and
  `vixtab worktree prune` removes the ones left behind. [How ↓](#light-worktrees)
- **Linux and Windows.** One code base; everything OS-specific lives in two small adapters. Ships as a single program with
  the runtime included — no Bun, Node or Python needed.
- **A playground** to try all of this safely, with or without spending tokens.

## Quick start

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/install-dark.svg"><img src="docs/images/install.svg" alt="Install VixTab, click Set up, click VixTab in the status bar and type the goal" width="100%"></picture>

1. **Install the extension.** In VS Code: Extensions ▸ search **VixTab** (`vixagent.vixtab`). Or download the
   `.vsix` for your platform from [Releases](https://github.com/VixAgent/vixtab/releases) and run
   `code --install-extension vixtab-linux-x64.vsix` (or `vixtab-win32-x64.vsix`). The Claude Code extension is installed
   with it if you do not have it yet. Up to 0.6.0 the extension was `phanthaitrung.vixtab`; the new one removes it and asks
   you to reload each window that still runs it.
2. **Choose where VixTab applies** in the setup notification: **every project** (the default) or **only the projects you
   choose**. Setup copies the `vixtab` program to `~/.vixtab/bin`, puts it on your PATH and installs the two Claude Code skills
   `vixtab-orchestrate` and `vixtab-ticket` accordingly.
3. **Open a repository and click "VixTab"** in the status bar. An *Orchestrator* tab opens with `/vixtab-orchestrate` already
   typed in. Add your goal — for example *"fix issues #12, #15 and #18 in parallel"* — and press Enter.

**Every project, or only the ones you choose.** The skills scope is saved and kept across upgrades:

| Scope | Where the skills live | Who can use VixTab |
|---|---|---|
| **every project** (default) | `~/.claude/skills` | any Claude Code session on this machine: click VixTab in any repository, or ask Claude to use VixTab |
| **only chosen projects** | `<repo>/.claude/skills`, kept out of git (`--commit` to share with your team) | the repositories where you clicked VixTab or ran `vixtab init` / `vixtab skills install`; other projects never see it |

**The VixTab panel.** The VixTab icon in VS Code's Activity Bar (the left bar, next to Claude Code's) opens a panel with *Start
orchestrator*, whether this project can use VixTab (one-click set-up if not), the board's tickets with their status (click one
to read it), versions, the playground, the doctor and the settings.

Its **Tabs** section shows every Claude tab running on this machine, in every project, grouped by VS Code window: a summary
(`9 tabs · 3 busy · 5 idle · 1 asking · 5 windows · RAM 92GB free · CPU 4 %`, measured by the resource gate, with whether a new
tab can open), each window with its number of Claude tabs and its renderer load (⚠ from 90 %: that window's tabs lag), each tab
with its state (busy, idle, asking) and for how long, its ticket's status and the model VixTab opened it on (click a ticket tab
to read the ticket), then *Finished and closed*: the tabs VixTab opened that have closed since, newest first (last 50; *Clear*
empties it). It refreshes every 5 s while the panel is visible, renderer load at most once a minute. Windows without the
VixTab extension are not listed. The same in a terminal: `vixtab tabs` (`--load` for renderer load).

**Is VixTab set up in a project, and which version?** Look at the panel, or run `vixtab status` inside the project (also
*VixTab: Show status*):

```
VixTab in /home/me/my-app: YES, its Claude Code sessions can use VixTab
  CLI        v0.5.0 (~/.vixtab/bin/vixtab)
  extension  vixagent.vixtab v0.5.0 installed
             window 4242: v0.4.1 (this window)  /home/me/my-app  ← older than 0.5.0 — reopen that window to load the new one
  skills     scope every project; this project uses the copies for every project v0.5.0
  board      /home/me/my-app.vixtab/board (private): 7 ticket(s), 2 not done
```

Every installed skill file carries the version that wrote it (`<!-- vixtab-managed v0.5.0: … -->`); a VS Code window keeps the
extension version it started with until it is reopened. `vixtab status --json` gives the same for scripts.

Change the scope in *Settings ▸ VixTab: Skills Scope*, or with `vixtab skills scope global|project` (`vixtab setup --scope …`,
`VIXTAB_SKILLS_SCOPE` for the one-line installers). `vixtab skills status` shows where the skills are. Either way the
orchestrator skill does not start on its own from a general word like "orchestrator": Claude asks whether you mean VixTab.

The first time, the orchestrator offers to create the ticket board (`vixtab init`): a private board next to the repository,
with nothing committed in the project. There is no folder-trust prompt to click through: the repository is open in VS Code,
which already trusts it (see *Security*).

**Requirements:** VS Code 1.90+, the Claude Code extension (signed in), git, and a remote with a `main` branch (merges are
rebased on it and pushed there; a local bare repository is fine). Linux x64/arm64 or Windows 10/11 x64.

Terminal only? `curl -fsSL https://raw.githubusercontent.com/VixAgent/vixtab/main/install.sh | bash` (Linux) or
`irm https://raw.githubusercontent.com/VixAgent/vixtab/main/install.ps1 | iex` (Windows PowerShell), then `vixtab doctor`.

## Try it in the playground

`vixtab playground create` (or *VixTab: Create playground*) builds a sandbox in `~/vixtab-playground`: a local bare "origin",
a tiny recipe-book project and five tickets designed to show everything — three independent tickets, one that shares a file
with another, and one that must ask a question. Nothing in it can reach GitHub or your real projects.

| Level | What you see | Needs | Tokens |
|---|---|---|---|
| `vixtab playground demo board` | 4 parallel claims, an early claim (before its After ticket) refused, duplicate claim refused, overlap report, merge queue, red tests blocked, `rebase`, `ready` and `ask` events, `done` stopping a leftover process, an abandoned lock taken over, no board file on the project's remote — 20 checks | a terminal | none |
| `vixtab playground demo tabs` | three labeled Claude tabs opening in new columns to the right, evened, then closed | VS Code + VixTab | none |
| `vixtab playground demo heavy` | five heavy runs sharing two slots; a run over its memory cap is stopped | a terminal | none |
| Open `~/vixtab-playground/project`, click **VixTab**, type *do all tickets on the board* | the real thing: an orchestrator opens a tab per ticket, they work, merge, ask, finish, and their tabs close | Claude Code signed in | a little |

The scripted board demo takes about 10 s on Linux and 80 s on Windows, and doubles as the end-to-end test in CI.

## How the orchestration saves context

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/context-saving-dark.svg"><img src="docs/images/context-saving.svg" alt="One long session re-reads a growing context every turn; VixTab gives each ticket a fresh, short session" width="100%"></picture>

1. **The orchestrator plans, dispatches and verifies — it does not implement.** Each ticket runs in a fresh session, so no
   context ever holds more than one ticket.
2. **Tickets are self-contained:** what to change, where (files, functions, line hints), why, the expected result, and the exact
   verification command. The working session does not explore the repository.
3. **One-line assignments.** *"Work on ticket T-003 with the vixtab-ticket skill."* The rules live in the skill, read once.
4. **Waiting costs nothing.** `vixtab wait T-001:<pid> …` runs in the background and exits only when a ticket is done, asks a
   question, needs a rebase, or its session died. No polling loop in the conversation.
5. **Opening a tab costs nothing.** VixTab starts the Claude CLI in a pseudo-terminal, types `/rename <label>` and `/exit` —
   no model turn — then asks the VS Code extension to open that session in a new column.
6. **Cheap checks.** Before closing a tab, the orchestrator trusts `vixtab ticket list` and the waiter instead of reading
   transcripts or diffs.
7. **Handover.** When the orchestrator's own context gets large, it writes a short handover note, opens a fresh
   *Orchestrator-2* tab and stops.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/layout-flow-dark.svg"><img src="docs/images/layout-flow.svg" alt="How VixTab lays out the tabs: one orchestrator column, one new column per ticket, closed when done" width="100%"></picture>

## Sessions wait for each other, only when they must

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/dependencies-dark.svg"><img src="docs/images/dependencies.svg" alt="Tickets wait only when they must: After dependencies, questions, a shared file to rebase on, and the resource gate" width="100%"></picture>

Tickets run in parallel by default. A session waits only for one of these reasons, and spends no tokens while it waits:

| Reason | How it is declared | What enforces it | What wakes things up |
|---|---|---|---|
| it needs another ticket's result | `vixtab ticket new … --after T-003[,T-004]` (the **After** column) | `claim` refuses (exit 8) until every After ticket is ✅ DONE; `vixtab ticket ready` lists what can start | the orchestrator's waiter prints `ready T-005` together with `done T-003` |
| it has a question | `vixtab ticket ask T-002 "…"` (status ❓ ASK, question in the ticket) | the session stops | `ask T-002 #1` → the orchestrator answers (`ticket answer`), or asks you first |
| it shares a file with another ticket | the ticket's **Area**; `vixtab ticket overlap` | merges are serialized; tests run after the rebase | `rebase T-004 recipes/INDEX.md` when the other ticket lands |
| the machine is full | — | `session open` exits 6 while the resource gate is closed, or waits for it with `--wait-gate` | the next `done` frees room; the ticket opens then |
| its session died | — | the ticket keeps its lock and worktree | `gone T-002` → a fresh session continues with `--takeover` |

A ticket session can also wait by itself: `vixtab wait --as T-005 T-003` in the background, then rebase and continue when it
prints `done T-003`. Several orchestrators can wait side by side: each `--as` name keeps its own record of the events it has seen.

## One renderer per window

Every Claude Code tab of a VS Code window runs in that window's **single renderer thread**. On a 44-thread Windows workstation,
14 visible columns drove that thread to 102 % of one core and froze every session, while total CPU was at 64 % and 60 GB of RAM
were free. Hidden tabs keep running too: 7 stacked tabs still reached 91 %.

So VixTab spreads tabs over windows (`"tabs"` in `vixtab.config.json`):

| Mode | Where a new ticket tab goes |
|---|---|
| `auto` (default) | **the orchestrator's own window first**, until it holds 6 Claude tabs, the orchestrator included: new columns up to `columnsMax` (3), then stacked in the last column. Then the **ticket window** with the fewest Claude tabs below 6, stacked in one group; only when all are full does VixTab open a new ticket window |
| `windows` | always ticket windows; the orchestrator's window keeps only the orchestrator |
| `columns` | always new columns in the orchestrator's window, up to 6 Claude tabs (fine for a few tickets) |

The 6 is the extension setting **VixTab: Max Tabs Per Window** (`vixtab.maxTabsPerWindow`), read from each window. Each time
a tab opens, VixTab counts the Claude tabs every window holds at that moment, so tabs that closed (finished tickets, tabs you
closed) free their place and tabs you opened yourself count; the chosen window counts once more right before it opens the tab,
and VixTab chooses again if it filled up meanwhile. A full window is never used: when no window has room and no ticket window
can open, `session open` exits 6 like a closed resource gate, and the orchestrator queues the ticket. Only the
*Start orchestrator* button (`--here`) ignores the cap. `inWindowMax` (the orchestrator's window) and `perWindowMax` (ticket
windows) in `"tabs"` override the setting for one project.

A ticket window is a VS Code window titled `[<project>] VixTab tickets N`, opened from
`<repo>/.vixtab/windows/<project>-tickets-N.code-workspace` (kept out of git through
`.git/info/exclude`). The file lives inside your repository on purpose: VS Code opens a workspace file from an untrusted
location in Restricted Mode, where Claude Code does not run. When the last Claude tab of a ticket window closes, the window closes
too (setting `vixtab.closeEmptyTicketWindows`). `vixtab session close` finds a tab in any window;
`vixtab session count` lists every window with its Claude tabs and its cap (`claude_tabs=3/6`) and, for local VS Code, the busiest renderer thread
(≈ 90 % or more ⇒ that window's tabs lag).

## The ticket lifecycle

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/lifecycle-dark.svg"><img src="docs/images/lifecycle.svg" alt="Ticket lifecycle: TODO, claim, DOING, ask and answer, merge queue with tests, DONE" width="100%"></picture>

The board's `README.md` is a table with one row per ticket (`☐ TODO`, `⏳ DOING (session)`, `❓ ASK (session)`,
`✅ DONE (session)`), next to one Markdown file per ticket. Every change (new ticket, claim, question, answer, release, done) is
one commit on the board, so its history shows who did what and when. A session writes its `## Answer` in the ticket file that
`claim` printed; `done` commits it with ✅ DONE once the code is on `main`.

## Where the board lives

The board is private to your machine: `<home>/board`, where `<home>` is `<parent>/<repo>.vixtab` next to the repository (the
folder that also holds the ticket worktrees and locks; `VIXTAB_HOME` moves it). It is a git repository with its own history,
without a remote: it is not part of the project and is never pushed, so a public repository shows only your code. VixTab's
settings sit next to it in `<home>/vixtab.config.json`. `vixtab board path` prints the folder; to back the board up, copy it.
The orchestrator keeps its handover note there too (`vixtab board write HANDOVER.md --file …`).

**Boards made by VixTab 0.7.0 and older** are a `tickets/` folder and a `vixtab.config.json` on your main branch, published
with your code. They keep working, with a warning, until you move them:

```bash
vixtab board migrate --dry-run   # what would move, and where
vixtab board migrate             # copy the board into <home>/board, then one commit on main removes tickets/ and the config
```

The migration is refused while a ticket is ⏳ DOING or ❓ ASK (`--force` overrides), and `--keep-on-main` leaves the old copy on
`main`. Running it again changes nothing. The removed files stay in your remote's git history: whether to rewrite that history
is your decision, and VixTab never does it.

## Parallel without conflicts

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/merge-queue-dark.svg"><img src="docs/images/merge-queue.svg" alt="Four tickets merge through one lock: fetch, rebase, tests, push, status" width="100%"></picture>

- **Claim** creates the lock `T-NNN` with `mkdir` (atomic on ext4 and NTFS): two sessions can never take the same ticket.
- Each ticket gets a worktree `<repo>.vixtab/wt-T-NNN` on branch `vixtab/T-NNN`, and a private port in `.vixtab.env`
  (`base + ticket number`, moved by +1000 when something already listens there).
- **Ids and branches from another system** are kept: `ticket new "<title>" --id JOB-12` (capitals or digits, `-`, a number;
  an id already on the board exits 5) and `ticket claim JOB-12 --branch job/abc-12 --from origin/dev`. The worktree is on
  that branch, continued from the remote's branch of that name when there is one, else started from `--from` (a branch or
  commit; default `main`). The branch is recorded with the claim, and `merge`, `done` and `release` use it; `merge` still
  rebases on `main` and pushes there. The board's own numbering (`T-NNN`) goes on as before.
- **Every write to `main` goes through one lock**, `merge-main`: fetch, (rebase, tests,) push. Each waiter takes a place in
  line (merges: shortest first, with aging, see below; board edits and other callers: first come, first served).
  `ticket done` on the private board does not wait in that line: it checks that the branch is on `main` (fetched), then writes
  ✅ DONE under the `board` lock only, so the board never says done before the code is on `main`.
- **Board edits take their own lock**, `board`, and each one commits only the files it changed, so tickets claimed or
  finished at the same moment never conflict on neighbouring rows.
- **Tests run after the rebase**, on exactly what will be pushed. Red ⇒ nothing is pushed.
- **Tickets test at the same time; the lock is held only to push.** With a test command, `ticket merge` (and `ticket
  finish`) first fetch, rebase on `main` and run the tests **without** the lock (the `pre` phase), so several tickets test
  at once and a red result never queues. Then the merge waits in line, fetches again, and pushes at once when `main` is still
  the commit the tests ran on and the branch has not moved; otherwise it rebases on the new `main` and runs the tests again
  under the lock (the `locked` phase). Either way the commit pushed passed the tests on top of the exact `main` it lands on.
  `--no-pre` (or `"merge": { "pre": false }`) keeps a single phase under the lock. The test command gets
  `VIXTAB_PHASE` (`pre` or `locked`), `VIXTAB_BASE` (the `main` commit just rebased on), `VIXTAB_TESTED` (the commit that
  passed `pre`; set when the locked phase tests again) and `VIXTAB_CHANGED_FILES` (a file listing the ticket's changed files
  against `VIXTAB_BASE`, one per line, deleted and renamed ones included; it lives in the worktree's git folder), so a
  project's gate can skip what the ticket did not touch.
- **Short merges do not wait behind long ones; no merge waits forever.** The line for `merge-main` is ordered by the locked
  run each merge expects: as long as its `pre` phase took, or what its test command declared during the `pre` run by writing
  a duration (`15`, `15s`, `2m`) into the file named by `VIXTAB_LOCKED_ESTIMATE` (a docs-only change whose locked re-run
  takes seconds can say so even when its full `pre` run is long); without a `pre` phase, the recent median; without a test
  command, 10 s. While `main` is still the commit a merge's tests passed on, it only has to push: it expects no test run, and
  of such merges the one whose re-test that saves is the longest goes first (only one of them gets that turn: its push moves
  `main`). Every waiter ranks the line as of the current `main`, so a push reorders it at once. Shortest first, except that
  a merge that has waited longer than `merge.aging` (default `2`) × the median of the recent locked runs (at least 1 minute;
  5 minutes assumed until runs are recorded) is never passed again. A waiting merge
  prints `== Waiting for the merge lock "merge-main": 3 of 5 in line, expected wait ~4m10s; this merge expects 15s; holder:
  merge wt-T-012 for 2m, expects 5m00s — tests under the lock (…)`, again when its place changes, and once it has the lock,
  each later merge that passed it and why. `vixtab session queue` shows the holder and the whole line in order, with each
  merge's expected run, time in line and expected wait. `"merge": { "shortFirst": false }` keeps arrival order.
- **A conflict shows up while waiting, not at the head of the line.** While a merge waits, each time `main` moves (pushes
  from this repository update its remote-tracking ref; a fetch every 60 s sees the others, not while it is next) and right
  before it takes the lock, `git merge-tree --write-tree` checks its branch against the new `main`. On a conflict it leaves
  the line at once without taking the lock (`== main moved to … and this branch now conflicts with it (a.txt): leaving the
  merge line without taking the lock`), rebases, and stops as before: exit 4, the worktree mid-rebase, a `failed` event with
  reason `conflict` and the conflicting `files`. Run `merge` again within 30 minutes of resolving it and it keeps the place it
  had: it never used the lock. `"merge": { "watchConflicts": false }` turns the watch off (git 2.38 or later needed). The
  `merged` and `failed` events carry `queue`: the place and line length at entry (`position`, `waiting`), the expected run
  (`expectSec`), the aging limit (`agingSec`), `order`, `keptPlace`, the merges that passed it with the reason (`overtaken`),
  and `left: "conflict"` when it left early.
- **A hung test cannot hold the queue.** Each test run is stopped after `merge.testTimeout` (default `30m`; `45m`, `2h`,
  `900s`, a number of seconds, `0` = none; `VIXTAB_MERGE_TEST_TIMEOUT`, `--test-timeout <dur>`), with every process it
  started (`taskkill /T /F` on Windows, its own process group elsewhere: SIGTERM, then SIGKILL after 5 s). The merge prints
  `Tests timed out after 30m (pre) — NOT pushed to main.`, releases the lock and exits **124**. Every merge ends with one line
  such as `merge timings: wait-slot 1m10s, tests-pre 12m04s, wait-lock 3m12s, tests-locked skipped (main unchanged), push
  4s, total 16m32s` (`tests-pre`: the phase before the lock, fetch and rebase included; `wait-slot`: see below); the `merged`
  and `failed` events carry the same numbers in seconds.
- **A burst of merges does not drown the machine.** Each test run of a merge (both phases, and `ticket finish`) first waits
  for a [heavy slot](#resource-gates) of the machine, shared with `vixtab heavy` and every other project, and holds it until
  the run ends, green, red or timed out. Waiting prints one line with the reason (slots busy, RAM, CPU); the time goes into
  `wait-slot` and the events' `waitSlot`. The `pre` phase waits without any lock. The `locked` phase is the project's
  critical path: it never waits for a slot while it holds `merge-main`, but takes a reserved one at once (`heavy-locked-<n>`,
  outside the shared slots; `"merge": { "lockedSlot": false }`: it waits for a shared slot holding the lock, and says so),
  and its tests run at normal CPU priority (`"merge": { "lockedPriority": "low" }` keeps them low). The `pre` phase runs
  at low CPU priority. The tests are not memory-capped (a gate that passed before must not start failing):
  `"merge": { "mem": "8G" }` caps them with `heavy.cap`'s mechanism, and the timeout still stops the whole
  run. `--no-heavy`, `"merge": { "heavy": false }` or `VIXTAB_MERGE_HEAVY=0` start at once. Do not wrap `ticket merge` in
  `vixtab heavy`; a `vixtab heavy` or a merge started inside a run that holds a slot (`VIXTAB_HEAVY_SLOT` names it) takes no
  second one.
- **A git step that fails stops the merge loudly.** Fetch and push are tried again 3 times (after 1, 2 and 4 s) while the
  remote cannot be reached (name resolution, a connection refused, reset or timed out); if it still fails, `merge` prints the
  git command and its message, releases the lock, pushes nothing and exits 9 (other git failures exit 1, a rebase conflict
  exits 4). `done` refuses (exit 2) while the ticket's branch has commits that are not on the fetched `main`, and exits 9
  when `main` cannot be fetched; `done --force` marks the ticket done anyway, without a push, and keeps its branch.
- Locks whose owner died (same host, pid gone) are taken over automatically, through a second lock so that two sessions cannot
  both "repair" the same lock.

## Light worktrees

Many worktrees of one repository add up fast, so `vixtab doctor` (also `--brief`, which the orchestrator runs before every
batch) checks what makes each one heavy. These checks only detect and explain: VixTab never changes a machine setting.

- **Package cache on another volume.** bun and pnpm hardlink packages from their cache into a worktree, but only when the cache
  is on the same volume (drive on Windows, device on Linux and macOS) as the worktrees. Otherwise they copy every package into
  every worktree: measured 606 MB per worktree copied, about 11 MB hardlinked (and a re-install in 8 s). doctor finds the cache
  the way bun does (`BUN_INSTALL_CACHE_DIR`, `[install.cache] dir` in the project's `bunfig.toml`, then in
  `~/.bunfig.toml`, else `~/.bun/install/cache`; pnpm: `pnpm store path`) and, when it is elsewhere, prints the fix with a
  folder on the worktrees' volume, for example in `~/.bunfig.toml`:

  ```toml
  [install.cache]
  dir = "E:/cache/bun"
  ```

  npm always copies: no warning.
- **Rust: one `target/` per worktree.** In a project with a `Cargo.toml`, each worktree builds everything again in its own
  `target/` (gigabytes each). doctor warns when neither `CARGO_TARGET_DIR` nor `RUSTC_WRAPPER` is set (in the environment,
  in cargo's config, or in the config's `"env"`, which every ticket's `.vixtab.env` gets). Two ways out:
  `"env": { "CARGO_TARGET_DIR": "<shared folder>" }` (one target for every worktree, but cargo's lock on it runs their builds
  one at a time) or [sccache](https://github.com/mozilla/sccache) with `RUSTC_WRAPPER=sccache` (separate targets, compiled
  crates shared, builds in parallel).
- **Leftover worktrees.** doctor prints how many ticket worktrees `<home>` holds and which are leftovers. `done` deletes the
  whole worktree folder, `node_modules` included: what `git worktree remove` leaves is deleted too, links unlinked without
  following them, locked files tried again a few times. A file still held open stays: `done` prints a WARNING with the
  folder, the files and megabytes that stayed and the first failing paths with their errors, and still finishes; the `done`
  event gets `leftover`. Older versions left such folders whole: `vixtab worktree prune` reclaims them.

`vixtab worktree list [--json]` shows every `wt-*` folder: ticket, board status, whether its branch is merged, uncommitted
changes, size, the space removing it frees, and its build folders (`node_modules`, `target`, `.next`, `dist`, `build`,
`.turbo`, `coverage`, at the top and one folder down), then the total. Sizes count each file once by its file id;
**FREES** leaves out files that also have a link outside the worktree (packages hardlinked from a cache): that is what
removing it gives back.

`vixtab worktree prune [--dry-run] [--build]` removes the leftovers: worktrees of tickets ✅ DONE, of tickets nobody claims
whose every commit is on `main`, and `wt-*` folders git does not know as worktrees (their build folders go; their other files
only when the ticket is ✅ DONE). It never touches a ticket ⏳ DOING or ❓ ASK, nor a worktree with uncommitted changes or
commits that are not on `main`. It deletes the way `done` does (links never followed, locked files tried again a few
times) and says what stayed, with each failing path's error. `--build` also deletes the build folders of the worktrees that stay (not ⏳ DOING or ❓ ASK; only folders git
ignores entirely). `--dry-run` prints what would go and the space it would free.

## Resource gates

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/gates-dark.svg"><img src="docs/images/gates.svg" alt="Resource gates: tabs open only when RAM, swap, commit and CPU have room; heavy steps use elastic capped slots" width="100%"></picture>

Defaults scale with the machine: RAM in use at most 92 % (`maxRam`: free RAM at least 8 % of the total; `minFreeRamMB`
replaces it with a fixed amount), maximum swap = total/4 (4–16 GB), commit and CPU 85 %,
1 GB reserved per tab opened in the last 90 s. Heavy slots are **machine-wide**: the heavy runs of every project on the
machine share one pool (locks in `~/.vixtab/locks`). A run starts only while fewer than its project's `heavy.slots` runs
(default max(2, logical CPUs / 4)) hold a slot on the machine, and only if free RAM minus the caps of runs that started in the
last 90 s leaves its own cap + 4 GB; each run is capped at 6 GB unless `--mem` says otherwise. The test runs of `ticket
merge` take the same slots (admitted at `merge.mem`, else `heavy.mem`; capped only with `merge.mem`), except the tests of a
merge that holds its project's `merge-main` lock: they take a reserved slot (`heavy-locked-<n>`) at once, outside the shared
ones. `vixtab heavy --show` (and `vixtab status`) lists the runs that hold a slot and their projects. `vixtab session
count` shows the gate; `vixtab watch
ram` alerts the orchestrator before the machine swaps.

## Usage guard

Many sessions in parallel use a Claude plan fast. VixTab reads the usage of the account Claude Code is logged in with — the
same numbers as `/usage`: the 5-hour session, the week (all models), the week of single models, each with its reset time.
It reads them with the login Claude Code already keeps on the machine (`~/.claude/.credentials.json`) and never changes that
login; reading costs no usage. Nothing else is needed, in any project.

- `vixtab usage` prints the usage; the panel's **Claude usage** row shows it too (yellow within 10 points of the limit, red
  at the limit).
- The **usage limit** is a percent, 96 by default: the setting *VixTab: Usage Limit* (`vixtab.usageLimit`) or
  `vixtab usage limit <percent>`, one value for every project on the machine.
- The orchestrator runs `vixtab watch usage` in the background. When the 5-hour session or the week reaches the limit, it
  pauses: no new tabs, each ticket tab closed **without releasing its ticket** (still ⏳ DOING, the work stays in its
  worktree), a handover note on the board. Then `vixtab usage wait` sleeps until the limit resets, and the orchestrator
  reopens each ticket with `claim --takeover`, where it stopped.
- `session open` also refuses (exit 6, reason `usage: …`) while the account is at the limit. An unknown usage (no claude.ai
  login, no network) never blocks anything.

## Headless runs

A machine without VS Code (a server, a WSL distro, a container) runs tickets the same way tabs do: one worktree, one session,
the same gates. `vixtab session open T-004 --headless` starts `claude -p --output-format stream-json --verbose` in the
background and returns as soon as the session has started:

```
session=3f0c… name=T-004 pid=48211 label=VE-T-004 mode=headless model=default run=1 dir=…/headless/T-004/1
```

- **Prompt.** For a ticket: the line a tab gets ("Work on ticket T-004 with the vixtab-ticket skill (board: …)"), the ticket
  itself, then `--prompt` if given; for any other name, `--prompt` alone. The run starts in the repository, like a tab, and
  the session claims the ticket and works in its worktree (a session started inside the worktree would keep it from being
  removed on Windows); `--cwd DIR` starts it elsewhere.
- **Limits.** `--model` (else the ticket's Model line), `--max-turns N` and `--permission-mode M` are passed to `claude`;
  `--max-minutes N` stops the run after N minutes. Permissions otherwise come from your Claude Code settings, as for tabs.
- **Gate.** The tabs' resource gate (RAM, swap, commit, CPU, `sessions.max`, the usage limit, `--wait-gate`), plus
  `"headless": { "max": 2 }` in `vixtab.config.json`: at most that many runs alive at once (0 = no cap of their own). Exit 5
  while a run of the same name is alive. `headless.mem` caps the memory of each run.
- **Files.** Each run of a name has the next number and its own folder, `<home>/headless/<name>/<run>/` (the last 10 are
  kept): `pid`, `session_id` (from the stream's `system/init` line), `stream.jsonl`, `stderr.log` and `exit`
  (`{"code":0,"reason":"exited"}`; other reasons `max-minutes`, `closed`, `failed`, `usage`, `lost`). `exit` is written last,
  once everything the run started has stopped.
- **Questions and resumes.** The session gets `VIXTAB_HEADLESS=1`; the `vixtab-ticket` skill then ends the run right after
  `vixtab ticket ask` (nobody could answer while it waits). `vixtab ticket answer T-004 "…"` records the answer and, when
  the ticket's last session was a headless run that asked, resumes it: `claude -p --resume <session id> --output-format stream-json
  --verbose` with the answer as the prompt, as the next run of the name, through the same gate (`--no-resume` only records
  it). `vixtab session resume T-004 [--prompt T]` resumes the last run with any prompt, and `vixtab ticket claim T-004
  --takeover` (without `--as`) resumes it instead of waiting for a new session. A resume runs in the folder its session ran
  in, on the model and limits of the run it continues, and prints the `session=` line with `resumed=answer` (`resume`,
  `takeover`, `usage`).
- **Usage limit.** A run whose `claude` stops at the account's usage limit (the stream's result line, or stderr) waits as
  `vixtab usage wait` does (state `waiting (usage limit)`, event `usage_wait`), then resumes once by itself. Stopping at
  the limit again is reported as `failed usage`.
- **Watching and stopping.** `vixtab wait T-004` reports `exit T-004 <code>` when the last run ends (`exit T-004 <code>
  <how>` when VixTab stopped it or it failed: `max-minutes`, `closed`, `failed`, `failed usage`, `lost`), and `vixtab
  events` gets `session_started` (`mode: headless`) and `exit`. `session list`, `session count` and `vixtab tabs` show the runs (label,
  PID, model, start, state). `vixtab session close T-004` stops the run by its recorded PID only: its process group on Linux
  (SIGTERM, SIGKILL after 5 s), its job object on Windows. It never searches for processes by name.
- **The binary.** `VIXTAB_CLAUDE_BIN`, else the CLI of the Claude Code VS Code extension, else `claude` on `PATH`.
  `vixtab doctor --headless` checks it.
- **Merge by the runner.** With `"headless": { "merge": "runner" }` (`VIXTAB_HEADLESS_MERGE`; default `session`), a headless
  session only commits and writes its Answer: `ticket merge` and `ticket done` refuse to run in it (exit 2; the run has
  `VIXTAB_HEADLESS=1`), and its claim says so. The program that started it runs `vixtab ticket finish T-004 -- <test
  command>` after the run exits: the steps of `ticket merge` (rebase on main, tests after the rebase, push; red tests are
  never pushed to main; the same `--no-pre` and `--test-timeout`), then those of `ticket done`. `--push-branch` pushes the ticket's branch to the remote instead of
  main (tests, if given, run without a rebase), then marks it done. Red tests push the ticket's branch anyway, for a look,
  and leave main and the ticket as they are (exit 3); tests that ran past the time limit count as red (`tests-failed` with
  `"timed_out": true` and a message that starts `Tests timed out`, exit 3); a rebase conflict leaves the worktree mid-rebase for a session that
  resolves it (exit 4). `--json` prints `{"result":"merged","id":"T-004","branch":"vixtab/T-004","commits":[{"sha":"…",
  "title":"…","files":["src/a.ts"],"added":12,"deleted":3}]}`; `result` is `merged`, `pushed`, `tests-failed` or
  `conflict` (`error`, with `message`, when it cannot start: exit 2 for no worktree, uncommitted changes or an empty
  Answer), and a merge lists the SHAs as they are on main. A branch tip on the remote is replaced only when the new tip
  has all of its changes (the same commits before a rebase); commits that the worktree lacks are never overwritten.

### Headless orchestrator

A runner that needs judgment for some steps (split a job, wait for an overlapping job, route a question) keeps one
orchestrator session without VS Code: `vixtab orchestrator run --headless`. It spends tokens only when something happens.

```
vixtab orchestrator run --headless --wait --model sonnet --prompt "Ship the soup recipes"
{"seq":1,"event":null,"answer":"… nothing to do","kind":"start","session_id":"5d1e…","context_tokens":21480}
{"seq":2,"event":"done T-004","answer":"… dispatched T-005","kind":"event","source":"wait","session_id":"5d1e…","context_tokens":23022}
```

- **Turns.** The first turn runs `claude -p` with the orchestrator prompt: the `vixtab-orchestrate` skill (its section
  "Headless orchestrator" replaces what needs tabs, SendMessage or background tasks) with `--prompt` as the goal, or the text
  of `--prompt-file`. Each event after that is one turn, `claude -p --resume <session id>` with the event as the prompt, one
  at a time, in order. No event, no turn.
- **Events.** Each non-empty line on stdin (`--no-stdin` turns it off); with `--wait`, the events of `vixtab wait` for every
  ticket of the board that is not done (`--wait=T-001,T-002` for those only; `--every S`, `--no-rebase`); with `--events`,
  new lines of `vixtab events` of the types `ask`, `done`, `failed`, `exit`, `released` (`--events=<type>,…`, `--events=all`,
  `--since <seq>`).
- **Output.** Each turn prints one JSON line on stdout: `seq`, `event`, `answer` (the turn's final text), `kind` (`start`,
  `event`, `handover`), `source` (`stdin`, `wait`, `events`), `session_id`, `context_tokens`, and `error` when the turn
  failed. Progress goes to stderr.
- **Hand-over.** After a turn whose context (the last model call's tokens, read from the session's transcript) reaches
  `--handover-at` (default 120000; 0 = never), VixTab asks the session for a hand-over note (`kind: handover`), keeps it as
  `handover-<n>.md`, and starts a new session with the orchestrator prompt and the note (`kind: start`, `handover_from`).
- **Gate.** No turn starts at or above the usage limit: the run waits as `vixtab usage wait` does, and a turn that stops at
  the limit goes on once after the reset. A closed resource gate (RAM, swap, commit, CPU) delays a turn up to
  `--wait-gate S` (default 900), then the turn runs anyway, since the orchestrator is what closes sessions. `sessions.max`
  and `headless.max` do not count it. `--no-gate` skips both.
- **Stopping.** SIGTERM, SIGINT or `vixtab orchestrator stop` stops the run cleanly: a turn in progress is stopped (its process
  group, or its job object on Windows) and its event stays queued. Running it again goes on with the same session, queued
  events first (`--new` starts a new session). When stdin ends and neither `--wait` nor `--events` is on, the run ends once
  its queue is empty. `vixtab orchestrator status [--json]` shows the session, turns, hand-overs, context and queue. The files
  are in `<home>/orchestrator/<name>/` (`--name`, default `orchestrator`): `state.json`, `turns.jsonl`, each turn's stream in
  `turns/`, and the notes.

### Token usage per ticket

`vixtab ticket usage T-004` sums the tokens of every session of a ticket, per session and in total: input, output, cache
creation, cache read and turns. A headless run counts from the `result` line of its `stream.jsonl` (from its assistant
messages while it runs, or when it stopped before that line); a resumed session counts each of its runs (`run`). A tab counts from its Claude Code transcript, sub-agent
transcripts included: the tabs VixTab opened for the ticket (`~/.cache/vixtab/tabs.jsonl`) and the ones running now with its
label, in the repository or its worktrees. Transcripts are only read, and nothing but counts is printed. `--json`:

```json
{
 "ticket": "T-004",
 "sessions": [
  { "label": "VE-T-004", "kind": "headless", "sessionId": "…", "source": "result", "subagents": 0,
    "input": 7, "output": 2100, "cacheCreation": 40000, "cacheRead": 900000, "turns": 12 },
  { "label": "VE-T-004", "kind": "tab", "sessionId": "…", "source": "transcript", "subagents": 1,
    "input": 46, "output": 11329, "cacheCreation": 70833, "cacheRead": 1625655, "turns": 22 }
 ],
 "total": { "input": 53, "output": 13429, "cacheCreation": 110833, "cacheRead": 2525655, "turns": 34 }
}
```

`source` is `result`, `stream`, `transcript`, or `null` when nothing was found (counts 0). `turns` is the result line's
`num_turns` for a headless run, the number of model responses (sub-agents' included) for a tab.

## Events for other programs

A program that reports progress to another system (a job runner, a dashboard) reads `<home>/events.jsonl` instead of the
board's markdown. Every change of a ticket or session appends one JSON line:

```
{"seq":12,"at":"2026-11-26T09:30:00Z","type":"merged","id":"T-004","branch":"vixtab/T-004","commits":[{"sha":"…","title":"…"}],"pushed_to":"origin/main"}
```

| Type | When | Fields besides `seq`, `at`, `type`, `id` |
|---|---|---|
| `claimed` | `ticket claim` | `session`, `branch`, `worktree`, `takeover` |
| `session_started` | a session runs for the ticket (`session open`, or a headless resume) | `session_id`, `model`, `mode` (`tab` or `headless`), `label`, `pid`; headless: `run`, and `resumed` (`answer`, `resume`, `takeover`, `usage`) for a resume |
| `ask` · `answered` | `ticket ask` · `ticket answer` | `question` (its number), `session`, `text` |
| `merged` | `ticket merge` (or `ticket finish`) put the branch on main | `branch`, `commits` (SHAs as on main), `pushed_to`, `timings` (`waitSlot`, `pre`, `waitLock`, `locked`, `push`, `total`: seconds, `null` for a step that did not run) |
| `pushed` | `ticket finish` pushed the ticket's branch, not main (`--push-branch`, or red tests) | `branch`, `pushed_to` |
| `done` | `ticket done` finished: the worktree is gone, the tab can close | `session`; `leftover` (`{ files, bytes }`) when its folder could not be deleted completely |
| `failed` | a merge (or the push of `done`, or `ticket finish`) failed | `step` (`merge`, `done`, `finish`), `reason` (`conflict`, `tests-failed`, `timeout`, `network`, `error`), `code`, `message`; `timings` for a merge |
| `exit` | a headless run ended (`session open --headless`, or a resume) | `code`, `reason` (`exited`, `max-minutes`, `closed`, `failed`, `lost`), `label`, `session_id`, `pid`, `run`; `usage` (what claude said) when it stopped at the usage limit again |
| `usage_wait` | a headless run stopped at the usage limit: it resumes by itself once the limit has reset | `label`, `session_id`, `run`, `text`, `resets_at` |
| `released` | `ticket release` | `session`, `reason`, `worktree_kept` |

`vixtab events --since <seq> --follow --json` prints the events after the last one read, then each new one as it comes.
`seq` grows by 1 with no gap, also when several processes write at once. The file rotates at 10 MB and keeps 1 older file
(`events.1.jsonl`); `--since` reads across both.

## Remote jobs

A **job source** (a web app) can run jobs for you on another machine. `vixtab remote` follows them from your machine and opens
a job's result here, with your own Claude account, without opening any port: your machine only makes outgoing HTTPS calls.
Any job source can implement the [remote job protocol](docs/remote-protocol.md).

```
vixtab remote connect https://jobs.example.com      # paste the token (not shown); stored for your user only
vixtab remote repo add ~/code/app                   # a clone its jobs may open (matched by its git remote URL)
vixtab remote watch &                               # follow every change (the VS Code extension starts it)
vixtab remote show JOB-12                           # state, result, branch, PR, tokens, summary, commits
vixtab remote log JOB-12 --follow                   # its log, every 10 s while it runs
vixtab remote open JOB-12                           # its result in a worktree and a labeled tab
vixtab remote watch --jobs &                        # also list the jobs offered to run on this machine
vixtab remote accept JOB-14                         # run one here: ticket, worktree, a tab with its prompt
vixtab remote decline JOB-15 --reason "not now"     # or say you will not run it
```

- **The token** is read from stdin, checked with one call, and stored in `~/.vixtab/remote.json`, which only your user can
  read (mode 600; on Windows an ACL for your user only). No command prints or logs it; `remote status` shows the url, the
  last call, the cursor and the number of jobs.
- **`remote watch`** runs once per machine (a second one exits 5 with the first one's PID), keeps a long poll open and stores
  its cursor after each answer: after a restart it gets every change it missed. It backs off from 5 s to 5 min while the job
  source cannot be reached. The jobs of the last 14 days are kept in `~/.cache/vixtab/remote/jobs.json` for other programs;
  `--json` prints one line per change. `--parent <pid>` stops it once that process is gone.
- **In VS Code**, while a job source is connected, the first window that finds no `remote watch` running starts one (with
  `--parent`: it stops with that window, and another window starts its own; the others read its cache). The VixTab panel
  lists the jobs in **Remote jobs** (state, result, branch; expand one for its summary, commits, pull request, tokens,
  duration, sessions and decisions), with **Open result**, **Open on the web** and **Show log** (an output channel that
  follows `remote log`) on each job. A notification comes when a job is `done`, `failed` or `cancelled` (rejected too), or
  its result is `needs-answer`, with *Open result* and *Open on the web*; one window shows it, the focused one first
  (`vixtab.remote.notify`, on by default). The watch runs with `--jobs`: each job offered to this machine brings one
  notification (title, repository) with **Open** (`remote accept`), **Later** and **Decline** (an optional reason, then
  `remote decline`), and stays at the top of **Remote jobs** until you open or decline it. The extension never reads the
  token: it runs `vixtab remote …`.
- **`remote open <id>`** picks the allowed clone whose remote is the job's repository, fetches, creates the ticket `<id>`
  (`ticket new --id`) and claims it on the job's branch: from its last commit when the result is `merged` (the branch may be
  gone), else from `<remote>/<branch>`. It writes `.vixtab-result.md` in the worktree (state, summary, commits, the last 50
  log lines; git ignores it there) and opens a tab labeled `<prefix>-<id>` with a prompt pre-filled, not sent: read that file
  and wait for your question. The job source is told `opened`, and `closed` when that tab closes. `--no-tab`: the worktree and
  the file only. The tab opens in a VS Code window of the clone (Claude Code opens only sessions of a window's own folder): its
  main window, else one of its ticket windows or a new one, whichever window or terminal runs the command. When Claude Code
  does not trust the clone yet, it exits 3 with `trust:`; `--trust` (also for `remote accept`) answers that prompt once.
  When the resource gate is closed (CPU, RAM, the usage limit), it stops with exit 6 (`NOT OPENED`); `--no-gate` (also for
  `remote accept`) opens the tab anyway, as the VS Code extension does after asking.
- **The job's own session in your tab.** When the runner still keeps the transcript of the job's work session
  (`transcript: true`), `remote open` asks for it, waits up to 3 min for the upload, checks its SHA-256 and imports it as a
  session of your clone: the tab then shows the job's prompt, answers and commands, and your follow-up questions run with that
  context on your own account. The pre-filled prompt says the worktree path changed. When any step fails, the tab opens on
  `.vixtab-result.md` as above and the output says why (`transcript: not used — …`). `vixtab session import <file.jsonl[.gz]>
  --cwd <folder> --label <label>` does the import alone (a new session id, `cwd` and the title rewritten, the runner's account
  and API metadata left out; see the [protocol](docs/remote-protocol.md#resuming-a-jobs-session-on-another-machine-and-account)).
  Claude Code's transcript format is not public: `vixtab doctor` checks after each Claude Code update that an imported sample
  still resumes.
- **Jobs offered to your machine.** `remote watch --jobs` also polls `jobs/next` and lists each job offered to run here once
  (`--json`: one `{"type":"job", …}` line per job), kept in `~/.cache/vixtab/remote/offers.json`. It starts nothing.
  `remote accept <id>` picks the allowed clone, creates the ticket `<id>` with the job's prompt as its request, claims it on the
  job's branch from `<remote>/<base>` and opens a tab labeled `<prefix>-<id>` with the prompt pre-filled, not sent, followed by
  where to work and how to finish: `merge` (`vixtab ticket merge`, then `done`), `pr` (push the branch, open a pull request)
  or `push-branch`. While the tab lives, `remote watch` tells the job source `busy` and `idle` (Claude Code's own state),
  `merged` with the commits (from `vixtab events`), `pushed` when the job's branch is pushed, `usage` (the token totals of the
  tab's session and its sub-agents, read from its transcripts) and `closed`. No prompt text, transcript or code is sent.
  `remote decline <id> [--reason "…"]` tells the job source once that you will not run it.
- Exit codes: 2 not connected, or no allowed clone of the job's repository · 3 the token was refused · 4 no such job for this
  token (a job of another user is not found either) · 5 the job is already done, accepted or declined · 6 the tab did not
  open (`NOT OPENED`: the resource gate, or no window could take it).

## Commands

| Command | What it does |
|---|---|
| `vixtab setup` · `vixtab doctor [--brief]` | install CLI + skills · check everything, with the fix for each problem (also package caches on another volume, Rust builds per worktree, leftover worktrees) |
| `vixtab doctor --headless` · `vixtab status --headless` | on a runner without VS Code (chosen automatically when none is installed): no extension or tab checks; checks the `claude` CLI or `VIXTAB_CLAUDE_BIN` wrapper (and the user it runs claude as), its login, the board and worktree folders, `git fetch`, the heavy cap; exit 0 only when all pass |
| `vixtab init` | create the private board and `vixtab.config.json` in `<home>`; nothing is committed in the project |
| `vixtab board path` · `write <name> --file F` · `migrate [--dry-run] [--keep-on-main] [--force]` | the board's folder · add or replace an extra file (HANDOVER.md) · move a board made by 0.7.0 or older off `main` |
| `vixtab worktree list [--json]` · `worktree prune [--dry-run] [--build]` | the ticket worktrees: board status, merged, changes, size, space freed, build folders · remove the leftovers (see [Light worktrees](#light-worktrees)) |
| `vixtab ticket list` · `new "<title>" [--id <ID>] [--area …] [--after T-x] [--model <m>] [--body-file F]` · `show <id> [--questions]` | the board; `--id` keeps an id from another system (JOB-12); `--model` writes the ticket's **Model** line |
| `vixtab ticket ready [--json]` | tickets that can start now, and what the others wait for |
| `vixtab ticket claim <id> --as <session> [--takeover] [--ignore-after] [--branch <name>] [--from <ref>]` | lock + worktree + branch + ⏳ DOING (refused, exit 8, while an After ticket is not done); `--branch`/`--from`: the worktree's branch and where a new one starts; `--takeover` without `--as` resumes the ticket's last headless run |
| `vixtab ticket merge <id> [--no-pre] [--test-timeout <dur>] [--no-heavy] [-- <test command>]` | rebase and test without the lock (each test run in a heavy slot of the machine), then push in line (tests again only when main moved; exit 9: the remote could not be reached; exit 124: the tests timed out) |
| `vixtab ticket done <id> [--force]` · `release <id>` | ✅ DONE + clean-up (refused while the branch is not on main) · give the ticket back |
| `vixtab ticket finish <id> [--push-branch] [--json] [-- <test command>]` | after a headless session exits, its runner merges and marks it done (or pushes its branch); see [Headless runs](#headless-runs) |
| `vixtab ticket ask <id> "<question>"` · `answer <id> "<answer>" [--no-resume]` | ❓ ASK ↔ ⏳ DOING, recorded in the ticket; `answer` resumes the ticket's headless run with the answer |
| `vixtab ticket overlap [<id>…]` | files changed by two or more active tickets |
| `vixtab ticket usage <id> [--json]` | tokens each session of the ticket used, and the total (see [Token usage per ticket](#token-usage-per-ticket)) |
| `vixtab session open <name>… [--model <m>] [--wait-gate]` · `close <name> [<pid>]` · `count` · `queue` · `list` | Claude tabs labeled `<prefix>-<name>`, resource-gated, several in one command; `close` only searches this project's windows; `--model` (or the ticket's Model line) picks the model for that tab only; `queue` shows the openers in line and the tabs being opened |
| `vixtab session open <name>… --headless [--model <m>] [--max-minutes N] [--max-turns N] [--prompt T]` | the same session without VS Code: `claude -p` in the background, same gate plus `headless.max`; `close`, `list`, `count`, `tabs` and `wait` (`exit <id> <code>`) know these runs (see [Headless runs](#headless-runs)) |
| `vixtab session resume <name> [--prompt T]` | resume the last headless run of a name (`claude -p --resume <session id>`), as a new run through the same gate |
| `vixtab session import <file.jsonl[.gz]> --cwd <folder> --label <label> [--id <uuid>]` | a Claude Code transcript from another machine or account as a session of `<folder>` here, labeled `<label>`; prints `session=<uuid>` (open it with `vixtab tab open <uuid>`) |
| `vixtab tabs [--json] [--load]` · `tabs clear` | every Claude tab of this machine by VS Code window: state and for how long, ticket status, model, renderer load (`--load`); the tabs VixTab opened that have closed |
| `vixtab tab layout` · `even` · `join` · `open <session>` · `close <label>` · `windows` · `new-window` | low-level tab control, ticket windows |
| `vixtab wait [--as <name>] <id>[:<pid>] …` | sleep until `done` / `ready` / `ask` / `rebase` / `gone` / `exit` (a headless run ended) events (any session can use it) |
| `vixtab orchestrator run --headless [--wait] [--events] [--model M] [--prompt T] [--prompt-file F]` · `stop` · `status` | one long-lived orchestrator session without VS Code: one `claude -p --resume` turn per event (stdin, `--wait`, `--events`), each answer as a JSON line, a hand-over when the context is large (see [Headless orchestrator](#headless-orchestrator)) |
| `vixtab events [--since <seq>] [--follow] [--json]` | every ticket and session change as one JSON line, for other programs (see [Events for other programs](#events-for-other-programs)) |
| `vixtab remote connect <url>` · `disconnect` · `status [--json]` · `repo add\|list\|remove` | the job source (token from stdin, stored for your user only) and the clones its jobs may open (see [Remote jobs](#remote-jobs)) |
| `vixtab remote watch [--jobs] [--json] [--parent <pid>]` · `show <id> [--json]` · `log <id> [--follow]` · `open <id> [--no-tab] [--trust]` | follow job changes (one per machine, cached for other programs; `--jobs`: also the jobs offered to this machine) · a job · its log · its result in a worktree and a labeled tab, on the job's own session when the runner keeps its transcript |
| `vixtab remote accept <id> [--trust] [--no-gate]` · `decline <id> [--reason "…"]` | run a job offered to this machine in a ticket, a worktree and a tab with its prompt (the job source hears busy, idle, merged, pushed, usage, closed) · say you will not run it |
| `vixtab usage [--json]` · `usage limit [<percent>]` · `usage wait` · `watch usage` | the Claude account's usage and reset times · the usage limit · sleep until below it · alert when it is reached |
| `vixtab heavy [--mem 6G] -- <command>` · `heavy --show` | run a heavy step through elastic, capped slots shared by every project on the machine · who holds them |
| `vixtab watch ram` · `vixtab procs list\|kill <dir>` · `procs orphans [--kill]` · `vixtab lock <name> -- <cmd>` | machine helpers |
| `vixtab playground create\|demo board\|demo tabs\|demo heavy\|check\|reset\|remove` | the sandbox |

`vixtab help <command>` prints the details and exit codes.

## Configuration

`<home>/vixtab.config.json`, written by `vixtab init` (all fields optional). A `vixtab.config.json` at the repository root
wins, for a team that commits one on purpose; only that one can set `"home"`, otherwise use `VIXTAB_HOME`.

```json
{
  "branch": "main",
  "remote": "origin",
  "ticketPrefix": "T-",
  "ticketDigits": 3,
  "test": "bun test",
  "setup": "bun install",
  "ports": { "base": 4000 },
  "env": { "VITE_PORT": "{port}" },
  "hotFiles": ["src/types.ts"],
  "sessionPrefix": "APP",
  "tabs": { "mode": "auto", "columnsMax": 3 },
  "sessions": { "max": 0, "maxRam": 0.92, "maxSwapMB": 8192, "maxCpu": 0.85, "reserveMB": 1024 },
  "heavy": { "slots": 4, "mem": "6G", "headroomMB": 4096, "cap": "auto" },
  "headless": { "max": 2, "mem": "8G", "merge": "session" },
  "merge": { "pre": true, "testTimeout": "30m", "heavy": true, "shortFirst": true, "aging": 2 }
}
```

`merge.pre` (default `true`) runs the test command of `ticket merge` and `ticket finish` first without the `merge-main` lock,
and again under it only when `main` or the branch moved meanwhile; `false` keeps the single locked phase. `merge.testTimeout`
(default `30m`, `0` = none) stops a test run that takes longer, with everything it started (exit 124). `merge.heavy`
(default `true`) makes each test run wait for a heavy slot of the machine; `merge.mem` (unset: no cap) caps each test run
like `vixtab heavy --mem`. The line for `merge-main`: `merge.shortFirst` (default `true`; `false`: arrival order),
`merge.aging` (default `2`: a merge that has waited longer than 2 × the recent median locked run is no longer passed),
`merge.watchConflicts` (default `true`: leave the line on a conflict with a `main` that moved). The locked phase:
`merge.lockedSlot` (default `true`: a reserved heavy slot, taken at once) and `merge.lockedPriority` (`normal`, the default,
or `low`). See [Parallel without conflicts](#parallel-without-conflicts).

`heavy.cap` chooses how a heavy run is memory-capped on Linux. `auto` (the default) takes the first that works: a systemd
user scope (`MemoryMax`; as root, the system manager's scope), else a child cgroup with `memory.max` when vixtab runs in a
cgroup v2 subtree delegated to its user (a systemd system service with `Delegate=yes`, a container with a writable cgroupfs),
else `prlimit --as`, else none. `systemd`, `cgroup` or `prlimit` forces one; `none` turns the cap off. `prlimit` is
weaker: it limits the address space of each process, not the run as a whole, and allocations past it fail instead of the run
being stopped. Runtimes reserve far more address space than they use, so the limit is twice the cap. `vixtab doctor` names the
cap that applies. `headless.mem` caps each headless run (`session open --headless`) the same way; without it they are not
capped.

`sessionPrefix` starts every tab label of the project (`APP-T-001`, `APP-Orchestrator`); without it, VixTab takes the
initials of the folder's name (`Vixtab-extension` → `VE`, `my-web-app` → `MWA`) or the first 3 letters of a one-word name
(`recipes` → `REC`). Give it explicitly when two projects would get the same prefix. `session close` only searches windows of
its own project, so it never closes another project's tab even then.

Environment overrides: `VIXTAB_HOME`, `VIXTAB_REPO`, `VIXTAB_SESSION_PREFIX`, `VIXTAB_MAX_SESSIONS`, `VIXTAB_MAX_RAM`, `VIXTAB_MIN_FREE_RAM_MB`, `VIXTAB_MAX_SWAP_MB`,
`VIXTAB_MAX_CPU`, `VIXTAB_MAX_COMMIT`, `VIXTAB_HEAVY_SLOTS`, `VIXTAB_HEAVY_MEM`, `VIXTAB_HEAVY_CAP`, `VIXTAB_HEADLESS_MEM`, `VIXTAB_HEADLESS_MAX`, `VIXTAB_MERGE_TEST_TIMEOUT`, `VIXTAB_MERGE_HEAVY`, `VIXTAB_MERGE_MEM`, `VIXTAB_TAB_MODE`, `VIXTAB_TABS_IN_WINDOW`,
`VIXTAB_TABS_PER_WINDOW`, `VIXTAB_CLAUDE_BIN` (the `claude` to run; may be a wrapper that runs it as another OS user, e.g. `sudo -u`: it
receives the `VIXTAB_*` variables), `VIXTAB_EXT_HOST_PID` (pin every tab action to one window),
`VIXTAB_ORCHESTRATOR_WINDOW` (the orchestrator's window when you drive VixTab from outside VS Code; the tabs policy still applies).

## How it works

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg"><img src="docs/images/architecture.svg" alt="Architecture: Claude Code tabs call the vixtab CLI; shared core plus Linux and Windows adapters; VS Code extension bridge" width="100%"></picture>

- **Extension bridge.** The VixTab extension registers its window in `~/.cache/vixtab/windows/<pid>.json` and executes tab
  commands written to `~/.cache/vixtab/commands/<pid>-<id>.cmd.json` — only the window whose extension-host pid is in the file
  name acts, so tabs open in the window you are working in. Tab actions run one at a time.
- **Tab counts without asking.** Each window keeps its Claude tabs in `~/.cache/vixtab/window-tabs/<pid>.json`, rewritten at
  every tab change (yours included) and every 15 s; VixTab reads those files to choose a window and to find a label. A window
  with an older extension is counted from its processes (each Claude tab runs a CLI below the window's extension host).
- **Labeled sessions without tokens.** `vixtab session open` runs the Claude CLI that ships with the Claude Code extension in a
  pseudo-terminal, types `/rename <label>` and `/exit`, then the extension opens that session with Claude Code's
  `claude-vscode.editor.open` command; the tab takes its label from the session title.
- **Opening many tabs.** The openers of a project wait for each other only while one of them checks the resource gate and
  reserves RAM for its tab (seconds), first come, first served. Creating the session, opening the tab and waiting for its CLI
  run side by side; each window counts its own tabs right before it opens one. No window is asked how many tabs it holds, so a
  window that does not answer (a hung extension host, a registration left by a closed window) costs nothing.
- **Model per ticket.** On resume Claude Code restores the model of the session's last answer. With `--model <m>` (or a
  `- **Model:** <m>` line in the ticket) the bootstrap CLI runs with `--model <m>` and the model answers one short prompt, so
  the tab continues on that model. That one turn is the only cost; no settings file is written and the user's default stays.
- **Sessions and transcripts** are found in `~/.claude/sessions` and `~/.claude/projects`.
- **Skills** (`~/.claude/skills/vixtab-*/SKILL.md` for every project, or `<repo>/.claude/skills/…` per repository) hold the
  protocol for the orchestrator and for ticket sessions, so the assignment message stays one line. Ticket sessions start in the
  repository root and see project skills too; linked worktrees without their own `.claude/skills` use the main checkout's
  (Claude Code 2.1.277+). Prefer plugins?
  `/plugin marketplace add VixAgent/vixtab` then `/plugin install vixtab@vixtab` installs the same skills (the extension is still
  needed for tabs; a plugin is enabled for all projects unless you scope it).

| | Linux | Windows |
|---|---|---|
| processes + working directories | `/proc` (your own processes) | CIM + the PEB read through FFI |
| stopping processes | SIGTERM, 5 s, SIGKILL | TerminateProcess |
| memory cap of heavy runs | `systemd-run --user --scope MemoryMax`; without a user session, a child cgroup with `memory.max` in a delegated cgroup v2 subtree (`Delegate=yes`), else `prlimit --as` at 2× the cap (per process, weaker); `heavy.cap` | Job Object memory limit |
| free RAM · swap · commit | `/proc/meminfo` | `GlobalMemoryStatusEx` · page file · commit limit |
| test commands | `bash -o pipefail -c` (dash has no pipefail) | Git Bash with pipefail (never the WSL `bash.exe`), else `cmd.exe` |
| busiest renderer thread | `/proc/<pid>/task` of local `code --type=renderer` (not visible with VS Code Remote) | thread times of `Code.exe --type=renderer` |
| what `git worktree remove` leaves | — | git runs with `core.longpaths`; the rest of the folder is deleted too (`\\?\` paths past 260 characters, read-only files, locked files tried again for a few seconds), junctions (bun's `node_modules`) unlinked without following them; what still stays is reported |
| path comparison | case-sensitive | case-insensitive, `d:` = `D:`; reserved names (`CON`, `NUL`…) refused in ticket slugs |

## Limitations

- VixTab relies on parts of Claude Code that are **not public APIs**: the `claude-vscode.editor.open` command, the session
  registry, the transcript format and `/rename`. They were checked with Claude Code 2.1.280 (Linux, VS Code Remote SSH) and
  2.1.308 to 2.1.310 (Windows); a Claude Code update can break them. `vixtab doctor` checks what it can. Importing a transcript
  from another machine (`session import`, `remote open`) was checked with 2.1.332 (Windows); `doctor` resumes an imported
  sample once per Claude Code version.
- Claude Code opens only sessions of the window's own folder: run the orchestrator in a window whose folder is the repository
  (ticket windows open the repository too).
- Opening a ticket window needs the `code` command and a VS Code that can open windows (not a locked screen); if it cannot, the
  tab opens as a column in the orchestrator's window and `session open` prints a warning.
- Closing a Claude tab can take up to a minute while Claude Code shuts the session down. With Claude Code 2.1.280, two tabs
  closed at the same moment can leave Claude Code unable to open tabs ("Webview is disposed") until the window is reloaded;
  VixTab therefore runs tab actions one at a time. See [troubleshooting](docs/troubleshooting.md).
- Older Claude Code versions address sessions by an auto-generated name instead of the tab label; `session open` prints both.
- Locks and the board are per machine. Several machines can share a remote, but each machine orchestrates its own sessions
  on its own board.
- macOS is not supported yet (most of the code is POSIX; contributions welcome).
- VixTab is an independent project, not affiliated with or endorsed by Anthropic.

## Security

- The extension only accepts four actions on Claude tabs (open, close, layout, even), validates session ids and labels, and
  runs nothing else. Any process of your user account can write a command file — the same trust boundary as your account.
- `vixtab` talks to the network through git, to read the Claude account's usage, and, once you connect a job source
  (`vixtab remote connect`), to that URL only, over HTTPS. The job source's token is stored in a file only your user can
  read and is never printed or logged; redirects are not followed, so it is never sent elsewhere. It never stops protected
  processes (VS Code, Claude Code, sshd, the desktop shell).
- **What reaches your remote.** With a private board, only the code that ticket sessions merge. The board (tickets, questions, answers, who worked
  on what) and VixTab's config stay on your machine; `vixtab board migrate` is the one command that commits to `main` on its
  own, to remove an old board from it.
- **Folder trust.** To create a labeled session without a model turn, VixTab briefly runs the Claude CLI (it types
  `/rename` and `/exit`). It does so only for a folder that is open in a VS Code window running VixTab — VS Code runs extensions
  only in workspaces it trusts, and the Claude Code tab there runs without its own trust prompt — and passes that CLI Claude Code's
  `CLAUDE_CODE_SANDBOXED` switch so it does not stop at *Do you trust the files in this folder?*. Nothing is written to
  `~/.claude.json`: a `claude` you start yourself in a terminal still asks. For any other folder VixTab stops and answers the
  prompt only with `--trust`.
- Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
bun install
bun run vixtab doctor          # run from source
bun test test/                 # unit tests + the playground demo
bun run typecheck
bun run diagrams               # re-draw docs/images (rough.js + Patrick Hand, OFL)
bun run build                  # dist/: CLIs, .vsix per platform, archives, SHA256SUMS
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © phanthaitrung. The diagrams use the Patrick Hand font (SIL Open Font License 1.1).
