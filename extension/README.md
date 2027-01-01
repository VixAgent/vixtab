# VixTab — parallel Claude Code tabs

Run many Claude Code sessions in parallel on one repository. One **Orchestrator** tab splits your goal into tickets, opens a
**fresh, labeled tab for every ticket**, gives it a one-line assignment, sleeps until something happens, and closes the tab
when the ticket is done. Every ticket works in its own git worktree. Finished tickets are tested together, once, and land on
`main` in one push.

![One orchestrator tab and one fresh tab per ticket](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/hero.png)

## Get started in three clicks

1. Install this extension (the Claude Code extension comes along if you do not have it).
2. In the setup notification, choose **Set up for every project** (any Claude Code session on this machine can then use
   VixTab) or **Only projects I choose** (only the repositories where you click VixTab get it). It installs the `vixtab`
   command (`~/.vixtab/bin`) and the two Claude Code skills.
3. Open a git repository and click **VixTab** in the status bar. An *Orchestrator* tab opens with `/vixtab-orchestrate` typed
   in. Add your goal, for example *"fix issues #12, #15 and #18 in parallel"*, and press Enter.

Change the choice any time in *Settings ▸ VixTab: Skills Scope*; it is kept across upgrades.

**The VixTab panel.** Click the VixTab icon in the Activity Bar (the left bar, next to Claude Code's): start an orchestrator,
see whether this project can use VixTab and which version, set it up in one click, browse the board's tickets with their
status (click one to read it), open the playground, the doctor and the settings. *VixTab: Show status* (or `vixtab status`)
lists every version: the CLI, the extension in each open window, the skills.

The panel's **Tabs** section shows every Claude tab running on this machine, in every project, by VS Code window: a summary
(tabs, busy, idle, asking, windows, free RAM and CPU, whether a new tab can open), each window with its renderer load (⚠ from
90 %: its tabs lag), each tab with its state and for how long, its ticket's status and its model (click to read the ticket),
and *Finished and closed*: the tabs VixTab opened that have closed (last 50, with *Clear*). It refreshes every 5 s while the
panel is visible. Windows without the VixTab extension are not listed.

**Remote jobs.** Connected to a job source, a web app that runs jobs for you on another machine (`vixtab remote connect <url>`
in a terminal, then `vixtab remote repo add <clone>`), the panel shows a **Remote jobs** group: the jobs of the last 14 days
with their state, result and branch. Expand a job for its summary, commits (short SHA, title, files), pull request, tokens,
duration, sessions and decisions. Right-click a job (or use the icons on its row) for **Open result** (its branch in a
worktree of your clone and a labeled Claude tab there, on the job's own session when the runner keeps it), **Open on the
web** and **Show log** (an output channel `VixTab: <id>` that follows the log while the job runs). A notification tells you
when a job is `done`, `failed` or `cancelled` (rejected too), or waits for your answer, with *Open result* and *Open on the
web*; one window shows it, the focused one first (*Settings ▸ VixTab: Remote Notify*). One `vixtab remote watch` runs per
machine, started by a VS Code window and stopped with it (another window takes over); the other windows read its cache.

**Jobs offered to your machine.** A job source can also offer a job to run here, with your own Claude account. Each new
offer brings one notification with its title and repository: **Open** runs it here (`vixtab remote accept`: a ticket, a
worktree on the job's branch in your allowed clone, and a labeled Claude tab with the job's prompt in the input box, not
sent), **Later** leaves it for later, **Decline** asks for an optional reason and tells the job source you will not run it
(`vixtab remote decline`, sent once). Offered jobs stay at the top of **Remote jobs** until you open or decline them; expand
one for its repository, branch, how it finishes (merge, pull request or pushed branch) and its prompt, and use the icons on
its row (Open, Decline, Open on the web). When this machine is busy (the resource gate: CPU, RAM, the usage limit), Open and
Open result ask before opening the tab anyway. The extension never sees the token: everything goes through the `vixtab`
command.

Want to see it first? Run *VixTab: Create playground*: a sandbox with five sample tickets that cannot reach GitHub or your
real projects.

## Sessions wait for each other, only when they must

Tickets run in parallel by default. A session waits only for a real reason, and while it waits it spends no tokens:

![Sessions wait for each other only when they must](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/dependencies.png)

- **Dependencies.** A ticket created with `--after T-003` cannot be claimed before T-003 is ✅ DONE: the claim is refused and
  says what it waits for. `vixtab ticket ready` lists what can start now. The moment T-003 is done, the orchestrator is woken
  with `ready T-005` and opens it.
- **Questions.** A blocked session asks (`vixtab ticket ask`) and stops. The question is written into the ticket on the board,
  the orchestrator wakes up, answers, or asks you when only you can, and the session continues.
- **Shared files.** Two tickets that change the same file still run side by side. When the first one lands, the second is told
  to rebase and re-run its tests. `vixtab ticket overlap` shows every file shared by active tickets.
- **Machine room.** No fixed session cap: a new tab opens only while RAM in use stays at or below 92 % and swap, commit charge
  and CPU have room. Otherwise
  the ticket waits in the queue and starts as soon as a session closes.
- **A ticket that needs another ticket's result** can wait for it by itself (`vixtab wait --as T-005 T-003`) and continue when
  it lands.
- **A session that dies** is reported (`gone`), and a fresh session picks the ticket up where it was left (`--takeover`).
- **After a restart** of VS Code or the machine, `vixtab session restore` brings the sessions of all tickets in work back in their tabs,
  each with its conversation.

## Context-saving orchestration

![Why many short sessions cost less than one long one](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/context-saving.png)

- The orchestrator plans, dispatches and verifies. It never implements a ticket, so its own context stays small.
- Every ticket gets a **new session** that starts small and closes when the ticket is done.
- **One-line assignments.** The protocol lives in a Claude Code skill, read once; tickets carry the files, the expected result
  and the exact test command, so a session does not have to explore the repository.
- **Waiting costs nothing.** A background `vixtab wait` wakes the orchestrator only on events: `done`, `returned`,
  `ready`, `ask`, `rebase`, `gone`, `main-red`, `no-room`. There is no polling loop in the conversation.
- **Opening a tab costs nothing.** No model turn runs to create the session, and the tab uses your default model.
- **Cheaper models for simple tickets.** `vixtab ticket new … --model sonnet` runs that ticket's tab on Sonnet; your default stays.
- **A fresh orchestrator.** When the orchestrator's own context grows, it writes a short note, opens *Orchestrator-2* and
  steps aside.

## A tab per ticket, a renderer per window

![How VixTab lays out the tabs](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/layout-flow.png)

Each tab is labeled with the project's prefix and its ticket id (`VE-T-001` in a folder named `Vixtab-extension`), so tabs of
two projects never share a name and VixTab never closes another project's tab; it opens without stealing your focus. All
Claude tabs of one VS Code window share one
renderer thread: on a 44-thread workstation, 14 visible columns pushed it to 102 % of a core and every session froze. So the
orchestrator's own window is used first — up to 6 Claude tabs (3 columns, then stacked) — and only then do tabs stack in **ticket windows**, separate VS Code
windows with six Claude tabs each. Change the 6 in *Settings ▸ VixTab: Max Tabs Per Window*. VixTab counts the Claude tabs of
every window each time a tab opens, so a closed tab frees its place at once and a full window is never used. A ticket window
closes itself after its last tab. `vixtab session count` shows each window, its tabs out of its cap and its busiest renderer
thread.

## Parallel without conflicts

![The merge worker tests four tickets together and pushes them once; one with a red test comes back](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/merge-queue.png)

- **Atomic claims:** two sessions can never take the same ticket.
- **One worktree and branch per ticket**, and a private port in `.vixtab.env` that moves out of the way when the port is busy.
- **A session hands its ticket over and ends.** `vixtab ticket hand-over` runs the tests that the ticket's own changes reach by
  imports, then gives the commit to the project's **merge worker**, one background process. `vixtab ticket merge` does the same
  and waits for the result.
- **One test run for all of them.** The worker puts everything that was handed over on the newest `main`, tests it once and
  pushes it together: 5 tickets that finish during a run need that run and one more, not 5. What is pushed is the commit that
  the tests ran on, and the merge lock is held only for the push.
- **A red test sends one ticket back, the others go on.** The red files run again alone, with half of the batch, and half of
  that, until the ticket that made them red is known. It is `⏳ RETURNED` on the board with the reason and the log; VS Code
  shows a notification with *Open session* and *Show output*; its session fixes it and hands it over again. A test that is red
  on `main` too stops nobody.
- **Nothing is lost.** Uncommitted changes and untracked files stop a hand-over before it starts, and are never deleted after it.
  A worker that was killed is started again and goes on where it stopped. A ticket that conflicts with `main` comes back with the
  files.
- **Warm builds, a clean checkout.** Batches are tested in one fixed worktree of the project, so build folders keyed on its path
  stay warm. It is used in every project as soon as 2 tickets wait, without a setting. When the project's tests need a file
  that git ignores, no ticket comes back for it: each is tested in its own worktree, and `vixtab doctor` says what is missing.
- **A full drive is no red test.** When a run meets one, no ticket comes back and nothing is recorded: the tickets keep their places, a
  notification says what is missing (*Show what can go* lists the build folders that nobody uses), and the merges go on by themselves
  once there is room. Only a ticket that fills the drive alone, though there was room enough, comes back. `vixtab status` and `vixtab doctor` show the room left, and warn when less is free than went during the last batch.
- **Only the tests a change needs:** with `merge.select` in the config, a docs-only change runs no tests (or a docs check), a
  change in a workspace package (bun, npm, pnpm, or a Cargo crate) tests that package and the packages that depend on it, and a
  lockfile or root config change runs everything. An error never means fewer tests, and what merges skip runs on `main`
  afterwards. `merge.final` runs aggregate checks (cross-target builds, audits, packaging) once per batch.
- **A hung test cannot hold the others up:** a test run is stopped, with everything it started, after `merge.testTimeout`
  (30 minutes by default); nothing is pushed.
- **A timeout on a busy machine is retried once, never hidden:** a test run red only because tests ran past their limit while the
  machine was loaded (`merge.retry`: average CPU ≥ 80 %, or 1.5× the usual time) runs just those files again once; an assertion
  or a crash is red at once. Every retry shows in the output, the timings, the events (`retried`) and `vixtab flaky`; a test
  that passed only on retry is not cached, and `vixtab doctor` warns about one retried 3 times in 7 days.
- **Merges do not drown the machine:** each test run of a merge waits for a heavy slot of the machine, shared by every project,
  and runs at low CPU priority (`merge.mem` caps its memory; `--no-heavy` starts at once).
- **Red tests never land.** Tests always run with `pipefail`, so `… | tail` cannot hide a failure, and `done` refuses to
  finish a ticket whose branch is not on `main`.
- **Network failures are loud.** Fetch and push are tried again while the remote cannot be reached; if it still fails,
  `merge` exits 75; what was handed over stays and is merged once the remote answers.

![The life of a ticket](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/lifecycle.png)

## A private board

The tickets, their questions and answers, and who worked on what live in a git repository on your machine, next to the
project (`<repo>.vixtab/board`, printed by `vixtab board path`). It is never pushed: your remote receives only code. To back
it up, copy the folder. A board made by VixTab 0.7.0 or older sits in `tickets/` on your main branch and keeps working with a
warning; `vixtab board migrate` moves it into the private board and removes it from `main` in one commit (`--dry-run` first
shows what would move). The old files stay in your remote's git history; rewriting it is your decision.

## The machine stays responsive

![Resource gates and elastic heavy slots](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/gates.png)

- **Resource gate** for new tabs, including RAM reserved for tabs opened a moment ago that have not grown yet.
- **Heavy steps** (full test suites, E2E, builds, browsers) run through elastic slots shared by every project on the
  machine, max(2, CPUs / 4), each with a memory cap: a cgroup on Linux (a systemd scope, a delegated cgroup v2 subtree, or
  `prlimit` as a weaker fallback), a Job Object on Windows. The slots also share out the machine's CPUs: a project whose
  runs use many cores declares `"heavy": { "cpus": 20, "minCpus": 8 }`, waits until at least `minCpus` are free, and its
  command reads the CPUs it was granted in `VIXTAB_HEAVY_CPUS`. Without a declaration, a test step
  holds the CPUs it was measured to use in its recent runs, any other run its share of the slots. Waiting runs take
  turns across all projects: one that needs much room is not passed again and again by small ones. On Windows with more than
  64 logical CPUs, all processor groups are counted and each run starts in the one with the most room.
- **`vixtab watch ram`** alerts the orchestrator before the machine starts swapping.
- **Tests that already passed do not run again.** `vixtab test` keys each test file on its contents and the files it imports,
  and skips one that passed on identical inputs in any worktree of the project. A test that starts processes depends on every
  file unless its `deps` say what it reads. (Experimental, off by default: `"observe": true` records what each test file and
  the processes it started used; it can miss a use and then skip a test wrongly.) `--explain` says what would run and why;
  `vixtab cache run` brings the same records to one command of a project's own gate script. Merges test through the same
  records: what is green in the session does not run again, and after `main` moves only the tests whose inputs changed run.
  `--full` runs everything. Steps of one `group` run side by side within the run's CPUs (the first red one stops the others),
  a step with `"split": 4` deals its files into 4 parallel parts by each file's real run time (`"split": "auto"` chooses the
  number of parts from the times and the CPUs; a red part is reported at once and the others finish, so the next run starts
  from their green files), and `"order": "fail-fast"` runs first the steps that fail most often for their run time. `vixtab
  test --stats` names the slowest files and the floor they set; `vixtab test --suggest-deps` narrows broad `deps` from what
  the test files reference.
- **What the merges skip is checked on `main`.** After merges, in the background and only while no other run needs a heavy
  slot, VixTab runs the whole suite on `main`'s newest commit without the cache. A test that is red there is traced to the
  commit and the ticket that broke it (`vixtab status`, `vixtab wait`, the Timeline), and the files that commit changed become
  its dependencies, so the next such change runs it before the merge. What is red already, and what a merge asks about `main`,
  runs before the rest of the suite, and the ticket that asks keeps its place in the line.
  `vixtab verify --wait <commit>` is for release scripts;
  `"verify": false` turns it off.
- **Progress for every long wait, as bars.** The status bar shows the running merges, heavy runs and gate waits of the
  window's project with a compact bar each — `$(sync~spin) T-050 ●●●○○ 58% 3m · T-051 wait-batch 2nd 4m` (the ticket of the
  active Claude tab first, marked `▸`) — and the tooltip one line each with its bar (phase, elapsed, estimate and eta, step,
  place in line for the merge, files done of a test step as they run), a `split` step one bar per part; in ticket windows too,
  read straight from VixTab's progress files. The fraction follows the CLI's rule: the estimate, else the files done; never
  100 % before the end; a wait in line shows its place and the time left. When more operations run than **VixTab: Status Bar
  Max Items** (3), the bar shows the active tab's one and a summary (`5 running ●●●○○ · 1 in line · next T-051 in 2m`), while
  the tooltip still lists all. **VixTab: Show progress** (or a click) prints `vixtab progress`; the merges themselves print
  the same line every 30 s. The **VixTab: Status Bar** setting hides it with the VixTab button.
