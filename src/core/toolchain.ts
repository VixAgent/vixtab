// The programs a test step's command starts, for its cache key: a new version of the runner (a bun, node or cargo upgrade)
// must run everything again, and no file of the repository changes with it.
//
// There is no list of tools. Every program at the start of a command of the line counts, whatever it is, found as the
// step's own shell finds it:
// - An executable (told by its first bytes) counts with what `<program> --version` prints and with its file (path, size,
//   time). The output tells a proxy that hands over to another version (rustup's cargo); the file tells one that prints none.
// - A script counts with its path, size, time and contents, and is never started: one that ignores its arguments would do its
//   whole work while VixTab only plans. The launchers of npm and its like are written again by an upgrade, often with the
//   same contents, so the time counts too. The gap: a script that hands over to a version chosen elsewhere stays the same.
// - A program inside the worktree is not looked at: its contents are files of the repository or installed by the lockfile.
// What a program starts in turn is not seen (the node under a launcher that kept its own version).
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { bashStart } from "./gitstart.ts";
import { entries, pathOf, spawnOwnSync } from "./program.ts";
import { gitBash, shellCommand } from "./run.ts";
import { IS_WIN, isInside, nowIso, writeAtomic } from "./util.ts";

/** A program of a command: its name there, the version it prints ("" none, or a script) and its file ("" not found, or a shell builtin). */
export type Program = { name: string; version: string; file: string };

/** The programs a command line starts: the first word of each command in it, after its NAME=value words. */
export function commandPrograms(line: string): string[] {
  const names = line.split(/&&|\|\||[;|\n]|(?<![<>])&(?!>)/).map((part) => {
    const m = /^[\s(!]*(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"'])*\s+)*(?:"([^"]+)"|'([^']+)'|([^\s"'()]+))/.exec(part);
    return m?.[1] ?? m?.[2] ?? m?.[3] ?? "";
  });
  // A name with an expansion or a placeholder ($X, {files}) is known only when it runs.
  return [...new Set(names.filter((n) => /^[\w@.\/~+:\\ -]+$/.test(n) && !n.startsWith("-")))];
}

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
/** Shell text that prints the file a name stands for (a builtin prints its name); Git Bash's own paths as Windows ones. */
const locate = (name: string) => (IS_WIN ? `{ p=$(command -v ${quote(name)}); case $p in /*) cygpath -m "$p";; *) echo "$p";; esac; }` : `command -v ${quote(name)}`);
const sha256 = (s: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

/** Is this file a program of the system itself (PE, ELF, Mach-O), not a script? Its first bytes say so, not its name. */
export function isExecutable(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const at = (pos: number, n: number) => {
      const b = Buffer.alloc(n);
      return b.subarray(0, readSync(fd, b, 0, n, pos));
    };
    const head = at(0, 64), magic = head.length < 4 ? 0 : head.readUInt32BE(0);
    if (magic === 0x7f454c46) return true; // ELF
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(magic)) return true; // Mach-O
    return head.length === 64 && head.toString("latin1", 0, 2) === "MZ" && at(head.readUInt32LE(60), 4).toString("latin1") === "PE\0\0";
  } finally {
    closeSync(fd);
  }
}

/** The file of a program: its path, what identifies it for the key, and whether it may be asked for its version. */
function programFile(path: string): { path: string; id: string; executable: boolean } | null {
  for (const p of IS_WIN ? [path, `${path}.exe`] : [path]) {
    try {
      const real = realpathSync(p), st = statSync(real), id = `${real} ${st.size} ${Math.round(st.mtimeMs)}`;
      return isExecutable(real) ? { path: p, id, executable: true } : { path: p, id: `${id} ${sha256(readFileSync(real))}`, executable: false };
    } catch {}
    try {
      const st = lstatSync(p); // there, but not readable: an app alias of Windows, a program that may only be started
      return { path: p, id: `${p} ${st.size} ${Math.round(st.mtimeMs)}`, executable: false };
    } catch {}
  }
  return null;
}

/** How long a program may take to say its version: over 100 times what bun, node and cargo need. Waited for once per program file. */
const ANSWER_MS = 10_000;
/** What the programs asked by this process said, by file and folder: one vixtab command asks each of them once. */
export const answers = new Map<string, string>();

/**
 * Where the shell found a program, by its name, the folder and the whole environment; `seen`: what lay in its way then (inTheWay). The shell is asked
 * again only when that is another one: a program that was installed, removed, written again or put in front of it meanwhile.
 */
const found = new Map<string, { seen: string; at: string }>();
/**
 * Every file that a search for `name` from folder `cwd` can end at: in the folders of the PATH and those that Git Bash puts in front of it, each with
 * what decides whether it may be started (on Windows its first bytes do: another size or time). null: the shell may find it in a way that is not seen here.
 */
