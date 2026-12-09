#!/usr/bin/env bun
// VixTab — run many Claude Code sessions in parallel on one repository, one fresh labeled VS Code tab per ticket.
import { board, HELP as BOARD } from "./commands/board.ts";
import { doctor } from "./commands/doctor.ts";
import { events, HELP as EVENTS } from "./commands/events.ts";
import { heavy, HELP as HEAVY } from "./commands/heavy.ts";
import { init, HELP as INIT } from "./commands/init.ts";
import { lock, HELP as LOCK } from "./commands/lock.ts";
import { orchestrator, HELP as ORCHESTRATOR } from "./commands/orchestrator.ts";
import { playground, HELP as PLAYGROUND } from "./commands/playground.ts";
import { procs, HELP as PROCS } from "./commands/procs.ts";
import { remote, HELP as REMOTE } from "./commands/remote.ts";
import { session, HELP as SESSION } from "./commands/session.ts";
import { setup, HELP as SETUP } from "./commands/setup.ts";
import { skills, HELP as SKILLS } from "./commands/skills.ts";
import { status, HELP as STATUS } from "./commands/status.ts";
import { tab, HELP as TAB } from "./commands/tab.ts";
import { tabs, HELP as TABS } from "./commands/tabs.ts";
import { ticket, HELP as TICKET } from "./commands/ticket.ts";
import { usage, HELP as USAGE_HELP } from "./commands/usage.ts";
import { wait, HELP as WAIT } from "./commands/wait.ts";
import { watch, HELP as WATCH } from "./commands/watch.ts";
import { worktree, HELP as WORKTREE } from "./commands/worktree.ts";
import { VixError } from "./core/util.ts";
import { VERSION } from "./version.ts";

const USAGE = `VixTab ${VERSION} — parallel Claude Code sessions, one fresh tab per ticket

Usage: vixtab <command> …      (vixtab help <command> for details)

  Getting started
    setup                 install the CLI to ~/.vixtab/bin, PATH, and the skills (every project, or chosen ones)
    skills scope|install|status   where the Claude Code skills apply: every project (default) or chosen ones
    status                is VixTab set up for this project? which versions (CLI, extension, skills), board
    doctor [--brief]      check git, the board, Claude Code, the VS Code extension, skills, resources, package caches,
                          leftover worktrees (--headless: runner)
    init                  add a private ticket board (<home>/board, outside the repository, never pushed)
    playground …          a safe sandbox and scripted demos

  Tickets (any session)
    ticket list|new|show|ready|claim|merge|done|finish|release|ask|answer|overlap
    board path|write|migrate      the private board: its folder, extra files (HANDOVER.md), moving an old board off main
    worktree list [--json]        ticket worktrees: board status, merged or not, changes, size, build folders, total
    worktree prune [--dry-run] [--build]   remove leftover worktrees (✅ DONE, merged and unclaimed, unknown to git)
    events [--since <seq>] [--follow] [--json]   every ticket and session change as JSON lines, for other programs

  Remote jobs (a job source runs them elsewhere for you)
    remote connect|disconnect|status|repo   the job source (url, token from stdin) and the clones its jobs may open
    remote watch [--jobs] [--json] follow job changes (one per machine), cache them for other programs; --jobs: also the
                                   jobs offered to run on this machine
    remote show|log|open <id>      a job, its log, its result in a worktree and a labeled tab (on the job's own session
                                   when the runner keeps its transcript)
    remote accept|decline <id>     run an offered job here (ticket, worktree, a tab with its prompt), or say you will not

  Tabs and sessions (orchestrator)
    session open|resume|close|…       fresh labeled Claude Code tabs or headless runs, resource-gated
    session import <file> --cwd <dir> --label <l>   a transcript from another machine as a session of <dir> here
    tab layout|even|open|close|windows
    tabs [--json] [--load] | clear    every Claude tab of this machine by window, state, ticket; the closed ones
    wait <id>[:pid] …                 sleep until a ticket is done / asks / needs a rebase / its session died
    orchestrator run --headless       one long-lived orchestrator session without VS Code: one claude -p turn per event
                                      (stdin, --wait, --events), each answer as a JSON line; stop | status

  Claude usage
    usage [--json]        the account's 5-hour session and weekly usage with reset times (what /usage shows)
    usage limit [<pct>]   the usage limit (default 96 %): at or above it the orchestrator pauses its ticket sessions
    usage wait            sleep until the usage is below the limit again (after a pause)
    watch usage           exit (alert) when the 5-hour session or the week reaches the usage limit

  Machine
    heavy -- <cmd>        run a heavy step through elastic, memory-capped slots shared machine-wide
    watch ram             exit (alert) when the machine runs low on memory
    procs list|kill|orphans
    lock <name> -- <cmd>  portable flock

Docs: https://github.com/VixAgent/vixtab`;

const COMMANDS: Record<string, [(argv: string[]) => Promise<void>, string]> = {
  ticket: [ticket, TICKET],
  board: [board, BOARD],
  worktree: [worktree, WORKTREE],
  events: [events, EVENTS],
  session: [session, SESSION],
  tab: [tab, TAB],
  tabs: [tabs, TABS],
  wait: [wait, WAIT],
  orchestrator: [orchestrator, ORCHESTRATOR],
  usage: [usage, USAGE_HELP],
  heavy: [heavy, HEAVY],
  watch: [watch, WATCH],
  procs: [procs, PROCS],
  remote: [remote, REMOTE],
  lock: [lock, LOCK],
  init: [init, INIT],
  setup: [setup, SETUP],
  skills: [skills, SKILLS],
  status: [status, STATUS],
  doctor: [
    doctor,
    `vixtab doctor [--brief] [--json] [--headless]

Also warns when a package manager's cache (bun, pnpm) is on another volume than the worktrees (every worktree then
gets a full copy of its packages), when a Rust project builds a separate target/ per worktree, and when leftover ticket
worktrees pile up (vixtab worktree list / prune). These only detect and explain: doctor changes no setting.

--headless (chosen automatically when no VS Code is installed): a runner without VS Code. Skips the extension, tab, trust and
skills checks; checks the claude CLI (or the VIXTAB_CLAUDE_BIN wrapper and the user it runs claude as), its login (the usage
reading), the board and worktree folders, git fetch from the remote, and the cap of vixtab heavy. Exit code 0 only when none
fails, also with --json.`,
  ],
  playground: [playground, PLAYGROUND],
};

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    const topic = rest[0] && COMMANDS[rest[0]];
    console.log(topic ? topic[1] : USAGE);
    return;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") return void console.log(VERSION);
  const c = COMMANDS[cmd];
  if (c && (rest.includes("--help") || rest.includes("-h"))) return void console.log(c[1]);
  if (!c) {
    console.error(`unknown command: ${cmd}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  await c[0](rest);
}

try {
  await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof VixError) {
    console.error(e.message);
    process.exitCode = e.code;
  } else {
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exitCode = 1;
  }
}
process.exit(process.exitCode ?? 0);