- **Timeline.** The **Timeline** view under the VixTab tree (or **VixTab: Open Timeline** for a wide editor tab) starts with a
  **Running now** strip while something runs: one row per running operation with a bar in the theme's colours (the part done
  filled, the rest up to the eta faint), its %, files and eta, a `split` step's parts each with its own bar, waits in line
  with their place. Below it, a Gantt chart of the project's ticket tabs: working, asking (❓ with the question), each merge's
  wait for its batch and for a slot, tests (with their steps) and push, markers where a ticket was handed over or came back,
  failures outlined in red, running phases growing to now with % and eta; a row for the merge lock and a band for the
  machine's heavy slots, coloured by project. **Rows / Columns** switches between one ticket per row and one per column
  (remembered per workspace; `vixtab.timeline.orientation` is the default); ranges 1h to all, zoom, and a click on a row
  brings that ticket's tab to the front. It reads `vixtab timeline --json`, only while visible.

![The Timeline view](https://raw.githubusercontent.com/VixAgent/vixtab/main/docs/images/timeline.png)

## Your Claude plan is guarded

- VixTab reads the usage of the Claude account you are logged in with, like Claude Code's `/usage`: the 5-hour session and
  the week, with their reset times. The panel shows it in **Claude usage**; `vixtab usage` prints it. Nothing else to
  install, and reading costs no usage.
- **VixTab: Usage Limit** (`vixtab.usageLimit`, default 96 %): when the 5-hour session or the week reaches it, the
  orchestrator closes its ticket tabs without releasing the tickets, waits for the reset without spending tokens, and reopens
  them where they stopped. New tabs do not open meanwhile.

## Clean-up you can trust

- `done` stops what still runs in the worktree (dev servers, browsers, test runners), then removes the worktree and branch:
  the whole folder, `node_modules` included. A file still held open is reported (path, error, size), and `done` still
  finishes; `vixtab worktree prune` deletes it later.
- `vixtab procs orphans` finds processes left in finished tickets' folders.
- `vixtab worktree list` shows each ticket worktree's size and build folders; `vixtab worktree prune` removes the leftovers
  (never a ticket in progress, nor uncommitted or unmerged work). `vixtab doctor` warns when bun's or pnpm's package cache is
  on another drive than the worktrees (every worktree then gets a full copy of its packages).
- VS Code, Claude Code, sshd and the desktop shell are never stopped.
- A lock whose owner died is taken over automatically. On Windows, `node_modules` junctions are unlinked without following
  them: their targets (the package cache, the main checkout) stay intact.

## Try it without spending tokens

| | What you see |
|---|---|
| `vixtab playground demo board` | 4 parallel claims, an early claim refused, a duplicate claim refused, the overlap report, three merges at the same moment, red tests blocked, `rebase`, `ready` and `ask` events, a leftover process stopped, an abandoned lock taken over, no board file on the remote (20 checks) |
| `vixtab playground demo tabs` | three labeled Claude tabs opening to the right, evened, then closed |
| `vixtab playground demo heavy` | five heavy runs sharing two slots; a run over its memory cap is stopped |
| *VixTab: Create playground*, then **VixTab** | the real thing: on Windows, 5 tickets (a question and a dependency included) were done in about 6½ minutes |

## Commands in VS Code

**VixTab: Start orchestrator** (status-bar button) · **VixTab: Set up** · **VixTab: Run doctor** · **VixTab: Show progress** ·
**VixTab: Open Timeline** · **VixTab: Toggle Timeline orientation** · **VixTab: Create playground** ·
**VixTab: Even column widths** · **VixTab: Open remote job result** · **VixTab: Open remote job on the web** ·
**VixTab: Show remote job log** · **VixTab: Open a remote job offered to run here** · **VixTab: Decline a remote job offered
to run here**. The `vixtab` CLI does the rest (`vixtab help`).

## Requirements

VS Code 1.90+, the Claude Code extension (signed in), git, and a remote with a `main` branch (a local bare repository is fine).
Linux x64/arm64 or Windows 10/11 x64, also with VS Code Remote SSH. Up to 0.6.0 this extension was `phanthaitrung.vixtab`;
this one removes it.

VixTab uses Claude Code internals that are not public APIs (checked with Claude Code 2.1.280 to 2.1.310); a Claude Code
update can break them, and `vixtab doctor` checks what it can. Independent project, not affiliated with Anthropic.

Documentation, CLI reference and source: https://github.com/VixAgent/vixtab · MIT License
