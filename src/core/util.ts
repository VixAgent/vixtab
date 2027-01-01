// Small helpers shared by every command: paths, errors, sleeping, formatting.
import {
  type Stats, accessSync, chmodSync, chownSync, closeSync, constants, existsSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";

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
 * no temporary file). A symbolic link stays one, and the file it leads to gets the text; that file keeps its mode, and its owner as
 * far as the system allows. For what a person or a session wrote: saveTexts.
 */
export function writeAtomic(file: string, text: string | Uint8Array): void {
  const s = new Staged(file, text);
  try {
    insist(() => s.put());
  } catch (e) {
    s.drop();
    throw e;
  }
}

/**
 * Write files with text that a person or a session wrote, all of them or none: a full drive, a crash or a kill leaves the old text or
 * the new one, never a part of it (a kill between 2 of them: the first is new already). All are complete beside the old ones, on the
 * drive itself, before the first is replaced. `then`: what belongs to it (a commit). When that fails, or one cannot be replaced, each
 * file has its old text again, which takes no room on the drive; one that somebody has written into since then stays as it is. It
 * throws, and says which file and how it was left. A file that another program keeps open for longer than the tries take cannot be replaced on
 * Windows: that one is written in place, its old text in memory. `seen`: what the new text was made from, by file (null: there was none). When one is
 * another by now, nothing is written: null.
 */
export function saveTexts<T = void>(files: Record<string, string | Uint8Array>, seen: Record<string, string | null> = {}, then?: () => T): { result: T } | null {
  const all: { file: string; s: Staged; was?: Buffer | null }[] = [];
  let at: string | null = null, other = false;
  const look = (file: string) => {
    const was = textIn(file);
    if ((other = file in seen && (was && String(was)) !== seen[file])) throw new Error("it was changed meanwhile");
    return was;
  };
  try {
    for (const [file, text] of Object.entries(files)) {
      at = file;
      mkdirSync(dirname(file), { recursive: true });
      all.push({ file, s: new Staged(file, text, true) });
    }
    for (const x of all) {
      at = x.file;
      try {
        // Looked at in each try: a file that is refused as another program has it open may be written by that one.
        insist(() => {
          const was = look(x.file);
          if (was && (then || x !== all.at(-1))) x.s.keep();
          x.s.put();
          x.was = was;
        });
      } catch (e) {
        if (!isRefused(e)) throw e;
        const was = look(x.file);
        if (!was) throw e;
        x.s.putInside(was);
        x.was = was;
      }
    }
    at = null;
    return { result: then?.() as T };
  } catch (e) {
    const left = all.filter((x) => x.was !== undefined && !putBack(x.s, x.was)).map((x) => native(x.file));
    if (other && !left.length) return null;
    const now = left.length ? `${left.join(", ")} stay${left.length > 1 ? "" : "s"} as now: changed again meanwhile, or not to be written` : e instanceof CutError ? "" : "nothing was changed";
    throw new VixError([`${at === null ? "" : `cannot write ${native(at)}: `}${e instanceof Error ? e.message : e}`, now].filter(Boolean).join("; "), e instanceof VixError ? e.code : 1, { cause: e });
  } finally {
    for (const x of all) x.s.drop();
  }
}
const textIn = (file: string): Buffer | null => (existsSync(file) ? readFileSync(file) : null);
/** Give a file its old text again (null: it was not there), unless somebody has written into it since. False: it was left as it is. */
function putBack(s: Staged, was: Buffer | null): boolean {
  try {
    if (Buffer.compare(insist(() => textIn(s.to)) ?? Buffer.alloc(0), Buffer.from(s.text as string)) !== 0) return false;
    if (!was) insist(() => rmSync(s.to));
    else if (!s.back()) saveTexts({ [s.to]: was });
    return true;
  } catch {
    return false;
  }
}

/** A file that is only partly written, although everything was tried: the message says where its text is. */
class CutError extends Error {}

/**
 * The new text of a file, complete in a temporary file beside it, until put() or drop(). `saved`: it is on the drive itself, so a machine
 * that crashes after the rename has it whole; and a file that nobody may write is refused, which a rename does not ask on Linux.
 */
class Staged {
  /** The file itself, at the end of the links that lead to it. */
  readonly to: string;
  /** A name that sweepTemps knows; null: `to` is no file (/dev/null), which has no text to lose and is not to be replaced, or the text is to stay. */
  private tmp: string | null = null;
  private old: string;
  /** `old` is the old file. */
  private kept = false;
  /** `old` was made, and may still be there. */
  private linked = false;

