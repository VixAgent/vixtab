// Small helpers shared by every command: paths, errors, sleeping, formatting.
import { realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

export const IS_WIN = process.platform === "win32";

/** Forward slashes, no trailing slash (except a root like "/" or "C:/"). */
export const norm = (p: string) => p.replace(/\\/g, "/").replace(/(?<=[^/:])\/+$/, "");
/** Comparison key for paths: Windows paths are case-insensitive and `d:` equals `D:`. */
export const pathKey = (p: string) => (IS_WIN ? norm(p).toLowerCase() : norm(p));
/** `p` is `root` or inside it; Windows 8.3 short names on either side are expanded first (see longPath). */
export const isInside = (p: string, root: string) => {
  const a = pathKey(longPath(p)), b = pathKey(longPath(root));
  return a === b || a.startsWith(b.endsWith("/") ? b : b + "/");
};
/** The same folder, also when one side is spelled with 8.3 short names (a shell or a window opened through one). */
export const samePath = (a: string, b: string) => pathKey(longPath(a)) === pathKey(longPath(b));
/** Key of the folder `p` names on disk: the same through a link or junction (git prints real paths); of a path that is not there, its own. */
export const realKey = (p: string) => {
  try {
    return pathKey(realpathSync.native(p));
  } catch {
    return pathKey(p);
  }
};
/** The same folder on disk, whatever links the two paths go through. */
export const sameFolder = (a: string, b: string) => samePath(a, b) || realKey(a) === realKey(b);
/**
 * Windows 8.3 short names (C:\Users\RUNNER~1\…) name the same folder as the long form; processes report whichever form
 * they were started with. Expand them before comparing. Elsewhere (and for paths without "~") the path is returned as is.
 */
export function longPath(p: string): string {
  if (!IS_WIN || !p.includes("~")) return p;
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}
/** OS-native spelling (backslashes on Windows) for printing or for passing to native programs. */
export const native = (p: string) => (IS_WIN ? norm(p).replace(/\//g, "\\") : norm(p));

export const HOME = norm(process.env.USERPROFILE && IS_WIN ? process.env.USERPROFILE : homedir());

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Write a file whole: readers see the old content or the new one, never half of it. Windows refuses to rename over a file that
 * another process is reading at that moment (EPERM, EBUSY, EACCES): retry for a moment before giving up (it throws, and leaves
 * no temporary file).
 */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    replaceFile(tmp, file);
  } catch (e) {
    tidy(tmp);
    throw e;
  }
}
/** `f`, tried again for about 2 s while Windows refuses, as another process has the file open. */
export function insist<T>(f: () => T): T {
  for (let i = 0; ; i++) {
    try {
      return f();
    } catch (e: any) {
      if (i >= 20 || !/^(EPERM|EBUSY|EACCES)$/.test(e?.code ?? "")) throw e;
      Bun.sleepSync(10 + 10 * i);
    }
  }
}
/** Rename `from` over `to`, as writeAtomic does. */
export const replaceFile = (from: string, to: string): void => insist(() => fileHooks.rename(from, to));
/** A seam for tests: the rename of replaceFile (one that fails as Windows does while another process has the file open). */
export const fileHooks = { rename: renameSync as (from: string, to: string) => void };

/**
 * Housekeeping: delete a file (recursive: a folder) that only VixTab needs — an old record or log, a temporary file, what a
 * finished run or a process that is gone left. True when it is gone. Never throws, so it never stops the run that does it:
 * what is open elsewhere, or being deleted by another process at this moment (Windows: EPERM, EBUSY, and EFAULT from Bun,
 * which `force` does not cover), stays for the next clean-up. Not for a deletion that a command promises to its user
 * (worktree prune, ticket done, disconnect): that one reports what it could not delete.
 */
export function tidy(path: string, o: { recursive?: boolean } = {}): boolean {
  try {
    rmSync(path, { recursive: !!o.recursive, force: true });
    return true;
  } catch {
    return false;
  }
}

const later = new Map<string, () => unknown>();
/**
 * Housekeeping that takes time (a pass over many files), for when the command's own work is over: the CLI does it after the
 * command returned, so never between the steps of a run or while it holds a lock. Once per `key`; its errors are swallowed.
 * A command that is stopped leaves it to the next one.
 */
export const afterWork = (key: string, work: () => unknown): void => void later.set(key, work);
/** Do what afterWork collected (src/cli.ts, before it exits). */
export async function doAfterWork(): Promise<void> {
  for (const [key, work] of later) {
    later.delete(key);
    try {
      await work();
    } catch {}
  }
}

/** An error that the CLI prints without a stack trace and turns into an exit code. */
export class VixError extends Error {
  constructor(message: string, public code = 1) {
    super(message);
  }
}
export function fail(message: string, code = 1): never {
  throw new VixError(message, code);
}

/** File-name form of a name or label: letters, digits, . _ - kept, anything else as _<hex>. */
export const fileKey = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, (ch) => `_${ch.codePointAt(0)!.toString(16)}`);

