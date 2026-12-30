// Light worktrees: a package manager hardlinks its packages into a worktree only from a cache on the same volume (otherwise it
// copies all of them, into every worktree), and a Rust project builds a whole target/ per worktree unless told to share one.
// doctor runs these checks; they only read files and the environment, they never change a machine setting.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import type { Config } from "./config.ts";
import type { Check } from "./headless.ts";
import { which } from "./program.ts";
import { run } from "./run.ts";
import { HOME, IS_WIN, native, norm } from "./util.ts";

// ── A small TOML reader: string values by dotted key ("install.cache.dir") ─────────────────────────────────────────────
const unquote = (k: string) => k.trim().replace(/^"(.*)"$|^'(.*)'$/, (_, a, b) => a ?? b);
const dotted = (k: string) => k.split(".").map(unquote).join(".");
const ESC: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
/** A TOML string value at the start of `v` (basic or literal), or null. */
function tomlString(v: string): string | null {
  const basic = /^"((?:[^"\\]|\\.)*)"/.exec(v);
  if (basic) return basic[1].replace(/\\(.)/g, (_, ch) => ESC[ch] ?? ch);
  const literal = /^'([^']*)'/.exec(v);
  return literal ? literal[1] : null;
}

/**
 * The string values of a TOML file by dotted key: [tables], dotted keys and one-level inline tables
 * (`cache = { dir = "…" }`). Arrays of tables and multi-line values are skipped: the keys read here never use them.
 */
