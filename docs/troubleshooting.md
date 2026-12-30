# Troubleshooting

Start with `vixtab doctor` inside the repository: every FAIL line comes with its fix.

On a runner without VS Code use `vixtab doctor --headless` (chosen automatically when VS Code is not installed): it skips
the extension and tab checks and checks the `claude` CLI, its login, the board and worktree folders, `git fetch` and the heavy
cap. When `VIXTAB_CLAUDE_BIN` is a wrapper that runs claude as another user (`sudo -u runner claude "$@"`), doctor runs it
and names that user; log in as that user, and point `CLAUDE_CONFIG_DIR` at its Claude config so the usage check reads it.

## `session open` exit codes

| Exit | Meaning | What to do |
|---|---|---|
| 2 | bad label, or the VS Code window's folder is not the `--cwd` folder | Claude Code only opens sessions of the window's own folder: open the repository in VS Code (`code -n <repo>`) and run the orchestrator there |
| 3 + `trust:` | the folder is not open in a VS Code window running VixTab, so VixTab cannot rely on VS Code's trust (normally there is no prompt at all) | open the folder in VS Code; or, if the user agrees, run the same command with `--trust` (VixTab then selects "Yes, I trust this folder") |
| 3 (other) | the Claude CLI did not start or did not save the session title | the message ends with the CLI screen; check that the Claude Code extension is installed and signed in |
| 4 + `reload needed` | Claude Code's own tab state is broken ("Webview is disposed") | reload the VS Code window (*Developer: Reload Window*); this restarts every Claude session of that window, so the user chooses when |
| 4 (other) | the tab did not start its Claude process, or the extension did not answer | retry once; `vixtab tab windows` lists the windows that run the extension |
| 5 | a Claude tab with this label (`<prefix>-<name>`) is already open, or another command is opening it right now | a `session=… existing=yes` line on stdout = this project's tab with that label (an earlier open was interrupted): use it; "no Claude process runs for it" = the tab came back after a restart: `vixtab session restore <name>` (below); otherwise close that tab or pick another name; "in another project" = two projects got the same prefix: give one of them its own `sessionPrefix` in `vixtab.config.json` |
| 6 | resource gate closed (RAM in use above `sessions.maxRam`, 92 % by default; swap, commit, CPU, or `sessions.max`), every window full, or the line for the `session-open` lock did not move within `--wait` | keep the ticket queued, or pass `--wait-gate` to wait for the gate; `vixtab session count` shows what is missing, `vixtab session queue` who is in line |
| 6 + `usage:` | the Claude account's 5-hour session or week is at the usage limit (`vixtab usage limit`, default 96 %) | pause: `vixtab usage wait` sleeps until it resets; or raise the limit |

## `session open` is slow or waits

`vixtab session queue` shows the opener that checks the resource gate now (and what it waits for), the openers in line, the tabs
being opened with their step, the median time of recent opens per step, and the VS Code windows that do not answer.
`--timings` prints the steps of one open:

| Step | What runs | Usually |
|---|---|---|
| check | the label is looked up in every window's tab file (no window is asked) | well under 1 s |
| queue | waiting in line for the project's `session-open` lock | 0, or a few seconds per opener ahead |
| gate | measuring RAM, swap, commit, CPU (and the usage limit) | about 2 s; longer with `--wait-gate` while the gate is closed |
| window | choosing a window from the tab files (and opening a ticket window when all are full) | under 1 s; up to a minute for a new ticket window |
| create | the Claude CLI that names the session (and answers one prompt with `--model`) | 5 to 30 s |
| open | the window opens the tab, in its queue of tab actions | seconds; longer while that window closes other tabs |
| cli | the tab starts its Claude process | seconds; up to 45 s on a busy machine |

Only `queue` and `gate` hold the lock; the other steps of several opens run side by side. Open many tickets with one command
(`vixtab session open T-001 T-002 …`) rather than several commands in parallel shell loops: the line keeps the order.

Tab counts come from `~/.cache/vixtab/window-tabs/<pid>.json`, which each window rewrites at every tab change and every
15 s; `vixtab session count` says who counted each window. "counted from its processes" = the window runs an older VixTab
extension (reload it when convenient): its Claude tab CLIs are counted, which can lag by up to a minute after a tab closes.
"not answering" = the window's file stopped beating (a hung extension host) or the last command sent to it timed out: no new
tab goes there. A registration in `~/.cache/vixtab/windows` whose pid now belongs to a younger process is ignored.

## After a restart the sessions do not answer

VS Code shows its tabs again, but starts the Claude process of a tab only when the tab is looked at. `vixtab session restore` brings the
sessions of all tickets in work back, `vixtab session restore <name>…` those you name. Then start `vixtab wait` again with the new pids.

| Exit | Meaning | What to do |
|---|---|---|
| 1 | no conversation has this label on this machine, or Claude Code would not resume it (no message in it), or the last session ran headless | what the message says: `session open` and a claim with `--takeover`, or `session resume` |
| 5 | VixTab is not sure which conversation or tab is meant; nothing was opened | two conversations used side by side: `--session <uuid>` with the one the ticket went on in; several tabs with the label: close those you do not need; a session on an older conversation: close it, then run the command again |
| 2, 3, 4, 6, 7 | as for `session open` | when the tab was closed and did not open again, run the command once more: the conversation is still there |

## A tab shows an empty conversation ("Claude Code") instead of its label

