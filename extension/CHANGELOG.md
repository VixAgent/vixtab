# Changelog

## 1.1.1 — 2026-12-31

- **A full drive is no red test.** When a merge meets one, the tickets keep their places and a notification says which drive, what is free
  and with how much the merges go on by themselves; *Show what can go* lists the build folders that nobody uses.
- Settings files with a byte order mark at the start, as some editors and PowerShell write one, are read.

## 1.1.0 — 2026-12-30

The first published 1.x release: it includes everything of 1.0.0 to 1.0.3 below, which were never released on their own.

- **Tickets that came back from the merge.** When the CLI's new merge worker returns a ticket (a red test, a conflict, a timeout),
  a notification says why, with *Open session* (or *Open ticket*) and *Show output*; one window shows it, once.
- **Status bar:** a ticket in line shows its place and the time left (`T-051 wait-batch 2nd 4m`), the summary how many wait
  (`5 running ●●●○○ · 1 in line · next T-051 in 2m`); the tests of a batch belong to each of its tickets.
- **Timeline and panel:** markers where a ticket was handed over (`⇢`) and came back (`↩`), the wait for the batch before it, and
  the board's new states ⏳ HANDED OVER and ⏳ RETURNED.
- **Heavy runs wait less on a full machine.** The CLI also lets a run in when what it took before fits into what is left, not only below a
  fixed share of the memory. `maxCommit: 92` is read as 92 % now, as `0.92` is; it had turned that check off.
