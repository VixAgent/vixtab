// vixtab init — add VixTab to a repository: the private board in <home>/board and <home>/vixtab.config.json. Nothing is committed
// in the project.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { boardDir, createBoard, isLegacy, legacyNotice, syncBoard } from "../core/boardstore.ts";
import { defaultHome, findRepo, loadConfig } from "../core/config.ts";
import { ensureSkillsFor } from "../core/skills.ts";
import { type TestDetection, detectSetup, detectTests, detectionLines } from "../core/testdetect.ts";
import { Tree } from "../core/testcache.ts";
import { native } from "../core/util.ts";

export const HELP = `vixtab init [--test "<command>"]

Creates the private ticket board in <home>/board: a local git repository with README.md (protocol + ticket table) and
TEMPLATE.md that is never pushed; its history records every claim, question, answer and status change. Also creates
<home>/vixtab.config.json, unless the repository has its own vixtab.config.json (that one is used, as before).
<home> is <parent>/<repo>.vixtab next to the repository (VIXTAB_HOME overrides). Nothing is committed in the project.

The new config gets as "setup" the install command of the lockfile at the repository root (bun.lock, bun.lockb:
bun install --frozen-lockfile; package-lock.json: npm ci; pnpm-lock.yaml, yarn.lock: <manager> install --frozen-lockfile;
none: empty), and init prints it: new worktrees are set up with it.

The new config gets a "tests" step for the test runner found at the repository root, and init prints it: bun test, vitest
(both per file, with a JUnit report and "split": "auto") or cargo test (one unit). vixtab test and ticket merge run it, and
skip what already passed on identical inputs. Another runner, or none: no step, and a line that says how to add one.
--test "<command>" writes that command as "test" instead, and nothing is detected. An existing config is never changed.
--push is accepted and ignored: the board used to be committed onto the main branch.`;

export const OPTIONS: Options = {
  "": "--test <command> (--push) (--board <folder>)",
};

export async function init(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  if (has(a, "push")) console.log("Note: --push is not needed any more: the board is private now, nothing is committed in the project.");
  const repo = findRepo();
  let c = loadConfig();
  syncBoard(c);
  if (isLegacy(c, true)) {
    // Creating a private board now would leave the tickets on main behind: the migration moves them.
    console.log(`Already initialized: ${legacyNotice(c)}.`);
    for (const n of ensureSkillsFor(repo)) console.log(n);
    return;
  }
  const created: string[] = [];
  let tests: TestDetection | null = null;
  let setup: ReturnType<typeof detectSetup> = null;
  if (!c.configFile) {
    const home = defaultHome(repo), file = join(home, "vixtab.config.json");
    const test = str(a, "test");
    try {
      setup = detectSetup(new Tree(repo));
    } catch {} // no file list: no setup, and the tests line below says what failed
    if (test === undefined)
      try {
        tests = detectTests(repo);
      } catch (e) {
        tests = { found: [], none: `the check failed: ${String((e as Error)?.message ?? e).split("\n")[0]}` };
      }
    const steps = tests?.found.map((f) => f.step) ?? [];
    const cfg = { branch: "main", test: test ?? "", ...(steps.length ? { tests: { steps } } : {}), setup: setup?.run ?? "", ports: { base: 4000 }, hotFiles: [] as string[] };
    mkdirSync(home, { recursive: true });
    if (!existsSync(file)) writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
    created.push(native(file));
    c = loadConfig();
  }
  if (createBoard(c)) created.push(`${native(boardDir(c))} (README.md, TEMPLATE.md)`);
  console.log(created.length ? `Created: ${created.join(", ")}` : "Already initialized (nothing created).");
  console.log(`  board  : ${native(boardDir(c))}   (private: a local git repository, never pushed)`);
  console.log(`  config : ${native(c.configFile!)}`);
  if (setup) console.log(`  setup  : ${setup.run}   (${setup.from}): run in each new worktree`);
  if (tests) for (const l of detectionLines(tests)) console.log(l);
  for (const n of ensureSkillsFor(repo)) console.log(n);
}