Claude Code resumes a session only when its transcript holds a message line; otherwise it opens an empty conversation in the tab (its
log, the output channel *Claude VSCode*, says `Resume precheck for session …: unresumable`). VixTab opens a tab only on a session that has
one: it makes the session a 2nd time when the 1st has none, then ends with exit 3. When Claude Code opens an empty conversation all the
same, `session open` closes that tab and ends with exit 4; a tab that may be yours is not closed, the message names it. Try again when the
machine is less busy; if it happens every time, update VixTab.

## "this board is on origin/main, published with your code"

The board was made by VixTab 0.7.0 or older: a `tickets/` folder and a `vixtab.config.json` on your main branch, so every claim,
question and answer is a commit pushed with your code. It keeps working. To move it into the private board (`<home>/board`,
never pushed), wait until no ticket is ⏳ DOING or ❓ ASK, then:

```bash
vixtab board migrate --dry-run   # what would move, and where
vixtab board migrate
```

One commit on `main` ("Move the VixTab board out of the repository") removes the folder and the config; pull `main` in your
checkout afterwards. The files stay in the remote's git history: VixTab never rewrites it, that is your decision. The private
board is on this machine only: another machine that used the same board on `main` finds no board afterwards and starts its own
with `vixtab init`.

- **Refused, exit 5: a ticket is in flight.** Its session reads and writes the board on `main`. Let it finish (`vixtab ticket
  done`) or give it back (`vixtab ticket release <id>`), then migrate. `--force` migrates anyway: tell that session its ticket
  file is now on the private board and that it must not commit `tickets/`.
- **Refused, exit 2: the config sets `home`.** Once `vixtab.config.json` is off `main`, the config is read from the default
  home, where it cannot move the home. Set `VIXTAB_HOME` to that folder for every shell that runs `vixtab`, or keep the files
  on `main` with `--keep-on-main`.
- **Exit 4: the board on `main` changed during the migration** (a push that did not take VixTab's lock, for example from
  another machine). The private board holds the import; nothing was removed from `main`. Compare the two, then remove
  `tickets/` by hand.

## Tabs close slowly

Closing a Claude tab makes Claude Code shut its CLI down, MCP servers included; that took up to a minute in tests on Linux.
VixTab waits (up to two minutes) and runs tab actions one at a time: with Claude Code 2.1.280, two Claude tabs disposed at the
same moment could leave a disposed panel in Claude Code's session map, after which opening any tab failed until the window was
reloaded.

## "No agent named 'T-001' is reachable"

Claude Code versions differ in how cross-session messages address a session: 2.1.308 uses the tab label (the `/rename` title),
2.1.280 the auto-generated name (`project-47`). `session open` prints `name=` (the one expected to work), `label=` and
`auto_name=`; the orchestrator skill tries them in that order. `ListAgents` shows the right one.

## A tab opened as an empty "Claude Code" conversation

Claude Code could not load the session yet (busy window). The extension detects the unlabeled tab, closes it, and retries up to
three times. If it still fails, `session open` exits with code 4.

## All tabs lag although the machine is idle

All Claude tabs of one VS Code window run in that window's renderer thread. `vixtab session count` prints the busiest renderer
thread of each local VS Code window; around 90 % or more means that window is saturated. Use ticket windows (`"tabs": {"mode":
"windows"}`) or fewer tabs per window (*Settings ▸ VixTab: Max Tabs Per Window*, or `perWindowMax` in `"tabs"` for one
project), and *View: Join All Editor Groups* (`vixtab tab join`) to stack the columns of an
overloaded window. Do not reload a window that runs sessions: reloading restarts every Claude session in it.

## A ticket window does not open

`vixtab tab new-window` runs `code -n <repo>/.vixtab/windows/<project>-tickets-N.code-workspace` and waits 60 s for the new window to
register. Check that the `code` command works, that VS Code is not waiting on a dialog (or a locked screen), and that the
repository folder is trusted in VS Code (a workspace in an untrusted folder opens in Restricted Mode, without extensions).

## Tests run in the wrong shell on Windows

Test commands from `vixtab.config.json` (`"test"`) run in Git Bash. `C:\Windows\System32\bash.exe` is the WSL launcher and would
run them inside Linux, so VixTab looks for `bash.exe` next to `git.exe` instead. Without Git Bash it falls back to `cmd.exe`.

bash gets the command as it stands in the config, on Windows as on Linux. In the JSON file itself a backslash is written `\\`, so
`"grep 'a\\.b' x"` is the command `grep 'a\.b' x`. Before 1.1.0, 2 backslashes in a row in the command arrived as 1 on Windows.

## Heavy runs are not memory-capped on Linux

The cap uses `systemd-run --user --scope`. WSL and containers often have no systemd user session; `vixtab doctor` then reports
`heavy cap: none` and runs only get a lower CPU priority.

## Logs

- Extension: *Output ▸ VixTab*, and `~/.cache/vixtab/logs/ext-<pid>.log` (every tab action with its duration).
- RAM watch: `<repo>.vixtab/logs/ram.log` (free RAM, swap and, on Windows, commit).
- Memory of the heavy runs: `~/.vixtab/locks/heavy.timeline.jsonl` has a line per run with what was expected (`needMB`) and what it
  took (`peakMB`), how many of its test files ran (`files`, `of`), and whether it was green (`ok`); `memory.jsonl` next to it is
  what all other programs held, from which the reserve is read.