function inTheWay(name: string, cwd: string): string | null {
  const bash = IS_WIN ? gitBash() : null, start = bash ? bashStart([bash], process.env) : null, direct = start !== null && start.argv[0] !== bash;
  // Started directly, Git Bash gets the PATH as it searches it; its launcher puts these folders in front.
  // Each entry as it stands there, and without the quotes that Windows allows around it: Git Bash takes them off.
  const all = pathOf(direct ? start.env : process.env), path = [...new Set([...all.split(delimiter), ...entries(all)])];
  if (process.env.BASH_ENV || [name, ...path].some((x) => x.startsWith("~")) || name.startsWith("/")) return null; // a script that may define anything; paths of the shell's own
  const git = bash && !direct ? dirname(dirname(bash)) : "";
  const own = git ? [...["ucrt64", "mingw64", "mingw32", "clangarm64", "usr", "usr/local", "."].map((d) => join(git, d, "bin")), ...(process.env.HOME || process.env.USERPROFILE ? [join((process.env.HOME || process.env.USERPROFILE)!, "bin")] : [])] : [];
  const files = /[\\/]/.test(name) ? [resolve(cwd, name)] : [...own, ...path].map((d) => resolve(cwd, d, name));
  return files.flatMap((f) => (IS_WIN ? [f, `${f}.exe`] : [f])).flatMap((f) => {
    try {
      const s = statSync(f, { throwIfNoEntry: false });
      return s ? [`${f} ${s.isFile()} ${s.mode & 0o111} ${s.size} ${s.mtimeMs}`] : [];
    } catch {
      return [`${f} ?`]; // it may not be looked at
    }
  }).join("\n");
}

/** The programs of the commands of one run in worktree W, each looked at once. */
export class Toolchain {
  private seen = new Map<string, Program>();
  /**
   * `cwd`: the folder the commands start in (default: W). `memory`: the folder that remembers, for every later command, the
   * programs that gave no answer.
   */
  constructor(private W: string, private o: { cwd?: string; memory?: string; answerMs?: number } = {}) {}
  /** The programs `line` starts. Never throws: one that cannot be asked has no version, and its file still counts. */
  of(line: string): Program[] {
    const names = commandPrograms(line), fresh = names.filter((n) => !this.seen.has(n));
    if (fresh.length) {
      const at = this.locate(fresh);
      for (const [i, name] of fresh.entries()) {
        const f = /^(?:\/|[A-Za-z]:[\\/])/.test(at[i]) && !isInside(at[i], this.W) ? programFile(at[i]) : null;
        this.seen.set(name, { name, version: f?.executable ? this.version(f) : "", file: f?.id ?? "" });
      }
    }
    return names.map((n) => this.seen.get(n)!);
  }
  /** Where the step's shell finds these names, in the folder it starts in. Starts none of them. */
  private locate(names: string[]): string[] {
    const env = sha256(JSON.stringify(process.env)), keyOf = (n: string) => [n, this.cwd, env].join("\0"), seen = new Map(names.map((n) => [n, inTheWay(n, this.cwd)]));
    const ask = names.filter((n) => seen.get(n) === null || found.get(keyOf(n))?.seen !== seen.get(n)), at = ask.length ? this.ask(ask) : [];
    for (const [i, n] of ask.entries()) if (seen.get(n) !== null && at[i]) found.set(keyOf(n), { seen: seen.get(n)!, at: at[i] });
    return names.map((n) => (ask.includes(n) ? at[ask.indexOf(n)] : found.get(keyOf(n))!.at));
  }
  private ask(names: string[]): string[] {
    let out = "";
    try {
      const cmd = shellCommand(names.map((n) => `printf '\\036'; ${locate(n)} 2>/dev/null`).join("; "));
      const s = bashStart(cmd, process.env);
      out = spawnOwnSync(s.argv, { cwd: this.cwd, env: s.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true }).stdout.toString();
    } catch {}
    const parts = out.split("\x1e").slice(1);
    return names.map((_, i) => (parts[i] ?? "").trim());
  }
  /** What `<program> --version` prints; "" from one that prints nothing, or that once gave no answer (it does something else). */
  private version(f: { path: string; id: string }): string {
    const key = `${f.id}\0${this.cwd}`, known = answers.get(key);
    if (known !== undefined) return known;
    const silent = this.o.memory ? join(this.o.memory, `${sha256(`program\0${f.id}`).slice(0, 40)}.json`) : null;
    let version = "";
    if (!silent || !existsSync(silent)) {
      try {
        const r = spawnOwnSync([f.path, "--version"], { cwd: this.cwd, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: this.o.answerMs ?? ANSWER_MS, maxBuffer: 1 << 16 });
        if (!r.exitedDueToTimeout && !r.exitedDueToMaxBuffer) version = r.stdout.toString().trim();
        else if (silent) mkdirSync(this.o.memory!, { recursive: true }), writeAtomic(silent, JSON.stringify({ program: f.id, noAnswer: nowIso() }));
      } catch {}
    }
    answers.set(key, version);
    return version;
  }
  private get cwd(): string {
    return this.o.cwd ?? this.W;
  }
}

/** What the programs of a command add to a cache key. */
export const toolchainKey = (programs: Program[]): string => JSON.stringify(programs.map((p) => [p.name, p.version, p.file]));

/** What changed between the programs of a last green run and now: "bun 1.4.5 → 1.4.6"; null: nothing. */
export function programsChanged(was: Program[], now: Program[]): string | null {
  if (toolchainKey(was) === toolchainKey(now)) return null;
  const first = (v: string) => v.split("\n")[0].trim();
  const said = now.flatMap((p) => {
    const old = was.find((w) => w.name === p.name);
    if (!old || toolchainKey([old]) === toolchainKey([p])) return [];
    return [first(old.version) !== first(p.version) ? `${p.name} ${first(old.version) || "?"} → ${first(p.version) || "?"}` : `${p.name}: another program file`];
  });
  return said.join(", ") || "other programs";
}