export function tomlStrings(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let table = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[[")) {
      table = "\0"; // an array of tables: its keys are not read
      continue;
    }
    const header = /^\[([^\]]+)\]/.exec(line);
    if (header) {
      table = dotted(header[1]);
      continue;
    }
    if (table === "\0") continue;
    const kv = /^((?:"[^"]*"|'[^']*'|[A-Za-z0-9_.\- ])+?)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = (table ? table + "." : "") + dotted(kv[1]);
    const s = tomlString(kv[2]);
    if (s !== null) out[key] = s;
    else if (kv[2].startsWith("{"))
      for (const m of kv[2].matchAll(/((?:"[^"]*"|'[^']*'|[A-Za-z0-9_.\-])+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)) out[`${key}.${dotted(m[1])}`] = tomlString(m[2])!;
  }
  return out;
}

const readText = (f: string): string | null => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};

// ── Volumes ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** key: compare these; label: for messages; root: the drive root (Windows) or the mount point (elsewhere). */
export type Volume = { key: string; label: string; root: string };
export type VolumeDeps = { win?: boolean; exists?: (p: string) => boolean; dev?: (p: string) => number | bigint };

/** p itself, or its nearest parent that exists: a folder not created yet lands on its parent's volume. Paths of Linux/macOS. */
export function existingAncestor(p: string, exists: (p: string) => boolean = existsSync): string {
  let cur = posix.resolve(p);
  while (!exists(cur)) {
    const up = posix.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return cur;
}

/**
 * The volume a path is on. Windows: its drive root (D:) or UNC share (\\server\share). Linux and macOS: the device id of
 * its nearest existing folder (stat), labelled with the mount point (the top folder with that device id).
 */
export function volumeOf(p: string, o: VolumeDeps = {}): Volume {
  const win = o.win ?? IS_WIN;
  if (win) {
    // A path without a drive ("\cache") is on the current drive, as Windows itself reads it.
    const n = (/^[A-Za-z]:|^[\\/]{2}/.test(p) ? p : resolve(p)).replace(/\\/g, "/");
    const unc = /^\/\/[^/]+\/[^/]+/.exec(n);
    if (unc) return { key: unc[0].toLowerCase(), label: unc[0].replace(/\//g, "\\"), root: unc[0] + "/" };
    const drive = /^([A-Za-z]):/.exec(n)?.[1].toUpperCase() ?? "?";
    return { key: drive + ":", label: drive + ":", root: drive + ":/" };
  }
  const exists = o.exists ?? existsSync;
  const dev = o.dev ?? ((x: string) => statSync(x).dev);
  let at = existingAncestor(p, exists);
  const id = String(dev(at));
  for (let up = posix.dirname(at); up !== at && exists(up) && String(dev(up)) === id; up = posix.dirname(up)) at = up;
  return { key: `dev:${id}`, label: at, root: at };
}

// ── Package caches ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** Where the cache folder comes from; the fix differs for each. */
export type CacheSource = "config-env" | "env" | "project" | "global" | "default";
export type CacheDir = { dir: string; source: CacheSource; file?: string };
export type CacheDeps = {
  /** The process environment (default: process.env). */
  env?: Record<string, string | undefined>;
  /** The user's home folder (default: the real one). */
  home?: string;
  read?: (f: string) => string | null;
};

/** A value of the config's "env" that differs per ticket ({worktree}, {ticket}, {n}, {port}) is not one shared folder. */
const perTicket = (v: string) => /\{(worktree|ticket|n|port)\}/.test(v);
/** `~/x` → the home folder; a relative path → from `base`. */
const expand = (p: string, base: string, home: string) => norm(p === "~" || /^~[\\/]/.test(p) ? join(home, p.slice(1)) : isAbsolute(p) ? p : resolve(base, p));

/** bunfig's cache folder: [install.cache] dir = "…", or the short form [install] cache = "…". */
function bunfigCache(file: string, read: (f: string) => string | null, home: string): string | null {
  const text = read(file);
  if (text === null) return null;
  const t = tomlStrings(text);
  const dir = t["install.cache.dir"] ?? t["install.cache"];
  return dir ? expand(dir, dirname(file), home) : null;
}

/**
 * bun's package cache, in bun's order: BUN_INSTALL_CACHE_DIR (the config's "env", which every ticket's .vixtab.env sets,
 * then the environment), [install.cache] dir in the project's bunfig.toml, then in the global one (~/.bunfig.toml, or
 * $XDG_CONFIG_HOME/.bunfig.toml), else $BUN_INSTALL/install/cache (~/.bun/install/cache).
 */
export function bunCacheDir(repo: string, cenv: Record<string, string>, o: CacheDeps = {}): CacheDir {
  const env = o.env ?? process.env, home = o.home ?? HOME, read = o.read ?? readText;
  const fromConfig = cenv.BUN_INSTALL_CACHE_DIR;
  if (fromConfig && !perTicket(fromConfig)) return { dir: expand(fromConfig, repo, home), source: "config-env" };
  if (env.BUN_INSTALL_CACHE_DIR) return { dir: expand(env.BUN_INSTALL_CACHE_DIR, repo, home), source: "env" };
  const project = join(repo, "bunfig.toml");
  const p = bunfigCache(project, read, home);
  if (p) return { dir: p, source: "project", file: project };
  const globals = [join(home, ".bunfig.toml"), ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, ".bunfig.toml")] : [])];
  for (const g of globals) {
    const d = bunfigCache(g, read, home);
    if (d) return { dir: d, source: "global", file: g };
  }
  return { dir: norm(join(env.BUN_INSTALL ? expand(env.BUN_INSTALL, repo, home) : join(home, ".bun"), "install", "cache")), source: "default" };
}

/** The store that the project's own files name (store-dir in .npmrc, storeDir in pnpm-workspace.yaml), or null. A value with a variable in it is pnpm's to read. */
export function pnpmProjectStore(repo: string, read: (f: string) => string | null = readText, home = HOME): string | null {
  for (const [file, line] of [["pnpm-workspace.yaml", /^storeDir:[ \t]+(.+)$/m], [".npmrc", /^[ \t]*store-dir[ \t]*=[ \t]*(.+)$/m]] as const) {
    const v = line.exec(read(join(repo, file)) ?? "")?.[1].replace(/[ \t]#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
    if (v && !v.includes("${")) return expand(v, repo, home);
  }
  return null;
}
/**
 * pnpm's store for a project that names none (`pnpm store path`), or null when pnpm is not on PATH or does not answer. It is asked in the nearest folder
 * around the project that is in no repository, never in the project: a launcher that picks a pnpm by the folder it is started in (the one that comes with
 * Node) would fetch and run the one that the repository names. The store depends on the volume, so a folder on another one is not asked.
 */
export function pnpmStorePath(repo: string, volume: (p: string) => Volume = volumeOf): string | null {
  const bin = which("pnpm");
  let at = repo; // stays there when even the root of the drive is in one
  for (let d = repo, up = dirname(d); ; d = up, up = dirname(d)) {
    if (existsSync(join(d, ".git"))) at = up === d ? repo : up;
    if (up === d) break;
  }
  if (!bin || at === repo || volume(at).key !== volume(repo).key) return null;
  const r = run([bin, "store", "path"], at);
  const line = r.out.trim().split(/\r?\n/).pop() ?? "";
  return r.code === 0 && line ? norm(line) : null;
}

/** The package managers a repository uses, from the lock files at its root. */
export function packageManagers(repo: string, exists: (p: string) => boolean = existsSync): ("bun" | "pnpm" | "npm")[] {
  const pms: ("bun" | "pnpm" | "npm")[] = [];
  if (exists(join(repo, "bun.lock")) || exists(join(repo, "bun.lockb"))) pms.push("bun");
  if (exists(join(repo, "pnpm-lock.yaml"))) pms.push("pnpm");
  if (exists(join(repo, "package-lock.json"))) pms.push("npm");
  return pms;
}

export type LightDeps = CacheDeps & VolumeDeps & {
  /** pnpm's store, for tests (default: pnpmStorePath). */
  pnpmStore?: (cwd: string) => string | null;
  volume?: (p: string) => Volume;
};

/** A folder for a cache on the worktrees' volume: <drive>/cache/<name> on Windows, next to the VixTab home elsewhere. */
function suggestion(home: string, vol: Volume, name: string, win: boolean): string {
  return win ? `${vol.root}cache/${name}` : norm(join(dirname(home), `.${name}-cache`));
}

const MEASURED = "measured: 606 MB per worktree copied, about 11 MB hardlinked";

/**
 * doctor's "pkg cache" lines: for bun and pnpm, is the cache on the volume of the worktrees (<home>)? A cache elsewhere ⇒ every
 * worktree gets a full copy of its packages. npm always copies: no line. Only reads, never changes a setting.
 */
export function packageCacheChecks(c: Pick<Config, "repo" | "home" | "env">, o: LightDeps = {}): Check[] {
  const out: Check[] = [];
  const win = o.win ?? IS_WIN;
  const vol = o.volume ?? ((p: string) => volumeOf(p, o));
  const exists = o.exists ?? existsSync;
  const pms = packageManagers(c.repo, exists);
  const homeVol = vol(c.home);
  if (pms.includes("bun")) {
    const b = bunCacheDir(c.repo, c.env, o), v = vol(b.dir);
    const from = { "config-env": "BUN_INSTALL_CACHE_DIR in the config's env", env: "BUN_INSTALL_CACHE_DIR", project: native(b.file ?? ""), global: native(b.file ?? ""), default: "bun's default" }[b.source];
    if (v.key === homeVol.key) out.push({ status: "OK", name: "pkg cache", detail: `bun's cache ${native(b.dir)} (${from}) is on the worktrees' volume (${homeVol.label}): packages are hardlinked` });
    else {
      const s = suggestion(c.home, homeVol, "bun", win);
      const then = "then run bun install again in each worktree";
      // A second [install.cache] header would make the file invalid, and every bun command on the machine would fail.
      const globalFile = join(o.home ?? HOME, ".bunfig.toml");
      const hasTable = /^\s*\[\s*install\.cache\s*\]/m.test((o.read ?? readText)(globalFile) ?? "");
      const fix = {
        "config-env": `set "BUN_INSTALL_CACHE_DIR" in the "env" of vixtab.config.json to a folder on ${homeVol.label} (e.g. ${s}), ${then}`,
        env: `set BUN_INSTALL_CACHE_DIR to a folder on ${homeVol.label} (e.g. ${s}), ${then} — a machine setting: change it yourself`,
        project: `change [install.cache] dir in ${native(b.file ?? "bunfig.toml")} to a folder on ${homeVol.label} (e.g. dir = "${s}"), ${then}`,
        global: `change [install.cache] dir in ${native(b.file ?? globalFile)} to a folder on ${homeVol.label} (e.g. dir = "${s}"), ${then} — a machine setting: change it yourself`,
        default: hasTable
          ? `under [install.cache] in ${native(globalFile)} add dir = "${s}" (a folder on ${homeVol.label}), ${then} — a machine setting: change it yourself`
          : `add these 2 lines to ${native(globalFile)} (a machine setting: change it yourself), ${then}:\n             [install.cache]\n             dir = "${s}"`,
      }[b.source];
      out.push({ status: "WARN", name: "pkg cache", detail: `bun's cache ${native(b.dir)} (${from}) is on ${v.label}, the worktrees on ${homeVol.label} — bun copies every package into each worktree instead of hardlinking (${MEASURED})`, fix });
    }
  }
  if (pms.includes("pnpm")) {
    const store = pnpmProjectStore(c.repo, o.read, o.home) ?? (o.pnpmStore ?? pnpmStorePath)(c.repo);
    if (!store) out.push({ status: "OK", name: "pkg cache", detail: "pnpm's store: unknown (pnpm is not on PATH here, or names none outside the project)" });
    else {
      const v = vol(store);
      if (v.key === homeVol.key) out.push({ status: "OK", name: "pkg cache", detail: `pnpm's store ${native(store)} is on the worktrees' volume (${homeVol.label}): packages are hardlinked` });
      else {
        const s = suggestion(c.home, homeVol, "pnpm-store", win);
        out.push({
          status: "WARN",
          name: "pkg cache",
          detail: `pnpm's store ${native(store)} is on ${v.label}, the worktrees on ${homeVol.label} — pnpm copies every package into each worktree instead of hardlinking`,
          fix: `pnpm config set store-dir "${s}" (or store-dir=${s} in .npmrc) — a folder on ${homeVol.label}; a machine setting: change it yourself`,
        });
      }
    }
  }
  return out;
}

// ── Rust ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A Cargo.toml at the repository root or one folder down (a workspace in a subfolder). */
export function isCargoProject(repo: string): boolean {
  if (existsSync(join(repo, "Cargo.toml"))) return true;
  try {
    return readdirSync(repo, { withFileTypes: true }).some((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules" && d.name !== "target" && existsSync(join(repo, d.name, "Cargo.toml")));
  } catch {
    return false;
  }
}

/**
 * How the worktrees of a Rust project share their builds: CARGO_TARGET_DIR (one target folder) or RUSTC_WRAPPER (sccache),
 * from the config's "env", the environment, cargo's own config (build.target-dir, build.rustc-wrapper; the project's
 * .cargo/config.toml counts only with an absolute target-dir). null: every worktree builds its own target/.
 */
export function rustSharing(repo: string, cenv: Record<string, string>, o: CacheDeps = {}): string | null {
  const env = o.env ?? process.env, home = o.home ?? HOME, read = o.read ?? readText;
  for (const k of ["CARGO_TARGET_DIR", "RUSTC_WRAPPER"]) {
    const v = cenv[k];
    if (v && !perTicket(v)) return `${k}=${v} in the config's env`;
  }
  for (const k of ["CARGO_TARGET_DIR", "RUSTC_WRAPPER"]) if (env[k] && !cenv[k]) return `${k}=${env[k]} in the environment`;
  const cargoHome = env.CARGO_HOME || join(home, ".cargo");
  const configs: [string, boolean][] = [
    [join(repo, ".cargo", "config.toml"), true],
    [join(repo, ".cargo", "config"), true],
    [join(cargoHome, "config.toml"), false],
    [join(cargoHome, "config"), false],
  ];
  for (const [f, inRepo] of configs) {
    const text = read(f);
    if (text === null) continue;
    const t = tomlStrings(text);
    if (t["build.rustc-wrapper"]) return `build.rustc-wrapper = ${t["build.rustc-wrapper"]} in ${native(f)}`;
    const dir = t["build.target-dir"];
    if (dir && (!inRepo || isAbsolute(dir))) return `build.target-dir = ${dir} in ${native(f)}`;
  }
  return null;
}

/** doctor's "rust" line for a Rust project: a shared target folder or sccache, else every worktree builds everything again. */
export function rustCheck(c: Pick<Config, "repo" | "env">, o: CacheDeps & { cargo?: boolean } = {}): Check | null {
  if (!(o.cargo ?? isCargoProject(c.repo))) return null;
  const shared = rustSharing(c.repo, c.env, o);
  if (shared) return { status: "OK", name: "rust", detail: `worktrees share their builds: ${shared}` };
  return {
    status: "WARN",
    name: "rust",
    detail: "Rust project: each worktree builds its own target/ from scratch (gigabytes and a full build per ticket)",
    fix: `"env": { "CARGO_TARGET_DIR": "<shared folder>" } in vixtab.config.json (one target for every worktree, but cargo's lock on it runs their builds one at a time), or sccache (RUSTC_WRAPPER=sccache: separate targets, compiled crates shared, builds in parallel)`,
  };
}