- The CLI of this version: a session hands its finished ticket over and ends; one worker tests everything handed over once, in
  every project and without a setting, pushes it together and returns only the ticket that made a test red. **After the
  update** `setup` runs in a clean checkout for every commit under test, so it should be able to run again in the same folder,
  and a test step below a type check should say `"after": []`. See the
  [CHANGELOG](https://github.com/VixAgent/vixtab/blob/main/CHANGELOG.md).
- **`vixtab test` says when it waits for a heavy slot.** The status bar and the Timeline show `wait-slot` with the reason
  instead of a step that runs longer than usual.
- **A ticket whose tests ran out of memory comes back as that.** The notification names the memory cap, the peak and the
  setting that raises it, instead of a red test.

### Fixed

- A tab that VixTab opens on a busy machine no longer comes up as an empty conversation without its label. Should Claude Code still open one
  instead of the session, VixTab closes that tab.
- Windows: a ticket window opens when both VS Code and the project lie in a folder with a space in its name, as under `C:\Users\First Last`.

### Security

- Opening a repository could start programs and apply settings that only the repository's content brought in. The extension and its `vixtab` now start only what your
  `PATH` names, stay off in a folder that you have not trusted, and take *Usage Limit* and *Skills Scope* from your user settings only.

## 1.0.3 — 2026-12-26

- The CLI of this version, fixes for Windows: a hidden browser that renders in software no longer stands still when its run is
  placed in the second processor group (machines with more than 64 logical CPUs), and a command line of more than about 8 190
  characters reaches Git Bash whole, where the end of a long test list was dropped before. See the
  [CHANGELOG](https://github.com/VixAgent/vixtab/blob/main/CHANGELOG.md).

## 1.0.2 — 2026-12-25

- **Timeline: tests red on `main`.** A `!` on a ticket's row marks a test the verification of `main` found broken by its
  commit, a `✓` the merge that made it green again; without a ticket they are on the verification's own row.
- The CLI of this version: the whole suite runs on `main` in the background after merges and names the commit that broke a test,
  waiting runs take turns across projects, the test cache keeps every record still in use, unknown options are refused, and
  background work no longer opens console windows on Windows. See the
  [CHANGELOG](https://github.com/VixAgent/vixtab/blob/main/CHANGELOG.md).

## 1.0.1 — 2026-12-24

- **Status bar with many tabs.** The running operations of the active tab's ticket come first, marked `▸`; past **VixTab:
  Status Bar Max Items** (3) the bar shows that one and a summary (`5 running ●●●○○ · next T-051 in 2m`); the tooltip
  lists all.
- The CLI of this version: `"split": "auto"` and `vixtab test --stats` / `--suggest-deps`, a ready `tests` step written by
  `vixtab init`, stricter checks that a merge pushes exactly what it tested, and every processor group counted on Windows
  machines with more than 64 CPUs. See the [CHANGELOG](https://github.com/VixAgent/vixtab/blob/main/CHANGELOG.md).

## 1.0.0 — 2026-12-23

- **Timeline of the ticket tabs.** A new **Timeline** view under the VixTab tree, and **VixTab: Open Timeline** for a wide
  editor tab: one Gantt row per ticket tab with its work, questions, each merge's phases (`wait-slot`, `tests-pre` and its
  test steps, `wait-lock`, `tests-locked`, `push`), heavy runs and gate waits, failures outlined in red, running phases
  growing to now with % and eta, plus a `merge-main lock` row and a `heavy slots (machine)` band. **Rows / Columns** puts
  one ticket per row or per column (remembered per workspace; setting `vixtab.timeline.orientation`). Ranges 1h, 6h, 24h,
  all; zoom; a click on a row shows that ticket's tab.
- **Running merges in the status bar** (`T-035 tests-pre 42% · T-036 wait-lock 2nd`, one line each in the tooltip), in ticket
  windows too; **VixTab: Show progress** prints `vixtab progress`.
- A test step's file count and % in the status bar and its tooltip move file by file as the files run (the CLI's change).
- **Progress as bars:** a compact bar per running operation in the status bar (`T-050 ●●●○○ 58% 3m · T-051 wait-lock
  2nd`; bars in the tooltip, one per part of a split step) and a *Running now* strip of bars on top of the Timeline view.
- **Tabs restored as forks are still found.** After a VS Code restart Claude Code restores each tab as `<label> (fork)`; the
  extension and the CLI treat it as the same label.
- The CLI of this version: `vixtab test` runs only the tests whose inputs changed, with parallel steps and `split` (a step's
  files dealt into parallel parts by measured time); merges test only what a change needs (`merge.select`), reuse green
  results, run as a train, warn early about conflicts with merges ahead, and retry once a run red only from timeouts under
  load (recorded, never hidden); progress for every long wait (`vixtab progress`); heavy slots weighed by CPUs. See the
  repository's CHANGELOG.

## 0.12.1 — 2026-12-18

- No change in the extension itself. The CLI of this version: the merge line keeps arrival order up to the last waiter of an
  older vixtab, so the 2 versions never wait on each other with the lock free during an upgrade; the expected wait counts
  such waiters at the recent median locked run.

## 0.12.0 — 2026-12-18

- No change in the extension itself. The CLI of this version: the merge line for `merge-main` is shortest expected locked
  run first with aging (`merge.shortFirst`, `merge.aging`), a waiting merge leaves the line on a conflict with a `main` that
  moved (`merge.watchConflicts`), and the locked phase's tests take a reserved heavy slot at normal priority
  (`merge.lockedSlot`, `merge.lockedPriority`); `vixtab session queue` shows the whole line. See the repository's CHANGELOG.

## 0.11.0 — 2026-12-09

- **Remote jobs in the panel.** Connected to a job source (`vixtab remote connect <url>`), the panel shows a **Remote jobs**
  group: the jobs of the last 14 days with their state, result and branch; a job expands into its summary, commits, pull
  request, tokens and duration. One `vixtab remote watch` runs per machine (the first window starts it, another takes over
  when that window closes). Notifications when a job changes (setting `vixtab.remote.notify`); commands **Open remote job
  result**, **Open remote job on the web**, **Show remote job log**.
- **Jobs offered to this machine:** a notification with Open, Later and Decline; offers stay at the top of **Remote jobs**
  until you open or decline them.
- The CLI of this version: `ticket merge` runs the tests before it queues for the merge lock and re-tests under it only when
  main moved (`VIXTAB_PHASE`, `VIXTAB_BASE`, `VIXTAB_TESTED`, `VIXTAB_CHANGED_FILES` for the test command, `merge.testTimeout`);
  heavy slots are shared by every project on the machine; `vixtab worktree list` / `prune`; `ticket done` deletes the whole
  worktree on Windows. See the repository's CHANGELOG.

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
