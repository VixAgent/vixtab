#!/usr/bin/env bun
// VixTab — run many Claude Code sessions in parallel on one repository, one fresh labeled VS Code tab per ticket.
import { type Options, optionError } from "./core/args.ts";
import { IN_GROUP } from "./core/self.ts";
import { VixError, doAfterWork, fail } from "./core/util.ts";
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
    ticket list|new|show|ready|claim|hand-over|merge|done|finish|release|ask|answer|overlap
    board path|write|migrate      the private board: its folder, extra files (HANDOVER.md), moving an old board off main
    worktree list [--json]        ticket worktrees: board status, merged or not, changes, size, build folders, total
    worktree prune [--dry-run] [--build]   remove leftover worktrees (✅ DONE, merged and unclaimed, unknown to git)
    events [--since <seq>] [--follow] [--json]   every ticket and session change as JSON lines, for other programs
    test [--explain] [--no-cache] [--step <name>]   the project's tests in this worktree; what already passed on identical
                                  inputs does not run again (records shared by every worktree)
    cache run|show|clear          the same records for one command of a project's own gate script
    flaky [--since 7d] [--json]   the tests that needed a retry because they timed out under load (merge.retry)
    gate --explain [<id>] | --full   the selective merge gate (merge.select): what a ticket's merge would test and why;
                                  the full test command on main (recorded as the last green full run)
    gate status                   every gate run of the project: phase, step i/n, elapsed, expected rest; what is handed over
    verify [--wait <commit>] | status   the whole test suite on main without the cache; it also runs by itself after merges, in
                                  the background, names the commit that broke a test the merges skipped, and learns from it
    progress [--all] [--watch]    the long operations running now (merges, heavy runs, gate and usage waits), with how
                                  far they are and how long is left
    timeline [--since 6h|24h|all] [--json]   the ticket tabs over time: work, asks, merge phases with results, the
                                  merge-main lock, the machine's heavy slots (the extension's Timeline view)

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
    wait <id>[:pid] …                 sleep until a ticket is done / came back / asks / needs a rebase / its session died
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

An option that a command does not know, that lacks its value or the option it goes with, is refused (exit 2) before anything
runs.

Docs: https://github.com/VixAgent/vixtab`;

const DOCTOR = `vixtab doctor [--brief] [--json] [--headless]

Also warns when a package manager's cache (bun, pnpm) is on another volume than the worktrees (every worktree then
gets a full copy of its packages), when a Rust project builds a separate target/ per worktree, and when leftover ticket
worktrees pile up (vixtab worktree list / prune). These only detect and explain: doctor changes no setting.
On Windows with more than 64 logical CPUs one INFO line (also with --brief) shows the processor groups and their load.

--headless (chosen automatically when no VS Code is installed): a runner without VS Code. Skips the extension, tab, trust and
skills checks; checks the claude CLI (or the VIXTAB_CLAUDE_BIN wrapper and the user it runs claude as), its login (the usage
reading), the board and worktree folders, git fetch from the remote, and the cap of vixtab heavy. Exit code 0 only when none
fails, also with --json.`;

type Command = [run: (argv: string[]) => Promise<void>, help: string, options: Options];

// One module per command, loaded only when its name is matched: a faster start, and a run of the CLI depends on that
// command's code alone. The specifiers are literal strings, so the compiled binary still contains every command.
const COMMANDS: Record<string, () => Promise<Command>> = {
  ticket: () => import("./commands/ticket.ts").then((m) => [m.ticket, m.HELP, m.OPTIONS]),
  board: () => import("./commands/board.ts").then((m) => [m.board, m.HELP, m.OPTIONS]),
  worktree: () => import("./commands/worktree.ts").then((m) => [m.worktree, m.HELP, m.OPTIONS]),
  test: () => import("./commands/test.ts").then((m) => [m.test, m.HELP, m.OPTIONS]),
  cache: () => import("./commands/cache.ts").then((m) => [m.cache, m.HELP, m.OPTIONS]),
  events: () => import("./commands/events.ts").then((m) => [m.events, m.HELP, m.OPTIONS]),
  flaky: () => import("./commands/flaky.ts").then((m) => [m.flaky, m.HELP, m.OPTIONS]),
  gate: () => import("./commands/gate.ts").then((m) => [m.gate, m.HELP, m.OPTIONS]),
  verify: () => import("./commands/verify.ts").then((m) => [m.verify, m.HELP, m.OPTIONS]),
  progress: () => import("./commands/progress.ts").then((m) => [m.progressCmd, m.HELP, m.OPTIONS]),
  timeline: () => import("./commands/timeline.ts").then((m) => [m.timeline, m.HELP, m.OPTIONS]),
  session: () => import("./commands/session.ts").then((m) => [m.session, m.HELP, m.OPTIONS]),
  tab: () => import("./commands/tab.ts").then((m) => [m.tab, m.HELP, m.OPTIONS]),
  tabs: () => import("./commands/tabs.ts").then((m) => [m.tabs, m.HELP, m.OPTIONS]),
  wait: () => import("./commands/wait.ts").then((m) => [m.wait, m.HELP, m.OPTIONS]),
  orchestrator: () => import("./commands/orchestrator.ts").then((m) => [m.orchestrator, m.HELP, m.OPTIONS]),
  usage: () => import("./commands/usage.ts").then((m) => [m.usage, m.HELP, m.OPTIONS]),
  heavy: () => import("./commands/heavy.ts").then((m) => [m.heavy, m.HELP, m.OPTIONS]),
  watch: () => import("./commands/watch.ts").then((m) => [m.watch, m.HELP, m.OPTIONS]),
  procs: () => import("./commands/procs.ts").then((m) => [m.procs, m.HELP, m.OPTIONS]),
  remote: () => import("./commands/remote.ts").then((m) => [m.remote, m.HELP, m.OPTIONS]),
  lock: () => import("./commands/lock.ts").then((m) => [m.lock, m.HELP, m.OPTIONS]),
  init: () => import("./commands/init.ts").then((m) => [m.init, m.HELP, m.OPTIONS]),
  setup: () => import("./commands/setup.ts").then((m) => [m.setup, m.HELP, m.OPTIONS]),
  skills: () => import("./commands/skills.ts").then((m) => [m.skills, m.HELP, m.OPTIONS]),
  status: () => import("./commands/status.ts").then((m) => [m.status, m.HELP, m.OPTIONS]),
  doctor: () => import("./commands/doctor.ts").then((m) => [m.doctor, DOCTOR, m.OPTIONS]),
  playground: () => import("./commands/playground.ts").then((m) => [m.playground, m.HELP, m.OPTIONS]),
};

async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  // Object.hasOwn: a name like "constructor" is not a command.
  const loader = (name: string | undefined) => (name && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    const topic = loader(rest[0]);
    console.log(topic ? (await topic())[1] : USAGE);
    return;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") return void console.log(VERSION);
  if (cmd === IN_GROUP) return void (process.exitCode = await (await import("./core/ingroup.ts")).inGroup(rest)); // not for users
  const load = loader(cmd);
  if (!load) {
    console.error(`unknown command: ${cmd}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const [run, help, options] = await load();
  // What follows "--" belongs to the command it starts, its --help too.
  const own = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (own.includes("--help") || own.includes("-h")) return void console.log(help);
  const refused = optionError(cmd, rest, options);
  if (refused) {
    const { newerPartsHint } = await import("./core/versions.ts");
    fail([refused, newerPartsHint()].filter(Boolean).join("\n"), 2);
  }
  await run(rest);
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
await doAfterWork();
process.exit(process.exitCode ?? 0);
