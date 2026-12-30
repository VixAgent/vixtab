// The variables of a project's .env files, for the project's own commands (test steps, setup, what stands after `--`) and nothing else.
//   Bun reads .env, .env.local and so on of the current folder into every program that runs on it. VixTab is built without that (scripts/build.ts): a
// repository must not be able to change VixTab's settings or what its git does. But a command that VixTab starts has always got those variables too, and a
// project whose runner does not read .env by itself may need them. So they are read here, only when such a command starts, and by Bun itself, for which this
// program is started once more: quotes, ${other} variables, which file wins and what NODE_ENV picks stay Bun's to say.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Env, spawnOwnSync } from "./program.ts";
import { NO_BUNFIG } from "./self.ts";
import { IS_WIN, native, pathKey } from "./util.ts";

/** The folder that VixTab was started in. */
const STARTED_IN = process.cwd();
/** The files that Bun reads. */
const FILES = /^\.env(?:\.(?:development|production|test))?(?:\.local)?$/;
/** How long the answer may take: about 100 times what it takes. */
const ANSWER_MS = 10_000;
const nameKey = (name: string) => (IS_WIN ? name.toUpperCase() : name);

/** Which of them `folder` has. */
export function envFiles(folder: string = STARTED_IN): string[] {
  try {
    return readdirSync(folder).filter((n) => FILES.test(n)).sort();
  } catch {
    return [];
  }
}

const read = new Map<string, { seen: string; vars: Record<string, string> }>();
/** What the .env files of `folder` add to the environment of this process. Read again only when one of them is another. */
function variables(folder: string): Record<string, string> {
  const files = envFiles(folder);
  if (!files.length) return {};
  const seen = files.map((n) => ((s) => `${n} ${s?.size} ${s?.mtimeMs}`)(statSync(join(folder, n), { throwIfNoEntry: false }))).join("\n");
  const key = pathKey(folder), known = read.get(key);
  if (known?.seen === seen) return known.vars;
  let vars: Record<string, string> = {};
  try {
    const r = spawnOwnSync([process.execPath, NO_BUNFIG, "-e", "process.stdout.write(JSON.stringify(process.env))"], {
      cwd: folder, env: { ...process.env, BUN_BE_BUN: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: ANSWER_MS,
    });
    if (r.exitCode !== 0) throw new Error(r.exitedDueToTimeout ? `no answer in ${ANSWER_MS / 1000} s` : r.stderr.toString().trim().split("\n")[0] || `exit ${r.exitCode}`);
    const mine = new Set(Object.keys(process.env).map(nameKey));
    vars = Object.fromEntries(Object.entries<string>(JSON.parse(r.stdout.toString())).filter(([k]) => !mine.has(nameKey(k)) && !/^(?:VIXTAB_|BUN_BE_BUN$)/i.test(k)));
  } catch (e) {
    console.error(`vixtab: the project's commands do not get the variables of ${files.join(", ")} in ${native(folder)}: ${(e as Error).message}`);
  }
  read.set(key, { seen, vars });
  return vars;
}

/**
 * `env` for a command of the project that starts in `cwd`: with the variables of the .env files there and of those in the folder that VixTab was started in;
 * where both have one, that of the command's folder. What `env` names stays as it is. Without VIXTAB_*: VixTab's settings come from the person, in whatever
 * VixTab the command may start too.
 */
export function projectEnv(env: Env, cwd: string = STARTED_IN): Env {
  const vars = { ...variables(STARTED_IN), ...(pathKey(cwd) === pathKey(STARTED_IN) ? {} : variables(cwd)) };
  if (!Object.keys(vars).length) return env;
  const has = new Set(Object.keys(env).map(nameKey));
  return { ...Object.fromEntries(Object.entries(vars).filter(([k]) => !has.has(nameKey(k)))), ...env };
}
