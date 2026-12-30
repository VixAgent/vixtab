// Windows: git and Git Bash are started directly, not through the launchers of Git for Windows.
//   The git.exe that the PATH mostly names (Git\cmd), and Git\bin\bash.exe, are small programs that set a few variables, start the real program and wait
// for it: 1 more process, and about as much time again, for each start. The program behind one is started here with the environment that the launcher would
// give it, so that hooks, credential helpers, ssh, LFS, aliases, an editor, a pager and a project's own commands find what they found before.
//   What a launcher sets is read in its source (git-wrapper.c: setup_environment, maybe_read_config) and is in `given`. That this holds for the one that is
// installed is not taken for granted: it is asked once, and so is its program, started directly (ask). Only when a program inside gets the same environment
// from both, variable by variable, is it started directly from then on. Whatever else the PATH names (a shim, a script, another git) is started as it is.
//   Only here, at the start itself, is one put in place of the other: a command as it is planned, recorded, keyed or shown keeps the launcher.
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { prefsDir } from "./prefs.ts";
import { type Env, spawnOwnSync, which } from "./program.ts";
import { IS_WIN, pathKey, writeAtomic } from "./util.ts";

export type Direct = { argv: string[]; env: Env };

/** The program behind a launcher. msystem: the value of MSYSTEM; exepath: it sets EXEPATH too. */
type Behind = { exe: string; msystem: string; exepath: boolean };
/** What is remembered of a file that was asked. file, exeFile: size and time of both; rule: RULE then; not: why it is started as it is. */
type Asked = { rule: number; file: string; not?: string; exeFile?: string } & Partial<Behind>;
/** Raise it when `given` or `ask` changes: every launcher is asked again. */
const RULE = 1;

const idOf = (file: string): string | null => {
  try {
    const s = statSync(file, { throwIfNoEntry: false });
    return s ? `${s.size} ${Math.round(s.mtimeMs)}` : null;
  } catch {
    return null;
  }
};

/** The variables that a launcher reads or sets. */
const ITS = new Set(["EXEPATH", "MSYSTEM", "PLINK_PROTOCOL", "HOME", "HOMEDRIVE", "HOMEPATH", "USERPROFILE", "PATH", "MSYS"]);
/** `env` by the names as Windows compares them; null: it has one of ITS twice (Path and PATH), and which of them counts is not said. */
function named(env: Env): Map<string, string> | null {
  const names = new Map<string, string>();
  for (const k of Object.keys(env)) {
    const name = k.toUpperCase();
    if (env[k] === undefined) continue;
    if (names.has(name) && ITS.has(name)) return null;
    names.set(name, k);
  }
  return names;
}

/**
 * The environment that the launcher `launcher` (its real path) gives the program `b` behind it when it is started with `env`, as its source has it, in the same
 * order. null: not to be told from here.
 */
export function given(env: Env, launcher: string, b: Pick<Behind, "msystem" | "exepath">): Env | null {
  const names = named(env), out = { ...env }, folder = dirname(launcher), top = dirname(folder);
  if (!names) return null;
  // What `env` does not say of these, Bun adds from its own before the launcher starts.
  const get = (name: string) => out[names.get(name) ?? name] ?? (/^(HOMEDRIVE|HOMEPATH|USERPROFILE|PATH)$/.test(name) ? process.env[name] : undefined);
  const set = (name: string, value: string) => void ((out[names.get(name) ?? name] = value), names.has(name) || names.set(name, name));
  const under = (at: string, sub: string) => `${at}${at.endsWith("\\") ? "" : "\\"}${sub}`;
  if (b.exepath) set("EXEPATH", folder);
  set("MSYSTEM", b.msystem);
  if (get("PLINK_PROTOCOL") === undefined) set("PLINK_PROTOCOL", "ssh");
  if (get("HOME") === undefined) {
    const drive = get("HOMEDRIVE"), path = get("HOMEPATH");
    if (path !== undefined && drive === undefined) return null; // a path on whatever drive the launcher is started from
    const home = path !== undefined && isHome(drive + path) ? drive + path : get("USERPROFILE");
    if (home !== undefined) set("HOME", home);
  }
  const front = `${under(top, `${b.msystem.toLowerCase()}\\bin`)};${under(top, "usr\\bin")};${get("HOME") ?? ""}`;
  set("PATH", `${under(front, "bin")};${get("PATH") ?? ""}`);
  for (const line of config(top)) set("MSYS", get("MSYS") === undefined ? line : `${line} ${get("MSYS")}`);
  return out;
}
/** Where a service runs, HOMEDRIVE and HOMEPATH name the system's own folder: that is no home. */
function isHome(path: string): boolean {
  try {
    return path.toLowerCase() !== `${process.env.SystemRoot}\\system32`.toLowerCase() && statSync(path).isDirectory();
  } catch {
    return false;
  }
}
/** The values of the MSYS= lines of the installation's etc\git-bash.config (its setup writes one for symbolic links and the like). */
function config(top: string): string[] {
  try {
    return readFileSync(join(top, "etc", "git-bash.config"), "latin1").split(/\r?\n/).flatMap((l) => (l.startsWith("MSYS=") ? [l.slice(5)] : []));
  } catch {
    return [];
  }
}

