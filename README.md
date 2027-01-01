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
the ticket is done. Every ticket works in its own git worktree. Finished tickets are tested together, once, and land on `main`
in one push.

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
- **Parallel without conflicts.** Atomic locks, one git worktree and branch per ticket. A finished session hands its ticket over
  and ends; one background worker puts everything handed over on the newest `main`, tests it once and pushes it. A red test
  sends the ticket that caused it back, the others go on. Red tests never land. [How ↓](#the-merge-worker)
- **A private board.** Tickets, questions and answers live in a git repository on your machine, next to the project and
  never pushed: your remote receives only code. [Where ↓](#where-the-board-lives)
- **Sessions wait for each other, only when they must.** Parallel is the default. A ticket created `--after T-003` cannot be
  claimed before T-003 is done, and the orchestrator is woken with `ready T-005` the moment it can start; a session that asks a
  question waits for the answer; two tickets on the same file both run, and the later one is told to rebase when the first
  lands; tickets beyond the machine's room wait in the queue. [How ↓](#sessions-wait-for-each-other-only-when-they-must)
- **Resource gates instead of a fixed session cap.** A new tab opens only while RAM in use stays at or below 92 % (counting
  RAM reserved for tabs opened in the last 90 s) and swap, commit charge (Windows) and CPU have room. Heavy steps (full test suites, E2E, builds, browsers) go
  through elastic, memory-capped slots — a cgroup on Linux (also without a systemd user session), a Job Object on Windows.
- **Tests that already passed do not run again.** `vixtab test` keys each test file on its contents and the files it imports;
  one that passed on identical inputs — in this worktree or any other of the project — is skipped, and merges use the same
  records. Steps of one group run side by side within the run's CPUs, and the steps that fail most often for their run time
  can go first. [How ↓](#incremental-tests)
- **What the merges skip is checked on `main`.** In the background, when no other run needs the machine, VixTab runs the whole
  suite on the newest commit, names the commit and the ticket that broke a test, and learns the dependency it had missed.
  [How ↓](#verification-of-main)
- **Progress for every long wait, as bars.** A merge, a heavy run, a gate or usage wait says every 30 s how far it is and how
  long is left (`tests-pre ████████──────────── 42% 2m30s of ~6m, eta 3m30s · step 7/19 unit`, a split step one bar per part);
  `vixtab progress --watch` redraws them in place in any terminal, the VS Code status bar shows a compact bar per running
  merge (`T-050 ●●●○○ 58% 3m`) and the place of each ticket that waits, and the Timeline view a *Running now* strip.
  [How ↓](#progress)
- **A timeline of every ticket tab.** The VS Code **Timeline** view draws each ticket as a Gantt row — working, asking, handed
  over, the tests of its batch and the push, with their results — plus who held the merge lock and the machine's heavy slots,
  in rows or in columns; `vixtab timeline` prints the same in a terminal. [How ↓](#timeline)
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

The skills are always those of the installed CLI, which they call: another build (an extension of another version, a build
under test) lets `~/.vixtab/bin/vixtab` install its own instead of writing its skills. `vixtab setup` changes both.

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
| `vixtab playground demo board` | 4 parallel claims, an early claim (before its After ticket) refused, duplicate claim refused, overlap report, three merges at the same moment, red tests blocked, `rebase`, `ready` and `ask` events, `done` stopping a leftover process, an abandoned lock taken over, no board file on the project's remote — 20 checks | a terminal | none |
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
4. **Waiting costs nothing.** `vixtab wait T-001:<pid> …` runs in the background and exits only when a ticket is done or came
   back from its merge, asks a question, needs a rebase, or its session died. No polling loop in the conversation.
5. **Opening a tab costs nothing.** VixTab starts the Claude CLI in a pseudo-terminal, types `/rename <label>` and `/exit` —
   no model turn — then asks the VS Code extension to open that session in a new column.
6. **Cheap checks.** Before closing a tab, the orchestrator trusts `vixtab ticket list` and the waiter instead of reading
   transcripts or diffs.
7. **A fresh orchestrator.** When the orchestrator's own context gets large, it writes a short handover note, opens a fresh
   *Orchestrator-2* tab and stops.

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/layout-flow-dark.svg"><img src="docs/images/layout-flow.svg" alt="How VixTab lays out the tabs: one orchestrator column, one new column per ticket, closed when done" width="100%"></picture>

## Sessions wait for each other, only when they must

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/dependencies-dark.svg"><img src="docs/images/dependencies.svg" alt="Tickets wait only when they must: After dependencies, questions, a shared file to rebase on, and the resource gate" width="100%"></picture>

Tickets run in parallel by default. A session waits only for one of these reasons, and spends no tokens while it waits:

| Reason | How it is declared | What enforces it | What wakes things up |
|---|---|---|---|
| it needs another ticket's result | `vixtab ticket new … --after T-003[,T-004]` (the **After** column) | `claim` refuses (exit 8) until every After ticket is ✅ DONE; `vixtab ticket ready` lists what can start | the orchestrator's waiter prints `ready T-005` together with `done T-003` |
| it has a question | `vixtab ticket ask T-002 "…"` (status ❓ ASK, question in the ticket) | the session stops | `ask T-002 #1` → the orchestrator answers (`ticket answer`), or asks you first |
| it shares a file with another ticket | the ticket's **Area**; `vixtab ticket overlap` | the tests run on both together, or on the later one on top of the first | `rebase T-004 recipes/INDEX.md` when the other ticket lands |
| the machine is full | — | `session open` exits 6 while the resource gate is closed, or waits for it with `--wait-gate` | the next `done` frees room; the ticket opens then |
| its session died | — | the ticket keeps its lock and worktree | `gone T-002` → a fresh session continues with `--takeover` |
| VS Code or the machine restarted | — | the same, and Claude Code keeps the conversation | `gone T-002 its conversation is still there: vixtab session restore T-002` → [1 command](#after-a-restart) brings the sessions back |

A ticket session can also wait by itself: `vixtab wait --as T-005 T-003` in the background, then rebase and continue when it
prints `done T-003`. Several orchestrators can wait side by side: each `--as` name keeps its own record of the events it has seen.

### After a restart

After a restart VS Code shows its tabs again, but starts the Claude process of a tab only when somebody looks at it. A tab behind
others has none: no message reaches its session, and `session open` finds the label taken (exit 5).

`vixtab session restore` brings the sessions of all tickets in work back (or those that you name). It closes the tab without a
process and opens the conversation in a new tab of the same label, through the same gates and in the same windows as `session
open`, on the model it had. No model turn runs. A session that still runs, in any window, is left alone; its line ends with
`existing=yes` and has the pid it has now.

A ticket can have had several conversations: VS Code forks its tabs when it restarts, and a change of the Claude account goes on in a
copy. VixTab takes the one that was used last. When two were used side by side it cannot tell: it names both and opens none, and
`--session <uuid>` says which. A session that runs on an older conversation is named too, and left.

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

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/lifecycle-dark.svg"><img src="docs/images/lifecycle.svg" alt="Ticket lifecycle: TODO, claim, DOING, ask and answer, HANDED OVER to the merge worker, returned when red, DONE" width="100%"></picture>

The board's `README.md` is a table with one row per ticket (`☐ TODO`, `⏳ DOING (session)`, `❓ ASK (session)`,
`⏳ HANDED OVER (session)`, `⏳ RETURNED (session)`, `✅ DONE (session)`), next to one Markdown file per ticket. Every change
(new ticket, claim, question, answer, hand-over, return, release, done) is one commit on the board, so its history shows who
did what and when. A session writes its `## Answer` in the ticket file that `claim` printed, then hands the ticket over; the
[merge worker](#the-merge-worker) commits it with ✅ DONE once the code is on `main`.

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

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/merge-queue-dark.svg"><img src="docs/images/merge-queue.svg" alt="Four tickets handed over to the merge worker: put on main together, tested once, pushed together; the one with a red test comes back" width="100%"></picture>

- **Claim** creates the lock `T-NNN` with `mkdir` (atomic on ext4 and NTFS): two sessions can never take the same ticket.
- Each ticket gets a worktree `<repo>.vixtab/wt-T-NNN` on branch `vixtab/T-NNN`, and a private port in `.vixtab.env`
  (`base + ticket number`, moved by +1000 when something already listens there).
- **Ids and branches from another system** are kept: `ticket new "<title>" --id JOB-12` (capitals or digits, `-`, a number;
  an id already on the board exits 5) and `ticket claim JOB-12 --branch job/abc-12 --from origin/dev`. The worktree is on
  that branch, continued from the remote's branch of that name when there is one, else started from `--from` (a branch or
  commit; default `main`). The branch is recorded with the claim, and `hand-over`, `merge`, `done` and `release` use it; the
  merge still puts its commits on `main`. The board's own numbering (`T-NNN`) goes on as before.
- **Board edits take their own lock**, `board`, and each one commits only the files it changed, so tickets claimed or
  finished at the same moment never conflict on neighbouring rows.
- **Uncommitted work stops a hand-over** (exit 2, with the files): a change that is not committed, or an untracked file that
  git does not ignore (commit it, or ignore it in `.gitignore` or `.git/info/exclude`). The tests would see such a file, the
  push would leave it out.
- **An ignored file is not overwritten.** When a ticket takes a file out of git and keeps it on disk (`local.cfg`), or `main` has since added one
  that the ticket ignores, git replaces or deletes the one on disk without a word as soon as the other commit comes into the worktree. A merge that
  needs that stops before it touches anything (exit 1) and names the files: move them away, run `git rebase origin/main` in the
  worktree, put back those that git still ignores, and merge again. When the ticket was tested in `wt-merge`, it is on `main` by then, and only its worktree waits.
- **A git step that fails stops the merge loudly.** Fetch and push are tried again 3 times (after 1, 2 and 4 s) while the
  remote cannot be reached (name resolution, a connection refused, reset or timed out). If it still fails, `ticket merge`
  prints the git command and its message and exits 75 (before 1.1.0: 9); what was handed over stays, and is merged once the remote answers.
  `done` refuses (exit 2) while the ticket's branch has commits that are not on the fetched `main`, and exits 75 when `main`
  cannot be fetched; `done --force` marks the ticket done anyway, without a push, and keeps its branch.
- Locks whose owner died (same host, pid gone) are taken over automatically, through a second lock so that two sessions cannot
  both "repair" the same lock. A lock that cannot be written (no room on its drive) is not taken: the command ends and says why.
  One that was left without the name of its owner is taken over after 10 s, once no process has its file open for writing.

### The merge worker

A session does not merge. It hands its finished ticket over, and one background process per project, the **merge worker**,
tests everything that was handed over **once, together**, pushes it and marks the tickets done. Whoever hands a ticket over
starts the worker; it ends when nothing is left.

- **`vixtab ticket hand-over <id>`** needs a written Answer and a clean worktree. It runs the quick tests (below), records the
  commit and returns: `T-012 is handed over (4f1c9a2b77), NOT on main yet`. The session is finished then: once the ticket is
  on `main` the worker marks it ✅ DONE and removes the worktree, without `ticket done`.
- **`vixtab ticket merge <id>`** does the same and waits for the result: exit 0 means that the ticket is on `main`. Meanwhile it
  prints what the worker does, the ticket's place and how long is left. A board on `main` (made by 0.7.0 or older) allows only
  this command.
- **One batch, one test run.** The worker puts the commits of every ticket handed over on top of the newest `main`, in the
  order they came, runs what is due, and pushes them together. What is handed over during the run is the next batch: 5
  tickets that finish while a run is on need that run and one more, not 5. Tickets handed over with different flags or test
  commands are not tested together.
- **Quick tests before the hand-over**: only the test files that the ticket's own changes reach by imports or by [learned
  dependencies](#verification-of-main). A step without `files` (a type check) joins when they build on it
  ([`after`](#groups-and-fail-fast-order)), or when it takes no longer than those files do: by its last time in this
  worktree, and where it was never green here by the longest of its recent times and of its last run in a new worktree, as
  what it builds is not here yet. The output says how many steps were left out for their time. Red: not handed over. The
  batch runs everything else that is due, so a session need not run the whole suite. The quick tests run in the ticket's own
  worktree, so what they build takes room on the disk there, for each ticket that is handed over at the same time: `after`
  keeps builds out that a test file does not need.
- **A red test sends one ticket back; the others go on.** The red files, and only those, run again alone: first with the
  whole batch, then with half of its tickets, and so on, until the ticket that made them red is known. The others are merged.
  A file that is green alone was red beside others, so that same run is made once more: the same files, in the same parts and
  order. Green: a flaky test (`vixtab flaky`), and the batch goes on. Red again: something in that run makes it red, the search
  goes on with that run, and the ticket comes back with `red only together with other files of its run: test/b.test.ts, green
  alone`. Each run made for this question goes to its end, whatever is red in it: a red of `main` does not stop the steps beside it or
  after it. A file that did not end in a run counts neither as red nor as green there. Such a run is kept with the tickets that were in it: each later hand-over of one of them makes it first, whatever is
  green file by file, and judges it anew, until the ticket is on `main`. A file that is red alone hides what others leave for
  it. No merge waits for that: once a ticket of such a run is on `main`, the verification of `main` makes that run once, in the
  background, and names the ticket if it is red. With `"verify": false` nobody asks. A file that was red only by a time limit
  under load is not asked a second time. A run that names no file (`merge.final`, a test command without test files), or that did not finish
  (the time limit, no memory, a killed runner), says nothing about a single ticket: each of the batch is then tested in its
  own worktree. A kept run that does not finish on `main` either is no ticket's fault, except for a ticket that came back
  because of that run before: only the run itself, made to its end, clears it. When it no longer finishes on `main`, mend
  `main` first. A test that is red in the same way on the commit of `main` that the batch is on stops nobody ([when that
  counts](#verification-of-main)). Nor does a step without `files` when `main` was red there on the same inputs: `step build is red
  on main at 3d292442d6 on the same inputs — not by this ticket`. What builds on it still runs: green counts, and red is `main`'s
  too when the ticket changes nothing that it depends on. Any other red is the ticket's, also when `main` was red there without
  naming a test: a build that reads a file the ticket changes, a step without `inputs` (it reads the whole tree), a test file
  that does not end when it runs alone, files that share a red run without a [`{report}`](#incremental-tests) (with one, VixTab knows which test it
  was). The message then says so: `main was red in step build at 3d292442d6: hand over again when main is green, or mend it in
  this ticket`. The ticket that mends the build gets to `main` once its own run is green: it mends what the build had hidden too
  (`which hid test/app.test.ts`). 2 red steps, of which the later one builds on the earlier one (the default of
  [`after`](#groups-and-fail-fast-order)), need 1 ticket that mends both, or both tickets in 1 batch.
- **The ticket that comes back** is `⏳ RETURNED` on the board, with the reason, the red tests and the log. A `failed` event
  tells other programs, `vixtab wait` prints `returned T-012 tests-failed <log>`, VS Code shows a notification, and `vixtab
  status`, `ticket list` and `doctor` list it. Its session fixes it and hands it over again. A headless session goes on by
  itself with the reason as its next prompt, but only once for the same red tests: after that the orchestrator decides.
- **Conflicts.** A ticket that conflicts with `main` comes back with the files and the commit it conflicts with (`ticket merge`:
  exit 4, the rebase left in the worktree to resolve). One that conflicts only with a ticket before it in the batch waits for
  the next batch, as that one may still come back.
- **Nothing untested is pushed.** The commit that is pushed is the commit the tests ran on. The tests run without a lock;
  `merge-main`, the lock for writing to `main`, is taken for the push only. When `main` moved meanwhile, the batch is built
  again on the new `main`, and the tests that this makes due run under that lock. A run counts as green only when every test
  it had to run has a green result.
- **Nothing is lost.** Each hand-over is a file in `<home>/handover/` and its commit is pinned in git. When the worker is
  killed, the next `ticket merge`, `hand-over`, `ticket list`, `status` or `wait` starts a new one. It first finds out
  whether the last push arrived, then goes on. A ticket whose own worktree the worker tests in at the moment, or did when it
  was killed, can be merged or handed over again at once: the command first gets the worktree back on its branch.
- **A changed config or a new version counts from the next batch on.** The worker works with the `vixtab.config.json` and the
  VixTab that are there when a batch starts. When one of them has changed, a new worker takes over before the next batch, also
  while that waits for its heavy slot, at the same place in line. A batch whose tests have started ends with what it began
  with. A config that is not valid, or away, at that moment changes nothing: the worker goes on with the one it has and looks
  again before the next batch. The worker's log, `<home>/logs/merge.log`, says why a new one took over. What a ticket was handed
  over with (its test command, time limit and flags) stays as it is.
- **Without its config a project merges nothing.** While `vixtab.config.json` is missing in a project that has a board,
  `ticket merge`, `hand-over` and `finish` end with exit 2: the defaults have no tests. No worker is started while it is missing
  or not valid; `wait`, a waiting `ticket merge` and `status` say so, and what was handed over goes on once it is back.
- **A worktree stays yours after the hand-over.** Commits made after it are not part of the merge, and files that are not
  committed are never deleted: the ticket is merged as it was handed over, then comes back and says what is left in its
  worktree. `ticket claim --takeover` and `ticket release` take a ticket back that is not pushed yet.

**When tickets are tested together.** In every project, without a setting, as soon as 2 tickets wait that run the same
tests. A batch runs in the gate worktree, `<home>/wt-merge`, a clean checkout, and a green run there proves itself: it is
pushed, and from then on, or once the [verification of `main`](#verification-of-main) has passed, a single ticket is tested
there too (before that, in its own worktree). A red run there proves nothing about a ticket, as the checkout lacks what git
ignores (a `local.env` in the ticket's worktree). What follows depends on what was red:

- **A command that names no test files** (a plain `test`, a step without `files`, a command after `--`, `merge.final`), or a run that
  reached its time limit: each ticket of the batch is tested in its own worktree, one at a time, and that run alone decides
  whether it is merged or comes back.
- **Test files that `tests` in the config names** are run again one by one, so of a batch only the ticket that broke one comes back.
  Files of 1 command that names no test (no `{report}`) are red together: that command is made again as it was, on `main` too.
  One that is red without any ticket is run on `main` in a ticket's own worktree too: red there, it stops nobody; green there, the
  checkout is at fault, and nobody comes back for it. A ticket whose test passes only in its own worktree comes back with that
  sentence and the files that the checkout lacks: commit them, or let `setup` create them. A step without `files` is
  treated like these once the [verification of `main`](#verification-of-main) has passed.
- **`setup`** runs on `main` as well, and once more with the batch. Red on `main`: nobody comes back, and the tickets are tested in their
  own worktrees. Green on `main` and red with the batch again: the ticket with which it fails comes back, the others go on.

**When no ticket explains the red,** because all of them were green in their own worktrees or `setup` fails on `main` too,
every ticket is tested in its own worktree for a while. `vixtab status` and `vixtab doctor` say in one line what was red,
how it ended, what the checkout lacks, since when, and when it is tried next: after as long again as it has been red so far,
and at least as long as the run took. So a flaky test costs a short pause, and a checkout that cannot work is tried less and
less often. It is tried at once when something changes that could make it work: `setup`, the test command or steps,
`merge.final`, the config they run under, a lockfile, a file that those commands name, the red test, what was missing; and
once after the verification of `main` has passed. If it is red then too, the pauses start short again. A green run there
ends it. Before each try `setup` starts from nothing, as what it had made may have been the reason.

**Where it is only a question of time.** Tests that name no files and are never verified (a plain `test` command without
`merge.select`, a command after `--`, the `merge.select.docs` command) are decided in the tickets' own worktrees whenever
they are red, so a clean checkout tells no more than those and has to be the faster way. Once a run there, its `setup`
included, and one in a ticket's own worktree have been timed, it is used when it costs less than the runs that it replaces:
for a single ticket too when it is faster, only from 5 tickets on when it takes 4 times as long. A slow one is timed again
after a while, less and less often, and `vixtab status` and `vixtab doctor` say when it does not pay for 2 tickets.

The project's tests, each command after `--` and the `merge.select.docs` command are judged on their own, and different commands
never share a run. `"merge": { "gateWorktree": true }` says that all of it passes in a clean checkout: every ticket is tested there
from the first one on, and a batch that is red as a whole is halved there until 1 ticket is left, which comes back. `false`: never there.

**The gate worktree stays warm.** Build folders such as a Rust `target/` are keyed on the worktree's path. `wt-merge` has a
fixed one, and each batch rewrites only the files that differ, so builds there are incremental. It is cleaned before each
use except `merge.gateKeep` (default `["target", "node_modules"]`); the project's `setup` runs there again whenever the
files of the commit are not exactly those that its last green run saw, as it may read any of them (a lockfile, a schema that
it generates code from), when the setup command changed, and when the cleaning took away something that it had created. So
**`setup` should be able to run again in the same folder** and bring it up to date, as an install command does, quickly when
there is little to do. It starts from what the last green `setup` left, or from nothing: after one that failed or was
stopped, what `gateKeep` names is cleaned too, as half an installed folder looks like a whole one. One that is red on what
the last one left (`mkdir node_modules/gen`, a `git clone` into a kept folder) runs once more from nothing before it counts
as red, and starts from nothing at once the next time. That cleans `target/` too, so every batch builds from nothing until
`setup` uses `mkdir -p`. Put in `gateKeep` what is slow to create (`.venv`). Files that git holds and that `setup` or a git
hook changes are put back, and the output names them: the tests see the commit's. When the tests themselves change such files, the output
names those too, and `main` gets them as they are committed. A ticket's own worktree is made in the same way, from its
commit and `setup`: what the tests need beside the files in git belongs in `setup`, so that both have it. A test that skips
itself where a file is missing passes there unseen. Processes that a run left behind there are stopped. `vixtab worktree
list` and `vixtab doctor` show it; `worktree prune` never removes it.

**What the tests get**: `VIXTAB_PHASE` (`pre`, or `locked` for a run under the lock), `VIXTAB_BASE` (the `main` commit they run
on), `VIXTAB_TESTED` (the commit that passed before, when `main` moved), `VIXTAB_TRAIN` (the ids of a batch of several
tickets, one per line), `VIXTAB_WORKTREE` and `VIXTAB_CHANGED_FILES` (a file listing the changed files against `VIXTAB_BASE`,
one per line, deleted and renamed ones included; it lives in the worktree's git folder), so a project's gate can skip what
the batch did not touch.

### What a merge tests

- **Each merge tests only what the change needs** (`"merge": { "select": { … } }`; without `select` nothing changes). Each
  changed file counts by the first rule it meets: it matches `full` (root config, lockfile, shared tooling), or it is the
  `Cargo.toml` or `Cargo.lock` of the workspace folder → the full test command; it matches an `owners` glob → the packages
  listed for it (a shared folder outside the packages that their tests read); it lies inside a package of the `workspace` →
  that package, also when it matches `ignore` (`packages/a/README.md` counts for `a`); it matches `ignore` → nothing; anything
  else (in the workspace folder but in no package, or known to no rule) → the full test command. The packages of the
  `workspace` folder: those of a bun, npm or pnpm workspace (`workspaces` in its `package.json`, a list or `{ "packages": […]
  }`, or `packages:` in `pnpm-workspace.yaml`) and the crates of a Cargo workspace (`[workspace] members` in its `Cargo.toml`,
  globs, minus `exclude`; each crate named by its `[package] name`), both when the folder has both (a name in both makes the
  run full). One full file makes the run full; else the packages found and every package that depends on them, transitively,
  are affected — for a package, through `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies` on
  another package; for a crate, through a path dependency on another crate (`path = "…"` in `[dependencies]`,
  `[dev-dependencies]`, `[build-dependencies]` or their `[target.'…']` forms, `workspace = true` through the root's
  `[workspace.dependencies]`, or a dependency the root's `[patch]` points at a crate). The `affected` command runs,
  `{packages}` replaced by their names (shell-quoted) and `{packages:<prefix>}` by each name after `<prefix>` and a space
  (`cargo test {packages:-p}` → `cargo test -p a -p b`), or the test command when `affected` is not set; else (ignored files
  only) the `docs` command, or no tests. The tests get `VIXTAB_SELECTION` (`full`, `affected` or `docs`) and, for `affected`,
  `VIXTAB_AFFECTED_PACKAGES` and `VIXTAB_AFFECTED_DIRS` (names and repo-relative folders, one per line); without `select`
  these are removed from the environment. One line before each run says what and why — `tests: affected 3/45 packages (a, b,
  c) from 7 changed files`, `tests: skipped, docs only (4 files)`, `tests: docs check (4 files)`, `tests: full (bun.lock
  changed)` — and the timings line (`tests-pre 2m10s (affected 3/45)`) and the `merged` / `failed` events (`selection`) carry
  it too. A selection that cannot be computed (a workspace file it cannot read, a bad `package.json` or `Cargo.toml`, an
  `owners` entry that names no package) runs the full test command and says why: an error never means fewer tests. For a
  batch, the changes of all its tickets count. When `main` moved during the tests only in ignored files, they do not run
  again; otherwise what the batch's and `main`'s changes need together runs. What a merge skips runs on `main` afterwards, in
  the background ([Verification of main](#verification-of-main)). `ticket merge --full` runs one merge in full; `vixtab gate
  --full` runs the full test command on `main` in a temporary worktree and records it when green; `vixtab gate --explain
  [<id>]` prints, running nothing, how each changed file counts and what a merge would run, to tune the globs.
- **A merge does not run again what already passed.** Its tests go through the [test cache](#incremental-tests). With `tests`
  in the config and no command after `--`, the steps of `tests` are the gate: a unit already green on identical inputs — in
  the session's `vixtab test`, in another worktree, in an earlier batch — does not run, so a batch runs only the units whose
  inputs its tickets' or `main`'s changes touched. This holds for a `full` or `affected` `merge.select` run too (the cache
  already narrows to the changed inputs, so `merge.select.affected` is for projects without `tests`); `ignore` and `docs`
  still decide first. Without `tests`, the test command (`test`, or the one after `--`, for that command only) is keyed on the
  whole tree: a run on the exact tree already green is skipped (`tests: already green on this exact tree (T-012, 4m ago) — not
  run again`), and a green run is recorded. One line before each run says what the cache saves (`tests: unit 3/29 files to run
  (26 already green on identical inputs), types already green`), the timings line too (`tests-pre 1m02s (3/29 run)`), and the
  `merged` / `failed` events carry `cache` (`ran`, `cached` per phase). `--full` and `vixtab gate --full` run every unit and
  refresh the records. A test command that runs less by itself in a merge (through `VIXTAB_CHANGED_FILES`) records that run
  like any other: give such a project `tests` instead.
- **Aggregate checks run once per batch** (`"merge": { "final": "<command>" }`): cross-target builds, licence and dependency
  audits, a packaging smoke test. The command runs after the tests of the batch pass, on the commit that will be pushed, not
  when `merge.select` finds that the change needs no tests or only the docs check. It gets the test command's environment
  plus `VIXTAB_FINAL=1`, a heavy slot and `merge.testTimeout`. Every step of the tests without `files` may be a build that
  it needs, so those that did not run in that worktree on the same inputs run again before it, also when they are green
  already. `"final": { "run": "<command>", "after": ["build"] }` names the ones that it needs, `"after": []` says none, as
  in a [step](#groups-and-fail-fast-order). Red or timed out: nothing is pushed, and each ticket is tested in its own
  worktree to find the one that broke it (`Tests failed (merge.final, exit 2) — NOT pushed to main.`); the message names the
  steps that did not run there as `after` leaves them out.
- **A hung test cannot hold the queue.** Each test run is stopped after `merge.testTimeout` (default `30m`; `45m`, `2h`,
  `900s`, a number of seconds, `0` = none; `VIXTAB_MERGE_TEST_TIMEOUT`, `--test-timeout <dur>`), with every process it started
  (`taskkill /T /F` on Windows, its own process group elsewhere: SIGTERM, then SIGKILL after 5 s): `Tests timed out after
  30m; test/a.test.ts did not end — NOT pushed to main.`, exit **124** for `ticket merge`. With `tests` the message names the files
  that did not end: the one that hangs is among them. Every merge ends with one line such as `merge timings: wait-batch
  40s, wait-slot 1m10s, tests-pre 12m04s (31/212 run), push 4s, total 14m02s`: `wait-batch` from the hand-over to the start of
  its batch, `tests-pre` the tests without the lock, `tests-locked` those after `main` moved, `tests-find` the search for a
  red test's ticket, `final`, `setup` in the gate worktree. The `merged` and `failed` events carry the same numbers in
  seconds.
- **A timeout on a busy machine is retried once, never hidden** (`merge.retry`, on by default). A test run that went red
  only because tests ran past their own time limit while the machine was loaded runs those tests once more before the merge
  counts as red. All of these must hold: every failure is a timeout (each failed test case's failure type and message in the
  step's `{report}` match `merge.retry.timeoutPattern`, which covers bun, jest, vitest, mocha, Go and a generic "timed
  out"; a hook counts only when it matches too; an assertion, a crash or a red exit without a failed test in the report means
  no retry); the machine was under load during the run (its average CPU ≥ `merge.retry.minCpu`, default 80 %, or the run
  took ≥ 1.5× what its units took in their last green runs); and the run was not stopped by `merge.testTimeout` (exit 124
  stays red). With per-file results (a step with `files` and `{report}`) only the files with timeouts run again, in one run
  of that step; otherwise (a step without them, the whole-tree `test` command) the whole command runs again only with
  `merge.retry.whole: true` (off by default: costly, and without a report the timeouts are read from the output, against the
  runner's summary line), else the red message says a retry would need `{report}` or `merge.retry.whole`. A per-file retry
  needs a complete report: every other file of the run in it as passed, and no more failures in the runner's summary line
  than in the report (a file that fails to load, or throws between its tests, can be missing from it) — else no retry. When the
  output has no failure count that VixTab can read, or bun counts an error outside the tests, the retry repeats all files of
  the run. At most
  `merge.retry.max` (1, at most 2) retries per step and run; a test that fails again, timeout or not, is red (`unit: failed
  again on retry: test/remote.test.ts "repo add"`). Every retry is visible: the line before (`unit: 2 test(s) timed out
  under load (cpu 94 % avg; 5.2 s) — retrying the 2 file(s) once: test/remote.test.ts, …`) and after (`passed on retry`),
  the timings line (`tests-pre 24m10s (12/29 run, retry 1m05s: 2 files, timeouts under load)`), the progress and timeline
  phase `tests-retry` (`tests-locked-retry` under the lock), the `retried` list of the `merged` / `failed` events. A
  file that passed only on retry gets no green record: the next run runs it again. Each retried test case adds one line to
  `<home>/flaky.jsonl` (ticket, phase, result, load); `vixtab flaky` lists them by number of retries, and `vixtab doctor`
  warns about a test retried 3 times or more in 7 days (`flaky: test/remote.test.ts "repo add" needed 4 retries in 7 days
  (timeouts under load) — raise its limit or make it faster`). `vixtab test` uses the same rule. The list also has the tests that
  were red and green on the same inputs without that.
- **Merges do not drown the machine.** Each test run of a merge (and of `ticket finish`) first waits for a
  [heavy slot](#resource-gates) of the machine, shared with `vixtab heavy` and every other project, without any lock, and holds
  it until the run ends, green, red or timed out. Waiting prints one line with the reason (slots busy, RAM, CPU); the time
  goes into `wait-slot` and the events' `waitSlot`. Tickets handed over while the batch waits for its slot ride along. The
  tests run at low CPU priority and are not memory-capped (a gate that passed before must not start failing): `"merge": {
  "mem": "8G" }` caps them with `heavy.cap`'s mechanism. A run that comes up against that cap and ends without a report is no red test: its
  ticket comes back as `out-of-memory` ([memory caps](#configuration)). A run that met a full drive is none either, and there the tickets
  keep their places ([room on the drives](#room-on-the-drives)). `--no-heavy`, `"merge": { "heavy": false }` or
  `VIXTAB_MERGE_HEAVY=0` start at once. A project that declares `heavy.cpus` gets the CPUs its test run was granted in
  `VIXTAB_HEAVY_CPUS`. Do not wrap `ticket merge` in `vixtab heavy`; a `vixtab heavy` or a merge started inside a run that
  holds a slot (`VIXTAB_HEAVY_SLOT` names it) takes no second one and passes `VIXTAB_HEAVY_CPUS` through.

## Light worktrees

Many worktrees of one repository add up fast, so `vixtab doctor` (also `--brief`, which the orchestrator runs before every
batch) checks what makes each one heavy. These checks only detect and explain: VixTab never changes a machine setting.

- **Package cache on another volume.** bun and pnpm hardlink packages from their cache into a worktree, but only when the cache
  is on the same volume (drive on Windows, device on Linux and macOS) as the worktrees. Otherwise they copy every package into
  every worktree: measured 606 MB per worktree copied, about 11 MB hardlinked (and a re-install in 8 s). doctor finds the cache
  the way bun does (`BUN_INSTALL_CACHE_DIR`, `[install.cache] dir` in the project's `bunfig.toml`, then in
  `~/.bunfig.toml`, else `~/.bun/install/cache`; pnpm: the `store-dir` of the project, else `pnpm store path`, asked outside the repository) and, when it is elsewhere, prints the fix with a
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
commits that are not on `main`. It deletes the way `done` does (links never followed, locked files tried again a few times)
and says what stayed, with each failing path's error. `--build` also deletes the build folders of the worktrees that stay (not
⏳ DOING or ❓ ASK; only folders git ignores entirely). `--dry-run` prints what would go and the space it would free. The [gate
worktree](#the-merge-worker) `wt-merge` is listed with its size and never removed, nor its build folders; `vixtab doctor`
reports its size, last use and last setup. The one that VixTab 1.0 used, `wt-gate`, goes once no merge of that version runs.

### Room on the drives

Build folders fill a drive: each ticket's worktree has its own, and that of the gate worktree `wt-merge` stays, as a warm build is what
makes a batch fast. Nobody cleans it: VixTab deletes no part of a build folder by itself, since only the build tool knows what it still needs.

`vixtab status` and `vixtab doctor` have a `room` line: what is free on each drive that the project writes to (its worktrees, the temporary
files, folders that the config's `"env"` or `CARGO_TARGET_DIR` name), how much of it went during the last batch, and the largest build
folders (doctor and `worktree list` measure them, `status` shows what they found). It is a warning when less is free than went during the last
batch, or when the merge worker waits for room:

```
$ vixtab status
  room       Warning: less room on D: than went during the last batch. D: 6.2G free of 931G (worktrees; 9.8G went during the last batch); largest build folders, 2h ago: wt-merge 44G, wt-T-012 24G, wt-T-015 13G
```

**A full drive is no red test.** A run that ends red and met one did not finish: `Tests did not finish: no room on D: (312M free)`. Nothing of
it is recorded, green or red, no test is called flaky, no ticket is looked for, and `main` is not listed as red. The tickets keep their places:
the merge worker waits, says so in `status`, `gate status`, `ticket merge`, `vixtab wait` (`no-room D: 312M free, goes on with 624M`), the
`no-room` event and a notification in VS Code, and **goes on by itself** once there is room: twice what was left, never less than went during
the leanest of the last 5 batches, and twice what the try before had, so that few runs are made to find out how much it takes; never more than
went during any of them. The same holds
for the setup of the gate worktree, `merge.final`, git's own writes in a batch, a push to a remote that is a folder of this machine, and the files and locks of VixTab itself that cannot be written: the
worker stays, and says that it waits as soon as that can be written. How much is missing there nobody can say, so it tries again by itself: after
1 s, then after as long as it has waited so far, or as soon as twice as much is free. What was pushed already is marked done then, and what came back
says so on the board. A ticket's own worktree in which git had to stop half way is on its branch again, as it was, once there is room; a file that its
session has changed meanwhile is kept, the ticket comes back, and the message names the file. The verification of `main` waits for room in the same way
(`vixtab verify status` says so) and is made again then; when that fills the drive too, though there was or may have been room enough, it says that it cannot tell, and whether a heavy run
of somebody else was beside it. A ticket that waits for what it says keeps its place.
Quick tests that met a full drive hand nothing over: hand over again once there is room.

**A ticket that fills the drive by itself** holds nobody up. When the batch began with as much room as went during any of the last batches (while none is
known: with more than half of the drive), waiting is no answer: its tickets are tested one at a time, after all others. One that
fills the drive alone comes back with the reason `no-room`, and its message says how much was free. When heavy runs of others were beside it on that
drive, or git or a run on `main` met the full drive, it is tried once more before that, and the message says so.
While no batch is known and less was free, the tickets are tested one at a time as well when the drive is full 2 times in a row, or when as much is free again as the batch
has left on it, but none comes back for that: as soon as one is through, it is known what a batch takes. When none is, all of them wait for twice as much room.

- **How it is told.** By 2 things together: the system's own error is in the output (`ENOSPC`, on Windows the errors 112 and 39, by name, number or
  words, also as git, SQLite and Microsoft's linker say it; the lines of source code that a test runner shows, `12 | …`, are not read), and by measurement the drive was short while it ran: less was left than went between 2 looks at it (2 a second), so it may have been full between
  them, or the batch began with less than went during the leanest of the last ones. When not a single block was left of a drive that had some, that alone is enough. What ran
  beside a run that met a full drive counts as not finished too.
- **In doubt.** The words without a measured lack prove nothing: a test may print them, and a program that asks for all of its file at once is refused
  before anything is gone. That doubt never helps a ticket and never blames `main`. A run with tickets is red then: that costs a second hand-over,
  where the other mistake would keep all waiting. A run on `main` says nothing then: it excuses no ticket, and nothing of it is listed as red. There a
  measured lack is enough as well, and so is a drive that began with less than went during any of the last batches: a red run while the drive was seen to be short says nothing, whatever it printed.
- **What VixTab cannot see.** A build folder outside the worktree that no variable of the config's `"env"` names is looked at only once the error
  names its path. What a command writes straight to your terminal or file (`vixtab cache run`, a step without `files` in `vixtab test`) is not read:
  there only a drive with nothing left counts. A command that fills the drive and removes its file again between 2 looks, and says so in words of its own, is red, on `main` too, unless the drive began with
  less than went during any of the last batches. `vixtab heavy` tells nothing about drives.

What makes room:

- `vixtab worktree prune --build` deletes the build folders of worktrees that nobody works in (`--dry-run` shows them first).
- A step's [`after`](#groups-and-fail-fast-order) names the builds that it needs: what nothing due builds on is not built in `wt-merge`.
- The build tool's own switch for what it keeps beside the result, for example `"env": { "CARGO_INCREMENTAL": "0" }` with Cargo.
- A folder outside the worktrees (a shared `CARGO_TARGET_DIR`) and the inside of `wt-merge` are the project's to clean, with the build tool's own
  command: `cargo clean` in `<home>/wt-merge` while no merge runs, for example. The next batch builds again what is gone.

## Resource gates

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/gates-dark.svg"><img src="docs/images/gates.svg" alt="Resource gates: tabs open only when RAM, swap, commit and CPU have room; heavy steps use elastic capped slots" width="100%"></picture>

Defaults scale with the machine: RAM in use at most 92 % (`maxRam`: free RAM at least 8 % of the total; `minFreeRamMB`
replaces it with a fixed amount), maximum swap = total/4 (4–16 GB), commit and CPU 85 % (`maxCommit`, `maxCpu`), 1 GB reserved
per tab opened in the last 90 s. Each share is written `0.85` or `85`. Heavy slots are **machine-wide**: the heavy runs of every project on the machine share one pool (locks in
`~/.vixtab/locks`). A run starts only while fewer than its project's `heavy.slots` runs (default max(2, logical CPUs / 4))
hold a slot on the machine, and only if its memory fits; each run is capped at 6 GB unless `--mem` says otherwise. The test
runs of the merge worker take the same slots (capped only with `merge.mem`).

**The memory of a heavy run** is weighed by 2 rules, and it starts when either lets it in. The first are fixed limits: free RAM
minus the caps of runs that started in the last 90 s leaves the run's cap + 4 GB (`heavy.headroomMB`), and, on Windows, commit
(what Windows has promised to programs) with that cap stays within 85 % of its limit (`heavy.maxCommit`). A cap says what a run
must not exceed, not what it takes, so on a large machine these limits close beside tens of free GB. The second is what was
measured. These must fit together into the free RAM and, on Windows, into what is left of the commit limit, with the page files
as large as they may get while their disks have room:

- the run: the most that 19 earlier green runs of the same steps, merge or command took, all parts together. They had at least
  the same share of the test files, and the nearest count: when all but 3 files are green already, the run says nothing of a
  whole one. One with fewer files, or one that was red or was stopped, counts only where it took more than those;
- the runs that go on: what they may still take. They are hardly ever at their highest together, so VixTab plays 19 turns: in
  each, every run takes what one of its own earlier runs took, and the turn that takes most counts;
- a reserve for all other programs: the most that they rose within the time such a run takes, over the last 19 such spans, and,
  beside other runs, the most by which a run went past what was expected of it.

The 19 is the one risk that is chosen: the next one is as likely as each of 19 earlier ones to be the greatest, so 1 in 20 goes
past them all. Everything else is measured, and no project has to set anything. Where something is not known (a new machine, the
first green run of a command, a run of an older VixTab beside it), the limits decide alone. A limit that you set yourself holds
in both rules, for every run of the project. It is an upper bound for the runs of that project, not a share of the machine that
it gets: where one project allows 95 % and another 85 %, the first can keep commit above what the second waits for. A run that
waits says what is missing and who holds most of it, as `vixtab heavy --show` does: `commit 19G short: 225G of 292G commit
promised, 120G of RAM free; expected: this run 4.0G, the runs that go on 50G more, other programs 32G — node.exe holds most: 62G
in 54 processes`.

The pool also counts the machine's CPUs. A project whose heavy runs use many cores (a test runner with 20 workers) declares
`"heavy": { "cpus": 20, "minCpus": 8 }` (or one run: `vixtab heavy --cpus 20 --min-cpus 8`). Each run holds some of the
machine's CPUs: what it was granted, or, declaring nothing, logical CPUs / its project's `heavy.slots`. A declared run starts
only while at least `minCpus` (default: `cpus`) are free, or when no run holds a slot; it gets what is free up to `cpus`, and
its command reads that number in `VIXTAB_HEAVY_CPUS` to size its workers. Waiting says so: `CPUs: 40/44 held, this run needs 8
(wants 20)`. The CPUs of declared runs that started in the last 90 s are added to the CPU sample (they may not be busy yet).

The test steps of a project that declares nothing are measured: the CPU time of a step's processes over its run time, for all
its parallel parts together (`split`). The next run of the step holds the highest of its last 20 runs, rounded up, when that
is more than the default share, and is counted like a declared run: a step known to use 14 CPUs holds 14. The highest and not
the average, because on a crowded machine a run gets less CPU than it could use. A run that was stopped or timed out is not
counted; a step not measured yet weighs the default share. The measured number is never told to the command, and
`heavy.cpus` wins when set. While no run declares CPUs or is known to use more than its share, the count of slots decides.

**Waiting runs take turns**, those of every project in one line: first come, first served. A run starts before one that waits
longer only when that one would still fit beside it and beside all others that came later. So a waiting run starts at the latest
when those have ended that held a slot or stood before it when it came, however many small runs come after it and however long
they take. Meanwhile runs that leave it enough room use what it cannot use yet, unless they are expected to put its start off. A run
that asks for (nearly) the whole machine leaves no such room: the later ones wait until it has started. With `minCpus` it starts
sooner and holds up fewer. Nor does a run of a project with few `heavy.slots`, however small it is, beside projects with many: it waits
until fewer runs than that hold a slot, and the others wait with it. So give the projects of one machine about the same `heavy.slots`.
Only while other programs hold the memory that it lacks do the runs that fit go on starting: it could not start without them
either; it has its place again as soon as it would fit with no run holding a slot. Where such memory comes and goes, a run lets
it go first when it would have fitted within as long as the run itself is expected to take. Expected is what the test
steps know about their files, for other commands, and for a run that is past that time, the median of the same command's earlier
runs that lasted at least as long as it has by now (else its project's, else the machine's).
A run that has to let another one go first says for whom, since when that one waits and what it lacks: `its turn comes after
<project>: <command> (waiting for 3m, CPUs: 74/88 held, it needs 37)`. A heavy command of yours that waits for a heavy run in
another window may wait for good when a third one came between them: run the second one inside the first. A run of VixTab 1.0.1 or older takes what it finds free and
is not waited for.

`vixtab heavy --show` (and `vixtab status`) lists the runs that hold a slot, their projects and CPUs, the CPUs held, and the
runs that wait, first in line first, with what they need and what they lack, or whom they let go first.
`vixtab session count` shows the gate; `vixtab watch ram` alerts the orchestrator before the machine swaps.

**Windows with more than 64 logical CPUs.** Windows splits such a machine into processor groups, and a program normally sees
only the CPUs of its own. VixTab counts and measures all of them: the gates decide on the whole machine's share and name the
groups when they differ by 20 points or more (`CPU 90% (groups 100% / 80%) > maxCpu 85%`). Windows puts each new process in a group
without looking at the load, so every heavy run — a `vixtab heavy`, a merge's test run, each part of a `split` or grouped
step — is started in the group with the most room at that moment (the CPUs of runs placed in the last 90 s count as busy, a
full group counts double), and everything it starts begins there too. This is a preference, not a limit: a program that
places its own threads or processes in another group (a hidden Chromium that renders in software does) gets the CPUs it asks
for. The runs of one part (its batches, or 1 per test file when an [observed](#observed-dependencies-observe) step runs its
files alone) share its placement for 90 s; its next run after that is placed again. A run granted more CPUs than a group has
is spread by Windows instead. The command reads its group in `VIXTAB_CPU_GROUP`; `VIXTAB_CPU_GROUP=off` turns the placement
off. `vixtab doctor` (also `--brief`) prints one `INFO cpu groups` line there, a `WARN` when Windows refuses the placement
(measured on Windows 10; the call is not documented by Microsoft). A placed test run starts through a small process of
VixTab, about 0.1 s each. With one group, and on Linux, nothing changes.

## Incremental tests

`vixtab test` runs the project's tests in the current worktree, and a test that already passed on identical inputs does not
run again. The steps live in `vixtab.config.json`; `vixtab init` writes [the first one](#the-step-vixtab-init-writes) when it
knows the project's test runner:

```json
"tests": {
  "steps": [
    { "name": "types", "run": "bun run typecheck", "inputs": ["src/**", "test/**", "tsconfig.json", "package.json", "bun.lock"] },
    { "name": "unit", "run": "bun test --reporter=junit --reporter-outfile={report} {files}", "files": "test/**/*.test.ts",
      "inputs": ["package.json", "bun.lock", "tsconfig.json"], "deps": { "test/**": ["src/**"] }, "after": [] }
  ]
}
```

- Steps run in order (or side by side and fail-fast: see [Groups and fail-fast order](#groups-and-fail-fast-order)); the
  first failing step stops the run, and its exit code is `vixtab test`'s. `"after": []` says that the step needs nothing of
  what the steps above it make ([`after`](#groups-and-fail-fast-order)).
- A step without `files` is one unit. Its key is a hash of the step's name and command, the programs the command starts, the
  platform and the contents of the files matching `inputs` (default: every tracked and untracked-not-ignored file).
- **A new version of the runner runs everything again.** Each program at the start of a command in `run` is part of the key
  (`--explain`: `its command runs other programs than before: bun 1.4.5 → 1.4.6`). An executable counts with what
  `<program> --version` prints and with its file; VixTab asks it once per command, and one that gives no answer within 10 s
  is not asked again. A script counts with its file and contents, and **is never started to plan or to compute a key**: an
  upgrade writes the launchers of npm and its like again. A program inside the worktree counts through `inputs` (its files or
  the lockfile). Not seen: another version behind a script that did not change (a version manager's shim), and what a program
  starts in turn (a new node under the same `npx`). Run `vixtab test --no-cache` after such a change.
- A step with `files` has one unit per matching file, and `{files}` in `run` receives the ones to run (`./test/a.test.ts`,
  shell-quoted; also `VIXTAB_TEST_FILES`, one per line). Long lists run in batches, one run of the step each. A unit's key also
  covers its dependency set: the file and its static imports (`import`, `export … from`, `import()`, `require()` with
  literal paths; relative paths with the TS/JS extension and `index` rules; a workspace package means all its files; npm
  packages count through the lockfile in `inputs`), plus the files of matching `deps` globs and of a
  `// vixtab-test-deps: <glob> …` comment in the file.
- **Wide units.** A unit that starts processes (`spawn`, `exec`, `Bun.spawn`, Bun shell, `child_process`, `execa`), finds files
  relative to its own source (`import.meta.dir`, `__dirname`), imports a computed path or something VixTab cannot resolve, or
  is not a JS/TS file, depends on every file except the step's other units — unless a `deps` entry or the comment covers it.
  Any error while scanning or hashing runs the unit and says why. (An experimental step key, off by default, replaces this
  rule by what a file really used: [observed dependencies](#observed-dependencies-observe).)
- `{report}` (optional) is a JUnit XML file VixTab reads after each run (bun, vitest and jest can write one). Only a file that
  the report names, with tests that all passed, is recorded green. A run can exit 0 without having reached every file (a test
  that calls `process.exit(0)`), so the files its report does not name run again at once, each alone, and their result
  counts. A file that exits 0 alone and still has no test in the report (it has none, or it ends the runner itself) leaves
  the run green but is not recorded; one line names these files. VixTab remembers them: on the same contents such a file is
  not run a second time, and one that ended the run before other files runs alone from the start. A report that names no
  test file at all (some runners leave the names out) says no more than the exit code, which then decides. A failed run still records the files that passed, except a
  file that an error of the run points into (`<path>:<line>` in the output or the report: a timer it left behind can fail
  another file's test), and none when the report does not account for the failure, or when bun counts an error outside the
  tests: one thrown after a file's tests, or by the body of a `describe`. VixTab adds up the test summaries in the output for
  this, so let a test that starts a test runner keep that runner's output instead of printing it: else a red run may record
  none of its green files, and they run again. Without `{report}` the exit code decides:
  a green run records all its files, a failed one none, and a red command names no test: while `main` has that command red, a ticket
  that adds a second red to it cannot be told from `main`, and gets in. The report also gives each file its own run
  time (its test cases' time, scaled so that the files of a run add up to the run's wall time; imports and setup happen
  outside the test cases), which estimates and `split` use; without a report each file gets an equal share of its run.
- A step red only because tests timed out while the machine was under load runs those files once more (`merge.retry`, the
  merge gate's rule: see [Parallel without conflicts](#parallel-without-conflicts)); this needs `{report}` and `files` (or
  `merge.retry.whole`). A file that passed only on retry is not recorded green, and `<home>/flaky.jsonl` keeps it
  (`vixtab flaky`).
- **Red on inputs that were green before takes the green record away**, whatever made the file or the step run again
  (`--no-cache`, a merge, the verification of `main`): `test/a.test.ts red on inputs that were green before: it runs again
  until it is green`. So a test that depends on something VixTab does not see, or that is red now and then, is not skipped
  after somebody has seen it red. In a run with other files it may be red because of them: its record goes too, and the next run
  tells. A command of several files that names no test takes the record of each. When the file or step was red without
  others, `vixtab flaky` lists it, once for the same inputs. A crash counts as red, and so does a test that is over its time
  limit again in its [retry](#parallel-without-conflicts). A run that says nothing takes nothing away: stopped, out of time or
  memory, killed, over a test's time limit under load without a second try, or after a build that is red. Nor does the
  verification of `main` for a test that it has found to be red only in `wt-verify`. Of 2 runs at the same time on the same
  inputs, in 2 worktrees, the red one counts.
- Records live in `<home>/test-cache/`, one small file per green unit, shared by every worktree of the project: identical
  inputs in another worktree are already green. Contents are git blob ids (from the index for unchanged tracked files), so
  big repositories stay fast. A record goes once it was not used for twice the longest time that a record of the project
  waited between 2 uses in the last 30 days (a pause of the whole project counts), and at the latest after 30 days; until a
  week was measured, and for the last green record of each file, only the 30 days count. This clean-up runs at most once an
  hour, in one process, after the command's own work. There is no limit on the number of records unless
  `VIXTAB_TEST_CACHE_MAX` sets one.
- Without `tests`, the `test` command runs as one step keyed on the whole tree: `tests: already green on this exact tree`.
- The [merge worker](#the-merge-worker) and `ticket finish` run their tests through the same records: with `tests`, hand over
  without `--` and the steps are the gate; what `vixtab test` has just shown green in the session does not run again while `main`
  is unchanged. So run `vixtab test` on what you change while working (not the raw command, not under `vixtab heavy`),
  `vixtab test --explain` to see what would run, then hand the ticket over: the rest of the suite is the batch's work.
- Each step that runs something takes a heavy slot of the machine and the `heavy.mem` cap, like `vixtab heavy` (none inside a
  run that already holds one), so do not wrap `vixtab test` in `vixtab heavy`. `--explain` runs nothing and says per step what
  would run and why (`test/a.test.ts: src/core/x.ts changed`, `no green record`, `wide — starts processes: …`), and which
  `deps` entry made files run (`46/46 files would run (…): 46 through deps "test/**" → "extension/**" (extension/extension.js
  changed)`); `--no-cache` runs everything and refreshes the records (what is red loses its green one); `--step <name>` runs one step, after the
  steps without `files` that [it builds on](#groups-and-fail-fast-order) and that have not run in this worktree on the same
  inputs (`build runs first: unit builds on it`). `--stats` and `--suggest-deps` (also running nothing): see [Fast
  incremental tests](#fast-incremental-tests).
- Per step it prints `::vixtab-step <i>/<n> <name>`, one summary line (`unit: 3/29 files to run (26 already green on identical
  inputs)`), the command's output, then `::vixtab-step-done <name> <seconds> ok|fail|cached`. Its [progress](#progress) is one
  phase per step that runs something, with the files done of those to run and, as the estimate, what they took in their last
  green runs.

### The step `vixtab init` writes

The config also gets the install command of the lockfile at the repository root as `setup`, which prepares each new
worktree, and init prints it: `bun.lock` / `bun.lockb` → `bun install --frozen-lockfile`, `package-lock.json` → `npm ci`,
`pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, `yarn.lock` → `yarn install --frozen-lockfile`; no lockfile (or only
Cargo's) → empty. `setup` is filled in for you: change or empty it if worktrees need none. An existing config is never changed.

When it creates the config, `vixtab init` looks for the test runner at the repository root (it reads files, it starts nothing),
writes a step for it and prints both, so check them:

| Found | Step |
|---|---|
| **bun**: the `test` script runs `bun test`, or `bun.lock` / `bun.lockb` and nothing that names another runner; test files | `bun test --reporter=junit --reporter-outfile={report} {files}`, `"split": "auto"` |
| **vitest**: the `test` script runs it, or `package.json` depends on it; test files | `bunx` / `pnpm exec` / `yarn` / `npx` (by the lockfile) `vitest run --reporter=default --reporter=junit --outputFile={report} {files}`, `"split": "auto"` |
| **cargo**: a `Cargo.toml` | `cargo test` (`--workspace` for a workspace) as one unit: it takes no file list, so no `files` and no `split`. Without `inputs` every file of the repository counts; name them (`["crates/**", "Cargo.toml", "Cargo.lock"]`) if the crates read nothing else |
| anything else (jest, pytest, a script that names no runner) | none, and a line that says why and how to add one |

- `files` has one glob per kind of test file found (`**/*.test.ts`), without the files that import `@playwright/test`. `inputs`
  are the lockfile, `package.json`, `tsconfig*.json`, the runner's config and the files it names (bun's `preload`, vitest's
  `setupFiles`), and the snapshots. There are no `deps`: the imports of each test file are its dependencies.
- `"split": "auto"` runs test files at the same time: remove it if they share a port or a temporary folder. Flags of your
  `test` script (`--timeout`) are not copied: add them to `run`.
- `vixtab init --test "<command>"` writes that command as `test` and no step. An existing config is never changed: `vixtab
  doctor` shows the step init would write when the config has none.

### Test files in no step

A new test file that no step's `files` matches would never run, in `vixtab test` or in the merge gate. VixTab says so, and
changes nothing about what runs: `vixtab test`, `vixtab test --explain` and a merge print one line before the steps, `vixtab
doctor` a WARN, and the merged / failed event carries `uncovered: [paths]`:

```
tests: 1 test file in no step — test/merge-train.test.ts (add it to a step's files, or a catch-all step such as ["test/**/*.test.ts", "!…"])
```

- A **test file** matches `tests.testFiles` (a glob or an array of globs). Absent, the common names: `**/*.test.*`,
  `**/*.spec.*`, `**/*_test.go`, `**/test_*.py`, `**/*_test.py`, `**/tests/**/*.rs` — but only in folders where some step's
  `files` matches something (the folder, or one above or below it), so a project whose steps run no per-file units gets no
  noise. `"testFiles": []` turns the check off.
- With a list of files per step, end the list with a **catch-all step** in the same group: `{ "name": "rest", "files":
  ["test/**/*.test.ts", "!test/a.test.ts", "!test/b.test.ts"] }` (`!` excludes what the other steps run), so a new file lands in
  it by default. Simpler: one step with [`split`](#parts-of-a-step-by-time-split) instead of the lists.

### Groups and fail-fast order

```json
"tests": {
  "order": "fail-fast",
  "steps": [
    { "name": "types", "run": "bun run typecheck", "inputs": ["web/**", "tsconfig.json", "bun.lock"], "group": "checks" },
    { "name": "lint", "run": "bun run lint", "inputs": ["web/**", "eslint.config.js", "bun.lock"], "group": "checks" },
    { "name": "crates", "run": "cargo test -p core -p parser -p storage", "inputs": ["crates/**", "Cargo.toml", "Cargo.lock"] },
    { "name": "e2e", "run": "bun run e2e", "after": ["types", "crates"] }
  ]
}
```

- **`group`**: consecutive steps with the same group run at the same time, in one heavy slot that holds the sum of
  the CPUs they are known to use ([Resource gates](#resource-gates)). The run's CPU budget — `VIXTAB_HEAVY_CPUS` when the run
  has it (the grant of a declared `heavy.cpus`, or inherited from `vixtab heavy --cpus`), else the machine's CPUs — is
  shared equally by the steps that run something, at least 1 each, in their own
  `VIXTAB_HEAVY_CPUS`: `group checks: types, lint at the same time, 8 of 16 CPUs each`. Each line of their output (stdout
  and stderr) is prefixed with `[<step>] `; `::vixtab-step…` lines pass unprefixed. The first red step stops its siblings,
  with every process they started, and the run: a stopped step prints `lint: stopped — types failed` and no
  `::vixtab-step-done` line. `"stopOnRed": false` on a step lets its siblings finish when it is red; so does every run that a merge or the
  verification of `main` makes to find out whose a red is. Each step runs
  under its own `heavy.mem` cap. Steps of a group should not write files that another's inputs cover: a green unit whose
  inputs changed while it ran is not recorded.
- **`after`**: the steps that this one builds on, a name or a list of them, each above this step and outside its group.
  Whatever the order, the step runs only after those. And when it has something to run in a worktree where one of them that
  has no `files` has not run on the same inputs, that one runs again, also when it is green already, as what it makes is not
  there. One that ran there already runs again when what it made is gone or has changed (`--explain`: `green already, but dist/ is
  gone`), and once for a test that is red without it ([below](#what-a-step-made)). A step that says nothing may build on any
  step without `files` above it, so it runs after all of them, and they run again for it: `--explain` says `runs again: unit
  does not say what it builds on ("after": [] = nothing)`. **Below a type check or a linter write `"after": []` on the test step**, or
  `"after": ["build"]` when it needs only that: the check then does not run again in each batch where it is green already, nor
  for a red test. This holds in every worktree, also with `"merge": { "gateWorktree": true }`: what is kept in `wt-merge` is
  the last batch's build. So a project with many steps without `files` names in `after` what its test steps need.
  `merge.final` takes the same.
- **`order`**: `"config"` (default) runs the steps as written. `"fail-fast"` runs first the steps with nothing to run (all
  green on identical inputs: they cost nothing), then those with the highest recent failure rate per minute of run time (red
  runs over the minutes run, from each step's last 20 runs); ties keep the config's order. Groups stay together, and no step
  runs before one that it builds on (`after`) and that has something to run: a test step that says nothing stays behind a type
  check that is due, one with `"after": []` can go first. A red run then pays for the failing step first, not for the whole
  sequence before it. The order is printed before the first step (`order: fail-fast — types+lint (2 red of 9 runs), crates,
  e2e`), and by `--explain`. Each step that ran and ended green or red adds one run to `<home>/test-cache/step-runs.json` (not
  a step stopped by a red sibling or by the time limit).
- **Fold invocations that share a build.** One `cargo test -p core -p parser -p storage` compiles the crates the three share
  once and runs their tests in one go; one step per package compiles them again in each invocation (and different feature
  sets can rebuild them). The same holds for one `go test ./a/... ./b/...`, one `pytest a b`, one `bun test` over several
  folders. Fold the packages that share most of their build into one step; keep in separate steps (or groups) the ones that
  do not, so a cache hit or a red result still covers a useful part.

### What a step made

A step without `files` (a build) does not say what it makes; VixTab sees it. When a step with `inputs` that another step or
`merge.final` builds on was green, VixTab notes the folders and files ignored by git in which something is newer than the start
of the step. Before it leaves that step out in a later run, it looks for anything there that is newer than this note:

- **Somebody deleted, added or changed something there since VixTab's last run:** the step runs again at once, before a test is red
  for it. This happens once for each such folder, in case another program keeps writing to it (an IDE, a package manager that
  makes hard links); each time for a folder that is gone.
- **Nothing:** the step is left out. A test that builds on it and is red without it has it run again in the next run all the same, as
  unchanged does not mean right: a later step can have used up what it made, or an input be missing in the config. The steps
  that build on each other then run again together. When the same test is red after that too, they do not run again for it. So
  working on 1 red test costs 2 builds. The output then names the steps that were left out, and the command that runs them.
- **A test changed it, or it cannot be told:** the step is left out, and it runs again after each red without it, so while a test
  stays red every 2nd run builds. It cannot be told when the step wrote nothing in the worktree, when it wrote outside of it
  (behind a link, or in a folder that the config's `"env"` names, such as a shared `CARGO_TARGET_DIR`), and when the look takes
  more than a tenth of the step's own time. 50,000 files take about 0.5 s. The same holds for the steps that build on such a
  step. So write `"after": []` on a build below a type check, too, and expect no gain when the build and the test runner both write
  into `node_modules/`, or when 1 command runs several test files without `{report}`: nobody can say then that the red is the same.

A step without `inputs` runs again after each edit anyway: give a build its `inputs`. What a step writes outside of the worktree,
where neither a link nor `"env"` shows it, is not looked at. When that is gone and the same test was red after a build before,
`vixtab test --step build --no-cache` runs it again.

### Parts of a step by time (`split`)

```json
{ "name": "unit", "run": "bun test {files}", "files": ["test/**/*.test.ts"], "split": 4 }
```

- **`split`** (2–32, on a step with `files`): once the cache has left out the files already green, VixTab deals the files
  to run into at most that many parts by what each took in its last green run, the longest first into the lightest part
  (ties by file name). A file never green counts as the mean of the known ones; with none known the files are dealt by
  count. Fewer files than parts make fewer parts (never an empty one); a single file runs as the step alone.
- **`"split": "auto"`** (or `{ "max": 8, "cpusPerPart": 4 }`, both optional) chooses the number of parts on each run, from
  the files to run and their times: `min(maxParts, ceil(sum / slowest))` — more parts than the sum over the slowest file
  cannot shorten the longest part, which is at least that file — and at least 1 (1: the files run in one run, as without
  `split`). `maxParts` is `max` when given, else the run's CPUs (`VIXTAB_HEAVY_CPUS`, `heavy.cpus`, or the machine's) over
  `cpusPerPart` (default 4), at most 32. With no time known yet: by count, `min(maxParts, files)`. The parts line says
  how it chose: `unit: 46 files to run in 8 parts by time (auto: 2901 s / slowest 249 s ⇒ 12, capped at 8 by 44 CPUs / 5 per
  part): …`.
- **The floor.** After a split or group run, and in `--explain`, when the slowest file took at least half the longest part:
  `floor: test/merge-train.test.ts 249 s — more parts cannot go below it; speed it up or split the file`.
- The parts run at the same time like the steps of a group: one heavy slot, the run's CPUs shared equally in each part's
  `VIXTAB_HEAVY_CPUS` (`split unit: 4 parts at the same time, 4 of 16 CPUs each`), each with its own `{files}`, `{report}`
  and batches, its output prefixed `[unit#2] `, `VIXTAB_TEST_PART=2/4` in its environment (for a port or a folder of its
  own). A step with `split` has no `group`: it is a group of its own.
- **CPUs.** When the project declares no `heavy.cpus`, the slot holds the CPUs that all the parts together used in the step's
  recent runs ([Resource gates](#resource-gates)), or parts × `cpusPerPart` when `split` gives it. A fixed `split` waits until
  they are free. `"auto"` starts as soon as 1 part's CPUs are free, with as many parts as the CPUs it was granted serve
  (`…, capped at 3 by the 12 CPUs granted / 4 per part`).
- **A red part does not stop the others.** It is reported at once — `unit#2: red — test/b.test.ts "adds"; still running:
  unit#1 (~2m left) — their green files are recorded, the run stays red` — and the next run starts from what they proved.
  `"stopOnRed": true` on the step stops them at the first red part instead. When a batch is tested again because `main` moved,
  the first red part stops them too, unless the step says `"stopOnRed": false`: that run holds `merge-main`. A runner that
  could not start or crashed (exit 126, 127, or 128 and more without a failed test) always stops them.
- A part runs its files in one runner process (as every batch of a step does, unless
  [observation](#observed-dependencies-observe) runs one process per file), and which files share a part changes with
  their times: test files must not depend on each other's order or on a module another file loaded first. A file that
  mocks a module, or sets an environment variable a module reads when it loads, loads that module fresh (in bun: delete
  it from `require.cache` before `require`).
- It replaces lists of files per step in a group, which ignore run times (the group waits for its slowest step), must be
  redone whenever a file is added or grows, and leave out a forgotten file.
- Output: `unit: 41 files to run in 4 parts by time: #1 9 files ~8m, #2 10 files ~8m, …`, one line per part when the
  parts end (`unit#3: ok — 11 files in 7m (expected ~8m)`), then the step's own `::vixtab-step-done unit … ok|fail` (ok
  only when every part is), its run in `step-runs.json` (the longest part's time) and its progress (the longest part's
  estimate, and one line per part with its own bar: [Progress](#progress)). `--explain` lists the planned parts with
  their files and expected seconds (and split "auto"'s choice); `--step unit` runs the step; `--no-cache` deals all its files.
- Records stay per step and file: a file that moves to another part, or another `split`, is still green on identical
  inputs. The files of a split step count for the [test files in no step](#test-files-in-no-step) like any step's.

### Fast incremental tests

A change should rerun only the test files it can affect, and those as side by side as the machine allows. VixTab finds
what slows a project's tests and says what to change; `vixtab doctor` shows its hints, and `vixtab test` prints them once a
day (one line each).

1. **Say less in `deps`.** A broad entry such as `"test/**": ["src/**", "extension/**"]` reruns every test file whenever any
   file under those folders changes; `--explain` names the entry that made files run. `vixtab test --suggest-deps [--step
   <name>] [--json]` prints a `deps` object to paste, with the targets the test files (or the package's CLI they start)
   really reference: one that more than half of them reference stays under the entry's glob, one that fewer reference becomes
   per-file entries, one that none references is dropped. It need not be complete: a use it does not see is found on `main` and
   learned ([Verification of main](#verification-of-main)). The hint: `deps "test/**" → "extension/**": only 4 of 45 test
   files read it; run vixtab test --suggest-deps` (a target that matches 10 files or more). For a step with the experimental
   `"observe": true`, what a test file used at run time (its [observed set](#observed-dependencies-observe)) counts as a
   reference too, and an entry whose test files all have an observed set stays as it is.
2. **Split by time.** `"split": "auto"` on a step with `files` (see [above](#parts-of-a-step-by-time-split)). `split` stays
   opt-in: parts run at the same time, so test files that share a port or a temporary folder must not share them (use
   `VIXTAB_TEST_PART`). The hint, for a step with `files` and no `split` whose last run (or its files' recorded times added
   up) took over 3 minutes: `unit: 12m in one process; if its test files are independent, add "split": "auto" (≈ 3m with 8
   parts by the recorded times)`.
3. **Speed up the floor.** `vixtab test --stats [--step <name>] [--json]` lists per step its slowest files with their last
   green time and the median of their recent green times, the sum, and the longest part of its `split` (or of what "auto"
   would choose now), then the floor line when one file takes at least half of it: no number of parts goes below that
   file, so make it faster or split it into several files.

### Verification of main

A test that uses a file in a way no rule sees (a path put together at run time, a program that reads it, a folder that is
listed) is skipped when that file changes, and the merge lands. No list of `deps` written by hand is ever complete, so VixTab
checks the result instead: after a merge, in the background, it runs the **whole suite on `main`'s newest commit without the
cache**, in a worktree of its own (`<home>/wt-verify`). It is on for every project with `tests` (or `merge.select`);
`"verify": false` in the config turns it off.

1. **It gives way.** It counts as one run among the machine's and the project's heavy slots, and takes a slot only while no
   other run needs one: when a merge or a session waits for a slot, it gives its own back between two pieces of its work, or
   at once when the piece still has more ahead than behind. Once it has gone without a slot for as long as the rest of it
   takes, it keeps its slot to the end, so a busy machine cannot put it off forever. Its slot holds the CPUs of the
   [parts](#parts-of-a-step-by-time-split) it runs at the same time. Like a ticket it has a port of its own and its own values
   of the config's `env` (`{ticket}` is `verify`), so it never uses a ticket's port or database. One round covers every commit
   merged since the last one; a verification that was killed goes on with the files it had not reached, from a clean checkout.
   So does a new process when the config or VixTab has changed, before a round or while one waits for its slot.
   Test files that [the merge worker](#the-merge-worker) has just run on that commit in the gate worktree are not run a second
   time. What is listed as red, and what a merge has asked for, runs before the rest of the suite, and the merges on that commit
   have each answer at once.
2. **It finds the commit.** A red test file runs again alone, then on the last commit it passed on, then on the commits in
   between, halving them, that one file only. Green alone, the run that it was red in is made once more: green, it is a flaky
   test (`vixtab flaky`); red, the list says `red only together with other files of its run`, and the commit is looked for
   with that whole run. A run that does not finish says nothing of it. One that a merge asked for is listed as `not finished on
   <commit>`, and that commit is not called verified. It is made again on the next commit only while a ticket waits for it. The commit named was red twice and the one before it green twice. A commit where a step
   that the test builds on is red twice says nothing of the test: the search passes over it, and the message says so (`or the
   commit right before it, which says nothing of it`). While that step is red on the newest commit, only the step's own commit
   is looked for, and its line names the steps of which nothing is known until it is green. A test step below a type check
   that needs nothing of it says so with `"after": []`: it is verified all the same.
3. **It says so.** A `main-red` event with the test file, the commit and its ticket wakes `vixtab wait` (`main-red <commit>
   <ticket> <test>`), and `vixtab status`, `gate status`, `doctor` and the timeline show it. A test that is red on the last
   good commit too was broken by nothing in the repository (the date, a tool's update): it is reported without a commit. One
   that a merge has passed since runs here on the commit of that merge too. Red there as well, it is red only in `wt-verify`:
   the message names the files git does not hold that are missing there (a `local.env`), for `setup` to make; it stays listed
   until the verification is green, and a merge that fails it is stopped. Green there, a later commit broke it, and that one is
   looked for. The same red, of the same commit and for the same reason, is told once.
4. **It learns.** The files that commit changed and no rule connects to the test become its dependencies, in
   `<home>/learned-deps.json`: the next change of one of them runs the test before the merge, and `--explain` says why
   (`data/limit.txt changed (learned from 1f80597e58)`). For a file added or removed, the names in its folder count too.
   `vixtab verify status` lists what was learned, with how often it made the test run and how often the test was red then;
   delete an entry to undo it.

**While a test is red on `main`**, every merge runs it. Failing there as it fails on `main` does not stop a merge: it is
named in the merge's output and in its `merged` event (`red_on_main`). Another failed test in the same file does stop it,
when the step has a `{report}`. The merge that fixes it takes it off the list (`main-green`). A test file that ended red
without the name of a test is known all the same, as it runs by itself when it is listed. A step without `files` is compared by
what it was red on: its `inputs`, those of the steps it builds on, and the lockfiles, whether `inputs` name them or not. On the
same inputs its red is `main`'s and stops nobody. It stops every merge that has it when the step has no `inputs`, when the run was
cut off (the time limit, no memory, a command that was not found), or when that step was green on these inputs before: they do not
decide its result then. What is red `after the red step build` stops only a ticket that changes something it depends on.

A test that is red on `main` only together with other files runs alone in merges, where it is green: it stops nobody,
and only the verification takes it off the list. On a later commit this counts as long as nothing that its run ran on
has changed on `main` since. Once something has, that run is made with each ticket that changes something of it: green,
the ticket goes on; red, there or in the same way in another run, `main` is asked about that run, as below, before it
stops the ticket or excuses it. In a run of which the ticket changes nothing, such a red is no fault of the ticket: it
stops nobody, and the verification, while it is on, makes that run on `main`. What nobody can know counts as changed: a
test file whose dependencies are given (`deps`, `vixtab-test-deps`) imports a file that the commit does not have, or
names one that git ignores in `new URL(…, import.meta.url)`; or an [observed](#observed-dependencies-observe) file has
no trace of a green run that fits the commit: none yet, or it used a file that git ignores, as it does when it lists a
folder with such a file in it. While a file is red on `main` by itself, nobody can tell that a ticket makes it red
beside another file as well: that can show only once `main` has mended it, in a run that has both files. A `main` that
is verified can hide such a red for a while: a merge runs only what is due, so when one test file changes, what it
breaks in a file beside it may not run before the push. The verification after the push runs everything, and finds it
when both files are in 1 command there; merges run no more for that.

What counts is a run in a clean checkout of the very commit that the merge is on: the verification's, or the merge worker's
in `wt-merge` (a batch pushed from there says what `main` is from then on). A red that is known of an earlier commit only
counts as long as nothing it was red on has changed since, neither on `main` nor by the ticket: nothing runs to find that
out. What a verification has found while it still runs counts for the merges on the very commit that it ran on: `vixtab
verify status` shows it, and it is listed, and told, when that round is over. When `main` has changed something of it, that
may have mended it, by a push past VixTab: the worker then runs those tests on `main` in `wt-merge`, once per commit, before
it judges a ticket. Where it cannot do so (`"gateWorktree": false`, or while that worktree is [not used](#the-merge-worker)),
and for a red together with other files about which `main` has been asked and has not given its final answer, it asks the
verification, which answers that before the rest of the suite. In the middle of an older commit's suite it does so between
two pieces of its work, and then goes on there: what that suite has passed stands. A piece that has more ahead than behind
stops for a question, but not a second time for the same file. A question about the very commit whose suite is over, while it
looks for the commits that broke its red tests, is answered after that.

The ticket keeps its place in the line until then (`vixtab status` says what it waits for). It holds no slot, no lock
and no worktree meanwhile, and the other tickets are tested and pushed. When `main` moves, that is asked of the new
commit, and the answer comes before the next round of the others; should `main` move once more, by a push past VixTab,
the ticket is tested on that. With the answer the ticket is tested again. It comes back with `test/a.test.ts was red in
the same way on main 1f80597e58, and nobody has looked on 3d292442d6 yet: hand over again once main is verified (vixtab
verify)` when there is nothing to wait for: the verification is off, was stopped, or could not set the commit up; it can
say this at the end of its round only, as the test has passed in a merge since it was listed; or the ticket takes no
heavy slot of its own (`merge.heavy: false`, `--no-heavy`, a merge started inside a slot), as the verification may need
that one. Such a ticket, and any ticket while the verification is off, cannot wait: without the gate worktree it comes
back, and its message says what to do. With the verification off that is to run `vixtab verify`, which looks at that
very run too, and to hand over again. A red of which `main` knows nothing sends its ticket back at once.

```
$ vixtab status
  verified   main: verified up to 3d292442d6, 5 commits since, red
             red: test/a.test.ts ("the limit fits") is red on edf17cf91f, since 1f80597e58 (T-001 Raise the limit)
```

`vixtab verify` checks the newest commit now. A release script runs `vixtab verify --wait <commit>`: exit 0 once that commit of
`main` is verified (by itself or as part of a later one), 1 when a test is red on it; a verification somebody waits for gives
way to nobody.

### Observed dependencies (`observe`)

**Experimental, and off by default.** With `"observe": true` on a step, a test file that should run can be skipped as green:
the tracer does not see everything a test uses, and a use it misses is missing from the file's set. A known case: in a bun
process, an import without a file extension (`./util`) or of a workspace package (`@x/lib`) is not recorded, so when a test
starts your CLI and such a module changes, the test is not run again. Files bundled by `bun build` or `Bun.build` are not
recorded either. Turn it on only to try it, and run `vixtab test --no-cache` before you rely on a green result. Without
`"observe": true` the static rules above decide, and records written while it was on make no file green.

With it, `vixtab test` and the merge gate key each test file of a step with `files` whose command runs bun or node
(`bun test`, `bun <script>`, `node --test`, a package script that runs them) on what the tracer saw it use. Every process of
the test run carries a small tracer, and a green file records what it, and every process it started (your CLI, a helper),
loaded and read. Next time it is green when its static parts (the file, the step's inputs and command, its static imports,
`deps`) and everything in its set are unchanged. A test that runs your CLI then reruns only when a module that the tracer saw
that CLI run load, or a file it read, changed — not on every change of `src/`.

- **What is traced**, per process: modules resolved (bun's plugin `onResolve`, node's `module.registerHooks`), files read
  (`fs` reads, `Bun.file`), paths looked up (`existsSync`, `stat`, `access`, …), folders listed (`readdir`, `opendir`), and
  files inside the worktree that a started program gets as an argument — only paths inside the worktree, outside `.git` and
  `node_modules` (packages count through the lockfile in `inputs`). The tracer is preloaded through `BUN_OPTIONS`
  (`--preload=…`) and `NODE_OPTIONS` (`--import=…`), appended to what they already hold, so the processes a test starts
  inherit it. It prints nothing and changes no behaviour; each process writes its own trace file in the worktree's git folder.
- **Records.** A green file stores what it used — the contents of the files, what each looked-up path is, the names in each
  listed folder — beside its static key, up to 4 recent variants per file, shared by every worktree of the project. A used
  file that is missing counts as changed, and so does a file that appears where a test looked. Only a file its own run
  proves passed gets a set: its run exited 0 and, with a `{report}`, the report names it as passed (a test file without a
  test, or one the runner never reached, does not). The first run after you turn it on only records: until a file has an
  observed set, its static key decides.
- **One process per file, or attributed inside a batch.** bun runs the files of a batch in one process. When one process
  per file costs at most 10 % more — the runner's start time (the tracer measures how long a runner takes to reach its first
  test file) times the extra processes, against the files' expected time — each file runs alone, with its own `{report}`:
  no order or module-cache coupling between test files. Otherwise the files keep their batches and the tracer attributes per
  file: it switches to a file when the runner loads it, a process started from then on counts for that file, and a file that
  imports a module another file loaded first still gets what that module loaded and read at its top level. The choice is
  printed: `observed: one process per file (40 more starts of 0.4s = ~16s, within 10 % of ~48m)` or `observed: each file
  traced inside its batch (one process per file would add ~45s (299 more starts of 0.1s), over 10 % of ~2s)`.
  `VIXTAB_OBSERVE_ISOLATE=1` or `0` forces it; `node --test` already runs each file in its own process.
- **A file keeps the static rules** when its run proves nothing: its runner was not traced (it reads the test files instead
  of loading them, or it is not bun or node), or it started bun, node or a shell with an environment that drops the tracer
  (`env: { PATH }`; spread `...process.env` to keep it). The run says so: `(1 green file without an observed set, kept on
  the static rules — test/x.test.ts: it started bun without the tracer (an environment without it))`.
- **`deps` stays in the key**, for what the tracer cannot see: the cases above, and files read by programs that are not bun or
  node (a shell script, a binary). Keep an entry that covers your sources: it is what still runs a test when the tracer missed
  a use. `--explain` says when a file runs only through a deps glob the tracer did not see it use — `test/a.test.ts:
  src/unused.ts changed (through deps "test/**" → "src/**"; the tracer saw no use of it)` — and,
  per deps entry, how much of it the observed files used: `deps "test/**" → "src/**" (212 files): the 46 files with an
  observed set used 180 of them (keep the entry: tracing is experimental and can miss a use)`.
- `--explain` names what changed among what a file used (`src/core/board.ts changed (used by the test or a process it
  ran)`, `data/flag added (looked up by …)`, `data/dir/ listing changed (listed by …)`), counts the reasons after the step's
  line (`unit: 40/46 files would run (6 already green on identical inputs): 30 through files they used (src/core/board.ts
  changed), 10 through deps "test/**" → "src/**" (src/core/util.ts changed; the tracer saw none of them use it)`; until a file
  to run has an observed set, the summary of [Fast incremental tests](#fast-incremental-tests)), and says once when a file
  used most source files of the project (`test/x.test.ts used 180 of 190 source files (it or the CLI it spawns loads
  almost everything): load commands lazily to make its reruns smaller`): its reruns cannot get narrower until the code it
  runs loads less.
- **`observe`** on a step: `true` traces its runs; absent, `"auto"` or `false` keep the static rules. vitest and jest load
  test modules through their own loaders, which the tracer does not see: with `true` their files simply get no observed set.
  Cargo, Go, pytest and other languages keep the static rules. `vixtab doctor`, and `vixtab test` once a day, name each step
  that has it on.

`vixtab cache run --name <step> [--inputs <glob>…] -- <command>` brings the same records to one command of a project's own
gate script: its key is the name, the command, the platform, the folder it runs in and the contents of the files matching
the inputs. Green before on identical inputs ⇒ `cached green: lint (T-035 locked, 2h ago)` and exit 0 without running;
otherwise it runs the command (no heavy slot of its own) and records it only when it is green. It prints
`::vixtab-step-done <name> <seconds> cached|ok|fail` (and `::vixtab-step <i>/<n> <name>` with `--step <i>/<n>`).
`vixtab cache show` lists the records (age, ticket, phase, run time), `vixtab cache clear --name <step>` or `--all` removes them.

## Progress

A full test suite can take 10–40 minutes, and a ticket handed over also waits for a heavy slot and for the batch before it.
Every long wait reports how far it is and how long is left, so nobody waits blind:

```
[merge T-035, T-036] wait-slot: started (all 11 slot(s) of this machine busy (…))
[merge T-035, T-036] tests-pre: started, expected ~6m
[merge T-035, T-036] tests-pre ████████──────────── 42% 2m30s of ~6m, eta 3m30s · step 7/19 unit · 12/29 files
  unit#1 ██████████████▌───── 73% 7/9 files, eta 1m50s
  unit#2 ████████████████████ 9/9 files, ok
[merge T-037] wait-batch 40s of ~10m (7%), eta 9m20s · 1st of 1 in line (with T-038)
```

- The merge worker reports the phases `wait-slot` (with the reason), `setup` (of the gate worktree), `tests-pre` (the tests of
  the batch), `tests-find` (which ticket made a test red), `wait-lock`, `tests-locked` (`main` moved meanwhile), `final` and
  `push`; a retry of timeouts under load is its own phase, `tests-retry` (`<step>-retry` in `vixtab test`). A ticket that
  waits for a later batch has the phase `wait-batch`: the place of its batch in line, the tickets it will be tested with, the
  time until it is done. `ticket merge` and `ticket finish` print the lines of their own ticket, and what the worker does now
  while it waits.
- `vixtab heavy` reports `wait-slot` and `run`; `vixtab gate --full` `setup`, `wait-slot` and `tests-full` (expected: the last
  full run); `session open --wait-gate` its wait for the resource gate, with the reason; `vixtab usage wait` its wait for the
  reset (its line at most every 10 minutes: a wait of hours). `vixtab test` reports a phase per step (`[test T-035] unit 40s of
  ~1m (66%), eta 20s · 3/29 files`), and `wait-slot` (the reason, the place in line) while a step waits for its heavy slot: the
  step's time starts once it has it; a merge through the test cache shows the files of the step that runs in `tests-pre` /
  `tests-locked` and expects what those files took last time.
- A test step's file count follows the run: while a batch runs, a file counts as done once the runner's output names the
  next one (bun prints each file's path before its tests, vitest and jest a line per finished file), and the batch's end
  counts the rest — never ahead of the run. Its estimate follows the files: what the files still to run took in their last
  green runs, plus what is left of the current one (at most its own time); for `split`, the part with the most left. With no
  file time known it stays time-based. To read the paths, the output of a step with `files` passes through a pipe while
  its progress is reported. Under Claude Code (`CLAUDECODE=1`) bun test prints no path for a passing file, so a step whose
  command runs `bun test` runs without `CLAUDECODE`, and VixTab passes on only what bun would have printed with it (each
  failure with its file's path, errors, the tests' own output, the summary): the same short output, now with a moving count.
  `VIXTAB_TEST_BUN_PATHS=0` keeps `CLAUDECODE` and bun's output as it is.
- Each prints one line on stderr when a phase starts and every `progress.intervalSec` seconds while it runs (default 30;
  `VIXTAB_PROGRESS_SEC`; `0` = only the phase lines). Percent and eta appear only when there is an estimate, and never above
  99 % before the phase ends.
- **Bars.** Where a phase's fraction is known, its line carries a text bar of 20 cells (`█` done, `▌` half a cell, `─` to go)
  and its percent. One rule gives the fraction everywhere — these lines, `vixtab progress`, the status bar and the Timeline:
  elapsed / estimate when there is an estimate, else files done / files to run, at most 99 % until the phase ends. A wait in
  line (`wait-batch`) shows its place and wait in words, and a wait with no estimate (`wait-slot`) its words: no bar. A step
  with `split` adds one line per part under the step's line, each with its own bar from its files' times (`unit#1
  ██████████████▌───── 73% 7/9 files, eta 1m50s`, then `ok`, `fail` or `stopped` when it ended); the record keeps them in an
  optional `parts` field that older readers ignore. The bars are plain characters (no colour), fine in logs and with
  `NO_COLOR`. `VIXTAB_PROGRESS_BAR=ascii` writes them as `[##############------]`; `VIXTAB_PROGRESS_BAR=0` turns them off: the
  words only, as before. JSON output keeps the words.
- A test command can say which step runs: `::vixtab-step <i>/<n> <name>` when a step starts and
  `::vixtab-step-done <name> <seconds> ok|fail|cached` when it ends, each alone on a line of stdout (`vixtab test` and
  `vixtab cache run` print them). The output passes through unchanged; the progress shows the step, and the project keeps the
  recent durations of each step (cached ones left out), so the expected rest of a run is the sum of the medians of the steps
  not done yet.
- `vixtab progress [--all] [--watch] [--json]`: one line per long operation running now in this project (`--all`: every
  project on the machine), with its bar and part lines; `--watch` redraws them in place every 2 s on a terminal (the
  cursor moves back up over the last screen; not a terminal, or `--json`: a new block every 5 s). `vixtab status` has the
  same lines under "running" (without the part lines). `vixtab gate status` lists the gate runs, then the tickets handed over
  and those that came back, and `vixtab ticket show <id>` adds where that ticket's merge is: the phase of its batch with its
  bar, or its place in line and the time left.
- Each operation keeps a small record in `<home>/progress/`, removed when it ends, also on an error or Ctrl-C; a record whose
  process was killed is ignored. The VS Code extension reads these files (no CLI call) and shows the running operations of the
  window's project in the status bar, a compact bar of 5 dots each — `$(sync~spin) T-050 ●●●○○ 58% 3m · T-051 wait-batch 2nd
  4m` (one bar per operation, for a ticket in line its place and the time left) — and in the tooltip each one's line with its
  bar, a split step one bar per part; in ticket windows too. The `VixTab: Status Bar` setting turns it off with the VixTab
  button.
- In the status bar, the ticket of the window's active Claude Code tab (`VE-T-035`, forks included) comes first, marked `▸`,
  and the order follows the active tab at once. When more operations run than `vixtab.statusBarMaxItems` (default 3, 1 to 6),
  the bar shows that ticket's operation and a summary, `5 running ●●●○○ · 1 in line · next T-051 in 2m`: the mean
  progress, how many wait, and the operation with the least estimated time left. The tooltip always lists every operation.

## Timeline

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/timeline-dark.png"><img src="docs/images/timeline.png" alt="The Timeline view: one row per ticket tab with its work, questions and merge phases, the merge-main lock row and the machine's heavy slots" width="100%"></picture>

The **Timeline** view (in the VixTab side bar under the tree; drag it to the bottom panel if you like) and **VixTab: Open
Timeline** (a wide editor tab; also the chart button in the tree's title bar) draw the project's ticket tabs over time:

- A **Running now** strip at the top while something runs (hidden otherwise): one row per running operation with a bar in
  the theme's colours — the filled part is the fraction done (the same rule as the CLI's bars), the rest up to the eta drawn
  faint — its label, %, file count and eta; a split step shows each part's own bar. A wait in line shows its place. It
  updates with the view (only while visible); the chart below is unchanged.
- One row per ticket, labeled with its tab (`VE-T-035`) and title, running ones first. A thin bar while its session works,
  hatched yellow while it waits for an answer (❓ markers carry the question), and its merge on top: `wait-batch` (hatched
  grey, handed over and waiting for the batch before it), `wait-slot` (hatched grey, also gate waits), `tests-pre` (blue, its
  test steps underneath: cached ones faint, failed ones red), `tests-locked` (orange: under the merge lock), `push` (purple).
  The tickets of a batch show the same bars. A phase that failed, timed out or hit a conflict has a red outline, and a marker
  says when a ticket came back. A running phase grows to "now" with its % and eta (`tests-pre 42%, eta 3m30s`).
  Hover a bar for its start, length, result and detail (step, reason, place in line).
- A `merge-main lock` row (who held it, when) and a `heavy slots (machine)` band: one lane per heavy slot of the machine,
  coloured by project, every project's runs.
- **Rows / Columns**: one ticket per row with time across, or one ticket per column with time down and short ids as headers.
  The choice is remembered per workspace; the setting `vixtab.timeline.orientation` is the default. Ranges 1h, 6h, 24h and
  all; zoom with − and + (or Ctrl + wheel); labels and the time axis stay in view while scrolling, and the chart follows now
  unless you scrolled back. Click a row to bring that ticket's tab to the front (or open the ticket when this window does not
  have it).
- `vixtab timeline [--since 6h|24h|all] [--json]`: the same model, one line per row with a coarse bar in a terminal, or the
  whole model as JSON. The view asks for it only while it is visible: every 3 s while something runs, every 10 s otherwise.

Each phase that ends appends one line to `<home>/timeline.jsonl` with its result (ok, fail, timeout, conflict), and one per
step of a test command that prints `::vixtab-step` lines; running phases are the progress records; the lifecycle (claimed,
questions, merged, failed, done, released) comes from `events.jsonl`, and merges from before the phase log get approximate
bars from their `merged.timings` (drawn faint); tabs closed or gone come from the tab log; each heavy slot hold of the machine
is one line of `heavy.timeline.jsonl` in the machine's lock folder. Both logs rotate at 10 MB like `events.jsonl`, and no
phase line goes into `events.jsonl` (a headless orchestrator spends a turn per event).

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
- `watch usage` and `watch ram` go on after a look that failed (no network, a file held open). After 10 failures in a row they
  end with `STOPPED watch …` and exit code 1: that is no alert, and nothing is watched until they are started again.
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
  (`{"code":0,"reason":"exited"}`; other reasons `out-of-memory`, `max-minutes`, `closed`, `failed`, `usage`, `lost`). `exit` is written last,
  once everything the run started has stopped.
- **Questions and resumes.** The session gets `VIXTAB_HEADLESS=1`; the `vixtab-ticket` skill then ends the run right after
  `vixtab ticket ask` (nobody could answer while it waits). `vixtab ticket answer T-004 "…"` records the answer and, when the
  ticket's last session was a headless run that asked, resumes it: `claude -p --resume <session id> --output-format
  stream-json --verbose` with the answer as the prompt, as the next run of the name, through the same gate (`--no-resume` only
  records it). `vixtab session resume T-004 [--prompt T]` resumes the last run with any prompt, and `vixtab ticket claim T-004
  --takeover` (without `--as`) resumes it instead of waiting for a new session. A resume runs in the folder its session ran
  in, on the model and limits of the run it continues, and prints the `session=` line with `resumed=answer` (`resume`,
  `takeover`, `usage`, `returned`).
- **Hand-over.** After `vixtab ticket hand-over` the skill ends the run too. When the [merge worker](#the-merge-worker) gives the
  ticket back, it resumes the session with the reason as the prompt (`resumed=returned`), once for the same red tests.
- **Usage limit.** A run whose `claude` stops at the account's usage limit (the stream's result line, or stderr) waits as
  `vixtab usage wait` does (state `waiting (usage limit)`, event `usage_wait`), then resumes once by itself. Stopping at
  the limit again is reported as `failed usage`.
- **Watching and stopping.** `vixtab wait T-004` reports `exit T-004 <code>` when the last run ends (`exit T-004 <code>
  <how>` when it ran out of memory, VixTab stopped it or it failed: `out-of-memory`, `max-minutes`, `closed`, `failed`, `failed usage`, `lost`), and `vixtab
  events` gets `session_started` (`mode: headless`) and `exit`. `session list`, `session count` and `vixtab tabs` show the runs (label,
  PID, model, start, state). `vixtab session close T-004` stops the run by its recorded PID only: its process group on Linux
  (SIGTERM, SIGKILL after 5 s), its job object on Windows. It never searches for processes by name.
- **The binary.** `VIXTAB_CLAUDE_BIN`, else the CLI of the Claude Code VS Code extension, else `claude` on `PATH`.
  `vixtab doctor --headless` checks it.
- **Merge by the runner.** With `"headless": { "merge": "runner" }` (`VIXTAB_HEADLESS_MERGE`; default `session`), a headless
  session only commits and writes its Answer: `ticket hand-over`, `ticket merge` and `ticket done` refuse to run in it (exit
  2; the run has `VIXTAB_HEADLESS=1`), and its claim says so. The program that started it runs `vixtab ticket finish T-004`
  after the run exits (without `tests` steps: `… T-004 -- <test command>`): `ticket merge` (it hands the ticket to the merge
  worker and waits; red tests are never pushed to main; the same `--test-timeout`, `--no-heavy` and `--full`), then `ticket
  done`. `--push-branch` pushes the ticket's branch to the remote instead of main (tests, if given, run without a rebase),
  then marks it done. Red tests push the ticket's branch anyway, for a look, and leave main and the ticket as they are (exit
  3); tests that ran past the time limit count as red (`tests-failed` with `"timed_out": true` and a message that starts
  `Tests timed out`, exit 3), and so do tests that ran out of memory under `merge.mem` (`"out_of_memory": true`, `Tests did not finish: out of
  memory`) and, with `--push-branch`, tests that met a full drive (`"no_room": true`, `Tests did not finish: no room on …`; without it the ticket
  waits in its place); a rebase conflict leaves the worktree mid-rebase for a session that resolves it (exit 4).
  `--json` prints `{"result":"merged","id":"T-004","branch":"vixtab/T-004","commits":[{"sha":"…",
  "title":"…","files":["src/a.ts"],"added":12,"deleted":3}]}`; `result` is `merged`, `pushed`, `tests-failed` or `conflict`
  (`error`, with `message`, when it cannot start: exit 2 for no worktree, uncommitted changes or an empty Answer), and a merge
  lists the SHAs as they are on main. A branch tip on the remote is replaced only when the new tip has all of its changes (the
  same commits before a rebase); commits that the worktree lacks are never overwritten.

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
| `session_started` | a session runs for the ticket (`session open`, or a headless resume) | `session_id`, `model`, `mode` (`tab` or `headless`), `label`, `pid`; headless: `run`, and `resumed` (`answer`, `resume`, `takeover`, `usage`, `returned`) for a resume; a tab brought back by `session restore`: `resumed` (`restore`) |
| `ask` · `answered` | `ticket ask` · `ticket answer` | `question` (its number), `session`, `text` |
| `handed-over` | `ticket hand-over` gave the ticket to the merge worker | `branch`, `head` (the commit handed over) |
| `merged` | the merge worker put the ticket on main | `branch`, `commits` (SHAs as on main), `pushed_to`, `handed_over` (the commit that was given), `batch` (the tickets pushed together), `timings` (seconds, `null` for a step that did not run: `waitLock` from the hand-over until its batch began, `waitSlot`, `pre` the batch's tests, `locked` those under the merge lock, `push`, `total`; `setup`, `find` and `final` only when they ran); with `merge.select`, `selection` (`pre`, `locked`: `kind`, `reason`, `files`, and `packages`, `total` for `affected`); through the test cache, `cache` (`pre`, `locked`: `ran`, `cached` units, `null` for a phase without one); tests that failed as they do on `main`, `red_on_main`; after a retry of timeouts under load, `retried` (`[{ phase, step, file, test, limitMs, tookMs, cpuAvg, slowdown, signal, result }]`, `result` `passed` or `failed`; the short line `retried=2(passed)`) |
| `pushed` | `ticket finish` pushed the ticket's branch, not main (`--push-branch`, or red tests) | `branch`, `pushed_to` |
| `done` | `ticket done` finished: the worktree is gone, the tab can close | `session`; `leftover` (`{ files, bytes }`) when its folder could not be deleted completely |
| `failed` | a merge (or the push of `done`, or `ticket finish`) failed | `step` (`merge`, `done`, `finish`), `reason` (`conflict`, `tests-failed`, `timeout`, `out-of-memory`, `no-room` (the ticket alone fills a [drive](#room-on-the-drives), or its tests met a full one in `ticket finish --push-branch`), `network`, `error`), `code`, `message`; from the merge worker also `returned: true` (the ticket came back: fix it and hand it over again), `files` (in conflict, or the red test files), `with` (the commits and tickets it conflicts with, or was tested on), `log` (the red run's output), and `timings`, `selection`, `cache`, `retried` as for `merged` |
| `exit` | a headless run ended (`session open --headless`, or a resume) | `code`, `reason` (`exited`, `out-of-memory`, `max-minutes`, `closed`, `failed`, `lost`), `label`, `session_id`, `pid`, `run`; `memory` (the cap, its peak, what raises it) when it ended red and had come up against `headless.mem`; `usage` (what claude said) when it stopped at the usage limit again |
| `main-red` · `main-green` | the [verification of main](#verification-of-main) found a test red on `main` · it is green there again; `id` is the ticket whose commit it was, else the main branch | `step`, `test` (the file), `ticket`, `commit`; `main-red`: `tests` (the failed ones, `null` when not named, `[]` when the file did not end), `why` (`commit`, `no-commit`: red on the last good commit too, `no-base`: no earlier commit is known to pass it, `unsteady`), `title`, `good` (the last commit it passed on), `below` (a step it builds on was red there: what it says itself is not known), `over` (how many commits right before `commit` say nothing of it), `passes` (it is red in the verification's worktree on this very commit of `main`, which a merge has passed it on: red there only), `seen` (the commit it was found on), `learned` (paths), `together` (the test files that are red only beside the others of their run) |
| `no-room` | the merge worker met a [full drive](#room-on-the-drives) and waits; no ticket comes back by that; `id` is the first ticket of the batch | `tickets` (all of it), `drive`, `free` (bytes left), `need` (it goes on once so many are free), `what` (the command), `message` |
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
| `vixtab setup` · `vixtab doctor [--brief]` | install CLI + skills · check everything, with the fix for each problem (also package caches on another volume, Rust builds per worktree, leftover worktrees, room on the drives, tests retried 3 times or more in 7 days) |
| `vixtab doctor --headless` · `vixtab status --headless` | on a runner without VS Code (chosen automatically when none is installed): no extension or tab checks; checks the `claude` CLI or `VIXTAB_CLAUDE_BIN` wrapper (and the user it runs claude as), its login, the board and worktree folders, `git fetch`, the heavy cap; exit 0 only when all pass |
| `vixtab init [--test "<command>"]` | create the private board and `vixtab.config.json` in `<home>`, with the lockfile's install command as `setup` and a `tests` step for the bun, vitest or cargo tests it finds (see [Incremental tests](#the-step-vixtab-init-writes)); nothing is committed in the project |
| `vixtab board path` · `write <name> --file F` · `migrate [--dry-run] [--keep-on-main] [--force]` | the board's folder · add or replace an extra file (HANDOVER.md) · move a board made by 0.7.0 or older off `main` |
| `vixtab worktree list [--json]` · `worktree prune [--dry-run] [--build]` | the ticket worktrees: board status, merged, changes, size, space freed, build folders · remove the leftovers (see [Light worktrees](#light-worktrees)) |
| `vixtab ticket list` · `new "<title>" [--id <ID>] [--area …] [--after T-x] [--model <m>] [--body-file F]` · `show <id> [--questions]` | the board; `--id` keeps an id from another system (JOB-12); `--model` writes the ticket's **Model** line |
| `vixtab ticket ready [--json]` | tickets that can start now, and what the others wait for |
| `vixtab ticket claim <id> --as <session> [--takeover] [--ignore-after] [--branch <name>] [--from <ref>]` | lock + worktree + branch + ⏳ DOING (refused, exit 8, while an After ticket is not done); `--branch`/`--from`: the worktree's branch and where a new one starts; `--takeover` without `--as` resumes the ticket's last headless run |
| `vixtab ticket hand-over <id> [--test-timeout <dur>] [--no-heavy] [--full] [-- <test command>]` | give the finished ticket to the [merge worker](#the-merge-worker) and end: after the quick tests the worker tests it with the others, pushes it and marks it done, or returns it |
| `vixtab ticket merge <id>` (the same options) | hand it over and wait: exit 0 = on `main`; 4: a rebase conflict; 75: the remote could not be reached; 124: the tests timed out; else the exit code of the red tests; `--full` runs every test |
| `vixtab ticket done <id> [--force]` · `release <id>` | ✅ DONE + clean-up after `ticket merge` (refused while the branch is not on main) · give the ticket back |
| `vixtab ticket finish <id> [--push-branch] [--json] [-- <test command>]` | after a headless session exits, its runner merges and marks it done (or pushes its branch); see [Headless runs](#headless-runs) |
| `vixtab ticket ask <id> "<question>"` · `answer <id> "<answer>" [--no-resume]` | ❓ ASK ↔ ⏳ DOING, recorded in the ticket; `answer` resumes the ticket's headless run with the answer |
| `vixtab ticket overlap [<id>…]` | files changed by two or more active tickets |
| `vixtab ticket usage <id> [--json]` | tokens each session of the ticket used, and the total (see [Token usage per ticket](#token-usage-per-ticket)) |
| `vixtab session open <name>… [--model <m>] [--wait-gate]` · `close <name> [<pid>]` · `count` · `queue` · `list` | Claude tabs labeled `<prefix>-<name>`, resource-gated, several in one command; `close` only searches this project's windows; `--model` (or the ticket's Model line) picks the model for that tab only; `queue` shows the openers in line and the tabs being opened |
| `vixtab session open <name>… --headless [--model <m>] [--max-minutes N] [--max-turns N] [--prompt T]` | the same session without VS Code: `claude -p` in the background, same gate plus `headless.max`; `close`, `list`, `count`, `tabs` and `wait` (`exit <id> <code>`) know these runs (see [Headless runs](#headless-runs)) |
| `vixtab session restore [<name>…] [--session <uuid>] [--wait-gate]` | after VS Code or the machine restarted: the conversations of the tickets in work (or of the names given) run again in their tabs; sessions that run are left alone (see [After a restart](#after-a-restart)) |
| `vixtab session resume <name> [--prompt T]` | resume the last headless run of a name (`claude -p --resume <session id>`), as a new run through the same gate |
| `vixtab session import <file.jsonl[.gz]> --cwd <folder> --label <label> [--id <uuid>]` | a Claude Code transcript from another machine or account as a session of `<folder>` here, labeled `<label>`; prints `session=<uuid>` (open it with `vixtab tab open <uuid>`) |
| `vixtab tabs [--json] [--load]` · `tabs clear` | every Claude tab of this machine by VS Code window: state and for how long, ticket status, model, renderer load (`--load`); the tabs VixTab opened that have closed |
| `vixtab tab layout` · `even` · `join` · `open <session>` · `close <label>` · `windows` · `new-window` | low-level tab control, ticket windows |
| `vixtab wait [--as <name>] <id>[:<pid>] …` | sleep until `done` / `returned` (the merge worker gave the ticket back) / `ready` / `ask` / `rebase` / `gone` / `exit` (a headless run ended) / `main-red` (a test is red on `main`) / `no-room` (the merge worker waits for room on a drive) events (any session can use it) |
| `vixtab orchestrator run --headless [--wait] [--events] [--model M] [--prompt T] [--prompt-file F]` · `stop` · `status` | one long-lived orchestrator session without VS Code: one `claude -p --resume` turn per event (stdin, `--wait`, `--events`), each answer as a JSON line, a hand-over when the context is large (see [Headless orchestrator](#headless-orchestrator)) |
| `vixtab events [--since <seq>] [--follow] [--json]` | every ticket and session change as one JSON line, for other programs (see [Events for other programs](#events-for-other-programs)) |
| `vixtab verify [--wait <commit>]` · `verify status [--json]` | the whole test suite on `main` without the cache, now, or until that commit is verified (exit 1: a test is red on it) · what is verified, what is red, what was learned (see [Verification of main](#verification-of-main)) |
| `vixtab gate --explain [<id>]` · `gate --full [--no-heavy] [--test-timeout <dur>] [-- <test command>]` · `gate status [--json]` | what a ticket's merge would test under `merge.select`, file by file · the full test command on `main` in a temporary worktree, recorded as the last green full run when green · every gate run of the project now: phase, step, elapsed, expected rest; the tickets handed over and those that came back |
| `vixtab progress [--all] [--watch] [--json]` | the long operations running now (merges, heavy runs, gate and usage waits): how far each is and how long is left (see [Progress](#progress)) |
| `vixtab timeline [--since 6h\|24h\|all] [--json] [--width <n>]` | the ticket tabs over time: work, questions, hand-overs, each merge's phases with their results, the merge-main lock, the machine's heavy slots (see [Timeline](#timeline)) |
| `vixtab remote connect <url>` · `disconnect` · `status [--json]` · `repo add\|list\|remove` | the job source (token from stdin, stored for your user only) and the clones its jobs may open (see [Remote jobs](#remote-jobs)) |
| `vixtab remote watch [--jobs] [--json] [--parent <pid>]` · `show <id> [--json]` · `log <id> [--follow]` · `open <id> [--no-tab] [--trust]` | follow job changes (one per machine, cached for other programs; `--jobs`: also the jobs offered to this machine) · a job · its log · its result in a worktree and a labeled tab, on the job's own session when the runner keeps its transcript |
| `vixtab remote accept <id> [--trust] [--no-gate]` · `decline <id> [--reason "…"]` | run a job offered to this machine in a ticket, a worktree and a tab with its prompt (the job source hears busy, idle, merged, pushed, usage, closed) · say you will not run it |
| `vixtab usage [--json]` · `usage limit [<percent>]` · `usage wait` · `watch usage` | the Claude account's usage and reset times · the usage limit · sleep until below it · alert when it is reached |
| `vixtab heavy [--mem 6G] [--cpus N] [--min-cpus M] -- <command>` · `heavy --show` | run a heavy step through elastic, capped slots shared by every project on the machine (its CPU grant in `VIXTAB_HEAVY_CPUS` when declared) · who holds them and their CPUs |
| `vixtab test [--explain] [--no-cache] [--step <name>]` · `test --stats [--json]` · `test --suggest-deps [--json]` | the project's tests in this worktree, skipping what already passed on identical inputs (see [Incremental tests](#incremental-tests)) · its slowest files, sum, longest part and floor · narrower `deps` from what the test files reference (see [Fast incremental tests](#fast-incremental-tests)) |
| `vixtab cache run --name <step> [--inputs <glob>…] -- <command>` · `cache show` · `cache clear --name <step>\|--all` | the same records for one command of a gate script · list them · remove them |
| `vixtab flaky [--since 7d] [--json]` | the tests that were run again because they timed out under load (`merge.retry`, `<home>/flaky.jsonl`), or were red and green on the same inputs: retries, passed on retry, failed again, last time, tickets |
| `vixtab watch ram` · `vixtab procs list\|kill <dir>` · `procs orphans [--kill]` · `vixtab lock <name> -- <cmd>` | machine helpers |
| `vixtab playground create\|demo board\|demo tabs\|demo heavy\|check\|reset\|remove` | the sandbox |

`vixtab help <command>` prints the details and exit codes. An option that a command does not know is refused before anything
runs (exit 2), with the nearest one it knows; so is one without its value (`test --step`) or without the option it goes with
(`test --json`). A value that looks like an option is written `--name=-x`. What follows `--` is never checked.

## Configuration

`<home>/vixtab.config.json`, written by `vixtab init` (all fields optional, the file is not: `{}` for the defaults). A `vixtab.config.json` at the repository root
wins, for a team that commits one on purpose; only that one can set `"home"`, otherwise use `VIXTAB_HOME`. A home inside the
repository, or the default one of a clone that lies inside another checkout, has to be a folder that git has nothing in (an
ignored one): VixTab acts on the notes it finds there.

```json
{
  "branch": "main",
  "remote": "origin",
  "ticketPrefix": "T-",
  "ticketDigits": 3,
  "test": "bun test",
  "tests": { "steps": [{ "name": "unit", "run": "bun test {files}", "files": "test/**/*.test.ts", "inputs": ["bun.lock"] }] },
  "setup": "bun install",
  "ports": { "base": 4000 },
  "env": { "VITE_PORT": "{port}" },
  "hotFiles": ["src/types.ts"],
  "sessionPrefix": "APP",
  "tabs": { "mode": "auto", "columnsMax": 3 },
  "sessions": { "max": 0, "maxRam": 0.92, "maxSwapMB": 8192, "maxCpu": 0.85, "reserveMB": 1024 },
  "heavy": { "slots": 4, "mem": "6G", "headroomMB": 4096, "cap": "auto", "cpus": 8, "minCpus": 4 },
  "headless": { "max": 2, "mem": "8G", "merge": "session" },
  "merge": { "testTimeout": "30m", "heavy": true },
  "verify": true,
  "progress": { "intervalSec": 30 }
}
```

`merge.testTimeout` (default `30m`, `0` = none) stops a test run that takes longer, with everything it started (exit 124).
`merge.heavy` (default `true`) makes each test run wait for a heavy slot of the machine; `merge.mem` (unset: no cap) caps each
test run like `vixtab heavy --mem`. See [Parallel without conflicts](#parallel-without-conflicts).

`merge.pre`, `shortFirst`, `aging`, `watchConflicts`, `preJustInTime`, `lockedSlot`, `lockedPriority` and `train` tuned the
line for the merge lock of VixTab 1.0. They have no effect any more; a config that still has them works, and `vixtab doctor`
names them.

`progress.intervalSec` (default `30`, `0` = only a line when each phase starts) is how often a long wait prints its progress
line; see [Progress](#progress).

`tests` (steps, `files`, `inputs`, `deps`, `group`, `after`, `split` — 2..32, `"auto"` or `{ "max": N, "cpusPerPart": C }`;
`stopOnRed`, `observe`; `order`, `testFiles`) configures `vixtab test`; see [Incremental tests](#incremental-tests),
[Fast incremental tests](#fast-incremental-tests) and [Observed dependencies](#observed-dependencies-observe). With
`tests`, `ticket merge` without `--` runs those steps through the test cache; `test` then only backs a `merge.select` docs
check. Without `tests`, `test` is the default of `ticket merge` and `vixtab test` runs it, both keyed on the whole tree.

`verify` (default `true`; `false` turns it off, and so does `VIXTAB_VERIFY=0` for the merges started with it) runs the whole
suite on `main` in the background after merges, in a project with `tests` or `merge.select`; it has no other setting. See
[Verification of main](#verification-of-main). It replaces `merge.select.fullAfterHours`, which has no effect any more
(`vixtab doctor` says so when a config still has it).

`merge.select` (unset: every test run runs the whole test command) narrows each test run of a merge to what the change
needs:

```json
"merge": {
  "select": {
    "ignore": ["docs/**", "**/*.md", ".github/**"],
    "docs": "bun run docs:check",
    "full": ["bun.lock", "package.json", "tsconfig.base.json", "tools/**"],
    "workspace": ".",
    "owners": { "content/**": ["site", "search"] },
    "affected": "bun run test:packages {packages}"
  }
}
```

`ignore`, `full` and the keys of `owners` are globs relative to the repository root; `workspace` is the folder of the
workspace root (`.` for the repository root; `owners` needs it), a bun / npm / pnpm workspace, a Cargo workspace or both;
`docs` and `affected` are commands run like `test` (bash, `pipefail`); with `tests` configured, `affected` is not used (the
cached steps already run only what changed). In `affected`, `{packages}` is the affected names,
shell-quoted, and `{packages:<prefix>}` puts `<prefix>` before each (`cargo test {packages:-p}`,
`pnpm {packages:--filter} test`). A key of the wrong type stops every command with its name (exit 2). See
[Parallel without conflicts](#parallel-without-conflicts) for the rules, and `vixtab gate --explain` to check them on a ticket.

Where batches are tested, and checks that run once per batch:

```json
"merge": {
  "gateWorktree": true,
  "gateKeep": ["target", "node_modules"],
  "final": "cargo deny check && cargo build --release --target x86_64-unknown-linux-musl"
}
```

`merge.gateWorktree`: not set, tickets are tested together in `<home>/wt-merge` as soon as 2 of them wait with the same
tests, and VixTab finds out by itself whether those pass in a clean checkout ([The merge worker](#the-merge-worker)). `true`
says that they do: every ticket is tested there from the first one on. `false` always tests one ticket at a time in its own
worktree. `merge.gateKeep` (default `["target", "node_modules"]`) are globs, relative to the repository root and matched
like `.gitignore` patterns, of the ignored folders that the cleaning of `wt-merge` keeps between runs (an empty list keeps
nothing). `merge.final` (unset: none) is a command (bash, `pipefail`) that runs once per batch after its tests, with
`VIXTAB_FINAL=1`; or `{ "run": "<command>", "after": ["build"] }` with the steps of `tests` that it builds on (`[]`: none;
not said: every one without `files`; without `tests`, the test command is the step `tests`). A key of the wrong type stops
every command with its name (exit 2). See [Parallel without conflicts](#parallel-without-conflicts).

The retry of timeouts under load (the defaults; `vixtab test` uses the same section):

```json
"merge": {
  "retry": { "timeouts": true, "minCpu": 80, "max": 1, "whole": false, "timeoutPattern": "timed out after|Exceeded timeout|Test timed out|Timeout of \\d+\\s*ms exceeded|test timed out|\\bTimeoutError\\b|\\btimed? ?out\\b" }
}
```

`merge.retry.timeouts: false` turns it off; `minCpu` is the machine's average CPU (percent) during the red run that counts as
load (a run that took 1.5× its expected time counts too); `max` is 1 or 2 retries per step and run; `whole: true` also
retries commands without per-file results (a step without `files` or `{report}`, the `test` command), whole; the
`timeoutPattern` (a regular expression, case-insensitive) is matched against each failed test case's type and message. A
key of the wrong type stops every command with its name (exit 2). See
[Parallel without conflicts](#parallel-without-conflicts).

`heavy.cpus` (unset: none declared) is the number of CPUs one heavy run of the project wants (its `vixtab heavy` runs, the
steps of `vixtab test` and the test runs of `ticket merge`); `heavy.minCpus` (default: `heavy.cpus`) is the fewest it
starts with. See [Resource gates](#resource-gates). There is no environment override: `VIXTAB_HEAVY_CPUS` is what a run
tells its command.

`heavy.cap` chooses how a heavy run is memory-capped on Linux. `auto` (the default) takes the first that works: a systemd
user scope (`MemoryMax`; as root, the system manager's scope), else a child cgroup with `memory.max` when vixtab runs in a
cgroup v2 subtree delegated to its user (a systemd system service with `Delegate=yes`, a container with a writable cgroupfs),
else `prlimit --as`, else none. `systemd`, `cgroup` or `prlimit` forces one; `none` turns the cap off. `prlimit` is
weaker: it limits the address space of each process, not the run as a whole, and allocations past it fail instead of the run
being stopped. Runtimes reserve far more address space than they use, so the limit is twice the cap. `vixtab doctor` names the
cap that applies. `headless.mem` caps each headless run (`session open --headless`) the same way; without it they are not
capped.

A run that comes up against its cap and ends red says so, whatever its exit code: `did not finish: out of memory — unit
(test/app.test.ts) came up against its memory cap of 6.0G (peak 6.1G): heavy.mem in vixtab.config.json raises it`. The peak is
the most it held, on Windows with the allocation that was refused. The setting is that of the run: `--mem` or `heavy.mem`
for `vixtab heavy`, `heavy.mem` for `vixtab test`, `merge.mem` for the tests of a merge and the verification of `main`, `headless.mem` for a headless run. Like a time-out it says nothing about the tests: they are recorded
neither green nor red, and a ticket whose tests did that comes back as `out-of-memory`. The other parts of a split step go on, as beside a red one.
A program may be refused memory and go on: a test run that wrote its report (`{report}`) to the end did finish. Its red tests are
named and its green files recorded as ever, with the line `ran to its end, but …` beside them. A command without a report cannot
show that, so look at its output: it may have been a red test after all. A headless run that gave its result ends as `exited`, and
its `memory` says that it came up against the cap at some time. VixTab asks the cap itself (the job object
on Windows, the scope or cgroup on Linux) and guesses nothing: under `prlimit`, without a cap, and in a scope of systemd before
253, such a run is red as before.

`sessionPrefix` starts every tab label of the project (`APP-T-001`, `APP-Orchestrator`); without it, VixTab takes the
initials of the folder's name (`Vixtab-extension` → `VE`, `my-web-app` → `MWA`) or the first 3 letters of a one-word name
(`recipes` → `REC`). Give it explicitly when two projects would get the same prefix. `session close` only searches windows of
its own project, so it never closes another project's tab even then.

Environment overrides: `VIXTAB_HOME`, `VIXTAB_REPO`, `VIXTAB_SESSION_PREFIX`, `VIXTAB_MAX_SESSIONS`, `VIXTAB_MAX_RAM`, `VIXTAB_MIN_FREE_RAM_MB`, `VIXTAB_MAX_SWAP_MB`,
`VIXTAB_MAX_CPU`, `VIXTAB_MAX_COMMIT`, `VIXTAB_HEAVY_SLOTS`, `VIXTAB_HEAVY_MEM`, `VIXTAB_HEAVY_CAP`, `VIXTAB_HEADLESS_MEM`, `VIXTAB_HEADLESS_MAX`, `VIXTAB_MERGE_TEST_TIMEOUT`, `VIXTAB_MERGE_HEAVY`, `VIXTAB_MERGE_MEM`, `VIXTAB_TEST_CACHE_MAX` (most records kept; not set: no limit), `VIXTAB_TEST_BATCH_CHARS` (length of one `{files}` list, 24 000), `VIXTAB_OBSERVE_ISOLATE` (`1` / `0`: an observed step runs one process per file / attributes inside its batches), `VIXTAB_PROGRESS_SEC`, `VIXTAB_PROGRESS_BAR` (`ascii`: `[####----]` bars; `0`: progress lines without bars), `VIXTAB_TAB_MODE`, `VIXTAB_TABS_IN_WINDOW`,
`VIXTAB_TABS_PER_WINDOW`, `VIXTAB_CLAUDE_BIN` (the `claude` to run; may be a wrapper that runs it as another OS user, e.g. `sudo -u`: it
receives the `VIXTAB_*` variables), `VIXTAB_EXT_HOST_PID` (pin every tab action to one window),
`VIXTAB_ORCHESTRATOR_WINDOW` (the orchestrator's window when you drive VixTab from outside VS Code; the tabs policy still applies).

### Variables of `.env`

The commands of your project (test steps, `setup`, what stands after `--`) get the variables of its `.env` files, whatever they are written in: those of
the folder that the command runs in, then those of the folder where you started `vixtab`. The files (`.env.local`, `.env.development` and so on), quotes and
`${OTHER}` are read as Bun reads them, and a variable that is set in your environment stays as it is.

VixTab itself, the git it runs and the Claude sessions it starts do not get them, unless a command of the project starts VixTab: that one has the variables of
the command. `VIXTAB_*` in a `.env` counts nowhere: set VixTab's variables in your own environment. When a `.env` is there, `vixtab doctor` says so.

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
| stopping processes | SIGTERM, 5 s, SIGKILL | TerminateProcess; of a test run or a setup all that descends from it, also what only Git Bash's `ps` knows of |
| memory cap of heavy runs | `systemd-run --user --scope MemoryMax`; without a user session, a child cgroup with `memory.max` in a delegated cgroup v2 subtree (`Delegate=yes`), else `prlimit --as` at 2× the cap (per process, weaker); `heavy.cap` | Job Object memory limit |
| CPUs of more than one processor group | — (one pool) | per-group times (`NtQuerySystemInformationEx`); a run is placed in one group by a process affinity that its children inherit |
| free RAM · swap · commit | `/proc/meminfo` | `GlobalMemoryStatusEx` · page file · commit limit, with the page files at their maximum |
| memory a heavy run took | anonymous memory of its processes, every second | peak of a Job Object without limits around them |
| test commands | `bash -o pipefail -c` (dash has no pipefail) | the same in Git Bash (never the WSL `bash.exe`), else `cmd.exe` |
| git and the shell | as the `PATH` names them, from its absolute folders only | the same, never one in the current folder; and the programs behind the launchers of Git for Windows (`Git\cmd\git.exe`, `Git\bin\bash.exe`), with the environment that the launchers give them; any other git (a shim, a script, MSYS2) as the `PATH` names it. `vixtab doctor` shows which one |
| exit codes | 128 + the signal when one ended the command | 32 bits, and only 0 in full is green, except a multiple of 256 inside a command line, which bash takes for 0 (on Linux too). A crash (0xC…) of a program started without bash is 139, 130 after Ctrl+C, and a line names it. Inside a command line the number is Git Bash's and no line names it: 139 after an access violation, 127 after most other crashes, which reads like "command not found" |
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

- **A repository that you do not trust can be looked at** with `vixtab status`, `doctor`, `ticket list`, `tabs`, `progress` and `timeline`; the extension asks no more of
  it when you open its folder. They start git, the shell and every other program by the full path that your `PATH` names, never one that lies in the repository, read
  neither its `.env` nor its `bunfig.toml`, and take from its config no option, address or path for git, nor a home that it has files in. All other commands are for a project whose
  code you would run: `ticket claim` runs its `setup`, `heavy` and the merge its commands, and `vixtab test --explain`, which runs no test, asks the tools of the test
  commands for their version in the repository, where some take the version, or the program itself, that a file there names (`rust-toolchain.toml`). An entry
  of the `PATH` that is another folder wherever it is read (`.`, on Linux an empty one too) is passed by; `vixtab doctor` names it. What VixTab starts for
  itself gets a `PATH` without it, Claude sessions too: a command of your project that is run in the shell of such a session is not found through it either. A command that you give
  after `--` is found through the `PATH` too: one in the current folder is `./build`, on Windows `.\build`. In a folder that you have not trusted, VS Code keeps the
  extension off.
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