  constructor(file: string, readonly text: string | Uint8Array, saved = false) {
    const { to, was } = endOf(file);
    this.to = to;
    this.old = `${to}.${process.pid}-was.tmp`;
    if (was && !was.isFile()) return;
    if (saved && was && !(was.mode & 0o222)) accessSync(to, constants.W_OK);
    this.tmp = `${to}.${process.pid}.tmp`;
    try {
      // In place of a file that is there: nobody else's until it has that one's rights.
      const fd = openSync(this.tmp, "w", was ? 0o600 : 0o666);
      try {
        writeFileSync(fd, text);
        if (saved) fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (was && !IS_WIN) keepRights(this.tmp, was);
    } catch (e) {
      this.drop();
      throw e;
    }
  }

  /** The new text takes the place of the old one: 1 try. */
  put(): void {
    this.tmp ? fileHooks.rename(this.tmp, this.to) : writeFileSync(this.to, this.text);
  }

  /** Before put(): the old file gets a second name, by which back() has it in place again without any room on the drive. */
  keep(): void {
    if (!this.tmp) return;
    this.kept = false;
    try {
      tidy(this.old);
      linkSync(this.to, this.old);
      this.kept = this.linked = true;
    } catch {} // no hard links on this drive: its text is in memory
  }

  /** After put(): the old file has its place again. False: it has no second name, or cannot take it. */
  back(): boolean {
    try {
      if (this.kept) replaceFile(this.old, this.to);
      return this.kept;
    } catch {
      return false;
    }
  }

  /**
   * Where a rename is refused for good, as another program keeps the file open (Windows) or it is a mount of its own: the text goes into
   * the file that is there, over the old one, `was`. It is cut to its length last, so there is room to put that back when the drive is full.
   * Until one of the 2 is whole there, the new text has a name that is not swept (<file>.<pid>.new): a kill leaves it, and the board's commands say so.
   */
  putInside(was: Buffer): void {
    this.kept = false; // the same file under another name, also when that cannot be deleted now: no old text any more
    if (this.linked) tidy(this.old);
    const fd = openSync(this.to, "r+");
    try {
      const spare = `${this.to}.${process.pid}.new`;
      replaceFile(this.tmp!, spare);
      this.tmp = spare;
      try {
        fill(fd, Buffer.from(this.text as string));
      } catch (e) {
        try {
          fill(fd, was);
        } catch {
          this.tmp = null; // it stays
          throw new CutError(`${e instanceof Error ? e.message : e}; only a part of it is there now, and the whole new text is in ${native(spare)}`, { cause: e });
        }
        throw e;
      } finally {
        if (this.tmp) tidy(spare);
      }
    } finally {
      closeSync(fd);
    }
  }

  /** Remove what is left of all this. */
  drop(): void {
    if (this.tmp) tidy(this.tmp);
    if (this.linked) tidy(this.old);
  }
}
/** `text` is all that is in the open file `fd`, on the drive itself. */
function fill(fd: number, text: Buffer): void {
  for (let n = 0; n < text.length; ) n += writeSync(fd, text, n, text.length - n, n);
  ftruncateSync(fd, text.length);
  fsyncSync(fd);
}
/** The file that `file` leads to through symbolic links, also when it is not there yet, and what is there now. */
function endOf(file: string): { to: string; was?: Stats } {
  const is = lstatSync(file, { throwIfNoEntry: false });
  if (!is?.isSymbolicLink()) return { to: file, was: is };
  try {
    const to = realpathSync.native(file);
    return { to, was: statSync(to) };
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
    const next = readlinkSync(file);
    return endOf(isAbsolute(next) ? next : `${realpathSync.native(dirname(file))}/${next}`);
  }
}
/**
 * Give `file` the owner, the group and the mode of `was`, as far as the system lets this user: only root gives a file away, and a group takes a
 * member. Where it does not take the group, the rights of that group are nobody's: they are not for the group that the file has now.
 */
function keepRights(file: string, was: Stats): void {
  const is = statSync(file);
  let group = is.gid === was.gid;
  if (is.uid !== was.uid || !group)
    for (const uid of new Set([was.uid, is.uid]))
      try {
        chownSync(file, uid, was.gid);
        group = true;
        break;
      } catch {}
  const mode = was.mode & (group ? 0o777 : 0o707);
  if ((is.mode ^ mode) & 0o777) chmodSync(file, mode);
}
/** What Windows answers while another program has the file open. */
const isRefused = (e: any): boolean => /^(EPERM|EBUSY|EACCES)$/.test(e?.code ?? "");
/** `f`, tried again for about 2 s while Windows refuses, as another process has the file open. */
export function insist<T>(f: () => T): T {
  for (let i = 0; ; i++) {
    try {
      return f();
    } catch (e: any) {
      if (i >= 20 || !isRefused(e)) throw e;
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
  constructor(message: string, public code = 1, o?: ErrorOptions) {
    super(message, o);
  }
}
/** `f`, which writes something: when the system refuses that (no room, no right), the command says so in 1 line that begins with `what`. Its error is the cause. */
export function orSay<T>(what: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw e instanceof VixError ? e : new VixError(`${what}: ${e instanceof Error ? e.message : e}`, 1, { cause: e });
  }
}
export function fail(message: string, code = 1): never {
  throw new VixError(message, code);
}

/** The JSON of a file that a person edits: editors and PowerShell on Windows put a byte order mark before it, which is none of it. */
export const jsonOf = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ""));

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
