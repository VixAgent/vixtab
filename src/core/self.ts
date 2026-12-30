// How to invoke this very program again (child processes, generated config): the compiled binary, or `bun src/cli.ts` in dev.
import { statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { IS_WIN, norm } from "./util.ts";

/** Asked for as this program starts: later, after an upgrade has renamed its file, Linux answers with the new name of the old one. */
const PROGRAM = process.execPath;
export const isCompiled = () => !/^bun(\.exe)?$/i.test(basename(PROGRAM));
/**
 * What VixTab is compiled with (scripts/build.ts). Bun reads .env and bunfig.toml of the current folder into every program that runs on it, unless told
 * not to: a repository could change VixTab's settings and what its git does, and run code in it (preload). What the project's own commands get: dotenv.ts.
 */
export const COMPILED_WITH = ["--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"];
/** Bun with a bunfig.toml that has nothing in it, in place of the one in the current folder. */
export const NO_BUNFIG = `--config=${IS_WIN ? "NUL" : "/dev/null"}`;
/** Run from source, Bun is told the same. */
export function selfArgv(): string[] {
  return isCompiled() ? [PROGRAM] : [PROGRAM, "--no-env-file", NO_BUNFIG, norm(resolve(join(import.meta.dir, "..", "cli.ts")))];
}
/** The file that is this build of VixTab: the installed program; run from source, src/cli.ts. */
export const buildFile = () => selfArgv().at(-1)!;
/** The build that is there now, told from others by its file's size and time; null: none, as for a moment while it is replaced. */
export function buildNow(): string | null {
  try {
    const s = statSync(buildFile());
    return `${s.size} ${s.mtimeMs}`;
  } catch {
    return null;
  }
}
/** The build that this process is of. */
export const BUILD = buildNow();
/** The internal command that starts a run in its processor group (ingroup.ts): _in-group <group> <command …>. */
export const IN_GROUP = "_in-group";
/** The same as one shell-safe command line (for config files). */
export const selfLine = () => selfArgv().map((x) => (/[\s"'$\\]/.test(x) || IS_WIN ? JSON.stringify(norm(x)) : x)).join(" ");
