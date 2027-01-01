# Changelog

## 1.1.1 — 2026-12-31

- **A full drive is no red test.** A run that ends red and met one is `Tests did not finish: no room on D: (312M free)`: nothing of it is
  recorded, green or red, no test is called flaky, no ticket is looked for, and `main` is not listed as red. The tickets of the batch keep
  their places, and the merge worker goes on by itself once there is room. A ticket that fills the drive alone, though there was room enough,
  comes back with the reason `no-room` and holds nobody up. Before, such a run sent tickets back that had done nothing, and
  could let a ticket in untested when the drive was full for `main`'s run too. It is told by the system's own error together with what
  was measured on the drives while the run went on, so a test that only prints those words stays red. Where only 1 of the 2 is there, a run on
  `main` says nothing: it excuses no ticket, and nothing of it is listed. The verification of `main` waits for room too, and is made again
  then ([room on the drives](README.md#room-on-the-drives)).
- **The merge worker lives through a full drive.** When a file or a lock of its own cannot be written, it tries again by itself until there is room, where it ended before
  and left what was handed over to nobody. A ticket's worktree in which git had to stop half way is put back as it was, where the ticket came back
  before with "uncommitted changes" that nobody had made; what its session has changed there is kept, and named. What follows a push (the ticket's worktree, the board, `ticket done`) is done once
  there is room, where the ticket came back though it was on `main`, and the board says then of a ticket that came back that it did.
- **It is said where you look:** `status`, `gate status`, `ticket merge`, a new event `no-room` (`vixtab events`, `vixtab wait`,
  `orchestrator run --events`) and a notification in VS Code. `ticket finish --push-branch` has `"no_room": true` and that reason too.
- **The room left, before it comes to that.** `vixtab status` and `vixtab doctor` have a `room` line: what is free on the drives that the
  project writes to, how much went during the last batch, and the largest build folders. It is a warning when less is free than that.
- **`vixtab worktree prune --build` makes room on a full drive, too.** It kept every worktree there, as git could not say whether anything had changed.
- **A full drive, a crash or a kill no longer cuts short what you wrote.** A ticket file with its Answer, the board's table, your settings
  (`~/.vixtab/config.json`), the config that `board migrate` copies, a skill and git's own exclude file were emptied and then filled again: where that
  stopped half way, the rest was gone, also an Answer that was not committed yet. Now the new text is complete on the drive before it takes the
  place of the old one, and the command says which file could not be written and why. A command that changes a ticket and the table changes both and
  commits them, or neither: before, a `ticket claim` whose commit failed gave the claim back and left "DOING" on the board. What a session has
  written into its ticket before the new text takes its place is kept too, also when it did so while the command was running. A file that another
  program keeps open on Windows is written in place, as before, with the whole new text beside it until that is done (`<file>.<pid>.new`): when a
  command is killed in that moment, the board's commands say where it is. A settings file that is a symbolic link stays one, and its mode stays. A
  `board migrate` or `init` that fails half way leaves no half board and no half config behind, and `init` in a board folder that lost its
  `.git` keeps the table that is there.
- **A lock taken on a full drive is not held for good.** Up to 1.1.0 it stayed behind without the name of its owner, and everybody
  waited for it until the machine was restarted: the merge worker (`waiting for lock … (owner: pid ?)`), and each event for 30 s
  before it was lost. Now such a lock is not taken, nothing of it stays, and the command ends with the system's reason. One that
  an older version left is taken over by the next caller, 10 s after it was made and once no process has its file open for writing:
  the operating system is asked (where it cannot say, on some network drives, the lock ends with a restart as before). A ticket
  claim that cannot be written is given back too, and a takeover that fails leaves the claim with whoever had it.
- **`vixtab setup` on a full drive leaves the program that is installed.** It moved it away first and then copied the new one: a part of a program was left.
  The older ones (`vixtab.old-…`) go only once the new one is in its place, and when there is none any more, the error says where the last one is.
- **Settings with a typing error in them are kept.** VixTab reads a `~/.vixtab/config.json` that is no JSON as if there were none, and the next setting that was
  saved replaced the whole file. Now nothing is saved: the command names the file and what is wrong with it, and `vixtab doctor` has a warning.
  One that another program has open for a moment is waited for. A byte order mark at the start, as editors and PowerShell on Windows write one, is
  no error any more, here and in `vixtab.config.json`.
- **A Claude CLI that ends early no longer ends VixTab's command on Windows.** VixTab types into the CLI when it makes a tab's session, and in one check of
  `doctor`. When the CLI ended between 2 keys, which happens more on a busy machine, the command stopped with `Error: EPIPE: broken pipe, write`:
  `doctor --json` printed no JSON, and `session open` and `remote open` opened no tab, even when the session was good. Now a good session is used, and
  otherwise the error says that the CLI exited early, with its exit code and its screen, without waiting for it any longer.
- **`vixtab doctor` always gets to its end.** A check that cannot be made is a line of its own (`WARN <name> check failed: <why>`), and the others follow.
  With `--headless` it is a `FAIL`, as a runner goes by the exit code.
- **Quick tests: a step that is short only where everything is built already stays out of a new worktree.** A step without
  `files` joined the quick tests of `ticket hand-over` when its last run took no longer than the test files, also when that run
  was in another worktree with a warm build folder; in the ticket's own one it then built from nothing. Now its time in this
  worktree counts, and before it was green here the longest of its recent times and of its last run in a new worktree. A
  step that the test files build on joins as before. The output says how many steps were left to the merge worker for their time.

## 1.1.0 — 2026-12-30

The first published 1.x release: it includes everything of 1.0.0 to 1.0.3 below, which were never released on their own.

**When you update:** run `vixtab setup`. The first batch of a project is a cold build and a setup, once. Let `setup` be a
command that can run again in the same folder (install commands are), and write `"after": []` on a test step below a type check
or a linter, which otherwise run again in each batch. Look at `maxCommit`
and `maxCpu` in your config: numbers above 1 are percentages now. On Windows look at commands with 2 backslashes in a row. A script that asks
`ticket merge` for exit 9 has to ask for 75.

- **A session hands its merge over and ends.** `vixtab ticket hand-over <id>` gives a finished ticket (Answer written, worktree
  clean) to the project's new **merge worker**, one background process, and returns. The worker puts everything that was handed
  over on the newest `main`, tests it **once**, pushes it together, marks the tickets ✅ DONE and removes their worktrees.
  What is handed over during a run is the next batch: 5 tickets that finish during a run need that run and one more, where each
  of them tested alone before, and again after every push of another. `vixtab ticket merge` does the same and waits; exit 0
  still means that the ticket is on `main`, and its other exit codes are unchanged but for 1 (75, below). The ticket skill uses `hand-over`.
- **Batches in every project, without a setting.** 2 tickets that wait with the same tests are enough: they run in
  `<home>/wt-merge`, a clean checkout of its own whose build folders stay warm. This holds for `tests`, for a plain `test`
  command, `merge.final`, a command after `--` (tickets with the same one share a run) and the docs check.
  `merge.gateWorktree: true` says that the tests pass there and uses it from the first ticket on, `false` never does; the
  `wt-gate` of older versions goes with `vixtab worktree prune`. Tests that name no files and are never verified use it only when it is the faster way: runs there
  and in a ticket's own worktree are timed, and `status` and `doctor` say when it does not pay.
- **Quick tests before the hand-over.** Only the test files that the ticket's own changes reach by imports or learned
  dependencies run in the session; a step without `files` joins when it takes no longer than they do. A session need not run the
  whole suite any more: everything else that is due runs once, for the batch.
- **A red test sends back the ticket that caused it; the others go on.** The red files run again alone with the whole batch, then
  with half of it, and so on. A flaky test is told apart, and a ticket is not stopped by a test that is red on `main` in the same
  way. The ticket is `⏳ RETURNED` on the board with the reason, the red tests and the log: `vixtab wait` prints `returned <id>
  <reason> <log>`, the `failed` event has `returned: true`, VS Code shows a notification, `status`, `ticket list` and `doctor`
  name it. A headless session is resumed with the reason, once for the same red tests.
- **A red run in the clean checkout returns no ticket by itself,** as the checkout lacks what git ignores. A red command that
  names no test files, or a timeout, sends each ticket of the batch to its own worktree, and that run decides. A red test file
  is first run on `main` in a ticket's own worktree. A ticket whose test needs a file that git ignores comes back with that
  sentence and the files that are missing: commit them, or let `setup` create them. When no ticket explains the red, the
  checkout pauses: tickets are tested one at a time in their own worktrees, and `status` and `doctor` say what was red and when
  it is tried again.
- **A red on `main` hides nobody's mistake.** Only the same red with a name excuses a ticket: the same test, or the same test
  file that ran alone when its report names no test. A red step without `files`, a test after a red build, a test file that did
  not end or that shared a red run without a name excuse nobody. The ticket whose own run is green gets to `main`, so it mends
  the build and what the build had hidden; the others come back with `main was red in step build at <commit>, which hid
  test/app.test.ts: hand over again when main is green, or mend it in this ticket`. In a project without `{report}` a ticket
  may therefore come back until the verification has listed the red file of `main`; with a `{report}` VixTab knows at once which
  test it was. The verification passes over commits where the build is red when it looks for the one that broke a test.
- **What `setup` creates is that of the commit under test.** In a clean checkout `setup` ran again only when a lockfile had
  changed, so tests could be green on code generated from an older schema. Now it runs whenever the files differ from those that
  its last green run saw, also in the verification of `main`. It starts from what a green one left, or from nothing: after one
  that failed or was killed, what `merge.gateKeep` names is cleaned too. Files that git holds and that it changes are put back,
  and the output names them. A ticket that breaks `setup` comes back; one that fails on `main` too returns nobody.
- **No test runs before the build it needs, or without it.** A build without `files` that was green in another worktree, or
  before the checkout was cleaned, was skipped, and the tests after it found no build or an old one; with `"order":
  "fail-fast"` a test step could run before a build that was due. Now the build runs first in the worktree where the tests run,
  also in `vixtab test --step <name>`, in the quick tests and before `merge.final`. **`after` says which steps those are**: names:
  these; `"after": []`: none; nothing said: every step without `files` above it. `merge.final` takes the same: `{ "run":
  "<command>", "after": ["build"] }`; the plain string stays and says nothing.
- **Tests run without the merge lock.** `merge-main` is held for the push only. When `main` moved during the tests, the batch is
  built again and only what this makes due runs under the lock.
- **You see where a ticket's merge is.** `ticket merge`, `vixtab progress`, `ticket show`, `gate status`, the status bar and the
  Timeline show the phase of the batch, or the place in line and the time left (`wait-batch 40s of ~10m (7%), eta 9m20s · 1st of
  1 in line (with T-038)`). The timings line has `wait-batch` and `tests-find`, a new event `handed-over` has the commit, and
  `merged` names the `batch`.
- **A run is green only when every test it had to run has a green result.** A test command that exits 0 before it ran everything no
  longer lets the rest through, in `vixtab test`, merges and the verification alike.
- **Nothing is lost when something is killed or left behind.** Hand-overs are files, their commits are pinned in git, and the
  next `vixtab` command starts a missing worker, which first finds out whether the last push arrived. Changes made in a worktree
  after its hand-over are kept: the ticket is merged as it was handed over, then comes back and says what is left. A ticket can
  be merged or handed over again at once while the worker tests in its worktree, or after that worker was killed. A run that the
  time limit stopped goes on from where it was, and tickets that wait for a slot of the machine keep their place when another
  one joins their batch.
- **On Windows, VixTab's own git calls start about 4 times faster.** Without a locale in the environment, git searches for the
  system's one at every start. VixTab now gives its git calls `LC_CTYPE=C.UTF-8` when none of `LC_ALL`, `LC_CTYPE` and `LANG` is
  set, the value that Git for Windows gives hooks in that case, so hooks see no difference. The environment of tests, heavy runs
  and sessions is unchanged.
- The verification of `main` does not run test files again that the merge worker has just run on the same commit in `wt-merge`.
  `vixtab gate --full` fails on a red test also when it is known to be red on `main`.
- **The skills on a machine are those of the installed CLI.** `vixtab init`, `skills install` and the extension's button, run
  by another build than `~/.vixtab/bin/vixtab` (a build under test, an extension newer or older than the CLI), no longer write
  that build's skills: the installed CLI installs its own when they are missing or of another version, and one line says so.
  `vixtab setup` changes both. `vixtab doctor` warns when the skills' version differs from the installed CLI's, and
  `vixtab skills install` without `--global` says that project copies override the global ones.
- A `<project>.vixtab` folder that is a link or junction to another place: its worktrees are recognised. `worktree prune` listed
  those that nobody had claimed as leftovers, whatever work was in them, and the gate worktree was made anew at each use.
- **A second start of the merge worker leaves the living worker's log alone.** It renamed `logs/merge.log` to `merge.1.log`
  before it found the lock taken, so messages that name the log could point to an empty file. Only the process that holds the
  lock renames now; the same for `logs/verify.log`. A start that dies before it has the lock leaves its output in
  `logs/merge.start-*.log` (`verify.start-*.log`).
- **Removed:** the merge line and the merge train of 1.0. The settings `merge.pre`, `shortFirst`, `aging`, `watchConflicts`,
  `preJustInTime`, `lockedSlot`, `lockedPriority` and `train` have no effect any more (a config that has them still works,
  `vixtab doctor` names them), `ticket merge --no-pre` is accepted and changes nothing, and the event `conflict-ahead` is gone.
  A merge that an older VixTab started finishes as before; both versions share the merge lock.
- **A heavy run is also let in by what it takes, not only by a fixed share of the machine.** VixTab measures the memory of each
  run, all its commands together, and what all other programs take more over time. A run now also starts when these fit
  together: the most that 19 earlier green runs of the same steps, merge or command took, with at least the same share of the
  test files; what the runs that go on may still take; and a reserve as large as the other programs' greatest rise within such
  a time. Before, commit had to stay within 85 % with the run's whole cap, so on a large machine runs waited beside tens of free
  GB. On Windows the page files count with the size they may grow to while their disks have room. No setting is needed. Where the
  old limits let a run in, it starts as before, and they decide alone while something is not known. `heavy.maxCommit` and
  `heavy.headroomMB` hold for both when you set them.
- **A closed gate says what is missing in GB and who holds most of it,** and tells commit (promised to programs) from RAM (in
  use). Only the first run in line says so; the others name it. `vixtab heavy --show` shows what each run holds and is expected to
  take, the machine's memory and what the first in line lacks.
- **Runs that fit start while other programs hold the memory that the first in line lacks.** Before, the whole line waited behind
  it. As soon as it would fit without them, they no longer pass it.
- **`maxCommit` and `maxCpu` are read like `maxRam`:** `0.85` or `85`, in `sessions` and `heavy`. Before, `92` meant 92 times the machine
  and turned the check off. Whoever turned a check off with a small number such as `2` now writes `1000`: `2` means 2 %. The reason
  of a closed gate names the share as it was read (`at most maxCommit 2%`).
- `vixtab watch ram` also logs commit on Windows.
- **A file that throws after its tests is not recorded green.** bun counts such an error (a timer left behind) only as `1 error`,
  not as a failure, and its JUnit report holds the file as passed. Beside another red test VixTab took the file for green, and
  after a retry of timeouts the whole step. Now a red run with such an error records nothing green, and the retry repeats all
  files of the run. A `describe` body that throws is such an error too, so the other green files of that run are not kept.
- **A retry of timeouts repeats all files of the run when the output has no failure count that VixTab can read.** Before, only
  the files that timed out ran again, and another red file that the report did not show was lost.
- **When a red run records nothing green because several test summaries in its output were added up, the line says so:** a test
  that prints a test runner's output can be the cause.
- **What VixTab remembers saves a run, or says what to ask; it no longer decides about a red test.**
  - A test that is red as it is on `main` excuses a ticket only when a run in a clean checkout has shown that on the very commit
    of `main` that the ticket is on. Before, the list of the last verification was enough: when `main` had been mended meanwhile
    by a push past VixTab, a ticket that broke the same test again was merged. When only an earlier commit is known to be red,
    the merge worker runs those test files on `main` in `wt-merge` first, once per commit. A batch that was tested in `wt-merge`
    says what `main` is once it is pushed, so nothing is asked after it. Where the worker cannot ask (`"gateWorktree": false`, or
    while that worktree is not used), the ticket comes back, the verification starts, and the message says to hand over again
    once it has ended.
  - A build folder that was deleted is built again. The record that the build had run in that worktree stayed, so every test that
    needs it was red until its inputs changed. Now a red test makes the steps that it builds on, and that did not run for it,
    run again the next time, in `vixtab test`, at the hand-over and in the merge worker. While the test stays red, that is every
    2nd run: `after` on the test step (`[]`: none) says which steps it needs, and the others are not repeated.
  - The verification passes over a commit only when its build, or `setup`, is red there twice. Red once by chance, it had the
    commit after it named.
  - A test that is red in the verification's worktree only is told once. Each merge had taken it off the list and each
    verification had put it on again, with a `main-red` and a `main-green` event every time. Now the verification
    runs it on the commit that the merge passed it on. Red there too, the entry says `passes` and what that worktree lacks, and
    stays until the verification is green; green there, the commit that broke it since is looked for. With `"gateWorktree": true`
    that was forgotten once a merge had passed the test in `wt-merge`, and a ticket that really broke it could be merged.
- **`vixtab test` says when it waits for a heavy slot.** `vixtab progress`, the status bar and the timeline show
  `wait-slot` with the reason and the place in the line, instead of a step that runs longer than usual. The time of a step
  starts once it has its slot.
- **Windows: bash gets every configured command as it stands, as on Linux.** Git Bash changed short commands on the way, and 2 of
  the 3 changes could pass a red run as green:
  - A command without a space, a tab or a `"` ended at its first line end with exit 0, lost its `'`, and had its `{a,b}`, `*` and
    `~` expanded before bash saw it.
  - **A test command that crashed was green, and its ticket was pushed.** A program that ended with an access violation
    (0xC0000005), without memory (0xC0000017) or by Ctrl+C (0xC000013A), or one of Git Bash that a signal ended, gave exit 0 when it
    was the last or only one of its command. It is red now: 139, 138 and 130, and 128 + the signal, as on Linux. bash stays its
    parent for that, which adds one process start to a command that ends with a program.
  - `\\` arrived as `\`. **Look at your config** when a command has 2 backslashes in a row (4 in the JSON file): bash now gets
    both and reads them by its own rules, so `'a\\b'` is `a\\b`, and `a\\b` without quotes is `a\b`.

  This holds for `test`, `tests`, `setup`, `merge.final`, `merge.select` and a quoted line after `--`. Green records of commands
  that the first or the third point changes no longer count, so these run once in full, the setup of the merge checkout too; all
  others keep theirs.
- **Windows: only an exit code that is 0 in full is green.** An exit code has 32 bits there, and VixTab saw the lowest 8:
  - A command whose shell a signal ended, or an access violation after `exec`, was exit 0: `test`, a test step, `merge.final` and `setup`
    were green, and the ticket was pushed. It is 128 + the signal now, as on Linux.
  - A program that VixTab starts without bash (`vixtab heavy -- program args`, `cache run`, `lock`, a test command given as words
    after `--`, headless runs) and that ended with 0x100 was exit 0. It is 1 now. A crash was a small number (5, 9): it is 139, or 130 after
    Ctrl+C, and a line names it: `vixtab: tool.exe ended with 0xC0000005 (Invalid access to memory location): exit 139`. Such a run
    counts as one that gave no result of its own. A script that asks for the old number has to be changed.
  - Inside a command line Git Bash chooses the number, as before, and no line names the crash: 139 after an access violation, 138 without
    memory, 132 after an illegal instruction, 130 after Ctrl+C, and **127 after most others** (a stack overflow, a damaged heap, a division by
    zero, a missing DLL), which reads like "command not found".
  - Not seen, as on Linux: a program inside a command line that ends with a multiple of 256. bash itself takes that for 0.

  Green records from before stay; after `vixtab cache clear --all` everything runs once, for who wants to be sure.
- **Windows: a test run or a setup that is stopped (a time limit, another part that went red) takes the programs of Git Bash with
  it.** One that a shell in the run had started, in a pipe or before another command, went on in the background. A stop is also
  faster (about 0.5 s, it was 2 s on a busy machine). When vixtab runs on a terminal, a program whose shell has already ended is not
  found, as before. What a run that ends by itself leaves behind (a server) goes on as before.
- What VixTab prints about a test command is the command itself, without the `bash -o pipefail -c` in front.
- **Changed exit code: 75 when the remote cannot be reached** (it was 9), for `ticket merge`, `hand-over`, `done` and `finish`.
  A test runner that gets no more memory may end with 9 by itself (Bun does), and that read as "not reached, merge again". 75 is
  "try again later" (`EX_TEMPFAIL`). A script that asks for 9 has to ask for 75; the message stays the same.
- **A command that runs out of memory says so.** A run that comes up against its memory cap and ends red is reported as `did not
  finish: out of memory`, with what ran, the cap, its peak (on Windows with the allocation that was refused) and
  the setting that raises it: `vixtab heavy`, `vixtab test`, the tests of a merge, the verification of `main`, headless runs and the orchestrator's turns. The cap itself is asked (the job
  object on Windows, the scope or cgroup on Linux); where it cannot say, nothing is said.
- **Out of memory is no red test.** As after a time-out nothing is recorded, green or red, and no test is called flaky for
  it; the other parts of a split step go on. A run that was refused memory, went on and wrote its report did finish: its red tests are named as
  before, with the cap beside them. The ticket comes back with the reason
  `out-of-memory` (`failed` event, `vixtab wait`; `ticket finish --json`: `out_of_memory`), and the build that `merge.final`
  rests on is not made again for it. A headless run without a result ends as `out-of-memory` too (`exit` event).
- **`vixtab heavy` on Windows outlives its command.** It shared the command's memory cap, and could end with it before it said
  anything. The cap is the command's alone now, as on Linux.
- **A test file whose runner was killed on `main` excuses nobody.** Its only run there counted as "red without a name", so a
  ticket that broke the file was let in as red in the same way. It gave no result of its own, and is said to have given none.
  Killed is what the system says: exit 126, 127 and 128 + a signal's number, not a runner's own 255.
- **A changed config or a new version of VixTab counts from the next batch on.** The merge worker read `vixtab.config.json` once,
  when it started: while tickets kept coming, a corrected test step or another `merge.mem` had no effect, and after an upgrade
  the old version went on merging. Now a new worker takes over before the next batch, also while that waits for its heavy
  slot, and `logs/merge.log` says why. A batch whose tests have started ends with what it began with. While the config is not
  valid or away, or when the new version does not start, the worker goes on with what it has. The verification of `main` in the
  background does the same.
- **Nothing is merged untested while `vixtab.config.json` is away.** `ticket merge`, `hand-over`, `finish` and a merge worker that
  started at such a moment (somebody is writing the file, or the main checkout is on a branch without it) took the defaults,
  which have no tests, and pushed. In a project that has a board they end with exit 2 now and name the missing file; what was
  handed over before waits for the config. A project that deleted the file to use the defaults needs one with `{}`.
- **A config that is missing or not valid is said where you look.** `vixtab wait`, a waiting `ticket merge`, `status`, `gate status`
  and `doctor` say that nothing is merged until it can be used again, and why. `vixtab status` ended with an error of its own
  when the config was not valid.
- **Linux: after an upgrade a process that was already running starts the new version.** It could start the renamed file of the old one.
- **A merge no longer overwrites a file that git ignores in the ticket's worktree.** A ticket took `local.cfg` out of git and kept its own on
  disk: with `main` moved since, the rebase of `ticket merge` deleted it without a word, as git does with ignored files. The same
  happened to a file that `main` had added since and the ticket ignores. The merge now stops before it touches the worktree
  and names the files. A file that the ticket's own tests have made may still be replaced.
- **Windows: a source file held open by another program no longer mixes 2 commits in 1 test run.** When `main` was asked in a ticket's own
  worktree, git left such a file as it was and reported success. That worktree is not asked then.
- **2 test runs in 1 worktree no longer make a half-made build look finished.** A run of another step could put back the note that the
  build is there, while a second run was just making it and ended red. After the change was taken back, tests ran on what that build had left. Each run
  of a step has a note of its own now. After the update each step without `files` runs once more in each worktree where something needs it.
- **A run in the heavy line starts in bounded time, whatever comes after it.** A run that needed much room (37 of 88 CPUs) could wait for hours
  while small runs went past it: each was let through because the forecast said that the ones before it were about to end, and that
  was wrong for all that lasted longer than usual. Now a run passes one that waits longer only when that one would still fit
  beside it and all others that came later, so a waiting run starts at the latest when those have ended that held a slot or stood
  before it when it came. The price: while a run waits for (nearly) the whole machine, or for a slot of a project with few
  `heavy.slots`, short ones no longer slip in before it. While other programs hold the memory that it lacks, runs still pass it, except
  those that are expected to take longer than the time since it would last have fitted.
  A run that is past its expected time counts as lasting as long as the earlier ones that lasted that long, no longer as ending
  now. In a replay of 6 days of real runs with one of 37 CPUs added every hour, its longest wait falls from 112 to 54 minutes, that
  of the others from 57 to 42, and slightly more of the machine is used. A run that waits, and `vixtab heavy --show`, say who
  goes first, since when it waits and what it lacks.
- **A tab no longer comes up as an empty conversation because the machine is busy.** VixTab told the CLI that makes a tab's session to exit
  as soon as the title was written. On a busy machine it could end before the rest was, and Claude Code resumes no session that has only a
  title: the tab showed an empty conversation without the label, and `session open` gave up after 45 s. VixTab now waits for what Claude
  Code asks for, a message line in the transcript, and looks again once the CLI has ended. A session without one gets no tab: it is made
  once more, then `session open` ends with exit 3 and says what is missing.
- **A tab that Claude Code opens on an empty conversation all the same is closed**, and `session open` says so at once (exit 4). When VixTab
  cannot be sure that the tab is the one it opened, it closes nothing and names the tab.
- **Windows: git and Git Bash start in about half the time.** The `git.exe` that the `PATH` names after an install of Git for Windows, and
  its `bin\bash.exe`, are small launchers that set a few variables, start the real program and wait for it. VixTab now starts that
  program itself, with the same environment: hooks, credential helpers, aliases, ssh, LFS and your own commands see the same
  `PATH`, `HOME` and `MSYSTEM` as before, and no test runs again because of it. Measured: git 87 → 51 ms, Git Bash 127 → 81 ms;
  `ticket claim` 14 → 10 processes, `ticket merge` 55 → 38, a hand-over 96 → 64, each about 1/6 to 1/5 shorter.
  After each update of git, the first command asks both once (1 to 2 s) whether they give the same environment, and
  otherwise goes on with the launcher; so does any other git: scoop's shim, MSYS2, a script. `vixtab doctor` names the git that is
  started, and asks again when one was refused. When VixTab alone is killed, the git command or the shell line it was running now ends with it.
- **A git command that ended in the middle no longer blocks the ones after it.** After a power cut, a killed VixTab or a killed git, its lock stayed:
  every write to the board failed with `index.lock: File exists`, and a ticket whose claim was cut could neither be released nor claimed
  again (`missing but locked worktree`). The next command now removes such a lock, that of an index only once no git works in that folder any more. A
  worktree that was half brought to `main` is brought there whole, unless it holds somebody's changes.
- **A step that is red on `main` stops no ticket that changes none of its inputs.** A red build or type check names no test, so
  VixTab could not tell whether it was `main`'s: while `main` did not build, every ticket came back until it did. Such a red is
  now compared by what it was red on: the step's `inputs`, those of the steps it builds on, and the lockfiles. When `main` was red
  on the same, the merge goes on and says `step build is red on main at <commit> on the same inputs — not by this ticket`. What
  builds on that step still runs: green counts, and red stops only a ticket that changes something it depends on. A step
  without `inputs`, a run that was cut off, and a step that was green on these inputs before excuse nobody, as before.
- **A red of an earlier commit of `main` still counts while nothing it was red on has changed since**, for test files too: `main` is
  not asked again after a push that has nothing to do with it, and with `"gateWorktree": false` 1 verification of `main` is enough
  for all tickets after it.
- **`merge.final` that is red after a step which is red on `main`** says so in the message of the ticket that comes back.
- **Commands start about half as many git and bash processes.** On Windows starting one often costs more than what it does. What git
  keeps in files (where a checkout is, the commit of a branch, the refs) is now read from those files each time it is needed; git
  is asked when they are not laid out as expected. No answer is kept from one command to the next. For a project of 2 test files:
  `ticket claim` 11 → 4, `vixtab test` 11 → 5, `ticket merge` 30 → 18, `ticket done` 14 → 6, `status --offline` 6 → 1, a hand-over
  up to the removed worktree 64 → 34, the verification of `main` 31 → 16.
- **A git hook that changes files does not change what a batch is tested on.** A `post-checkout` hook that rewrote a file git holds in the
  merge checkout (an install that touches the lockfile) had the tests see its version, while `main` got the committed one. The file
  is put back before the tests, and the output names it, as for `setup`.
- **A rebase that breaks off half way costs only its own ticket.** The next ticket of the batch came back too, with
  `already a rebase-merge directory`.
- **`vixtab doctor` says when git refuses the repository** because another user owns it, with the command that allows it.
- **A test that is red beside others and green alone is flaky only when the same run is green once more.** The merge worker makes
  the red run again: the same files, parts and order. Red again, it looks for the ticket with that run and sends it back with
  `red only together with other files of its run: <files>, green alone`. Before, such a ticket got to `main` as "flaky", and
  broke the neighbour there. A run that did not finish (the time limit, no memory, a killed runner) says nothing of a ticket or a
  test; nor does it clear a ticket that came back because of that run before.
  The cost: 1 run more for a file that is red beside others and green alone, and that run first at each later hand-over of a
  ticket that was in it, until that ticket is on `main`.
- **The verification of `main` lists what is red only together with other files**, with that run, and looks for its commit. Such a
  red stops no ticket. A ticket that comes back because `main` may have it asks for that verification by itself.
- **What a plain red hid is found on `main`.** While a file was red by itself, nobody saw that another ticket, or the same one, left
  something behind for it too; that ticket got in, and nothing asked again. Now the verification makes the run of that red once,
  in the background, when a ticket of it is on `main`, and names the ticket. It is skipped when the verification has just run the
  file in 1 command behind the same files. No merge makes a run more. With `"verify": false` nothing asks.
- **A run that does not finish on `main` is listed** by `vixtab verify status`, `status` and `gate status`: `not finished on
  <commit>: the run of 5 files in which test/b.test.ts was red in a merge`, also with a gate worktree, where only the worker's log had
  it. It no longer keeps every later commit from being verified once its ticket is merged or released.
- A run that is made first because a ticket was red in it counts as the run of what is due when it has all of that: the tests do not run twice.
- A run that is asked of `main` alone is made once for each commit of `main`, also when the batch is split meanwhile.
- A ticket that comes back says when the green without it was an earlier run on the same inputs, and asks to hand over again once
  `main` is verified, not once it is green, where that is enough.
- **A red test no longer builds everything again in every 2nd run.** It has the steps without `files` that it builds on run again
  once. When the same test is red after that too, it runs alone from then on: 6 runs with only the test edited take 2 builds
  instead of 3, and no more after that. For this VixTab sees what a build (with `inputs`) made, in the folders that git ignores,
  without a setting. A build folder that somebody deleted or changed is built again at once, before a test is red for it;
  `--explain` says `green already, but dist/ is gone`. A look at 50,000 files takes about 0.5 s and never more than a tenth of the
  step's own time. Where VixTab cannot tell what a step made, or a test writes there too, every 2nd run builds as before: see
  [What a step made](README.md#what-a-step-made). The output of a red run names the builds that were left out, and the
  command that runs them all the same.
- **The variables of `.env` go to your project's commands, no longer to VixTab.** Test steps, `setup` and what stands after `--` get them as before,
  now also those of the folder that the command runs in (a worktree's own `.env`). VixTab's git and the Claude sessions it starts do not get them any more, and
  `VIXTAB_*` in a `.env` counts nowhere: set those in your environment.
- **Windows: a ticket window opens when both VS Code and your project lie in a folder with a space in its name**, as under
  `C:\Users\First Last`. `session open` in a new window and `vixtab playground` failed there with `'C:\Users\First' is not recognized as an internal or
  external command`. Every batch file that VixTab starts (`code`, `claude`, `npm`, your own after `--`) now gets its arguments as they were given, with
  spaces, `&`, `^`, `%`, `!` and brackets in them, and none of them is a command. A double quote or a line end cannot be given to a batch file safely:
  the start is refused, with 1 line that says which argument has it.
- **Windows: `vixtab heavy -- build` no longer finds a `build.cmd` of the current folder**, as on Linux: write `.\build`. The error says so.

### Security

- Opening a repository, or asking `vixtab status` or `doctor` in it, could start programs and apply settings that only the repository's content brought in. VixTab now
  starts only what your `PATH` names, reads neither `.env` nor `bunfig.toml` for itself, and stops with exit 2 when a project's config has a `home` in which git has files,
  a `board` outside the repository, or a `remote`, `branch` or `ticketPrefix` that is not a plain name.
- **A test or step that is red on inputs where it was green before is no longer skipped as green.** Its old green record stayed when
  `vixtab test --no-cache`, or a merge that runs everything, found it red: the next run said `already green`, and a merge counted
  it. Now the record goes, whatever made it run, and the next run runs it again. `vixtab flaky` lists it once for the same inputs, and
  `vixtab doctor` tells such tests from those that time out under load. A crash counts as red, and so does a
  test that is over its time limit again in its retry. Runs that say nothing about a test (stopped, out of time or memory,
  killed) take nothing away. A project that is green runs nothing more than before.
- **A test that was cut off is no longer a ticket's red.** After a red that may be chance, the merge makes the same run once more. When
  `main` had another test red, that one could come first and stop the steps beside it or after it, and the files that never ended then
  counted as red: a good ticket came back. The verification of `main` took the same files as green, and could miss a red there. A run
  that is made to judge a red now goes to its end, and what did not end in it (the time limit, no memory) counts neither as red nor
  as green. The price: such a run takes as long as the whole run does, where it could end at its first red before. A merge without a
  red makes no more runs than before. A file that the time limit cut off in the verification is judged by its runs alone, so it is no
  longer listed as flaky, or as red after 1 red run.
- **No test runs on a build that was killed.** When a red file was asked again and the build that it needs was killed, the file ran all
  the same, on what an older build had left, and counted as green. Such a run now says nothing.
- **The verification of `main` counts every red of a run that a merge asked for**, also of a file that its own suite ran after a build
  that was red once: `main` could be listed as verified then. A run that was red there, and did not finish when it was made again, is
  asked for on the next commit; it was forgotten when something else was red.
- **`vixtab verify` that has waited for the verification in the background takes its answer.** With a red `main` it could make another round
  of its own right after that one, mostly on Linux: the red files and the runs that merges had asked for ran 2 times.
- **A step that a ticket breaks is that ticket's, also behind a step that `main` has red.** The merge did not run it on `main`, so the ticket was
  told to come again when `main` is green. It runs there now, as test files did before: `step lint — red with T-012, green without it`.
- **A message about tests that did not finish names the files.** `Tests timed out after 30m; test/a.test.ts did not end`, also when the
  run was made because of other files, whose names were the only ones to be read before. The same holds for a runner that was killed.
- **After a restart 1 command brings the sessions of the tickets back: `vixtab session restore`.** VS Code shows its tabs again, but
  starts the Claude process of a tab only when it is looked at, so no message reached the sessions behind it and `session open`
  found the label taken. The new command closes such a tab and opens its conversation again with its label and on its model, for all
  tickets in work or for the names given, through the gates of `session open` and without a model turn. Sessions that run are left alone.
  Of several conversations of a ticket (forks, copies after a change of the account) it takes the one that was used last; when it
  cannot tell, it names them and opens none.
- `session open` says when the tab that has the label has no process, and `vixtab wait` names `session restore` with `gone` while the
  conversation or the tab is still there. After a restart of the machine `wait` no longer takes another program for the session because
  it got the same pid.
- **A file saved while VixTab plans the tests no longer hides one of its imports.** Its imports were kept under what it was
  when the files were listed. When it was saved in that moment and later put back, a change of a file that it imports was not
  seen, and its tests counted as green. Imports are now kept under the content they were read from, and those kept so far are
  read again, once.
- On Windows, a program that a setup puts into a folder that stands in quotes in the `PATH` is found by the same command.
- **Fewer starts of git.** The commit of a ticket's tests, its tree and your git identity are no longer asked of git each time:
  in a small project a hand-over with its merge and its tests makes 31 starts of git, bash and tests instead of 34, `ticket
  new` 2 instead of 3, `ticket claim` 3 instead of 4.
- **The verification of `main` answers first what somebody waits for.** It runs what is listed as red, and what a merge has asked
  for, before the rest of the suite. What is as sure by then as at the end of the round (a listed test that is red there twice, or
  green; how a run went that a merge has asked for) counts at once for the merges on that very commit, and `vixtab verify status`
  shows what was found red so. The list of what is red on `main`, and who is told of it, wait for the end of the round, as before; so
  does a test that has passed in a merge since it was listed. A merge that asks while the suite of an older commit runs has its
  answer between two pieces of it; that suite then goes on, what it has passed stands, and none of its files is stopped for a
  question a second time.
- **A ticket whose red may be `main`'s keeps its place.** Where only the verification can say so (`"gateWorktree": false`, a gate
  worktree that is not used for now, or a red together with other files about which `main` has been asked and has not given its
  final answer), the ticket waits in the line for the answer and is tested again with it. When `main` moves, that is asked of the
  new commit. The other tickets go on; once `main` has moved past it, its answer comes before their next round. Before, the ticket
  came back: with a listed red it had to be handed over again once `main` was verified, which takes as long as the whole suite; a
  red together was called its own. For a red together, and for tests that name no test, this saves the return, not time. A ticket
  still comes back when there is nothing to wait for: the verification is off, was stopped, cannot set the commit up or can say
  this at the end of its round only, or the merge was started inside a heavy slot.
- **A question about a newer commit is no longer lost.** When a merge asked how a run goes on `main`'s newest commit while the
  verification of an older one was in its last runs, and had made the same run itself, the end of that round took the question for
  answered: the newer commit could be called verified with that run red on it.
- **A test that was red 1 time is not taken for red when it could not be run again.** The verification runs a red test twice. When
  the setup of its worktree failed in between, the 1 red run counted, and a ticket that breaks a test which `main` has mended got in.
  A listed test now stays as it was, and a commit on which nothing else is red is not verified and says why. What a merge had asked
  about a run with that test is asked of the next commit.
- **A ticket is no longer called guilty of a red command that `main` has too.** A command of several files whose output names no
  test is red as a whole. To ask `main` about it, the merge worker took the green records of its files, each made alone perhaps,
  and said `red with T-1, green without it (by an earlier run on the same inputs)`. It now makes that command on `main`, once for
  each commit.
- **A ticket that breaks what `main` has just mended no longer gets in with a red together.** A test that was red on `main` only
  together with other files excused tickets on every later commit until the verification had judged one. When a push had mended it,
  and the verification was behind or had been stopped, a ticket could break it again in the same way and was merged. It now
  counts as long as nothing that its run ran on has changed on `main`: the contents of its files and imports, what an observed
  test read, the command, the programs, the lockfiles. Once something has, or nobody can know, that run is made with each
  ticket that changes something of it, and when it is red `main` is asked first about that very run: in `wt-merge`, or by the
  verification, for which the ticket keeps its place. A ticket that changes nothing of the run is not to blame, and nobody is
  asked. One that cannot wait (no heavy slot, or the verification is off) comes back without a gate worktree, and its message
  says what to do.
- **`git pull` in the main checkout no longer fails with "Cannot fast-forward to multiple branches" while VixTab fetches.** Both
  wrote `FETCH_HEAD`. The fetches of VixTab leave that file alone now (git 2.29 and newer).
- When `main` was set back to an earlier commit, what a running verification had found green on a commit that is gone hid a listed
  red from the merges until the next list, and a ticket could come back for it.
- What green records had said of `main` for a red test is no longer taken for the answer to a later red of the same run that names
  no test: that run is made on `main`.
- The same tests of a file, red on `main` only together with other files in several runs since the same commit, are 1 line in
  `vixtab verify status`, `status` and `doctor`.

## 1.0.3 — 2026-12-26

- **Placing a run in a processor group no longer breaks programs that place their own threads.** On Windows with more than 64
  logical CPUs a heavy run was held in its group by a job object, which refuses every thread that asks for a CPU of another
  group: a hidden Chromium that renders in software (SwiftShader) stood still for ever, without an error, whenever its run was
  placed in group 1. The placement is now a process affinity that everything in the run inherits: a preference, not a limit.
  Runs still start in the group with the most room and stay together there; a program that asks for another group gets it. An
  affinity that was there already (`start /affinity`, another tool's job object) is kept. Each test run of a merge or of
  `vixtab test` starts through a small process of VixTab on such machines (about 0.1 s). When Windows refuses the placement,
  the run starts without it, one line says so and `vixtab doctor` warns. `VIXTAB_CPU_GROUP=off` still turns the placement off.
- **Windows: a command line of more than about 8 190 characters reaches Git Bash whole.** Git Bash kept the first 8 187
  characters and dropped the rest without a word, and the exit code was that of what was left, often 0. A test step with a long
  `{files}` list and no `{report}` could so record files green that never ran. Every configured command and every quoted line after
  `--` now arrives whole up to what Windows can start (about 32 600 characters); a longer one fails to start. Shorter lines run as
  before. On Windows, the green records of steps with `{files}` and without `{report}`, and of commands of more than 8 000
  characters, no longer count: such a step runs once in full after the update.
- Files that start with a hashbang line are now scanned for imports: tests that import a command line tool use the test cache again, and `vixtab test --suggest-deps` no longer drops what that tool needs (a CLI that cannot be read keeps every target).

## 1.0.2 — 2026-12-25

- Faster CLI start: a command loads only its own code.
- **Cleaning up after itself never stops a run.** On Windows a merge could end with `EFAULT: bad address in system call
  argument, rm '…/test-cache/….json'` after all its tests were green: several runs deleted the same old record at the same
  moment. Every deletion of VixTab's own old records, logs and temporary files now leaves what it cannot delete to the next
  one. The test cache is cleaned by one process at a time, at most once an hour (the limit never worked before), after the
  command's own work and never while a merge holds the lock.
- **The test cache keeps every record that is still useful.** It kept the newest 50 000: a busy project lost records it had
  used the same day, and green tests ran again. Now a record stays as long as records of its age are still used: twice the
  longest time one waited between 2 uses, measured per project, at most 30 days. The last green record of each test file
  stays those 30 days. `VIXTAB_TEST_CACHE_MAX` still sets a limit for those who want one.
- **The test cache records only what a run proves.** In a step with `{report}`, a run that exited 0 recorded every file as
  green, also those it never reached (a test that calls `process.exit(0)`), and a failed run recorded the file whose stray
  error had failed another file's test. Broken tests were then skipped as green. Now a file is recorded only when the report
  names it with tests that all passed; a failed run leaves out a file that one of its errors points into, and records
  nothing when its report does not account for the failure. The run says what it left out and why.
- **One test file can no longer hide the others.** A test that calls `process.exit(0)` ended the whole run with exit 0, and
  the merge passed although the files after it never ran. Files that a green run's `{report}` does not name now run again
  at once, each alone, in `vixtab test`, in the merge gate and in the verification of `main`; a failure there makes the run
  red. A file without any test stays green, is named in one line and is not recorded; on the same contents it is not run a
  second time.
- **A new version of the test runner runs everything again.** The programs that a step's command starts, with their versions
  and files, are part of the key; `vixtab cache run` counts them too. Only an executable is asked for its version; a script
  counts with its contents and is never started for it. Records of an older VixTab do not count, so the first
  `vixtab test` after this update runs every test once.
- **Unknown options are refused.** An option that a command does not know was ignored: `vixtab test --explian` ran every
  test, `vixtab worktree prune --dryrun` deleted. Every command now stops with exit 2 before it does anything, and names
  the option, the nearest one it knows and its help: `unknown option --dryrun for vixtab worktree prune (did you mean
  --dry-run?)`. When the extension or the skills are newer than the CLI, it adds that the option may need a newer VixTab.
  An option of another subcommand counts as unknown, and so does a word such as `-explain`. The options that released
  extensions, skills and installers pass stay accepted.
- **An option without its value, or without the option it goes with, is refused too** (exit 2, with how to write it): `vixtab
  test --step` and `vixtab test --json` ran the whole suite. A value that looks like an option is written `--name=-x`.
- What follows `--` belongs to the command it starts, `--help` too: `vixtab heavy -- bun test --help` printed the help of
  `vixtab heavy` instead of running the command.
- `merge.preJustInTime`: a merge that starts to wait for its turn records the state and its reason in one write.
  `vixtab session queue` could show it waiting without the reason.
- **No more console windows from background work on Windows.** The verification of `main` and the supervisor of a headless run
  had no console, so every git, bash or test program below them opened a black window; now they all share one that has none.
- **Verification of main.** Merges skip the tests whose known inputs did not change; a test that uses a file in a way no rule
  sees was then skipped wrongly, and its red stayed on `main` until someone ran everything. Now VixTab runs the whole suite on
  `main`'s newest commit after merges, in the background, without the cache and in a worktree of its own (`<home>/wt-verify`).
  It takes a heavy slot only while no other run needs one and gives it back when one does. A red test runs again alone, then
  on the last commit it passed on and, halving, on those in between: a `main-red` event names the test, the commit and its
  ticket, shown by `vixtab wait`, `status`, `gate status`, `doctor`, `verify status` and the timeline. The files that commit
  changed and no rule connects to the test become its dependencies (`<home>/learned-deps.json`), so the next such change
  runs it before the merge (`--explain`: `learned from <commit>`). On by default for projects with `tests` or
  `merge.select`; `"verify": false` turns it off. `vixtab verify` runs it now, `vixtab verify --wait <commit>` is for release
  scripts.
- **A test red on `main` does not stop the other tickets.** Every merge runs it until it is green; failing as it fails on
  `main`, it is named in the output and in the `merged` event (`red_on_main`), while any other failure stops the merge as
  before. The merge that fixes it reports `main-green`.
- `merge.select.fullAfterHours` has no effect any more: the periodic full run inside a merge is gone. `vixtab doctor` and
  `gate --explain` say so when a config still has it.
- **A test step holds the CPUs it really uses.** Every heavy run without a declared `heavy.cpus` held the same share (CPUs /
  `heavy.slots`, about 4), also a step whose parallel parts use many more, so the machine could admit more heavy runs than it
  could carry. VixTab now measures the CPU time of a step's processes over its run time, for all its parts together. The
  next run (`vixtab test`, the test runs of a merge, the verification of `main`) holds the highest of the step's last 20 runs
  when that is more than the default share, counted like a declaration, also by an older vixtab. The steps of a `group` hold
  their sum. `cpusPerPart`, when given, counts instead of the measurement. A fixed `split` waits until the CPUs are free;
  `split: "auto"` starts with as many parts as the free CPUs serve, at least 1 (`…, capped at 3 by the 12 CPUs granted / 4 per
  part`). A step not measured yet weighs what it did before, and `VIXTAB_HEAVY_CPUS` does not change.
- **A red part no longer stops the other parts of a `split` step.** Their finished files were lost (the report is written when a
  part ends), and the next run started over. The red part is reported at once with its failed tests, the parts that still run
  and their time left; the others finish and their green files are recorded; the run stays red. `"stopOnRed": true` on the
  step brings the old behaviour back, and a merge's locked phase keeps it (it holds `merge-main`) unless the step says
  `false`. A runner that could not start or crashed still stops them all, and the steps of a `group` still stop each other
  (`"stopOnRed": false` lets them finish).
- **Waiting heavy runs take turns.** Nobody ordered the runs that wait for a heavy slot: whoever looked at the right moment
  took it, so small runs could pass a run that needs many CPUs or much RAM again and again. They now stand in one line for
  the whole machine, first come, first served, and a run passes another one only when that does not put it off: enough stays
  free, or it is expected to have ended before the other can start (by the times of earlier runs). `vixtab heavy --show` lists
  the line. A waiting run looks again as soon as a slot is taken or given back, not only every 10 s, and the pool is no
  longer closed to others while one run samples the CPU: the reserved slot of a merge that holds `merge-main` gets through
  at once.
- **A lock never has 2 holders after a stall, and a release always frees it.** A process that stood still for some seconds
  while it took a lock, or while it removed one whose owner had died, could end up sharing it. A lock now belongs to whoever
  puts its owner in first, and abandoned locks are removed by one process at a time, held by a lock of the operating system
  instead of a time limit. An owner file that cannot be read means "held", no longer "free" (`vixtab lock <name> --show` says so).
  On Windows a release also works while another program keeps the lock's file open.
- **`vixtab watch usage` and `watch ram` survive a failure.** One reading or one file that could not be written ended the
  watch (`EPERM … usage.json`), and nobody noticed. They try again at the next interval; after 10 failures in a row they say
  `STOPPED watch …` and exit 1. `vixtab usage wait` and the session gate no longer fail on that file either.
- Smaller fixes for shared files: 2 processes that both found a log full could lose the rotated history; the progress record
  of a new process could be deleted when it had the pid of one that was gone, and the status bar showed records from before a
  restart of the machine; temporary files (`*.tmp`) of writes that failed or were killed stayed forever.

## 1.0.1 — 2026-12-24

- **Fewer process starts on Windows.** The process list (`ticket done` and `release`, `procs`, `worktree prune`) and the swap
  in use (the session gate, `watch ram`) are read in process instead of through PowerShell, which stays as the fallback: on
  a machine with 1,100 processes the list takes 0.3 s instead of 2.9 s, the swap no measurable time instead of 0.9 s, and
  `ticket done` 3.7 s instead of 7.0 s. `vixtab tabs` and `doctor` no longer read every process's command line. One
  `ticket merge` starts 24 processes instead of 35: 7 `git rev-parse` instead of 18. HEAD and the worktree are still asked
  of git right before every push.
- **A process list that cannot be read is not an empty one.** When listing the processes failed, `worktree prune`, `ticket done`
  and `procs orphans` went on as if nothing ran in the folder. Now a list must hold VixTab's own process: `prune` and
  `procs` stop with the reason, `done` and `release` say that what runs inside the worktree is not known.
- **`vixtab procs list` and `kill` never reach outside the folder.** A relative folder (`procs kill .`) matched every process
  with `./` or `.\` on its command line, those of other projects included. The folder is now resolved to its absolute path
  first, and a path on a command line counts only where a path starts and ends: `D:/x/app` no longer matches `D:/x/my-app`
  or `/mnt/D:/x/app`. `procs kill` refuses a drive or file system root, your home folder and the folders that contain it
  (exit 2, nothing stopped).
- **`vixtab worktree prune` lists the processes again for each folder**, right before it deletes it: one started in a folder
  while prune was busy with those before it is now seen, and the folder kept.
- **Processor groups under another tool's limit.** When another tool's job object already holds VixTab in one processor
  group, the start line, `VIXTAB_CPU_GROUP`, the load `merge.retry` reads and the reservation name that group, not the one
  VixTab would have chosen.
- **Projects with `tests` steps.** The prompt of an accepted remote job says `vixtab ticket merge <id>` without
  `-- <test command>`: the steps are the gate.
- **`vixtab init` fills `setup`** from the lockfile at the repository root (`bun install --frozen-lockfile`, `npm ci`,
  `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`; none: empty) and prints it. Existing configs are not
  changed.
- **Status bar with many tabs.** The operations of the active Claude Code tab's ticket come first, marked `▸`. When more run
  than the new setting `vixtab.statusBarMaxItems` (default 3, 1 to 6), the bar shows that ticket's operation and a summary
  (`5 running ●●●○○ · next T-051 in 2m`) instead of `+N`; the tooltip lists all.
- **Fast incremental tests for every project.** `"split": "auto"` (or `{ "max": N, "cpusPerPart": C }`) chooses a split
  step's number of parts on each run: `min(max or CPUs / cpusPerPart (4), ceil(sum / slowest file))`, at least 1, and says
  so (`unit: 46 files to run in 8 parts by time (auto: 2901 s / slowest 249 s ⇒ 12, capped at 8 by 44 CPUs / 5 per part)`).
  After a split or group run and in `--explain`, `floor: <file> 249 s — more parts cannot go below it; speed it up or split
  the file` when one file takes at least half the longest part.
- **`vixtab test --stats [--step <name>] [--json]`**: per step, the slowest files with their last green time and the median
  of their recent green times (a green record now keeps the last 10), the sum, the longest part of its split (or of what
  "auto" would choose now) and the floor.
- **Broad `deps` made visible and narrower.** `--explain`'s summary names the entry that made files run (`46/46 files would
  run (…): 46 through deps "test/**" → "extension/**" (extension/extension.js changed)`). `vixtab test --suggest-deps`
  finds which test files reference each target glob (an import, a require or a string literal naming it, in the test file or
  its import closure) and prints a narrowed `deps` object to paste: a target referenced by more than half the files, or that
  the CLI the tests start is built from, stays broad; others become per-file entries or are dropped.
- **Hints in `vixtab doctor`, and once a day in `vixtab test`**: a deps target that matches many files while fewer than
  half the test files read it (`run vixtab test --suggest-deps`), and a step with `files` and no `split` that takes over
  3 minutes (`add "split": "auto" (≈ 3m with 8 parts by the recorded times)`). The orchestrator skill points to
  `vixtab test --stats` and `vixtab doctor` when merges or tests are slow.
- **What a merge tests is what it pushes.** `ticket merge` and `ticket finish` refuse to start (exit 2) when the worktree
  has untracked files that git does not ignore, and list them: a session that imported a new file and forgot `git add` was
  tested with the file and pushed without it. Commit them, or ignore them in `.gitignore` / `.git/info/exclude`.
- **HEAD is checked before every push.** The commit a `pre` run tested is HEAD as it was when the run started (it was read
  after the run, so a commit made during it counted as tested); right before every push, a train's included, HEAD must
  still be the tested commit and the worktree clean. A commit or a stray file during
  the `pre` run, the locked run or `merge.final` stops the merge, NOT pushed.
- **A per-file retry needs a complete report.** `merge.retry` ran again only the files whose timeouts the JUnit report
  listed, though a file that failed to load (bun writes no testsuite for it) or threw between its tests may be missing from
  the report: the batch could turn green with that file never passing. Now a per-file retry happens only when every other
  file of the run is in the report as passed and the runner's summary line counts no more failures than the report.
- **A stopped train car is not merged.** A car whose `ticket merge` was stopped or killed after it joined a train was still
  pushed with the train. The leader now checks each car's process before it builds the train and before it pushes; a gone
  car leaves the train, the cars after it go back to the line. An invite accepted between the leader's 2 looks is no longer
  taken for declined.
- **Only the tree that ran in full is a green full run.** A merge whose `pre` run was a full run without the cache, then
  rebased under the lock and took units from the cache, recorded the pushed commit as a green full run and so put off the
  periodic full run (`merge.select.fullAfterHours`).
- **Windows machines with more than 64 logical CPUs: every processor group counts.** Windows splits such a machine into groups
  and VixTab saw only the one it ran in: on 2 groups of 44 CPUs the gates read 100 % while the other group had room, and
  the CPU pool and the default `heavy.slots` were half of what they should be. The CPU count (`heavy.slots` = CPUs / 4: 22 instead of 11
  on 88 CPUs), the session and heavy gates and `merge.retry`'s load now cover all groups; a gate's text names them when they
  differ by 20 points or more: `CPU 90% (groups 100% / 80%) > 85%`. Every heavy run — `vixtab heavy`, a merge's tests, each part of a `split` or
  grouped step — starts in the group with the most room and stays there with everything it starts (a job object; Windows
  otherwise scatters each new process without looking at the load), unless it was granted more CPUs than a group has. The runs
  of one part (its batches, or 1 per test file when an observed step runs its files alone) share its placement for 90 s, so its
  CPUs count once in its group's load; its next run after that is placed again. For
  `merge.retry`, the load of a red run is its own group's when that is higher than the machine's. The command reads its group in
  `VIXTAB_CPU_GROUP` (`off` turns the placement off); `vixtab doctor --brief` prints one `INFO cpu groups` line. One group,
  Linux: no change.
- **`vixtab init` writes a ready `tests` step.** It finds bun test, vitest (per file, with a JUnit report and `"split":
  "auto"`) or cargo test (one unit) from the files at the repository root, writes the step in the new config and prints what
  it found and wrote, so a new project skips tests already green, splits them and shows their progress from the start.
  Another runner: no step, and a line that says how to add one. `--test "<command>"` writes only that command, as before; an
  existing config is never changed, and `vixtab doctor` shows the step init would write when it has none.
- **Observed dependencies, experimental and off by default (`"observe": true`): a test file reruns only when something the
  tracer saw it use changed.** A test file that should run can be skipped wrongly with it, because the tracer does not see
  everything: for example, in a bun process, an import without a file extension or of a workspace package, or what
  `bun build` reads. Without `"observe": true` (absent, `"auto"` or `false`) the static rules decide, as in 1.0.0, and no
  record written while it was on makes a file green; `vixtab doctor` and the daily hint name the steps that have it on. A
  step with `files` whose command runs bun or node (`bun test`, `bun <script>`, `node --test`, a package script running
  them) can turn it on. Every process of the test run
  carries a small tracer (`BUN_OPTIONS` `--preload=…`, `NODE_OPTIONS` `--import=…`, appended to what they hold) that
  records, inside the worktree, the modules each process loaded, the files it read, the paths it looked up and the folders it
  listed. A green file (its run exited 0 and, with a `{report}`, the report names it as passed) stores that set beside its
  static key (up to 4 variants, shared by every worktree), and is green next time when its static parts and everything it
  used are unchanged: a test that runs your CLI depends on the modules that CLI run loaded, not on all of `src/`. A file
  whose run proves nothing (an untraced runner, a process started with an environment that drops the tracer) keeps the
  static rules and the run says why. `deps` stays in the key, for what
  programs other than bun and node read; `--explain` says when a file ran only through a deps glob the tracer did not
  see it use, how much of each deps entry the observed files used, counts the reasons, and names a file that used most of the
  project's sources (`load commands lazily`). bun runs each file in a process of its own when the extra starts cost at most
  10 % of the step's time (the tracer measures the runner's start), else it attributes per file inside the batches;
  `VIXTAB_OBSERVE_ISOLATE=1|0` forces it. `--suggest-deps` counts what a file used at run time as a reference, and keeps an
  entry whose files all have an observed set. vitest and jest (their own module loaders) and other languages keep the static
  rules.

## 1.0.0 — 2026-12-23

First stable version, not released on its own: its changes came out with 1.0.1. It gathers every change since 0.12.1 (built
as 0.13.0 to 0.17.0, never released on their own either).

- **`split`: a test step deals its files into parallel parts by their real run times.**
  `{ "name": "unit", "run": "bun test {files}", "files": ["test/**/*.test.ts"], "split": 4 }`: once the cache has left out the
  files already green, the files to run are dealt into at most 4 parts, the longest first into the lightest part, by each
  file's last green time (a file never green counts as the mean of the known ones). The parts run at the same time like the
  steps of a group (one heavy slot, the CPUs shared, output prefixed `[unit#2] `, `VIXTAB_TEST_PART=2/4`, the first red part
  stops the others); one line per part, and the step is ok only when every part is. Records stay per step and file, so
  another deal never runs a green file again. `--explain` shows the planned parts with their files and expected seconds. It
  replaces hand-made lists of files per step, which ignore run times and must be redone as files are added.
- **Real per-file test times.** A green run of a step with `{report}` records each file's own time — its test cases' JUnit
  time, scaled so that the files of the run add up to the run's wall time — instead of an equal share of the run (the files
  that passed in a red run are scaled the same way). Estimates, progress, `merge.retry`'s slowdown signal and `split` use
  these times. Without a report, or for a file missing from it, the equal share stays.
- **A test step's progress moves file by file.** The file count of `vixtab test`, of a merge's `tests-pre` / `tests-locked`
  and of the status bar follows the runner's output — a file counts once the next one is named, the rest of a batch at its
  end — instead of jumping at each batch's end (`0/42 files` for most of a `split` run). The % and eta come from the
  files' recorded times: what the files still to run took in their last green runs, plus what is left of the current one
  (`split`: the part with the most left); time-based as before when no file time is known. Under Claude Code
  (`CLAUDECODE=1`) bun test prints no path for a passing file, so a step whose command runs `bun test` runs without
  `CLAUDECODE` and VixTab passes on only what bun would have printed with it (failures with their file, errors, the
  summary): the same short output. `VIXTAB_TEST_BUN_PATHS=0` turns that off.
- **Progress as bars.** Where a phase's fraction is known, its progress line carries a text bar and its percent:
  `[merge T-050] tests-pre ███████████▌──────── 58% 5m02s of ~8m42s, eta 3m40s · step 2/2 unit · 17/42 files` (20 cells:
  `█` done, `▌` half a cell, `─` to go, all in the usual editor and terminal fonts), in `vixtab progress`, `vixtab status`, the periodic lines of merges, `vixtab test`
  and `vixtab heavy`, and `vixtab ticket show` / `vixtab gate status` (`pre 2/2 unit ███████████▌──────── 58% 17/42 files, 5m02s elapsed, …`).
  One rule gives the fraction for the CLI, the status bar and the Timeline: elapsed / estimate, else files done / files to
  run, at most 99 % until the phase ends; a wait in line keeps its place in words, a wait without an estimate its words. A
  step with `split` adds one line per part with its own bar, files and eta (`  unit#1 ██████████████▌───── 73% 7/9 files,
  eta 1m50s`, then `ok` / `fail` / `stopped`), from an optional `parts` field of the progress record that older readers
  ignore. `vixtab progress --watch` redraws in place every 2 s on a terminal (cursor up and clear, not a new screen); not a
  terminal, or `--json`: as before. The bars are plain characters, fine in logs; JSON keeps the words;
  `VIXTAB_PROGRESS_BAR=ascii` writes `[####----]`, `0` turns the bars off. The VS Code status bar shows a 5-dot bar per
  running operation (`T-050 ●●●○○ 58% 3m · T-051 wait-lock 2nd`, bars in the tooltip, one per part of a split step), and the Timeline view
  a *Running now* strip on top: one row per running operation with a real bar in theme colours, the rest up to the eta
  drawn faint, a split step's parts each with its own bar; hidden when nothing runs.

- **A timeout on a busy machine is retried once, never hidden** (`"merge": { "retry": { … } }`, on by default; `vixtab test`
  too). A test run red only because tests ran past their own time limit while the machine was under load runs those tests
  once more before it counts as red: every failed test case of the step's JUnit `{report}` must be a timeout (its type and
  message match `merge.retry.timeoutPattern`: bun, jest, vitest, mocha, Go, generic; a hook only when it matches too), the
  machine's average CPU during the run ≥ `merge.retry.minCpu` (80 %) or the run took ≥ 1.5× what its files took in their
  last green runs (which signal fired and the numbers are recorded), and the run was not stopped by `merge.testTimeout`.
  Only the files with timeouts run again, in one run of the step; a step without `files` / `{report}` or the whole-tree
  `test` command runs again whole only with `merge.retry.whole: true` (its timeouts read from the output against the
  runner's summary line), else the red message says what a retry would need. At most `merge.retry.max` (1, at most 2) per
  step and run; a test that fails again is red (`failed again on retry: <file> "<test>"`). Every retry is shown: the line
  before (`unit: 2 test(s) timed out under load (cpu 94 % avg; 5.2 s) — retrying the 2 file(s) once: …`) and after
  (`passed on retry`), the timings line (`tests-pre 24m10s (12/29 run, retry 1m05s: 2 files, timeouts under load)`), the
  progress and timeline phase `tests-retry` (`tests-locked-retry` under the lock), `retried` in the `merged` / `failed`
  events (`retried=2(passed)` in their short line). A file that passed only on retry gets no green record. Each retried
  test case is one line of `<home>/flaky.jsonl` (rotated at 10 MB); `vixtab flaky [--since 7d] [--json]` lists them by
  retries, and `vixtab doctor` warns about a test retried 3 times or more in 7 days. `merge.retry.timeouts: false` turns
  it off.
- **Merge train** (`"merge": { "train": { "max": 8 } }`, off by default). The merge that takes `merge-main` also takes up to
  `max − 1` merges waiting in line whose `pre` run is green and that run the same tests (each offers itself in its queue
  ticket; waiters of an older vixtab never join and keep their place), builds their combined head (each car's commits
  rebased on the cars ahead, in the gate worktree or a temporary `<home>/wt-train`) and tests it in one locked run: the
  selection over the union of the cars' changes and `main`'s moves, the test cache, `merge.final`, `VIXTAB_TRAIN` = the
  cars' ticket ids. Green: one push, every car exits 0 with `merged in train of N (<sha>)` and its branch is reset to its
  commits as pushed (`ticket done` passes). A car whose commits do not apply is ejected (exit 4 as a conflict). A run red
  only on timeouts under load is retried first (`merge.retry`, as any locked run). Red or timed out: bisect by halving (a
  prefix of cars already proven green is never run again), the green prefix pushed, the first red car exits with the tests'
  code and `failed in train bisect` with the log of its red run, the cars after it go back to the line at their places. A
  leader that dies sends its cars back to the line. Events `merged` / `failed` carry `train` (`leader`, `cars`, `size`, …);
  the progress shows the phase `train` (cars: `wait-train`); `vixtab session queue` and `gate status` show the train under
  way.

- **Test files in no step are reported.** A test file (`tests.testFiles`; absent: `*.test.*`, `*.spec.*`, `*_test.go`,
  `test_*.py`, `*_test.py`, `tests/**/*.rs` in folders where a step's `files` matches something; `[]` turns it off) that no
  step's `files` matches is named in one line by `vixtab test`, `vixtab test --explain` and the merge gate (the merged / failed
  event gets `uncovered: [paths]`), and by a `vixtab doctor` WARN. Warn only: what runs does not change.
- **A conflict with a merge ahead shows up at entry.** A merge of a ticket registers in the line when it enters, before
  its `pre` run (`<locks>/merge-main.line/`, apart from the lock's queue: waiters of an older vixtab never wait for it). At
  entry and whenever the merges ahead of it change, `git merge-tree` checks its head against theirs (the holder and its
  train's cars, the waiters in line (all of them while it is in its `pre` phase, then those ranked before it), and while in its `pre` phase the merges that entered before it and are still
  in theirs; only files both change). A conflict prints `== will conflict with T-004 (2nd in line): a.txt` once and emits
  the new `conflict-ahead` event (`with`, `files`, `place`); no exit. A train's leader leaves a car known to conflict
  with a car before it in line for the next train instead of ejecting it. `vixtab session queue` and `gate status` list
  the known conflicts and the merges in their `pre` phase. Off with `merge.watchConflicts: false`.
- **Pre runs just in time** (`"merge": { "preJustInTime": true }`, off by default). A merge whose expected wait for the
  lock is longer than its expected `pre` run (the recent median) × 1.2 waits at its place (phase `pre-wait`, with the
  reason) until the wait drops to its `pre` estimate, or with `merge.train` until it would ride in the next train; then
  it rebases on the current `main` and runs its `pre` run. The timings line shows `pre-wait 9m40s` (`preWait` in the
  events' `timings`).

- **Test steps side by side, red steps first.** In `tests`, consecutive steps with the same `group` run at the same time in
  one heavy slot: the run's CPU budget (`VIXTAB_HEAVY_CPUS` when set, else the machine's CPUs) is shared equally by the steps
  that run something, at least 1 each, in their own `VIXTAB_HEAVY_CPUS`; their output is prefixed `[<step>] ` line by line
  (`::vixtab-step…` lines unprefixed); the first red step stops its siblings' process trees and the run (`<step>: stopped —
  <red> failed`, no `::vixtab-step-done` line). `after: ["<step>"]` keeps a step behind earlier ones. `tests.order:
  "fail-fast"` (default `"config"`) runs first the steps with nothing to run, then those with the highest recent failure rate
  per minute of run time, within groups and `after`, and prints the order (`order: fail-fast — …`, also in `--explain`);
  each step that ran adds its outcome to `<home>/test-cache/step-runs.json` (last 20 per step). This applies to `vixtab
  test` and to merges through the test cache. The README shows how to fold several package test invocations into one
  (`cargo test -p a -p b -p c` compiles their shared crates once).

- **Locked phase in a warm gate worktree** (`"merge": { "gateWorktree": true }`, off by default). The tests under the merge
  lock run in one fixed worktree of the project, `<home>/wt-gate`, instead of the ticket's: created on first use, then each
  locked run checks out the candidate (`git checkout --detach --force` of the ticket's rebased commit), cleans with `git
  clean -fdx` except `merge.gateKeep` (default `["target", "node_modules"]`) and runs the config's `setup` on first use and
  when the setup command or a lockfile changed since the last green setup there. Path-keyed build folders and incremental
  caches stay warm, so a locked re-run rebuilds only the ticket's change. The push still goes from the ticket's worktree,
  after checking its HEAD is the commit tested; the tests get `VIXTAB_WORKTREE` set to the gate worktree. A run that died
  leaves no trouble: the next one stops what it left running inside, then checks out and cleans. Timings: `gate-worktree 41s
  (setup 38s)`, the events' `timings.gate`. `vixtab worktree list` shows it, `worktree prune` (also `--build`) never touches
  it, `vixtab doctor` reports its size, last use and last setup.
- **`merge.final`**: a command run only in the locked phase, on the candidate checkout, after the tests pass, never in
  `pre` (cross-target builds, licence and dependency audits, packaging smoke tests). It runs also when the locked re-run is
  skipped (`main` unchanged, or moved only in ignored files), not when the ticket's own `merge.select` selection is a docs
  check or no tests. Same environment as the test command plus `VIXTAB_FINAL=1`, a reserved heavy slot and
  `merge.testTimeout`; red or timed out is not pushed (`Tests failed (merge.final, exit N)`, a `failed` event with reason
  `tests-failed` or `timeout`). Timings: `final 2m10s` or `final skipped (docs only)`, the events' `timings.final`; the
  progress shows its phase `final`, expected as long as the recent final runs.

- **Timeline of the ticket tabs.** A new **Timeline** view under the VixTab tree, and **VixTab: Open Timeline** (also a button
  in the tree's title bar) for a wide editor tab: one Gantt row per ticket tab — working, asking (❓ markers with the
  question), each merge's `wait-slot`, `tests-pre` (with its test steps), `wait-lock`, `tests-locked` and `push`, `vixtab
  heavy` runs and gate waits, failures outlined in red, running phases growing to now with % and eta — plus a `merge-main
  lock` row and a `heavy slots (machine)` band coloured by project. **Rows / Columns** (one ticket per row, or per column with
  short ids as headers) is remembered per workspace; the new setting `vixtab.timeline.orientation` is the default. Ranges 1h,
  6h, 24h, all; zoom; labels and axis stay in view while scrolling; follows now; a click on a row shows that ticket's tab, or
  the ticket. Theme colours, strict CSP, no external scripts; it reads `vixtab timeline --json` only while visible.
- **`vixtab timeline [--since 6h|24h|all] [--json] [--width <n>]`**: the same model in a terminal (one line per row with a
  coarse bar, the lock row, the slot band) or as JSON.
- **Phase log.** Each phase of a long operation (merge, `vixtab heavy`, `gate --full`, `session open --wait-gate`, `usage
  wait`) appends one line to `<home>/timeline.jsonl` when it ends: `{ id, label, kind, phase, start, end, result, detail,
  pid, op }`, result `ok`, `fail`, `timeout`, `skipped`, `cached` or `conflict` (an operation still open when its process
  exits logs its phase with the exit code's result; one killed hard logs nothing), plus one line per step of a test command
  that prints `::vixtab-step-done`. Each heavy slot hold of the machine appends `{ slot, project, cpus, start, end }` to
  `heavy.timeline.jsonl` in the machine's lock folder when it is released. Both rotate at 10 MB like `events.jsonl`;
  `events.jsonl` is unchanged. Merges from before the log show approximate bars from their `merged.timings`. Progress
  records now carry the ticket `id` and the `op` of their phase lines.
- **Cargo workspaces in `merge.select.workspace`.** When the workspace folder's `Cargo.toml` has `[workspace] members`
  (globs, minus `exclude`), its crates are packages too, named by their `[package] name`; a crate depends on the crates its
  path dependencies point at (`[dependencies]`, `[dev-dependencies]`, `[build-dependencies]`, their `[target.'…']`
  forms; `workspace = true` through `[workspace.dependencies]`; a dependency the root's `[patch]` points at a crate), and
  a change in a crate tests it and every crate that depends on it, transitively. The folder's `Cargo.toml` or `Cargo.lock`
  runs everything. A folder with package.json workspaces and a Cargo workspace gives the packages of both (a name in both,
  or a `Cargo.toml` that cannot be read, runs everything and says why). A root `[package]` is a dependent of the crates it
  uses, but a file of its own runs everything. `vixtab gate --explain` says how many packages the workspace has and where
  they come from.
- **`{packages:<prefix>}` in `merge.select.affected`**: each affected name after `<prefix>` and a space
  (`cargo test {packages:-p}` → `cargo test -p a -p b`); `{packages}` is unchanged.
- **Progress for every long wait.** A merge, `vixtab heavy`, `vixtab gate --full`, `session open --wait-gate` and
  `vixtab usage wait` print one line on stderr when each phase starts and one every `progress.intervalSec` seconds while it
  runs (default 30; `VIXTAB_PROGRESS_SEC`; 0 = only the phase lines):
  `[merge T-035] tests-pre 2m30s of ~6m (42%), eta 3m30s · step 7/19 unit`, `[merge T-036] wait-lock 40s of ~5m (13%), eta
  4m20s · 2nd of 3 in line`. Percent and eta only with an estimate, never above 99 % before the phase ends ("longer than usual
  (+1m20s)" past it). A merge's phases: `wait-slot` (with the reason), `tests-pre` (expected: the recent median pre phase, now
  recorded as `preMs` in the merge history), `wait-lock` (place and expected wait, refreshed as the line moves),
  `tests-locked` (expected: what the line uses), `push`. `gate --full` expects as long as the last full run (its length is
  now recorded).
- **Steps of a test command.** The test runs of a merge and `vixtab heavy` pass their output through and read
  `::vixtab-step <i>/<n> <name>` and `::vixtab-step-done <name> <seconds> ok|fail|cached` lines (what `vixtab test` and
  `vixtab cache run` print): the progress shows the step, and the recent durations of each step (`<locks>/gate-steps.history.json`,
  cached steps left out) make the expected rest of a run the sum of the medians of the steps not done yet.
- **`vixtab progress [--all] [--watch] [--json]`** lists the long operations running now in this project (`--all`: every
  project on the machine); `vixtab status` shows them under "running". **`vixtab gate status`** lists the project's gate runs
  (phase, step, elapsed, expected rest, place in the merge line) and the merge line; **`vixtab ticket show <id>`** adds
  `merge: pre 7/19 unit, 12m elapsed, ~18m left; lock: …` while that ticket's merge runs. Each operation keeps a record in
  `<home>/progress/`, removed when it ends (also on an error or Ctrl-C); a record of a killed process is ignored.
- **The VS Code status bar shows the running merges** of the window's project (`$(sync~spin) T-035 tests-pre 42% · T-036
  wait-lock 2nd`, a line each in the tooltip), in ticket windows too, read from the progress files; **VixTab: Show progress**
  prints `vixtab progress`. The `vixtab.statusBar` setting hides it.
- **Merges do not run again what already passed.** `ticket merge` and `ticket finish` (`--push-branch` too) test through the
  records of `vixtab test`. With `tests` in the config and no command after `--`, the steps of `tests` are the gate, run by
  the cached runner with the merge's environment, time limit, heavy slot (the reserved one under the lock), priority and
  cap: a unit green on identical inputs — in the session, another worktree, the merge's own pre phase — is skipped, so a
  merge right after a green `vixtab test` on an unchanged `main` runs nothing, and after the locked rebase only the units
  whose inputs changed run. Also for a `full` or `affected` `merge.select` run (`ignore` and `docs` decide first;
  `merge.select.affected` is for projects without `tests`). Without `tests`, the test command (`test`, or the one after `--`,
  for that command only) is keyed on the whole tree: on a tree already green it does not run, and a green run is recorded.
  One line before each run says what the cache saves (`tests: unit 3/29 files to run (26 already green on identical
  inputs), types already green`), the timings line shows it (`tests-pre 1m02s (3/29 run)`, `(already green)`), and the
  `merged` / `failed` events carry `cache` (`pre`, `locked`: `ran`, `cached`). `--full`, the periodic full run and
  `vixtab gate --full` run every unit and refresh the records; a run that took a unit from the cache is not recorded as a
  green full run. `ticket claim` prints `merge : vixtab ticket merge <id>` (no `--`) for a project with `tests`.
- **Progress of `vixtab test` and of cached merge runs.** `vixtab test` reports one phase per step that runs something, with
  its files done of those to run and the time they took in their last green runs as the estimate
  (`[test T-035] unit 40s of ~1m (66%), eta 20s · 3/29 files`); a merge's `tests-pre` / `tests-locked` show the files of the
  step that runs and expect what they took last time.
- **The ticket skill** runs `vt test` while working (not the raw command, not `vt heavy -- <tests>`), `vt test --explain` to
  see what would run, and merges with `vt ticket merge <ID>` without `--` when the project has `tests`.

- **Tabs restored as forks are still found by their label.** After a VS Code restart Claude Code restores each tab as a fork
  titled `<label> (fork)` (once more per restart). `session close`, the already-open checks of `session open` and the extension
  now treat a label followed by `(fork)` suffixes as the same label; `VE-T-0351` still does not match `VE-T-035`.
- **Tests that already passed do not run again: `vixtab test`.** A new `tests` section of `vixtab.config.json` lists steps
  that run in order. A step without `files` is one unit keyed on its command, the platform and the contents of its `inputs`;
  a step with `files` has one unit per file, keyed also on the file's static import closure (relative paths with the TS/JS
  extension and `index` rules, `import()`, `require()`, workspace packages; npm packages through the lockfile), `deps` globs
  and `// vixtab-test-deps:` comments. A unit green on identical inputs is skipped; `{files}` gets the others, in batches
  under the command-line limit, and `{report}` (JUnit XML) lets a failed run still record the files that passed. A unit that
  starts processes, finds files next to its source, imports a computed or unresolvable path, or is not JS/TS depends on every
  file unless `deps` covers it; a scanning or hashing error runs it. The records (`<home>/test-cache/`, git blob ids as
  content hashes, pruned after 30 days or beyond 50 000) are shared by every worktree of the project. Each step takes a heavy
  slot of the machine and the `heavy.mem` cap. `--explain` says what would run and why, `--no-cache` runs everything,
  `--step` runs one step; without `tests` the `test` command runs as one step keyed on the whole tree. Progress lines
  `::vixtab-step <i>/<n> <name>` and `::vixtab-step-done <name> <seconds> ok|fail|cached`.
- **`vixtab cache run|show|clear`.** The same records for one command of a project's own gate script:
  `vixtab cache run --name lint --inputs "src/**" -- bun run lint` prints `cached green: lint (T-035 locked, 2h ago)` and exits 0
  without running when it was green on identical inputs; a red run is never recorded. `show` lists the records, `clear`
  removes those of one name or all.
- **The heavy pool counts CPUs, not only runs.** A project whose heavy runs use many cores declares `"heavy": { "cpus": 20,
  "minCpus": 8 }` (one run: `vixtab heavy --cpus 20 --min-cpus 8`). Every holder of the machine's pool, shared or reserved,
  holds some of the machine's CPUs: what it was granted, or, declaring nothing, logical CPUs / its project's `heavy.slots`
  (recorded in its slot note, `cpus=20` or `cpus=~4`). A declared run starts only while at least `minCpus` are free (or the
  pool is empty) and gets what is free up to `cpus`; waiting says `CPUs: 40/44 held, this run needs 8 (wants 20)`. Before,
  a 20-core test run took 1 slot like `cargo build -j 4`: on a 44-CPU machine 11 slots let about 100 CPUs of demand in at once,
  and fixed test timeouts went red for no reason.
- **`VIXTAB_HEAVY_CPUS` tells the command its grant**, for `vixtab heavy`, the steps of `vixtab test` and the test runs of
  `ticket merge`, only when the run declared CPUs; a run that takes a slot without a declaration removes an inherited value,
  and a run inside an inherited slot passes it through unchanged. It is never read as a declaration.
- **Reserved runs count.** The tests of a merge that holds `merge-main` still start at once in a reserved slot, but hold their
  CPUs (at least `minCpus` when declared), so other runs wait instead of piling on top of them.
- **Young declared runs.** The CPUs of declared runs that started in the last 90 s are added to the CPU sample before it is
  compared with `heavy.maxCpu`, like the RAM reserved for runs that have not grown yet.
- **`vixtab heavy --show`** (and `vixtab status`, its JSON too) shows each run's CPUs (`cpus 20`, `cpus 4 (default)`, `cpus ?`
  for an older vixtab) and the CPUs held of the machine's (`3 busy · 36/44 CPUs held`).
- **Nothing changes without a declaration.** While no project declares `heavy.cpus`, every run weighs CPUs / slots, the count of
  slots decides as before and no command gets `VIXTAB_HEAVY_CPUS`. A 0.12 vixtab next to this one still reads the cap and the
  project of the new slot notes; it does not count their CPUs.
- **Each merge tests only what the change needs (`merge.select`).** Without it nothing changes. Each changed file counts by
  the first rule it meets: `full` globs → the full test command; `owners` globs → the packages named for them; inside a
  package of the `workspace` (bun / npm `workspaces`, a list or `{ packages }`, or pnpm-workspace.yaml `packages:`) → that
  package, also a file that matches `ignore`; `ignore` globs → nothing; anything else → the full test command. One full
  file makes the run full; else the packages found and every package that depends on them, transitively, run through the
  `affected` command (`{packages}`: the names, shell-quoted) or the test command; ignored files only → the `docs` command
  or no tests. The tests get `VIXTAB_SELECTION` and, for affected, `VIXTAB_AFFECTED_PACKAGES` and `VIXTAB_AFFECTED_DIRS`
  (removed from the environment without `select`). Each run is announced (`tests: affected 3/45 packages (a, b, c) from 7
  changed files`, `tests: skipped, docs only (4 files)`, `tests: full (bun.lock changed)`); the timings line
  (`tests-pre 2m10s (affected 3/45)`) and the `merged` / `failed` events (`selection`) carry it. A selection that cannot be
  computed runs everything and says why.
- **The locked re-run is skipped when `main` moved only in ignored files** (`tests-locked skipped (main moved only in ignored
  files)`); otherwise it runs what the ticket's and `main`'s changes need together.
- **Periodic full run.** The first merge `merge.select.fullAfterHours` (default 24, 0 = never) after the last green full run
  on `main` runs in full; a merge that pushes after a green full run records it in `<locks>/merge-main.full-run.json`.
  `ticket merge --full` (and `ticket finish --full`) runs one merge in full.
- **`vixtab gate`.** `gate --explain [<id>]` prints, running nothing, how each changed file of a ticket counts, the
  selection and its command, and the periodic full run; `gate --full` runs the full test command on `main` in a temporary
  worktree through a heavy slot and records it when green (red: the tests' exit code, nothing recorded).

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
