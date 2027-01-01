// vixtab gate --explain [<id>] | --full | status: the selective merge gate (config merge.select, src/core/select.ts) outside a
// merge, and the gate runs going on.
//  - --explain: what a ticket's worktree (or the current one) would run against main, file by file.
//  - --full: the full test command on main as fetched, in a temporary worktree, through a heavy slot like a merge's tests;
//    vixtab verify is the same run for the project's own tests, which also explains a red one. With "tests" (and no command
//    after --) the steps of tests, every unit run (the test cache unused) and recorded green; a test command's whole-tree key
//    is recorded too. It reports its progress (setup, wait-slot, tests-full expected as long as the last recorded full run).
//  - status: every gate run of the project now (merges, gate --full): phase, step i/n, elapsed, expected rest; what is handed over.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Args, type Options, has, parseArgs, specOf, str } from "../core/args.ts";
import { type Config, loadConfig, mainRef, requireId, worktreeOf } from "../core/config.ts";
import { fetchMain, fetchMainOk, mainAt } from "../core/maingit.ts";
import { NO_MEMORY, TEST_TIMEOUT_EXIT, changedNames, gateRun, mergeTestsOf, selectedCommand, selectionOf } from "../core/mainline.ts";
import { handoverLines } from "../core/handover.ts";
import { lastFullRun, recordFullRun } from "../core/mergehistory.ts";
import { worktreeRoot } from "../core/testcache.ts";
import { barsOn, errorLine, gateLine, nameOf, progress, projectProgress, resultOfError } from "../core/progress.ts";
import { processesInside, stopPids } from "../core/proc.ts";
import { deleteTree, stayedWarning } from "../core/rmtree.ts";
import { NoRoomError, readTook, writesTo } from "../core/room.ts";
import { commandText, git, gitOk, runBounded, shellCommand, withPipefail } from "../core/run.ts";
import { type FileClass, type Pkg, type Selection, classify, fullSelection, select, selectionLine, treeAt } from "../core/select.ts";
import { IS_WIN, fail, fmtLimit, isInside, native, nowIso, parseDurationSec } from "../core/util.ts";
import { verifyLines } from "../core/verifystate.ts";

export const HELP = `vixtab gate — the selective merge gate (config merge.select) outside a merge, and the gate runs going on

  gate --explain [<id>] [-- <test command…>]
                         print, running nothing, what ticket <id>'s worktree (or the current worktree) would run against
                         main (fetched): each changed file and how it counts (full, owners, package, ignore, no package,
                         unknown), the selection with its reason, and the command. For tuning the globs of merge.select
  gate --full [--no-heavy] [--test-timeout <dur>] [-- <test command…>]
                         the full test command (default: the config's test) on main as fetched, in a temporary worktree
                         (the config's setup runs there first), through a heavy slot of this machine like a merge's
                         tests. Red: the tests' exit code (124: timed out). The worktree is removed afterwards. vixtab
                         verify does this for the project's own tests after merges, and finds the commit that broke one
  gate status [--json]   every gate run of this project now (the merge worker's batch, gate --full): its phase, step i/n,
                         elapsed and expected rest; then the tickets handed over and those that came back, and
                         whether main is verified (vixtab verify)

merge.select in vixtab.config.json (absent: every merge runs the whole test command):
  ignore          globs (repo-relative) of files that need no tests: a change of only these runs none, or the docs command
  docs            command for such a change (bash, pipefail)
  full            globs: a changed file here (root config, lockfile, shared tooling) runs the full test command
  workspace       folder of a bun / npm / pnpm workspace root and/or a Cargo workspace root ("." for the repository root):
                  a change inside a package or crate tests it and every one that depends on it; its Cargo.toml and
                  Cargo.lock count as full
  owners          { "<glob>": ["<package>", …] }: files outside the packages that these packages' tests read
  affected        command run for affected packages instead of test; {packages} = their names, shell-quoted;
                  {packages:<prefix>} = each name after <prefix> ({packages:-p} → -p a -p b)
Each changed file counts by the first rule it meets: full, owners, inside a package (also a file that matches ignore), ignore,
else full. The tests get VIXTAB_SELECTION (full | affected | docs), VIXTAB_AFFECTED_PACKAGES and VIXTAB_AFFECTED_DIRS.`;

const LABEL: Record<FileClass["as"], string> = {
  full: "full", owners: "owners", package: "package", ignore: "ignore", "no-package": "no package", unknown: "unknown", unread: "unread",
};
const NOTE: Partial<Record<FileClass["as"], string>> = {
  "no-package": "in the workspace folder, in no package or owners glob",
  unknown: "in no glob, outside the workspace",
  unread: "the workspace could not be read",
};
const MAX_FILES = 200;

/** The tests as a merge runs them (mergeTestsOf): the command after `--`, else the project's `tests` steps, else `test`. */
const testsOf = (c: Config, a: Args) => mergeTestsOf(c, a.rest);

