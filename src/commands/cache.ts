// vixtab cache — the incremental-test store (src/core/testcache.ts) for one command of a project's own gate script, and a look
// into the store.
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { STEP_NAME, loadConfig } from "../core/config.ts";
import { fmtDuration } from "../core/format.ts";
import { TestStore, cacheRun, recordOrigin, storeDir } from "../core/testcache.ts";
import { commandAfterDashes, withPipefail } from "../core/run.ts";
import { native } from "../core/util.ts";

export const HELP = `vixtab cache run --name <step> [--inputs <glob> [<glob>…]] [--step <i>/<n>] -- <command…>
vixtab cache show [--name <step>] [--limit <n>] [--json]
vixtab cache clear --name <step> | --all

run    runs the command unless it is already green on identical inputs: key = hash of the name, the command, the programs it
       starts (their versions and files; a script is never started for it), the platform, the folder it runs in and the
       contents of the files matching the inputs (none given: every tracked and untracked-not-ignored file). Green before ⇒
       prints "cached green: <name> (T-035 locked, 2h ago)" and exits 0 without running; else exits with the command's code, and records the run only when it is green. It takes no heavy slot of its
       own (it runs inside its caller's). Prints "::vixtab-step-done <name> <seconds> cached|ok|fail", and
       "::vixtab-step <i>/<n> <name>" first when --step is given. Without "--", --inputs takes one glob (repeat it) and the
       first other word starts the command.
show   the green records of this project, newest first: age, ticket, phase, run time, name (default the newest 50; 0 = all)
clear  remove the records of one step name, or all of them
The store is <home>/test-cache/, shared with vixtab test and by every worktree of the project. The command is an argv
(-- bun run lint) or one quoted line (-- "bun run lint && bun run check"), run by bash with pipefail.`;

/** --name, --step, --inputs (several values up to the next flag when "--" follows; one per --inputs without it), the command. */
export function parseCacheRun(argv: string[]): { name?: string; step?: string; inputs: string[] | null; rest: string[] } {
  const dash = argv.indexOf("--");
  const head = dash < 0 ? argv : argv.slice(0, dash);
  const out: { name?: string; step?: string; inputs: string[] | null; rest: string[] } = { inputs: null, rest: dash < 0 ? [] : argv.slice(dash + 1) };
  for (let i = 0; i < head.length; i++) {
    const a = head[i], eq = /^--(name|step|inputs)=(.*)$/.exec(a);
    if (eq) {
      if (eq[1] === "inputs") (out.inputs ??= []).push(eq[2]);
      else out[eq[1] as "name" | "step"] = eq[2];
    } else if (a === "--name" || a === "--step") out[a.slice(2) as "name" | "step"] = head[++i];
    else if (a === "--inputs") {
      out.inputs ??= [];
      if (dash < 0) out.inputs.push(head[++i]);
      else while (i + 1 < head.length && !head[i + 1].startsWith("--")) out.inputs.push(head[++i]);
    } else if (dash < 0) {
      out.rest = head.slice(i);
      break;
    } else throw new Error(`unexpected '${a}' before "--"`);
  }
  if (out.inputs) out.inputs = out.inputs.filter((g) => g !== undefined && g.trim() !== "");
  return out;
}

export const OPTIONS: Options = {
  run: "--name <step> --inputs <glob> --step <i/n> <command…>",
  show: "--name <step> --limit <n> --json",
  clear: "--name <step> --all",
};

export async function cache(argv: string[]): Promise<void> {
  const [sub, ...args] = argv;
  if (sub === "run") {
    let p: ReturnType<typeof parseCacheRun>;
    try {
      p = parseCacheRun(args);
    } catch (e) {
      return void ((process.exitCode = 2), console.error(`${(e as Error).message}\n\n${HELP}`));
    }
    if (!p.name || !STEP_NAME.test(p.name)) return void ((process.exitCode = 2), console.error(`--name must be a step name of letters, digits and . _ : @ / + - (no spaces), got '${p.name ?? ""}'`));
    if (p.step !== undefined && !/^\d+\/\d+$/.test(p.step)) return void ((process.exitCode = 2), console.error(`--step must look like 2/5, got '${p.step}'`));
    if (!p.rest.length) return void ((process.exitCode = 2), console.error(`no command given\n\n${HELP}`));
    if (p.inputs && !p.inputs.length) return void ((process.exitCode = 2), console.error(`--inputs needs at least one glob`));
    const c = loadConfig();
    const cmd = withPipefail(commandAfterDashes(p.rest));
    process.exitCode = await cacheRun(c, { name: p.name, inputs: p.inputs, cmd, label: p.rest.length === 1 ? p.rest[0] : JSON.stringify(p.rest), progress: p.step });
    return;
  }
  if (sub === "show") {
    const a = parseArgs(args, OPTIONS.show);
    const c = loadConfig(), store = new TestStore(storeDir(c)), name = str(a, "name");
    const all = store.list().filter((r) => !name || r.step === name);
    if (has(a, "json")) return void console.log(JSON.stringify(all, null, 2));
    const limit = str(a, "limit") === undefined ? 50 : Number(str(a, "limit"));
    const shown = limit > 0 ? all.slice(0, limit) : all;
    console.log(`test cache of this project (${native(store.dir)}): ${all.length} green ${all.length === 1 ? "record" : "records"}${name ? ` of ${name}` : ""}${shown.length < all.length ? `, the newest ${shown.length}` : ""}`);
    const now = Date.now();
    for (const r of shown) {
      const age = `${fmtDuration(now - Date.parse(r.at))} ago`.padEnd(12);
      console.log(`  ${age} ${recordOrigin(r).padEnd(20)} ${`${(r.ms / 1000).toFixed(1)}s`.padStart(8)}  ${r.step}${r.unit ? ` ${r.unit}` : ""}`);
    }
    return;
  }
  if (sub === "clear") {
    const a = parseArgs(args, OPTIONS.clear);
    const name = str(a, "name");
    if (!name && !has(a, "all")) return void ((process.exitCode = 2), console.error(`vixtab cache clear needs --name <step> or --all\n\n${HELP}`));
    const c = loadConfig(), store = new TestStore(storeDir(c));
    const n = store.clear(has(a, "all") ? undefined : name);
    console.log(`removed ${n} green ${n === 1 ? "record" : "records"}${has(a, "all") ? "" : ` of ${name}`} from ${native(store.dir)}`);
    return;
  }
  console.log(HELP);
  if (sub && sub !== "help") process.exitCode = 2;
}