export const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
export const today = () => new Date().toISOString().slice(0, 10);
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const slugify = (s: string) =>
  s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "ticket";

/** Parse "6G", "512M", "2048" (MB) into megabytes. */
export function parseSizeMB(s: string | number | undefined, fallback: number): number {
  if (s === undefined || s === "") return fallback;
  if (typeof s === "number") return s;
  const m = /^(\d+(?:\.\d+)?)\s*([GMK]?)B?$/i.exec(s.trim());
  if (!m) return fallback;
  const n = Number(m[1]), u = m[2].toUpperCase();
  return Math.round(u === "G" ? n * 1024 : u === "K" ? n / 1024 : n);
}
export const fmtMB = (mb: number) => (mb >= 10240 ? `${(mb / 1024).toFixed(0)}G` : mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${mb}M`);
/** A size in bytes: "0", "12K", "340M", "1.5G". */
export const fmtBytes = (b: number) => (b <= 0 ? "0" : b < 1048576 ? `${Math.ceil(b / 1024)}K` : fmtMB(Math.round(b / 1048576)));

/**
 * Parse a duration into seconds: a number of seconds (900, "900"), or hours, minutes and seconds ("45m", "2h", "900s",
 * "1h30m"). null when it is none of these (negative, empty, another unit).
 */
export function parseDurationSec(s: string | number): number | null {
  if (typeof s === "number") return Number.isFinite(s) && s >= 0 ? Math.round(s) : null;
  const t = s.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t));
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(t);
  if (!t || !m) return null;
  return Math.round(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0));
}
/** Seconds as a duration for people: 4s, 12m04s, 1h02m03s. */
export function fmtSec(sec: number): string {
  const s = Math.max(0, Math.round(sec)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (x: number) => String(x).padStart(2, "0");
  return h ? `${h}h${p(m)}m${p(r)}s` : m ? `${m}m${p(r)}s` : `${r}s`;
}
/** A configured duration in its shortest form: 30m, 1h30m, 45s, 2h. */
export function fmtLimit(sec: number): string {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), r = sec % 60;
  return `${h ? `${h}h` : ""}${m ? `${m}m` : ""}${r || (!h && !m) ? `${r}s` : ""}`;
}

/** Windows reserved device names (CON, NUL, COM1…) cannot be file names on NTFS, whatever the extension or case. */
export const isReservedName = (name: string) => /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(name);

/**
 * True when the tab or session title `actual` is `label`, or `label` followed by one or more " (fork)" suffixes: Claude Code
 * restores every tab as a fork after a VS Code restart and appends " (fork)" to its title each time.
 */
export function sameLabel(actual: string | null | undefined, label: string): boolean {
  if (actual == null) return false;
  if (actual === label) return true;
  if (!actual.startsWith(label)) return false;
  const rest = actual.slice(label.length);
  return rest.length > 0 && rest.length % 7 === 0 && rest.split(" (fork)").join("") === "";
}