/** "5 packages (3 from package.json, 2 Cargo crates)". */
function workspaceMakeup(pkgs: Pkg[]): string {
  const cargo = pkgs.filter((p) => p.cargo).length, js = pkgs.length - cargo;
  const n = `${pkgs.length} package${pkgs.length === 1 ? "" : "s"}`;
  if (!cargo) return `${n} (package.json)`;
  return js ? `${n} (${js} from package.json, ${cargo} Cargo crate${cargo === 1 ? "" : "s"})` : `${n} (Cargo crates)`;
}

async function explain(c: Config, id: string | undefined, a: Args): Promise<void> {
  const { test, cache } = testsOf(c, a);
  const W = id ? worktreeOf(c, requireId(c, id)) : worktreeRoot();
  if (!existsSync(W)) fail(`no worktree ${native(W)} (claim the ticket first)`, 2);
  const cfg = c.merge.select;
  if (!cfg) {
    const runs = cache?.kind === "steps" ? "the steps of tests through the test cache (vixtab test --explain lists what would run)" : `the whole test command${test.length ? ` (${commandText(withPipefail(test))}, skipped on a tree already green)` : ""}`;
    console.log(`merge.select is not set${c.configFile ? ` in ${native(c.configFile)}` : ""}: every merge runs ${runs}.`);
    return;
  }
  const f = fetchMain(c);
  if (f.code !== 0) console.log(`Warning: git fetch ${c.remote} ${c.branch} failed — compared with the last fetched ${mainRef(c)}.`);
  const base = gitOk(W, "merge-base", mainRef(c), "HEAD").trim();
  const branch = git(W, "rev-parse", "--abbrev-ref", "HEAD").out.trim();
  const files = changedNames(W, base);
  console.log(`${id ?? "This worktree"}: ${native(W)}${branch && branch !== "HEAD" ? `, branch ${branch}` : ""} — ${files.length} changed file(s) against ${mainRef(c)} (merge base ${base.slice(0, 10)})`);
  let natural: Selection;
  try {
    const tree = treeAt(W), { files: shown, pkgs } = classify(cfg, files, tree);
    for (const x of shown.slice(0, MAX_FILES)) {
      const more = x.pkgs ? ` → ${x.pkgs.join(", ")}` : NOTE[x.as] ? `  (${NOTE[x.as]})` : "";
      console.log(`  ${LABEL[x.as].padEnd(11)} ${x.file}${more}`);
    }
    if (shown.length > MAX_FILES) console.log(`  … and ${shown.length - MAX_FILES} more`);
    if (pkgs) console.log(`  workspace ${cfg.workspace || "."}: ${workspaceMakeup(pkgs)}`);
    natural = select(cfg, files, tree);
  } catch (e) {
    natural = fullSelection(`selection failed: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
  }
  console.log(selectionLine(natural));
  if (natural.kind === "affected") {
    const deps = natural.packages.filter((p) => !natural.changed.includes(p));
    console.log(`  changed packages: ${natural.changed.join(", ")}; packages that depend on them: ${deps.length ? deps.join(", ") : "none"}`);
  }
  if (natural.kind === "docs" || (natural.kind !== "skip" && cache?.kind !== "steps")) {
    const cmd = selectedCommand(c, test, natural);
    console.log(cmd.length ? `  would run: ${commandText(withPipefail(cmd))}` : "  would run: nothing — no test command (config test, or after --)");
  } else if (natural.kind !== "skip")
    console.log(`  would run: the steps of tests through the test cache (${c.tests!.steps.map((s) => s.name).join(", ")}): only the units not green on identical inputs — vixtab test --explain lists them`);
  for (const l of c.ignored) console.log(`Note: ${l}.`);
  const now = selectionOf(c, W, base);
  if (now && now.reason !== natural.reason) console.log(`A merge now: ${selectionLine(now)}`);
}

/** Remove the gate's temporary worktree: what runs inside stopped, git's record and the folder gone. */
async function removeTree(c: Config, W: string): Promise<void> {
  if (isInside(process.cwd(), W)) process.chdir(c.repo);
  const ps = processesInside(W);
  if (ps.length) await stopPids(ps.map((p) => p.pid));
  git(c.repo, ...(IS_WIN ? ["-c", "core.longpaths=true"] : []), "worktree", "remove", "--force", W);
  const left = await deleteTree(W);
  git(c.repo, "worktree", "prune");
  if (!left.gone) console.log(stayedWarning(W, left, "Close what holds them, then delete the folder."));
}

async function fullRun(c: Config, a: Args): Promise<void> {
  const { test, cache } = testsOf(c, a);
  if (!test.length && cache?.kind !== "steps") fail("no test command: set test (or tests) in the config, or give one after --", 2);
  const limit = str(a, "test-timeout");
  const timeoutSec = limit === undefined ? c.merge.testTimeoutSec : parseDurationSec(limit);
  if (timeoutSec === null) fail(`--test-timeout ${limit}: not a duration (45m, 2h, 900s, a number of seconds, 0 = none)`, 2);
  const heavy = has(a, "no-heavy") ? false : c.merge.heavy;
  fetchMainOk(c, c.repo, "Nothing was run.");
  const main = mainAt(c);
  const W = join(c.home, `gate-${process.pid}-${Date.now().toString(36)}`);
  gitOk(c.repo, "worktree", "add", "-q", "--detach", W, main);
  const note = cache?.kind === "steps" ? `the steps of tests (${cache.steps.map((s) => s.name).join(", ")})` : commandText(withPipefail(test));
  const p = progress(c, { kind: "gate", label: "full", worktree: W, note: note.slice(0, 200) });
  try {
    console.log(`Full run of ${mainRef(c)} (${main.slice(0, 10)}) in ${native(W)}`);
    if (c.setup) {
      p.phase("setup");
      console.log(`== Setup: ${c.setup}`);
      const r = await runBounded(shellCommand(c.setup), W, process.env, false, timeoutSec! * 1000, {}, undefined, { room: { paths: writesTo(c, W), took: readTook(c) } });
      if (r.noRoom) throw new NoRoomError(r.noRoom, "nothing recorded", r.code, "The setup did not finish");
      if (r.timedOut || r.code !== 0) fail(`Setup ${r.timedOut ? `timed out after ${fmtLimit(timeoutSec!)}` : `failed (exit ${r.code})`} — nothing recorded.`, r.timedOut ? TEST_TIMEOUT_EXIT : r.code || 1);
    }
    const sel = c.merge.select ? fullSelection("vixtab gate --full") : null;
    const t0 = Date.now();
    const { code, timedOut, waitedMs, red, failed, outOfMemory } = await gateRun(c, W, test, { phase: "pre", base: main, timeoutSec: timeoutSec!, selection: sel }, `full run of ${c.branch}`, {
      heavy, progress: p, phase: "tests-full", expectedMs: lastFullRun(c)?.ms ?? null, cache, forced: true,
    });
    if (timedOut) fail(`Tests timed out after ${fmtLimit(timeoutSec!)} on ${main.slice(0, 10)} — nothing recorded.`, TEST_TIMEOUT_EXIT);
    if (outOfMemory && !failed?.length) fail(`${NO_MEMORY} — ${outOfMemory}: ${main.slice(0, 10)}, nothing recorded.`, code);
    if (code !== 0) fail(`Tests failed (exit ${code}) on ${main.slice(0, 10)} — nothing recorded.`, code);
    if (red?.length) fail(`Tests failed (known to be red on ${c.branch}: ${red.join("; ")}) on ${main.slice(0, 10)} — nothing recorded.`);
    recordFullRun(c, { at: nowIso(), sha: main, ms: Date.now() - t0 - (waitedMs ?? 0) });
    console.log(`Green: every test of ${c.branch} ${main.slice(0, 10)}.`);
  } catch (e) {
    p.end(resultOfError(e), errorLine(e));
    throw e;
  } finally {
    p.end();
    await removeTree(c, W);
  }
}

/** The project's gate runs now, one line each, then what was handed over to the merge worker and what came back. */
function gateStatus(c: Config, a: Args): void {
  const now = Date.now(), runs = projectProgress(c).filter((r) => r.kind === "merge" || r.kind === "gate" || r.kind === "verify");
  const bar = !has(a, "json") && barsOn(); // JSON keeps the words
  const lines = runs.map((r) => ({ record: r, line: `${nameOf(r)} ${r.kind}: ${gateLine(r, now, { bar })}` }));
  if (has(a, "json")) return void console.log(JSON.stringify({ runs: lines.map((x) => ({ ...x.record, line: x.line })), merges: handoverLines(c, now), main: verifyLines(c) }, null, 1));
  console.log(lines.length ? lines.map((x) => x.line).join("\n") : "no gate run going on in this project");
  for (const l of [...handoverLines(c, now), ...verifyLines(c)]) console.log(l);
}

export const OPTIONS: Options = {
  "": "--explain[=<id>] --full [--no-heavy --test-timeout <dur>]",
  status: "--json",
};

export async function gate(argv: string[]): Promise<void> {
  const a = parseArgs(argv, specOf(argv, OPTIONS));
  const c = loadConfig();
  if (a._[0] === "status" && !has(a, "explain") && !has(a, "full")) return gateStatus(c, a);
  if (has(a, "explain") === has(a, "full")) fail(`vixtab gate needs --explain [<id>], --full or status\n\n${HELP}`, 2);
  if (has(a, "explain")) {
    const v = a.flags.explain;
    return explain(c, typeof v === "string" ? v : a._[0], a);
  }
  return fullRun(c, a);
}