/** A text of the launcher's source, from its version of February 2021 on; the ones before have other rules. */
const SIGN = Buffer.from("BUG (fork bomb): %s", "utf16le");
const NO_LAUNCHER = "it is no launcher of Git for Windows";
/** How long an answer may take: about 50 times what it takes. Waited for once per file. */
const ANSWER_MS = 10_000;
/** What a program inside gets: `set` of Windows' own shell, as a line for a POSIX shell. */
const SET = '"$SYSTEMROOT/System32/cmd.exe" //d //c set';
/** What git and bash are asked: 1 line that says which program answers, then the environment. */
const PROBE = {
  git: ["-c", `alias.vixtab-probe=!git --exec-path && ${SET}`, "vixtab-probe"],
  bash: ["-c", `read -r exe < /proc/$$/winexename; echo "$exe"; ${SET}`],
};
/** How a launcher and its program are asked: the tests put something else in its place. */
export const asking = { sync: (cmd: string[], cwd: string, env: Env) => spawnOwnSync(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: ANSWER_MS }) };

/** What is behind the file `path`: it is started, then its program. */
function ask(path: string, env: Env): Omit<Asked, "rule" | "file"> {
  const launcher = realpathSync.native(path), top = dirname(dirname(launcher));
  if (!readFileSync(launcher).includes(SIGN)) return { not: NO_LAUNCHER };
  const kind = /^git\.exe$/i.test(basename(launcher)) ? "git" : "bash";
  // Only what they need: without what a launcher leaves as it is when it is set, so that it sets all it can, and without what is nobody's business here.
  const bare: Env = { ...Object.fromEntries(Object.entries(env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|HOMEDRIVE|HOMEPATH|USERPROFILE)$/i.test(k))), LC_CTYPE: "C.UTF-8" };
  const answer = (exe: string, e: Env) => {
    const r = asking.sync([exe, ...PROBE[kind]], top, e), [at, ...set] = r.stdout.toString().split(/\r?\n/);
    return r.exitCode === 0 && at && set.length ? { at: resolve(at.trim()), set: set.sort().join("\n") } : null;
  };
  const its = answer(launcher, bare), value = (name: string) => its!.set.split("\n").find((l) => l.toUpperCase().startsWith(`${name}=`))?.slice(name.length + 1);
  if (!its) return { not: "it did not answer" };
  const exe = kind === "git" ? resolve(its.at, "..", "..", "bin", "git.exe") : its.at, msystem = value("MSYSTEM"), exeFile = idOf(exe);
  if (!msystem || !exeFile || !within(path, { exe, msystem }) || pathKey(exe) === pathKey(launcher)) return { not: "its program is not in its installation" };
  const b: Behind = { exe, msystem, exepath: value("EXEPATH") !== undefined }, own = given(bare, launcher, b), same = own && answer(exe, own);
  if (!same) return { not: "its program did not answer" };
  return same.at === its.at && same.set === its.set ? { ...b, exeFile } : { not: "its program gets another environment from it than VixTab knows of" };
}

