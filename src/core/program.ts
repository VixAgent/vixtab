// Every process that VixTab starts begins here, and every program that it looks for by name is found here: nothing else in src/ calls Bun.spawn,
// Bun.spawnSync or Bun.which (test/program.test.ts).
//   Windows looks for a program that is started by its name in the current folder first, before the PATH: a git.exe in a repository would be run by any
// question about that repository. So a name becomes the full path of the file that the PATH names before the start, or the start fails and says so.
//   What VixTab starts for itself is looked for in the absolute folders of the PATH alone. An entry like `.`, or an empty one on Linux, names whatever folder
// VixTab happens to stand in: it is passed by, and not handed on, as git looks for its `sh` there too. A command of the project (theirs) is looked for as
// its PATH says, from the folder it starts in.
//   A full path does not do for a batch file (the launchers of npm, VS Code's `code`): cmd.exe runs it, and looks for what it names in the current folder
// first too, see `made`; and it reads the arguments as a line of its own language, see `batchStart`.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";
import { IS_WIN, VixError } from "./util.ts";

export type Env = Record<string, string | undefined>;

/** The PATH in `env`, whatever the case of its name on Windows; what `env` does not have, a start takes from this process. */
export function pathOf(env: Env): string {
  const name = IS_WIN ? Object.keys(env).find((k) => /^path$/i.test(k) && env[k] !== undefined) : "PATH";
  return (name && env[name]) ?? process.env.PATH ?? "";
}
/** Its entries. Windows allows quotes around one, and an empty one (a `;` too many) names nothing there. */
export const entries = (PATH: string) => (IS_WIN ? (PATH.match(/(?:"[^"]*"|[^;"])+/g) ?? []).map((d) => d.replaceAll('"', "").trim()).filter(Boolean) : PATH ? PATH.split(":") : []);
/** Does it name the same folder wherever it is read? Not `.`, nor \tools and C:tools, which depend on the current drive and its folder. */
const fixed = (folder: string) => (IS_WIN ? /^(?:[a-z]:[\\/]|[\\/]{2})/i : /^\//).test(folder);
/** The entries of the PATH that VixTab passes by for its own programs, as they stand there ("" on Linux: an empty one). */
export const passedBy = (env: Env = process.env): string[] => [...new Set(entries(pathOf(env)).filter((d) => !fixed(d)))];

/** The file that the PATH of `env` names for `name`, as a full path, or null. `cwd`: relative entries count, from that folder. */
export function which(name: string, env: Env = process.env, cwd?: string): string | null {
  const all = entries(pathOf(env)), folders = cwd === undefined ? all.filter(fixed) : all.map((d) => resolve(cwd, d));
  return folders.length ? Bun.which(name, { PATH: folders.join(IS_WIN ? ";" : ":") }) : null;
}

function notFound(name: string, env: Env, cwd: string, theirs: boolean): Error {
  const left = theirs ? [] : passedBy(env), here = theirs && IS_WIN ? Bun.which(name, { PATH: resolve(cwd) }) : null;
  const more = here ? `; the one in the folder it starts in is started as .\\${name}` : left.length ? `; VixTab does not look in ${left.map((d) => JSON.stringify(d)).join(", ")} of the PATH, which depends on the current folder` : "";
  return new VixError(`Executable not found in $PATH: "${name}"${more}`, 127);
}

/** `env` without the entries of its PATH that are passed by. */
function clean(env: Env): Env {
  if (!passedBy(env).length) return env;
  const rest = Object.entries(env).filter(([k]) => (IS_WIN ? k.toUpperCase() : k) !== "PATH");
  return { ...Object.fromEntries(rest), PATH: entries(pathOf(env)).filter(fixed).map((d) => (IS_WIN && d.includes(";") ? `"${d}"` : d)).join(IS_WIN ? ";" : ":") };
}

/** The folder for a start of VixTab's own that depends on none: the person's home folder. */
const elsewhere = () => (existsSync(homedir()) ? homedir() : parse(process.cwd()).root);

/** A Windows tool by its full path, whatever the PATH names first. */
export const system32 = (exe: string) => join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", exe);

/** What Windows hands to cmd.exe. It does not see dots and spaces at the end of a file's name. */
const BATCH = /(\.(?:cmd|bat))[. ]*$/i;
/**
 * The start of a batch file: 1 line for cmd.exe, in which the file and each argument are written by the same rule, so that they arrive as they were given
 * and nothing in them is a command. All characters between double quotes stand for themselves, but for these:
 *   %  would start the name of a variable: %cd:~,% behind it, which is always empty, keeps it from meeting the next one;
 *   "  ends the quotes. Written twice it would be safe, but programs read that in 2 ways, and by 1 of them the argument ends there: refused;
 *   a line end or a NUL ends the line: refused.
 * Backslashes before the closing quote are doubled, as every program reads them. Plain words go without quotes, for batch files that compare %1 with one.
 * /s: the outer quotes, and no others, are taken off. /d: no AutoRun commands. /e:on, /v:off: what this machine has set does not count, %cd:~,% needs the
 * first, and `!` is a character like any other with the second.
 *   What a batch file does with its arguments beyond handing them on (`call` reads % and ^ once more, %~1 takes the quotes off) is its own.
 */
function batchStart(name: string, file: string, args: string[]): string[] {
  const words = [file, ...args].map((s, i) => {
    const at = s.search(/["\0\r\n]/), what = s[at] === '"' ? "a double quote" : s[at] === "\0" ? "a NUL" : "a line end";
    if (at >= 0) throw new VixError(`${i ? `argument ${i}` : "the path"} of ${JSON.stringify(name)} has ${what} after ${JSON.stringify(s.slice(0, at))}: a batch file cannot be given one`, 2);
    if (i && /^[\w#$*+\-./:?@\\]*[\w#$*+\-./:?@]$/.test(s)) return s;
    return `"${s.replaceAll("%", "%%cd:~,%")}${/\\*$/.exec(s)![0]}"`;
  });
  return [system32("cmd.exe"), "/d", "/e:on", "/v:off", "/s", "/c", `"${words.join(" ")}"`];
}

type Options = { cwd?: string | URL; env?: Env; argv0?: string; windowsVerbatimArguments?: boolean };
/**
 * The start as it is made. A program of VixTab's own whose caller names no folder depends on none: it starts in the home folder, as launchers that keep
 * several versions of a tool take the one that the files of the current folder name. A batch file that has to start in a certain folder: cmd.exe is told
 * not to look there, by a variable that everything below it gets too (`code`, which opens a window that lives on, is not one of these).
 */
function made(argv: string[], o: Options, theirs: boolean): [string[], Options] {
  const [name, ...args] = argv, env = o.env ?? process.env, cwd = String(o.cwd ?? process.cwd());
  const placed = o.cwd !== undefined || theirs || name === process.execPath;
  const file = /[\\/]|^[a-z]:/i.test(name) ? (placed ? name : resolve(name)) : which(name, env, theirs ? cwd : undefined);
  if (!file) throw notFound(name, env, cwd, theirs);
  const given = theirs || file === process.execPath ? env : clean(env); // another VixTab starts commands of the project
  if (given !== env) o = { ...o, env: given };
  if (!placed) o = { ...o, cwd: elsewhere() };
  if (!IS_WIN) return [[file, ...args], file === name ? o : { argv0: name, ...o }]; // a program may go by the name it was started with
  const path = resolve(cwd, file).replace(BATCH, "$1"), batch = BATCH.test(file) && existsSync(path); // one that is not there: the start says so
  if (!theirs && placed && (batch || /[\\/]cmd\.exe$/i.test(file))) o = { ...o, env: { ...given, NoDefaultCurrentDirectoryInExePath: "1" } };
  return batch ? [batchStart(name, path, args), { ...o, windowsVerbatimArguments: true }] : [[file, ...args], o];
}

/** Bun.spawn for what VixTab starts for itself. */
export const spawnOwn = ((argv: string[], o: Options = {}) => Bun.spawn(...(made(argv, o, false) as [string[], {}]))) as typeof Bun.spawn;
/** Bun.spawnSync for the same. */
export const spawnOwnSync = ((argv: string[], o: Options = {}) => Bun.spawnSync(...(made(argv, o, false) as [string[], {}]))) as typeof Bun.spawnSync;
/** Bun.spawn for a command of the project: a test step, its setup, what stands after `--`. */
export const spawnTheirs = ((argv: string[], o: Options = {}) => Bun.spawn(...(made(argv, o, true) as [string[], {}]))) as typeof Bun.spawn;
