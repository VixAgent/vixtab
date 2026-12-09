// Deleting a folder tree the way ticket worktrees need it (ticket done, ticket release, worktree prune): links and junctions
// are unlinked, never followed (bun's node_modules links point into the main checkout or the package cache, which must stay
// intact); read-only files and folders are made writable; Windows paths longer than 260 characters work; files still held a
// moment after their process exits are tried again on a later round; what stays is reported with each path's error.
import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { IS_WIN, fmtBytes, native, sleep } from "./util.ts";

const SEP = IS_WIN ? "\\" : "/";

/**
 * The extended-length form of a Windows path (\\?\C:\… or \\?\UNC\server\share\…): no 260-character limit, whatever the
 * machine's long-path setting. Absolute and with backslashes only (the prefix turns Windows' own normalising off).
 * Elsewhere the path is returned as is.
 */
export function extendedPath(p: string): string {
  if (!IS_WIN) return p;
  const n = p.replace(/\//g, "\\");
  if (n.startsWith("\\\\?\\")) return n;
  const abs = resolve(n);
  return abs.startsWith("\\\\") ? `\\\\?\\UNC\\${abs.slice(2)}` : `\\\\?\\${abs}`;
}
/** The usual spelling of a path that may be in extended-length form, for messages. */
export const plainPath = (p: string) => native(p.replace(/^\\\\\?\\UNC\\/, "\\\\").replace(/^\\\\\?\\/, ""));

/** A path that could not be deleted and the error code (EBUSY, EPERM, EACCES, ENAMETOOLONG…). */
export type Stuck = { path: string; code: string };
export type Cleared = {
  /** The folder is gone. */
  gone: boolean;
  /** Files and links still there (kept with keepFiles, or not deletable) and their size in bytes. */
  stayed: number;
  bytes: number;
  /** How many paths (files, links, folders) could not be deleted; the first STUCK_SHOWN of them. */
  failed: number;
  stuck: Stuck[];
};
export const STUCK_SHOWN = 3;

const codeOf = (e: unknown) => (e as { code?: string })?.code ?? String(e);

/** Delete a file (a read-only one is made writable first): null when it is gone, else the error code. */
function unlinkFile(p: string): string | null {
  try {
    unlinkSync(p);
    return null;
  } catch (e) {
    if (codeOf(e) === "ENOENT") return null;
    try {
      chmodSync(p, 0o666);
      unlinkSync(p);
      return null;
    } catch (again) {
      return codeOf(again) === "ENOENT" ? null : codeOf(e);
    }
  }
}
/** A symbolic link or a Windows junction, never its target: null when it is gone, else the error code. */
function unlinkLink(p: string): string | null {
  try {
    unlinkSync(p);
    return null;
  } catch (e) {
    try {
      rmdirSync(p); // a junction or a directory link: removes the link itself
      return null;
    } catch (again) {
      const code = codeOf(again);
      return code === "ENOENT" ? null : code === "ENOTDIR" ? codeOf(e) : code;
    }
  }
}
/** Remove an empty folder (a read-only one is made writable first): null when it is gone, else the error code. */
function removeDir(p: string): string | null {
  try {
    rmdirSync(p);
    return null;
  } catch (e) {
    if (codeOf(e) === "ENOENT") return null;
    try {
      chmodSync(p, 0o777);
      rmdirSync(p);
      return null;
    } catch (again) {
      return codeOf(again) === "ENOENT" ? null : codeOf(e);
    }
  }
}

/**
 * Delete a folder tree once, without following links: links unlinked, files deleted — or kept with keepFiles — and empty
 * folders removed. A `.git` entry goes first: when the rest cannot all be deleted, git no longer counts the folder as one of
 * its worktrees (prune then sees a folder git does not know, not a worktree full of deleted files). Never throws.
 */
export function clearTree(dir: string, keepFiles = false): Cleared {
  const out: Cleared = { gone: false, stayed: 0, bytes: 0, failed: 0, stuck: [] };
  const stuck = (p: string, code: string) => {
    if (out.failed++ < STUCK_SHOWN) out.stuck.push({ path: plainPath(p), code });
  };
  /** Remove one entry that is not a real folder; false when it stays. */
  const drop = (p: string, link: boolean, size: number): boolean => {
    const err = link ? unlinkLink(p) : keepFiles ? "" : unlinkFile(p);
    if (err === null) return true;
    out.stayed++;
    if (!link) out.bytes += size;
    if (err) stuck(p, err);
    return false;
  };
  const walk = (d: string): boolean => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch (e) {
      if (codeOf(e) === "ENOENT") return true;
      stuck(d, codeOf(e));
      return false;
    }
    names.sort((a, b) => Number(b === ".git") - Number(a === ".git"));
    let empty = true;
    for (const name of names) {
      const p = d + SEP + name;
      let st;
      try {
        st = lstatSync(p);
      } catch (e) {
        if (codeOf(e) !== "ENOENT") (stuck(p, codeOf(e)), (empty = false));
        continue;
      }
      const link = st.isSymbolicLink();
      if (!(!link && st.isDirectory() ? walk(p) : drop(p, link, st.size))) empty = false;
    }
    if (!empty) return false;
    const err = removeDir(d);
    if (err) stuck(d, err);
    return !err;
  };
  const root = extendedPath(dir);
  let st;
  try {
    st = lstatSync(root);
  } catch (e) {
    if (codeOf(e) === "ENOENT") out.gone = true;
    else stuck(root, codeOf(e));
    return out;
  }
  const link = st.isSymbolicLink();
  out.gone = !link && st.isDirectory() ? walk(root) : drop(root, link, st.size);
  return out;
}

/**
 * clearTree in rounds, for files a process still holds a moment after it exits (Windows): between rounds `between` runs (stop
 * what runs inside again), then a wait. Bounded — at most rounds − 1 waits — so ticket done never hangs for minutes.
 */
export async function deleteTree(
  dir: string,
  o: { rounds?: number; waitMs?: number; between?: () => Promise<unknown> } = {},
): Promise<Cleared> {
  const rounds = o.rounds ?? 4;
  for (let round = 1; ; round++) {
    const r = clearTree(dir);
    if (r.gone || round >= rounds) return r;
    await o.between?.();
    await sleep(o.waitMs ?? 2000);
  }
}

const WHY: Record<string, string> = {
  EBUSY: "in use by a program",
  EPERM: "in use or not permitted",
  EACCES: "access denied",
  ENAMETOOLONG: "path too long",
  ENOTEMPTY: "not empty",
};

/** The WARNING block for a folder that could not be deleted completely: what stayed, how big, the first failures, the fix. */
export function stayedWarning(dir: string, r: Cleared, fix: string, indent = ""): string {
  const lines = [`WARNING: ${native(dir)} could not be deleted completely: ${r.stayed} file(s), ${fmtBytes(r.bytes)}, stayed.`];
  for (const s of r.stuck) lines.push(`  ${s.code.padEnd(12)} ${s.path}${WHY[s.code] ? ` (${WHY[s.code]})` : ""}`);
  if (r.failed > r.stuck.length) lines.push(`  … and ${r.failed - r.stuck.length} more path(s) that could not be deleted`);
  lines.push(`  ${fix}`);
  return lines.map((l) => indent + l).join("\n");
}