/** What this process knows of the files that it started. */
export const known = new Map<string, Asked>();
/** VIXTAB_LAUNCHERS for tests. */
const memory = () => process.env.VIXTAB_LAUNCHERS ?? join(prefsDir(), "launchers.json");
function remembered(): Record<string, Asked> {
  try {
    return JSON.parse(readFileSync(memory(), "utf8")) ?? {};
  } catch {
    return {};
  }
}
/** The file in which nothing can be kept: 1 try for each process, as writeAtomic takes 2 s to give up on a file that is read-only. */
let lost: string | null = null;
/** Keep `asked` for every later command, without the files that are gone. False: it cannot be kept. */
function keep(path?: string, asked?: Asked): boolean {
  if (lost === memory()) return false;
  try {
    mkdirSync(dirname(memory()), { recursive: true });
    if (existsSync(memory())) accessSync(memory(), constants.W_OK);
    const all = Object.entries({ ...remembered(), ...(path && asked ? { [path]: asked } : {}) }).filter(([p]) => idOf(p));
    writeAtomic(memory(), `${JSON.stringify(Object.fromEntries(all), null, 2)}\n`);
    return true;
  } catch {
    lost = memory();
    return false;
  }
}

/** Is `a` what ask() may have found: a program of the installation that the launcher `path` belongs to? The kept file is not trusted further than that. */
function within(path: string, a: Partial<Behind>): boolean {
  if (typeof a.exe !== "string" || typeof a.msystem !== "string" || !/^\w+$/.test(a.msystem)) return false;
  try {
    const from = relative(dirname(dirname(realpathSync.native(path))), realpathSync.native(a.exe));
    return /\.exe$/i.test(from) && !from.startsWith("..") && !isAbsolute(from);
  } catch {
    return false;
  }
}

/** What is known of the file `path`; `env`: ask it when nothing is, with that environment. null: nothing. `again`: ask a launcher that is not passed by once more. */
function about(path: string, env: Env | null, again = false): Asked | null {
  const file = idOf(path), holds = (a: Asked | undefined) => !!a && a.rule === RULE && a.file === file && (a.exe !== undefined ? within(path, a) && idOf(a.exe) === a.exeFile : !again || a.not === NO_LAUNCHER);
  if (!file) return null;
  let a = known.get(path);
  if (!holds(a)) a = remembered()[path];
  if (!holds(a)) {
    if (!env) return null;
    // An answer that is lost would be asked for by every command, which costs more than it saves.
    if (!keep()) a = { rule: RULE, file, not: `the answer cannot be kept in ${memory()}` };
    else {
      try {
        a = { rule: RULE, file, ...ask(path, env) };
      } catch (e) {
        a = { rule: RULE, file, not: String((e as Error).message ?? e) };
      }
      keep(path, a);
    }
  }
  known.set(path, a!);
  return a!;
}

/** The start of the program behind the launcher `path`; null: it is started as it is. */
function behind(path: string, args: string[], env: Env, mayAsk: boolean): Direct | null {
  const a = about(path, mayAsk ? env : null);
  if (!a?.exe) return null;
  const e = given(env, realpathSync.native(path), a as Behind);
  return e && { argv: [a.exe, ...args], env: e };
}

/** How `git <args>` is started with `env`: directly, or as it is. */
export function gitStart(args: string[], env: Env): Direct {
  const git = IS_WIN ? which("git", env) : null;
  return (git && behind(git, args, env, true)) || { argv: ["git", ...args], env };
}

const BASH = /[\\/](bash|sh)\.exe$/i;
/**
 * The same for a command that starts with the full path of Git Bash; any other is started as it is, and one whose first argument begins with --: the launcher
 * takes options of its own there (--cd=…, --no-cd, --hide). `mayAsk` false: at a place where nothing else may be started; the launcher was asked before (know).
 */
export function bashStart(argv: string[], env: Env, mayAsk = true): Direct {
  return (IS_WIN && BASH.test(argv[0] ?? "") && isAbsolute(argv[0]) && !argv[1]?.startsWith("--") && behind(argv[0], argv.slice(1), env, mayAsk)) || { argv, env };
}
/** Ask the launcher that `argv` starts with now, if it was not asked yet, and hand `argv` on. */
export function know(argv: string[]): string[] {
  bashStart(argv, process.env);
  return argv;
}

/**
 * For vixtab doctor: which git is started, and which launcher is not passed by, and why. Such a one is asked again: it may have been asked in the middle of
 * an update of git, or on a machine that was too busy to answer.
 */
export function gitSaid(bash: string | null): string {
  if (!IS_WIN) return "";
  const git = which("git"), said = [];
  for (const path of [git, bash]) {
    const a = path && about(path, process.env, true);
    if (!a) continue;
    if (path === git) said.push(a.exe ? `${a.exe} (behind ${git})` : git);
    if (a.not && a.not !== NO_LAUNCHER) said.push(`${basename(path)} is started through its launcher: ${a.not}`);
  }
  return said.join(", ");
}
