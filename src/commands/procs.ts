// vixtab procs list|kill <dir> · vixtab procs orphans [--kill]
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Options, has, parseArgs, specOf } from "../core/args.ts";
import { isDone, readClaim } from "../core/claims.ts";
import { idPattern, loadConfig } from "../core/config.ts";
import { ancestors, isProtected, printProcesses, processesInside, stopPids } from "../core/proc.ts";
import { HOME, escapeRe, fail, isInside, longPath, native, norm, pathKey, samePath } from "../core/util.ts";
import { type Proc, platform } from "../platform/index.ts";

export const HELP = `vixtab procs — processes left behind by ticket sessions (dev servers, browsers, test runners)

  procs list <dir>          processes whose working directory or command line is inside <dir> (+ their children)
  procs kill <dir>          stop them (never Claude, VS Code, sshd or the desktop shell); refused for a drive or file system
                            root, your home folder and the folders that contain it
  procs orphans [--kill]    processes inside worktrees of tickets that are done or released (Linux: also deleted folders)
`;

/** Folder `dir` as absolute paths: as spelled from the current folder, and its real path when that is another one (a link). */
export function foldersOf(dir: string): string[] {
  const at = norm(resolve(dir)), real = norm(realpathSync.native(at));
  return pathKey(at) === pathKey(real) ? [real] : [at, real];
}

/** Why `procs kill` refuses folder `dir` (an absolute path): too much of the machine runs inside it. null: it may go on. */
export function killRefusal(dir: string, home = HOME): string | null {
  const p = norm(dir), homes = [home, ...(existsSync(home) ? [realpathSync.native(home)] : [])];
  const what = dirname(p) === p ? "a root" : homes.some((h) => samePath(h, p)) ? "your home folder" : homes.some((h) => isInside(h, p)) ? "a folder that contains your home folder" : null;
  return what && `${native(p)} is ${what}: procs kill would stop far more than a ticket's processes — nothing was stopped (give a folder inside it)`;
}

/** Processes inside any of the folders, each once. */
export const insideAny = (dirs: string[], list = platform.processes()): Proc[] => [...new Set(dirs.flatMap((d) => processesInside(d, list)))];

export const OPTIONS: Options = {
  list: "",
  kill: "",
  orphans: "--kill",
};

export async function procs(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const a = parseArgs(rest, specOf(argv, OPTIONS));
  if (action === "list" || action === "kill") {
    const dir = a._[0];
    if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) fail(`usage: vixtab procs ${action} <dir>`, 2);
    const dirs = foldersOf(dir), at = native(dirs[0]);
    const no = action === "kill" ? dirs.map((d) => killRefusal(d)).find(Boolean) : null;
    if (no) fail(no, 2);
    const ps = insideAny(dirs);
    if (!ps.length) return void console.log(`No process runs inside ${at}.`);
    console.log(`${ps.length} process(es) inside ${at}:`);
    printProcesses(ps);
    if (action === "kill" && !(await stopPids(ps.map((p) => p.pid)))) process.exitCode = 1;
    return;
  }
  if (action === "orphans") {
    const c = loadConfig();
    const list = platform.processes(), mine = new Set([process.pid, ...ancestors(process.pid, list)]);
    const re = new RegExp(`${escapeRe(pathKey(c.home))}/wt-(${idPattern(c)})(?=[/\\s"']|$)[^\\s"']*`, "i");
    const tdir = join(c.locks, "tickets");
    const known = new Map((existsSync(tdir) ? readdirSync(tdir) : []).map((x) => [x.toLowerCase(), x]));
    const found: { pid: number; why: string; where: string; cmd: string }[] = [];
    for (const p of list) {
      if (mine.has(p.pid) || isProtected(p)) continue;
      const cwd = p.cwd ? norm(longPath(p.cwd)) : null;
      const fromCwd = cwd && isInside(cwd, c.home) ? cwd : null;
      const where = (fromCwd && re.test(pathKey(fromCwd)) ? fromCwd : null) ?? re.exec(norm(p.cmdline))?.[0] ?? fromCwd;
      if (!where) continue;
      const raw = re.exec(pathKey(where))?.[1];
      const id = raw ? (known.get(raw.toLowerCase()) ?? raw) : undefined;
      let why = "";
      if (fromCwd === where && !existsSync(where)) why = "folder deleted";
      else if (id && !readClaim(c, id)) why = `${id} released`;
      else if (id && isDone(c, id)) why = `${id} done`;
      if (why) found.push({ pid: p.pid, why, where, cmd: p.cmdline });
    }
    if (!found.length) return void console.log("No orphan processes.");
    for (const x of found) console.log(`${String(x.pid).padEnd(8)} ${x.why.padEnd(20)} ${native(x.where)} · ${x.cmd.slice(0, 110)}`);
    if (has(a, "kill")) {
      if (!(await stopPids(found.map((x) => x.pid)))) process.exitCode = 1;
    } else console.log(`${found.length} orphan process(es) — stop them with: vixtab procs orphans --kill`);
    return;
  }
  console.log(HELP);
  if (action && action !== "help") process.exitCode = 2;
}
