// Small helpers shared by every command: paths, errors, sleeping, formatting.
import { realpathSync, renameSync, writeFileSync } from "node:fs";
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
 * another process is reading at that moment (EPERM, EBUSY, EACCES): retry for a moment before giving up.
 */
export function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  for (let i = 0; ; i++) {
    try {
      return renameSync(tmp, file);
    } catch (e: any) {
      if (i >= 20 || !/^(EPERM|EBUSY|EACCES)$/.test(e?.code ?? "")) throw e;
      Bun.sleepSync(10 + 10 * i);
    }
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
