// Incremental tests: a test that already passed on identical inputs does not run again.
//
// A project's `tests.steps` (config.ts) run in order — consecutive steps of one `group` at the same time, and with
// `tests.order` "fail-fast" the steps that fail most often per minute of run time first (failFastOrder). A step without
// `files` is one unit; a step with `files` has one unit per matching file (with `split`, the units to run are dealt into
// parts by their last green times, which run at the same time: dealParts; split "auto" chooses how many per run: splitChoice;
// parts are not steps in the store). Each unit has a key: a hash of the step's name and command, the programs that command
// starts with their versions (toolchain.ts), the platform, the contents of the step's inputs and the contents of the unit's
// dependency set. A green run of a unit writes one small record under that key in the project's store, <home>/test-cache/,
// which every worktree of the project shares: identical inputs in another worktree, phase or ticket ⇒ the unit is already
// green and does not run. What a run proves green is decided in one place, creditedUnits.
//
// Contents are git blob ids: for tracked files unchanged in the worktree the ids `git ls-files -s` lists (no reading on big
// repos); the same id is computed for modified and untracked files.
//
// The dependency set of a JS/TS unit is the unit and its static import closure (import / export … from / import() /
// require() / require.resolve() with literal specifiers; relative paths with the TS/JS extension and index rules; a workspace
// package named by a specifier ⇒ all its files; a bare npm package ⇒ nothing, the lockfile in the step's inputs covers it),
// plus what `deps` and a `// vixtab-test-deps: <glob> …` comment in the unit add. A unit is WIDE — it depends on every tracked
// and untracked-not-ignored file except the other units of its step — when it or a file of its closure starts processes, finds
// files relative to its own source, imports a computed path or something the scanner cannot resolve, or when it is not a
// JS/TS file at all; unless a `deps` entry or the comment covers it. Any error while scanning or hashing ⇒ the unit runs, and
// the reason is printed: nothing is ever skipped because of an error.
//
// An observed step (`observe` true, experimental: src/core/observe.ts) traces its runs: each unit's green run also
// records what it and every process it started really used — files read or loaded, paths looked up, folders listed — as a
// variant under its observed key (its static parts without the wide fallback). Once a unit has such a record, it is green
// when one of its variants matches the worktree now; until then its static key decides.
//
// What the verification of main found (src/core/verifystate.ts) counts too: a dependency learned from a commit that broke a unit
// is part of the unit's key like one written in `deps`, and while a unit is red on main only a green run after that counts, and
// its failing there too stops nobody (sameRed, and by its inputs when it names no test: src/core/redkey.ts).
//
// A run in which a unit is red leaves a mark on its key, and a green record counts only when its run began after the last mark: asked whenever a record is read
// (TestStore.stands), so without a lock, whatever could not be deleted and whoever died half-way. A doubt costs 1 more run, never a green that is not true.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { builtinModules } from "node:module";
import { setPriority } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative } from "node:path";
import { platform as host } from "../platform/index.ts";
import { type Config, SPLIT_CPUS_PER_PART, type SplitAuto, type TestStep } from "./config.ts";
import { partPlacer, runCpus } from "./cpugroups.ts";
import type { ProgressPart } from "./progress.ts";
import { type CpuClaim, type SlotCpus, type SlotWork, configClaim, inheritedSlot, setCpusEnv, takeHeavySlot, usedClaim } from "./heavy.ts";
import { CPUS_ENV, SLOT_ENV, slotMarker } from "./heavyenv.ts";
import { Locks } from "./locks.ts";
import { MadeRun, type Seen, type Stands, foldersOf, madeKnown, madeStands, redCounts } from "./made.ts";
import { type ObservedSet, type Runner, type UnitTrace, ensureTracer, observedStep, packageScripts, readTraces, traceEnv } from "./observe.ts";
import { inputsOf, sameInputs, untouched } from "./redkey.ts";
import { type SameRun, isApart, unitsOfRun } from "./redrun.ts";
import { machineCpus, overCap } from "./resources.ts";
import {
  ANSI, type Errors, type Load, type RetryRecord, type RetryTiming, type TestFailure, OutputWatch, addRetry, cpuAvgSince, cpuClock, failureList, loadOf, recordFlaky, retryLine,
  NO_NAME, SUMMED, isTimeout, retryRecord, retryVerdict, strayError, timeoutRegex,
} from "./retry.ts";
import { which } from "./program.ts";
import { type RunBox, checkoutOf, commandKey, commandLine, gitBytes, gitDirs, gitOk, refAt, runBounded, shellCommand } from "./run.ts";
import { fmtDuration } from "./format.ts";
import { ranEnds, ranGreen, ranIn, ranNot, ranStarts, tookHere, tookIn } from "./ran.ts";
import { type NoRoom, noRoomText, readTook, writesTo } from "./room.ts";
import { UnitLane, type UnitPaths, bunPathsFor, bunQuietFilter } from "./unitprogress.ts";
import { IS_WIN, VixError, afterWork, fileHooks, fileKey, fmtMB, insist, isInside, norm, nowIso, samePath, tidy, writeAtomic } from "./util.ts";
import { type Program, Toolchain, programsChanged, toolchainKey } from "./toolchain.ts";
import { type MainFacts, type RedTest, mainFacts, readVerify, redSince, seenLast, unitId, updateLearned, verifyWorktreeOf } from "./verifystate.ts";

/** Exit code of a test run stopped by its time limit (the same as a merge's). */
export const TESTS_TIMEOUT_EXIT = 124;
/** Bumped when the key's recipe changes: older records then simply miss (2: the programs of the command). */
const KEY_VERSION = 2;
export const PLATFORM = `${process.platform}-${process.arch}`;

const JS_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const errText = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0];

// ── Files and their contents ─────────────────────────────────────────────────────────────────────────────────────────────

/** The files of a worktree (tracked and untracked-not-ignored, repo-relative with "/") and their content hashes. */
/** The id that git gives a file with these bytes. */
const blobId = (data: Uint8Array, algo: "sha1" | "sha256") => new Bun.CryptoHasher(algo).update(`blob ${data.length}\0`).update(data).digest("hex");

/** Of a worktree, or with `commit` of that commit and of nothing else, seen from a worktree of its repository: what is the same there is read there. */
export class Tree {
  readonly files: string[];
  readonly set: Set<string>;
  /** The repository's object format, seen from the length of the index's ids (sha1 when the index is empty). */
  readonly algo: "sha1" | "sha256" = "sha1";
  private clean = new Map<string, string>();
  private memo = new Map<string, string>();
  constructor(readonly root: string, readonly commit?: string) {
    const staged = new Map<string, string>(), all = new Set<string>(), modified = new Set<string>(), deleted = new Set<string>();
    // "<mode> <type> <id>\t<path>"
    for (const e of commit ? gitOk(root, "ls-tree", "-r", "-z", "--full-tree", commit).split("\0") : []) {
      if (!e) continue;
      const tab = e.indexOf("\t"), [, type, id] = e.slice(0, tab).split(" "), p = e.slice(tab + 1);
      all.add(p);
      staged.set(p, type === "commit" ? `commit:${id}` : id);
      if (id.length === 64) this.algo = "sha256";
    }
    // 1 listing, tagged. "? <path>": untracked and not ignored. "<tag> <mode> <id> <stage>\t<path>": in the index, again as "C …" when it is
    // changed in the worktree and as "R …" when it is deleted there.
    for (const e of commit ? [] : gitOk(root, "ls-files", "-z", "-t", "-s", "-c", "-m", "-d", "-o", "--exclude-standard").split("\0")) {
      const tag = e[0];
      if (!tag) continue;
      if (tag === "?") {
        if (!e.endsWith("/")) all.add(e.slice(2)); // "x/": a nested repository
        continue;
      }
      const tab = e.indexOf("\t"), [mode, id, stage] = e.slice(2, tab).split(" "), p = e.slice(tab + 1);
      if (tag === "C") modified.add(p);
      else if (tag === "R") deleted.add(p);
      else {
        all.add(p);
        // A conflicted file (stage 1-3) is hashed from the worktree; a submodule by the commit recorded for it.
        if (stage === "0") staged.set(p, mode === "160000" ? `commit:${id}` : id);
        if (id.length === 64) this.algo = "sha256";
      }
    }
    for (const p of deleted) all.delete(p);
    for (const [p, id] of staged) if (!modified.has(p)) this.clean.set(p, id);
    this.files = [...all].sort();
    this.set = all;
  }
  /** The content hash of a repo-relative file: its git blob id. Throws when it cannot be read. */
  hash(p: string): string {
    const known = this.clean.get(p) ?? this.memo.get(p);
    if (known) return known;
    if (this.commit) throw new Error(`${this.commit} has no ${p}`);
    let data: Buffer;
    try {
      data = readFileSync(join(this.root, p));
    } catch (e: any) {
      throw new Error(e?.code === "EISDIR" ? `${p} is a submodule with changes` : `cannot read ${p}: ${errText(e)}`);
    }
    const id = blobId(data, this.algo);
    this.memo.set(p, id);
    return id;
  }
  /** The bytes of a file of the tree. Throws when it cannot be read. */
  read(p: string): Buffer {
    if (!this.commit) return readFileSync(join(this.root, p));
    const id = this.clean.get(p);
    if (!id) throw new Error(`${this.commit} has no ${p}`);
    const data = this.here(p) ?? this.contents(posix.extname(p), p).get(p);
    if (!data) throw new Error(`cannot read ${p} of ${this.commit}`);
    return data;
  }
  /** A file of the commit, when the worktree has it with the same contents. */
  private here(p: string): Buffer | null {
    try {
      const data = readFileSync(join(this.root, p));
      return this.idOf(p, data) === this.clean.get(p) ? data : null;
    } catch {
      return null;
    }
  }
  /**
   * Which of these paths, that the commit has not, can be there all the same, as git ignores them: something makes them (a setup, a build). With 1 start of git. All of them when that cannot be
   * said, as the worktree has other rules than the commit. What is outside the repository is the machine's, and the same for each commit.
   */
  ignored(paths: string[]): Set<string> {
    const inside = paths.filter((p) => p !== ".." && !p.startsWith("../"));
    if (!inside.length) return new Set();
    const known = this.files.every((p) => posix.basename(p) !== ".gitignore" || this.here(p));
    const r = known ? gitBytes(this.root, ["check-ignore", "--no-index", "-z", "--stdin"], Buffer.from(inside.map((p) => `${p}\0${p}/\0`).join(""))) : null; // "gen/" is a rule for a folder only
    if (r?.exitCode !== 0 && r?.exitCode !== 1) return new Set(inside); // 1: none of them is
    return new Set(r.stdout.toString("utf8").split("\0").map((p) => p.replace(/\/$/, "")));
  }
  /** What the worktree has not as the commit has it: the names, and by extension the contents, with 1 start of git for all of a kind. */
  private differ: string[] | null = null;
  private others = new Map<string, Map<string, Buffer>>();
  private contents(ext: string, asked: string): Map<string, Buffer> {
    const had = this.others.get(ext);
    if (had?.has(asked)) return had;
    this.differ ??= gitOk(this.root, "diff", "--name-only", "--no-renames", "-z", this.commit!).split("\0");
    const of = [...new Set([asked, ...(had ? [] : this.differ)])].filter((p) => posix.extname(p) === ext && /^[0-9a-f]+$/.test(this.clean.get(p) ?? ""));
    const all = had ?? new Map<string, Buffer>(), r = gitBytes(this.root, ["cat-file", "--batch"], Buffer.from(of.map((p) => `${this.clean.get(p)}\n`).join("")));
    if (r.exitCode !== 0) throw new Error(r.stderr.toString().trim());
    // "<id> <type> <size>\n<contents>\n", or "<id> missing\n"
    const out = Buffer.from(r.stdout);
    let at = 0;
    for (const p of of) {
      const end = out.indexOf(10, at), [, type, size] = out.toString("latin1", at, end).split(" ");
      at = end + 1;
      if (type === "missing") continue;
      all.set(p, out.subarray(at, at + Number(size)));
      at += Number(size) + 1;
    }
    this.others.set(ext, all);
    return all;
  }
  /** The id under which something may be kept that was found in `data`, just read from file p: hash(p) only when these are the bytes, or git's own form of them with LF, that it stands for. */
  idOf(p: string, data: Buffer): string {
    const id = blobId(data, this.algo), listed = this.hash(p);
    return id !== listed && data.includes("\r\n") && blobId(Buffer.from(data.toString("latin1").replaceAll("\r\n", "\n"), "latin1"), this.algo) === listed ? listed : id;
  }
  /** A file of the tree, or one that exists on disk though git ignores it (a generated module an import names); of a commit, only what that has. */
  has(p: string): boolean {
    if (this.set.has(p)) return true;
    if (this.commit) return false;
    try {
      return statSync(join(this.root, p)).isFile();
    } catch {
      return false;
    }
  }
  /** Every file of the tree below folder `dir` ("" = all). */
  under(dir: string): string[] {
    return dir ? this.files.filter((p) => p.startsWith(`${dir}/`)) : this.files;
  }
  /** The names in folder `dir` ("" or ".": the root) by the files of the tree, sorted; null: no file is below it. */
  names(dir: string): string[] | null {
    if (!this.folders) {
      this.folders = new Map([["", new Set()]]);
      for (const p of this.files)
        for (let at = p; at; ) {
          const cut = at.lastIndexOf("/"), up = cut < 0 ? "" : at.slice(0, cut), had = this.folders.get(up), is = had ?? new Set<string>();
          if (!had) this.folders.set(up, is);
          if (is.has(at.slice(cut + 1))) break;
          is.add(at.slice(cut + 1));
          at = up;
        }
    }
    const is = this.folders.get(dir === "." ? "" : dir);
    return is ? [...is].sort() : null;
  }
  private folders: Map<string, Set<string>> | null = null;
  /**
   * Hash now every file changed in the worktree or untracked (at most `max`; tracked unchanged files are known from the
   * index already), so that this tree keeps telling the contents of before a run.
   */
  snapshot(max = 2000): void {
    const dirty = this.files.filter((p) => !this.clean.has(p));
    if (dirty.length > max) return;
    for (const p of dirty) {
      try {
        this.hash(p);
      } catch {}
    }
  }
}

/**
 * A matcher for repo-relative paths. A pattern with glob characters is a Bun glob ("src/**", "test/**\/*.test.ts"); one without
 * names a file or a folder ("src" = everything below src/). "!pattern" excludes.
 */
export function globMatcher(patterns: string[]): (p: string) => boolean {
  const inc: ((p: string) => boolean)[] = [], exc: ((p: string) => boolean)[] = [];
  for (const raw of patterns) {
    const neg = raw.startsWith("!");
    const pat = (neg ? raw.slice(1) : raw).trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    let fn: (p: string) => boolean;
    if (!pat || pat === "." || pat === "**") fn = () => true;
    else if (/[*?[\]{}]/.test(pat)) {
      const g = new Bun.Glob(pat);
      fn = (p) => g.match(p);
    } else fn = (p) => p === pat || p.startsWith(`${pat}/`);
    (neg ? exc : inc).push(fn);
  }
  return (p) => inc.some((f) => f(p)) && !exc.some((f) => f(p));
}

/** One hash over sorted (path, content hash) pairs. */
export function digestPairs(pairs: [string, string][]): string {
  const h = new Bun.CryptoHasher("sha256");
  for (const [p, id] of pairs) h.update(`${p}\0${id}\n`);
  return h.digest("hex");
}

/** The key of one unit: what makes two runs identical. `inputs` and `deps` are digests (digestPairs), `tools` a toolchainKey. */
export function unitKey(k: { step: string; run: string; tools: string; platform: string; unit: string; inputs: string; deps: string; cwd?: string }): string {
  return sha256(JSON.stringify({ v: KEY_VERSION, step: k.step, run: commandKey(k.run, k.platform), tools: k.tools, platform: k.platform, unit: k.unit, cwd: k.cwd ?? "", inputs: k.inputs, deps: k.deps }));
}

// ── Import scan ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What one source file says about its dependencies (cached by content). */
export type Scan = {
  /** Literal module specifiers: import, export … from, import(), require(), require.resolve(). */
  specs: string[];
  /** Literal paths of `new URL("<path>", import.meta.url)`: files (or folders) next to the source. */
  urls: string[];
  /** How it starts processes ("Bun.spawnSync", "child_process", …), or null. */
  spawns: string | null;
  /** It finds files relative to its own source (import.meta.dir, __dirname, …) other than through `new URL`. */
  locates: boolean;
  /** It imports or requires a computed specifier (`import(name)`). */
  computed: boolean;
  /** Globs of `// vixtab-test-deps: <glob> …` comments. */
  depsComment: string[];
};

const SPAWNS: RegExp[] = [
  /\bchild_process\b/,
  /\bBun\s*\.\s*(?:spawnSync|spawn|\$)/,
  /(?<![\w$.])(?:spawnSync|spawn|execFileSync|execFile|execSync|exec|fork)\s*\(/,
  /\bexeca\b/,
  /(?<![\w$\\])\$\s*`/, // Bun shell: $`ls`
];
const NEW_URL = /\bnew\s+URL\s*\(\s*(["'`])([^"'`$\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;
const LOCATES = /\bimport\.meta\.(?:dir|dirname|url|path|filename|resolve)\b|\b__dirname\b|\b__filename\b/;
const COMPUTED = /(?<![\w$.])(?:import|require)\s*\((?!\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`$\n]*`)\s*[,)])(?!\s*\))/;
const REQUIRE_RESOLVE = /\brequire\s*\.\s*resolve\s*\(\s*(["'])([^"'\n]+)\1/g;
const DEPS_COMMENT = /(?:\/\/|\/\*|#|\*)\s*vixtab-test-deps:([^\n]*)/g;

const transpilers = new Map<string, Bun.Transpiler>();
const loaderOf = (p: string) => (/\.tsx$/i.test(p) ? "tsx" : /\.[cm]?ts$/i.test(p) ? "ts" : "jsx");

/** The `vixtab-test-deps` globs in a file's text (any language: after //, /*, * or #). */
export function depsCommentGlobs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(DEPS_COMMENT)) out.push(...m[1].replace(/\*\/.*$/, "").split(/\s+/).filter(Boolean));
  return out;
}

const HASHBANG = /^(\uFEFF?)#![^\n\r\u2028\u2029]*/;
/** The text without its hashbang line, which Bun.Transpiler rejects; the line terminator stays, so line numbers do not move. */
export const stripHashbang = (code: string): string => code.replace(HASHBANG, "$1");

/** Scan one JS/TS source. Throws when it does not parse. */
export function scanSource(code: string, path: string): Scan {
  const loader = loaderOf(path);
  let t = transpilers.get(loader);
  if (!t) transpilers.set(loader, (t = new Bun.Transpiler({ loader: loader as "ts" })));
  const specs = new Set(t.scanImports(stripHashbang(code)).map((i) => i.path));
  for (const m of code.matchAll(REQUIRE_RESOLVE)) specs.add(m[2]);
  const urls = [...code.matchAll(NEW_URL)].map((m) => m[2]);
  let spawns: string | null = null;
  for (const re of SPAWNS) {
    const m = re.exec(code);
    if (m) {
      spawns = m[0].replace(/[\s(]+/g, "");
      break;
    }
  }
  return { specs: [...specs], urls, spawns, locates: LOCATES.test(code.replace(NEW_URL, "")), computed: COMPUTED.test(code), depsComment: depsCommentGlobs(code) };
}

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, "")]));
const EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const JS_TWIN: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/** Module resolution against a Tree: relative paths, workspace packages, and what an installed package covers. */
export class Resolver {
  private workspaces = new Map<string, string>();
  private pkgs = new Map<string, any>();
  private memo = new Map<string, string[] | "external" | null>();
  private installed = new Map<string, boolean>();
  constructor(private tree: Tree) {
    const root = this.pkg("");
    const patterns: string[] = Array.isArray(root?.workspaces) ? root.workspaces : Array.isArray(root?.workspaces?.packages) ? root.workspaces.packages : [];
    try {
      // pnpm-workspace.yaml: the items of its "packages:" list.
      const yaml = tree.read("pnpm-workspace.yaml").toString("utf8");
      const block = /^packages:\s*\n((?:[ \t]+.*\n?|\s*\n)*)/m.exec(yaml)?.[1] ?? "";
      for (const m of block.matchAll(/^\s*-\s*["']?([^"'#\n]+?)["']?\s*(?:#.*)?$/gm)) patterns.push(m[1]);
    } catch {}
    if (patterns.length) {
      const isWs = globMatcher(patterns.map(String));
      for (const p of tree.files) {
        if (!p.endsWith("/package.json")) continue;
        const dir = p.slice(0, -"/package.json".length);
        const name = isWs(dir) ? this.pkg(dir)?.name : null;
        if (typeof name === "string" && name) this.workspaces.set(name, dir);
      }
    }
    if (typeof root?.name === "string" && root.name && !this.workspaces.has(root.name)) this.workspaces.set(root.name, "");
  }
  private pkg(dir: string): any {
    if (!this.pkgs.has(dir)) {
      let v: any = null;
      try {
        v = JSON.parse(this.tree.read(dir ? `${dir}/package.json` : "package.json").toString("utf8"));
      } catch {}
      this.pkgs.set(dir, v);
    }
    return this.pkgs.get(dir);
  }
  /** The folders from `dir` up to the repository root ("" last). */
  private ancestors(dir: string): string[] {
    const out: string[] = [];
    for (let d = dir === "." ? "" : dir; ; d = posix.dirname(d) === "." ? "" : posix.dirname(d)) {
      out.push(d);
      if (!d) return out;
    }
  }
  /** A package that a package.json on the way up declares, or that a node_modules folder on the way up holds. */
  private known(from: string, name: string): boolean {
    for (const d of this.ancestors(posix.dirname(from))) {
      const p = this.pkg(d);
      if (p && ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((f) => p[f] && typeof p[f] === "object" && name in p[f])) return true;
      const k = `${d}\0${name}`;
      if (!this.installed.has(k)) this.installed.set(k, existsSync(join(this.tree.root, d, "node_modules", name)));
      if (this.installed.get(k)) return true;
    }
    return false;
  }
  /** A file for a repo-relative module path: as is, with a TS twin of a .js path, with an extension, or a folder's index. */
  file(base: string): string | null {
    const ext = posix.extname(base).toLowerCase();
    const pre = base === "." || base === "" ? "" : `${base}/`;
    const cands = [base, ...(JS_TWIN[ext] ?? []).map((e) => base.slice(0, -ext.length) + e), ...EXTS.map((e) => base + e), ...EXTS.map((e) => `${pre}index${e}`)];
    return cands.find((c) => c && this.tree.set.has(c)) ?? cands.find((c) => c && this.tree.has(c)) ?? null;
  }
  /** Files a specifier brings in; "external" = nothing to hash (a builtin, an installed package); null = cannot resolve. */
  resolve(from: string, spec: string): string[] | "external" | null {
    const k = `${posix.dirname(from)}\0${spec}`;
    if (!this.memo.has(k)) this.memo.set(k, this.resolveNow(from, spec));
    return this.memo.get(k)!;
  }
  private resolveNow(from: string, spec: string): string[] | "external" | null {
    if (spec.startsWith("#")) return null; // package.json "imports": not followed
    const s = spec.replace(/[?#].*$/, "");
    if (!s) return null;
    if (/^(?:node|bun):/.test(s) || s === "bun" || BUILTINS.has(s) || BUILTINS.has(s.split("/")[0])) return "external";
    if (/^(?:https?|data):/i.test(s)) return "external";
    if (/^file:/i.test(s)) return null;
    if (s.startsWith(".") || s.startsWith("/") || isAbsolute(s)) {
      let base: string;
      if (s.startsWith(".")) base = posix.normalize(posix.join(posix.dirname(from), s));
      else if (isInside(s, this.tree.root)) base = norm(relative(this.tree.root, s));
      else return null;
      if (base === ".." || base.startsWith("../")) return null;
      const f = this.file(base.replace(/\/+$/, "") || ".");
      return f ? [f] : null;
    }
    const name = s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0];
    const ws = this.workspaces.get(name);
    if (ws !== undefined) return this.tree.under(ws);
    return this.known(from, name) ? "external" : null;
  }
}

/**
 * Scans cached by content (blob id): one JSON file per project, shared by its worktrees, the most recent entries kept.
 * v 1 kept a scan under what the file was when the files were listed, not under what was scanned: none of those is taken over.
 */
class ScanCache {
  private map = new Map<string, Scan & { t: number }>();
  private dirty = false;
  constructor(private file: string) {
    try {
      const j = JSON.parse(readFileSync(file, "utf8"));
      if (j?.v === 2 && j.entries && typeof j.entries === "object") for (const [k, v] of Object.entries(j.entries)) this.map.set(k, v as Scan & { t: number });
    } catch {}
  }
  get(key: string): Scan | undefined {
    return this.map.get(key);
  }
  set(key: string, s: Scan): void {
    this.map.set(key, { ...s, t: Date.now() });
    this.dirty = true;
  }
  save(max = 20_000): void {
    if (!this.dirty) return;
    try {
      const entries = [...this.map].sort((a, b) => b[1].t - a[1].t).slice(0, max);
      mkdirSync(join(this.file, ".."), { recursive: true });
      writeAtomic(this.file, JSON.stringify({ v: 2, entries: Object.fromEntries(entries) }));
      this.dirty = false;
    } catch {} // a lost cache only costs a re-scan
  }
}

// ── The store ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One green (step, key). */
export type GreenRecord = {
  at: string;
  /** How long it ran: its JUnit time scaled so that the units of its run add up to the run's wall time, else an equal share. */
  ms: number;
  worktree: string;
  head: string;
  step: string;
  /** The unit file of a step with files. */
  unit?: string;
  ticket?: string;
  /** VIXTAB_PHASE of the run: pre / locked during a merge. */
  phase?: string;
  /** How many rounds of main's verification had ended when it was recorded (VerifyState.rounds). */
  round?: number;
  /** When its run began (ms). Absent in a record of an older vixtab: nobody knows, so any red on its key counts as later. */
  began?: number;
  kind: "test" | "cache";
};
/**
 * What an observed unit used in one green run (src/core/observe.ts), besides its static key: files read or loaded (their
 * content hash, 20 hex; "-" absent, "dir" a folder), paths stat'ed ("f" file, "d" folder, "o" other, "-" absent) and folders
 * listed (a hash of their sorted names, "-" absent). Paths already in the static key are left out.
 */
export type ObservedVariant = {
  at: string; ms: number; worktree: string; head: string; ticket?: string; phase?: string; round?: number; began?: number;
  files: Record<string, string>; stats: Record<string, string>; dirs: Record<string, string>;
};
/** The record of an observed unit's static key: the newest variant's fields, and its variants (newest first, OBSERVED_KEEP). */
export type ObservedRecord = GreenRecord & { observed: ObservedVariant[] };
const OBSERVED_KEEP = 4;
/** The key of what an observed unit used on some inputs, for a red on these. */
const variantKey = (okey: string, v: ObservedVariant) => sha256(`variant\0${okey}\0${JSON.stringify([v.files, v.stats, v.dirs])}`);
/** Such a variant as the green record of its unit. */
const asGreen = (u: { step: string; unit: string }, v: ObservedVariant): GreenRecord => ({ at: v.at, ms: v.ms, worktree: v.worktree, head: v.head, step: u.step, ...(u.unit ? { unit: u.unit } : {}), ticket: v.ticket, phase: v.phase, round: v.round, began: v.began, kind: "test" });
/** The key of any red run of an observed unit: nobody knows what it used in that. */
const anyInputs = (okey: string) => sha256(`any inputs\0${okey}`);
/** Why a green unit is not recorded: a red one beside it. */
const RED_BESIDE = "a run was red on the same inputs meanwhile", RED_SOMEWHERE = "a run of it was red meanwhile, on these inputs or on others";
/**
 * What the last green run of a unit saw, to explain why it runs again (`files` only when the set is small), and the times of
 * its recent green runs (ms, oldest first, at most RECENT_KEEP; absent in records of an older vixtab). An observed one (okey:
 * its observed key) keeps its static pairs in `files` and in `obs` every path it used (a folder listed ends in "/"). `tools`: the
 * programs of its command (absent in records of an older vixtab). first: what a step without files took in its last run that was the first
 * one in its worktree. Most runs are where everything is built already, so among the recent ones there may be none of these.
 */
type LastGreen = { key: string; at: string; run: string; tools?: Program[]; platform: string; files?: Record<string, string>; recent?: number[]; first?: number; okey?: string; obs?: string[] };
/**
 * A unit whose own run, alone, exited 0 without a test of it in the report (it has none, or it ends the runner): on the same
 * key it is not run alone a 2nd time. hides: other files of a run it was in were missing from the report too and had tests
 * when they ran alone: it runs alone from the start, whatever its key.
 */
type Nameless = { key: string; hides: boolean };
/**
 * A unit was red on key `on`, in a run that ended at `at` (ms): 1 line of <home>/test-cache/last/red-<key>.jsonl. Lines are only added, so no red and no note about one can put
 * back an older time. in: the key of the record that it speaks against, where that is another one (a variant of an observed unit).
 */
export type RedRecord = { on: string; step: string; unit: string; at: number; in?: string };
/** How many recent green times "last green" keeps per unit (vixtab test --stats shows their median). */
const RECENT_KEEP = 10;

const KEY_FILE = /^[0-9a-f]{64}\.json$/;
const DAY = 86_400_000;
/** The longest a record (and what explains it) stays unused; prune looks at most this often. */
const MAX_AGE = 30 * DAY, PRUNE_EVERY = 3_600_000;
/** The longest time between 2 uses of a record, measured since `since`: the longest (ms) of each day (UTC) of the last 30. */
type Reuse = { v: 1; since: string; days: Record<string, number> };
/** The longest gap this process saw, by store folder (its planners each open the store). */
const longestGap = new Map<string, number>();
/** `f` for every one of `xs`, 32 at a time: file calls on their own threads (50 000 stats: 0.5 s, one by one 3 s). */
async function eachOf<T>(xs: T[], f: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (i < xs.length) await f(xs[i++]);
  }));
}
export const storeDir = (c: Config) => join(c.home, "test-cache");
const toolchain = (c: Config, W: string, cwd = W) => new Toolchain(W, { cwd, memory: join(storeDir(c), "last") });

/** Said when a red could not be held against what was green before: a record of that may still count. */
const unheard = (of: { step: string; unit: string }, e: any) => console.error(`tests: ${of.unit || `step ${of.step}`} was red, which could not be noted (${e?.message ?? e}): if it was green on the same inputs before, that may still count`);

/** The project's store of green records: <home>/test-cache/<key>.json, shared by every worktree; writes are atomic. */
export class TestStore {
  constructor(readonly dir: string) {}
  private file = (key: string) => join(this.dir, `${key}.json`);
  private lastFile = (step: string, unit: string) => join(this.dir, "last", `${sha256(`${step}\0${unit}`).slice(0, 40)}.json`);
  /** The green record of a key (and mark it used, so pruning keeps it; how long it waited says how long to keep others), or null. */
  get(key: string): GreenRecord | null {
    const r = this.read<GreenRecord>(this.file(key));
    return r && this.stands(key, r) ? (this.used(key), r) : null;
  }
  private used(key: string): void {
    try {
      const f = this.file(key), now = new Date();
      this.noteGap(now.getTime() - statSync(f).mtimeMs);
      utimesSync(f, now, now);
    } catch {}
  }
  private read<T>(file: string): T | null {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch {
      return null;
    }
  }
  /**
   * Whether green `r` on `key` says more than the last red there: its run began after that. So a record counts for nothing from the moment that a red has left its mark, also one
   * that could not be deleted.
   */
  stands(key: string, r: { began?: number }): boolean {
    return (r.began ?? 0) > (this.getRed(key)?.at ?? -1);
  }
  /** The green record of a key without marking it used, also one that a red spoke against (an estimate reads old records), or null. */
  peek(key: string): GreenRecord | null {
    return this.read<GreenRecord>(this.file(key)) ?? this.read<{ was: GreenRecord }>(this.wasFile(key))?.was ?? null;
  }
  /** Whether a unit was ever green on this key, however old that is and whatever came after: the key alone does not decide how it goes then (inputsOf). The one place that says so. */
  wasGreen(key: string): boolean {
    return !!this.peek(key);
  }
  /** Record a green run that began at `began` (ms). false: it counts for nothing, as another run was red on this key since then (red). */
  put(key: string, rec: GreenRecord, began = Date.now()): boolean {
    const r = { ...rec, began };
    if (this.stands(key, r)) {
      mkdirSync(this.dir, { recursive: true });
      writeAtomic(this.file(key), JSON.stringify(r));
      if (this.stands(key, r)) return true;
    }
    this.keepWas(key, r);
    return false;
  }
  private redFile = (key: string) => join(this.dir, "last", `red-${key}.jsonl`);
  private wasFile = (key: string) => join(this.dir, "last", `was-${key}.json`);
  private notedFile = (key: string) => join(this.dir, "last", `noted-${key}.json`);
  /** The JSON lines of a file; one that a killed process left half-written is none. */
  private lines = <T>(file: string): T[] =>
    readFileSync(file, "utf8").split("\n").flatMap((l) => {
      try {
        return l ? [JSON.parse(l) as T] : [];
      } catch {
        return [];
      }
    });
  /** The last red on a key, or null. One that cannot be read may be of this moment. */
  getRed(key: string): RedRecord | null {
    try {
      if (!existsSync(this.redFile(key))) return null; // nearly always, and an error costs more
      return this.lines<RedRecord>(this.redFile(key)).reduce<RedRecord | null>((a, b) => (a && a.at >= b.at ? a : b), null);
    } catch (e: any) {
      return e?.code === "ENOENT" ? null : { on: key, step: "", unit: "", at: Infinity };
    }
  }
  /** Unit `of` was red on `key`, in a run that ends now. Never throws: what the run has said of its tests is worth more than what it says of earlier ones. Whether it is noted. */
  putRed(key: string, of: { step: string; unit: string }, inside?: string): boolean {
    try {
      insist(() => {
        mkdirSync(join(this.dir, "last"), { recursive: true });
        appendFileSync(this.redFile(key), `\n${JSON.stringify({ on: key, step: of.step, unit: of.unit, at: Date.now(), ...(inside ? { in: inside } : {}) } satisfies RedRecord)}\n`);
      });
      return true;
    } catch (e) {
      return unheard(of, e), false;
    }
  }
  /** Keep `was`, a green on `key` that a red speaks against, unless one is kept already. For peek only, so never an error. */
  keepWas(key: string, was: GreenRecord): void {
    try {
      if (!existsSync(this.wasFile(key))) this.putWas(key, was);
    } catch {}
  }
  private putWas(key: string, was: GreenRecord): void {
    mkdirSync(join(this.dir, "last"), { recursive: true });
    writeAtomic(this.wasFile(key), JSON.stringify({ step: was.step, unit: was.unit ?? "", was }));
  }
  /**
   * Unit `of` was red on `key`: what says that it is green there counts no more, and goes. The one place that says so. had: it was green on these inputs by another key.
   * Whether a record counted until now.
   *
   * No lock: a run that is green on the key at the same time and this one each write what they know, and look for the other's after that. So the red wins in any order.
   */
  red(key: string, of: { step: string; unit: string }, had?: GreenRecord | null): boolean {
    const before = this.getRed(key), noted = this.putRed(key, of);
    const rec = this.read<GreenRecord>(this.file(key)), was = rec ?? had;
    try {
      if (was) this.putWas(key, was);
      if (rec) this.drop(key);
    } catch {
      if (!noted) this.drop(key); // else it stays, for peek and an older vixtab only
    }
    return !!rec && (rec.began ?? 0) > (before?.at ?? -1);
  }
  /** Whether nobody has noted yet that a unit was both red and green on `key`, and `ok` says so: then it is noted now, by 1 process of all. */
  noteOnce(key: string, of: { step: string; unit: string }, ok: () => boolean): boolean {
    if (existsSync(this.notedFile(key)) || !ok()) return false;
    try {
      mkdirSync(join(this.dir, "last"), { recursive: true });
      writeFileSync(this.notedFile(key), JSON.stringify({ step: of.step, unit: of.unit }), { flag: "wx" });
      return true;
    } catch {
      return false;
    }
  }
  /** Remove a record, also while another process reads it. One that somebody holds open stays. */
  private drop(key: string): void {
    const file = this.file(key), away = `${file}.${process.pid}.tmp`;
    try {
      fileHooks.rename(file, away);
    } catch {
      return;
    }
    tidy(away);
  }
  /** The record of an observed key with its variants (and mark it used), or null. Whether one of them counts is asked for each (variantKey). */
  getObserved(key: string): ObservedRecord | null {
    const r = this.read<ObservedRecord>(this.file(key));
    return r && Array.isArray(r.observed) ? (this.used(key), r) : null;
  }
  getLast(step: string, unit: string): LastGreen | null {
    try {
      return JSON.parse(readFileSync(this.lastFile(step, unit), "utf8"));
    } catch {
      return null;
    }
  }
  putLast(step: string, unit: string, last: LastGreen): void {
    mkdirSync(join(this.dir, "last"), { recursive: true });
    writeAtomic(this.lastFile(step, unit), JSON.stringify({ step, unit, ...last }));
  }
  private namelessFile = (step: string, unit: string) => join(this.dir, "last", `${sha256(`${step}\0${unit}\0nameless`).slice(0, 40)}.json`);
  getNameless(step: string, unit: string): Nameless | null {
    try {
      return JSON.parse(readFileSync(this.namelessFile(step, unit), "utf8"));
    } catch {
      return null;
    }
  }
  /** null: its tests are in a report again. */
  putNameless(step: string, unit: string, n: Nameless | null): void {
    if (!n) return void tidy(this.namelessFile(step, unit));
    mkdirSync(join(this.dir, "last"), { recursive: true });
    writeAtomic(this.namelessFile(step, unit), JSON.stringify({ step, unit, ...n }));
  }
  /** Every green record that counts, newest first. */
  list(): (GreenRecord & { key: string })[] {
    // Of an observed unit: 1 of its variants is enough.
    return this.all().filter((r) => {
      const vs = (r as Partial<ObservedRecord>).observed;
      return Array.isArray(vs) ? vs.some((v) => v && this.stands(variantKey(r.key, v), v)) : this.stands(r.key, r);
    });
  }
  private all(): (GreenRecord & { key: string })[] {
    let names: string[] = [];
    try {
      names = readdirSync(this.dir).filter((n) => KEY_FILE.test(n));
    } catch {}
    const out: (GreenRecord & { key: string })[] = [];
    for (const n of names) {
      try {
        out.push({ ...JSON.parse(readFileSync(join(this.dir, n), "utf8")), key: n.slice(0, 64) });
      } catch {}
    }
    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }
  /** Remove the records of a step (and what explains them); returns how many. `name` undefined = everything. */
  clear(name?: string): number {
    if (name === undefined) {
      const n = this.all().length;
      rmSync(this.dir, { recursive: true, force: true });
      return n;
    }
    const gone = this.all().filter((r) => r.step === name);
    for (const r of gone) rmSync(this.file(r.key), { force: true });
    try {
      for (const f of readdirSync(join(this.dir, "last"))) {
        const p = join(this.dir, "last", f);
        try {
          if (this.lines<{ step?: string }>(p).some((x) => x.step === name)) rmSync(p, { force: true });
        } catch {}
      }
    } catch {}
    return gone.length;
  }
  /** What the project measured of its records' reuse (<home>/test-cache/reuse.json); null: nothing yet. */
  private reuse(): Reuse | null {
    try {
      const r = JSON.parse(readFileSync(join(this.dir, "reuse.json"), "utf8")) as Reuse;
      return r?.v === 1 && Number.isFinite(Date.parse(r.since)) && r.days && typeof r.days === "object" ? r : null;
    } catch {
      return null;
    }
  }
  /** Count `ms` as the time a record waited between 2 uses: the longest of this process is saved when its work is over. */
  private noteGap(ms: number): void {
    if (ms <= (longestGap.get(this.dir) ?? 0)) return;
    longestGap.set(this.dir, ms);
    afterWork(`reuse ${this.dir}`, () => this.saveGap());
  }
  /** Add this process's longest gap to the project's (the longest of each day, for as long as a record can stay). */
  private saveGap(now = Date.now()): Reuse {
    const old = this.reuse(), gap = Math.round(longestGap.get(this.dir) ?? 0), today = new Date(now).toISOString().slice(0, 10);
    const r: Reuse = { v: 1, since: old?.since ?? new Date(now).toISOString(), days: {} };
    for (const [day, ms] of Object.entries(old?.days ?? {})) if (typeof ms === "number" && now - Date.parse(day) <= MAX_AGE) r.days[day] = ms;
    if (gap > (r.days[today] ?? 0)) r.days[today] = gap;
    if (JSON.stringify(r) !== JSON.stringify(old)) writeAtomic(join(this.dir, "reuse.json"), JSON.stringify(r)); // 2 at once: one gap may be lost
    return r;
  }
  /**
   * How long an unused record stays (ms): twice the longest time a record waited between 2 uses in the last 30 days, at most
   * those 30 days. Twice, because a longer wait than this can never be measured (the record is gone): a rhythm that slows down
   * is still seen, and moves the limit up with it. Until a whole week was measured (nights and a weekend: the regular pauses of
   * a project), and for as long as the limit itself, the 30 days.
   */
  private keepMs(r: Reuse, now: number): number {
    const limit = 2 * Math.max(0, ...Object.values(r.days));
    return limit > 0 && now - Date.parse(r.since) >= Math.max(limit, 7 * DAY) ? Math.min(limit, MAX_AGE) : MAX_AGE;
  }
  /** Prune when this command's work is over. In a test command that a merge runs, the merge does it, after its lock. */
  pruneLater(): void {
    if (!process.env.VIXTAB_PHASE) afterWork(`prune ${this.dir}`, () => this.prune());
  }
  /**
   * Remove the records not used for longer than records of this project wait between 2 uses (keepMs) — except the last green
   * one of each unit, which stays 30 days: a step that rarely runs would never show how long its records wait, and the
   * expected times are read from it — and leftover temporary files. Beyond `maxEntries` (VIXTAB_TEST_CACHE_MAX; not set: no
   * limit) the longest unused go too. One process at a time, at most once an hour unless `force`: the others skip it. Never
   * throws; a file that cannot go now stays for the next time. Returns how many records went.
   */
  async prune(o: { maxEntries?: number; now?: number; force?: boolean } = {}): Promise<number> {
    const now = o.now ?? Date.now(), marker = join(this.dir, ".pruned");
    const mtime = (p: string) => stat(p).then((s) => s.mtimeMs, () => null);
    const last = await mtime(marker);
    if (!existsSync(this.dir) || (!o.force && last !== null && now - last < PRUNE_EVERY)) return 0;
    let release: (() => void) | null = null, removed = 0;
    try {
      release = new Locks(this.dir).tryTake("prune");
      if (!release || (await mtime(marker)) !== last) return 0; // another process does it, or just did
      writeFileSync(marker, nowIso());
      // No pass, no run that recorded something: a pause of the whole project, which every record in it waited.
      if (last !== null) this.noteGap(now - last);
      const keep = this.keepMs(this.saveGap(now), now), maxEntries = o.maxEntries ?? (Number(process.env.VIXTAB_TEST_CACHE_MAX) || Infinity);
      const kept: [string, number][] = [], old: [string, number][] = [], lastGreen = new Set<string>();
      await eachOf(readdirSync(this.dir), async (n) => {
        const record = KEY_FILE.test(n), p = join(this.dir, n);
        if (!record && !n.endsWith(".tmp")) return;
        const t = await mtime(p);
        if (t === null) return;
        if (record) (now - t > keep ? old : kept).push([p, t]);
        else if (now - t > DAY) tidy(p);
      });
      const lastDir = join(this.dir, "last");
      await eachOf(existsSync(lastDir) ? readdirSync(lastDir) : [], async (n) => {
        const p = join(lastDir, n), t = await mtime(p);
        if (t !== null && now - t > MAX_AGE) {
          // A red stays for as long as the record that it speaks against.
          const red = n.startsWith("red-") ? this.getRed(n.slice(4, 68)) : null;
          return void (red && existsSync(this.file(red.in ?? red.on)) ? 0 : tidy(p));
        }
        if (!old.length) return;
        const l = await readFile(p, "utf8").then(JSON.parse).catch(() => null) as LastGreen | null;
        for (const key of [l?.key, l?.okey]) if (key) lastGreen.add(this.file(key));
      });
      const gone: [string, number][] = [];
      for (const x of old) (now - x[1] > MAX_AGE || !lastGreen.has(x[0]) ? gone : kept).push(x);
      if (kept.length > maxEntries) gone.push(...kept.sort((a, b) => b[1] - a[1]).slice(maxEntries));
      // Asked again right before: a run may have used it since. As tidy does, but many at a time.
      await eachOf(gone, async ([p, t]) => {
        if ((await mtime(p)) === t) await rm(p, { force: true }).then(() => void removed++, () => {});
      });
    } catch {
    } finally {
      release?.();
    }
    return removed;
  }
}

// ── Planning: which units run ────────────────────────────────────────────────────────────────────────────────────────────

/** One unit of a step as planned: its key and dependency set, why it is wide, why it cannot be checked, its green record. */
export type UnitPlan = {
  step: string;
  /** The step's command, and the programs it starts (part of the key; no programs: the key could not be computed). */
  run: string;
  tools?: Program[];
  /** The unit file; "" for a step without files. */
  unit: string;
  /** Planned as on a commit: it depends on a file that this has not, which something makes there (a setup, a build), and nothing in its key says of what. */
  lacks?: true;
  /** null when it could not be computed (`error` says why): the unit runs. */
  key: string | null;
  /** The (path, hash) pairs of its inputs and dependency set; omitted on big sets. */
  files: [string, string][] | null;
  /** Why it depends on every file, or null. */
  wide: string | null;
  error: string | null;
  green: GreenRecord | null;
  /** An observed step's unit: its observed key (its static parts: unit, inputs, command, import closure, deps), else absent. */
  okey?: string;
  /** The record under okey (its variants: what it used in recent green runs), or null. */
  orec?: ObservedRecord | null;
  /** Those of its variants whose inputs are as they were at the plan (Planner.fits). */
  fits?: ObservedVariant[];
  /** The (path, hash) pairs of its static parts: the step's inputs, its import closure, what deps and its comment add. */
  spairs?: [string, string][];
  /** The deps entries and vixtab-test-deps globs that cover it, to say which one brought a file in. */
  cover?: { label: string; m: (p: string) => boolean }[];
  /** Whether a path is one of its inputs or in its dependency set, or was before it was deleted (absent: it could not be computed). */
  reaches?: (p: string) => boolean;
  /** With dependencies learned from red tests on main: its key without them, and each learned path → the commit it came from. */
  bare?: string;
  learned?: Map<string, string>;
  /** The learned paths whose change makes it run while its key without them is green. */
  byLearned?: string[];
  /** A step without files that is green and runs all the same: why it is needed here (neededHere). */
  neededBy?: string;
  /** It is red on main. */
  red?: RedTest;
  /** It is red on main only together with other files (isApart): it runs alone. */
  apart?: true;
};
/** Why a unit runs, in kinds --explain counts. */
export type ReasonKind = "error" | "nocache" | "new" | "command" | "tools" | "platform" | "used" | "deps" | "own" | "other" | "learned" | "red" | "lost" | "needed";
/**
 * Why a unit runs: the text --explain prints after it, its kind, the first file named ("<path> <what>"), the deps entry of
 * kind "deps" and, for an observed unit, unused: its last observed run was not seen using that file.
 */
export type Reason = { text: string; kind: ReasonKind; change?: string; label?: string; unused?: boolean };
/** wholeTree: a step without files and without inputs, keyed on every file of the worktree. */
export type StepPlan = { step: TestStep; units: UnitPlan[]; wholeTree: boolean; error: string | null };
const isWholeTree = (s: TestStep) => !s.files && !s.inputs;

/** A file of a unit that changed since its last green run. */
export type FileChange = { path: string; what: "added" | "changed" | "removed" };
/** The files that differ between a last green run's (path → short hash) and the unit's (path, hash) pairs now. */
function diffFiles(last: Record<string, string>, now: [string, string][]): FileChange[] {
  const m = new Map(now), out: FileChange[] = [];
  for (const [p, h] of m) if (!(p in last)) out.push({ path: p, what: "added" });
  else if (last[p] !== h.slice(0, 12)) out.push({ path: p, what: "changed" });
  for (const p of Object.keys(last)) if (!m.has(p)) out.push({ path: p, what: "removed" });
  return out;
}

/** A pairs list bigger than this is not kept in "last green" (explanations then say "inputs changed"). */
const LAST_FILES_MAX = 5000;

/** Plans steps in one worktree: its tree, imports, workspaces and the project's store. With `commit`: as they are on that commit, for what they depend on there (dependsOn), not for what is green. */
export class Planner {
  readonly tree: Tree;
  readonly store: TestStore;
  private resolver: Resolver;
  private scans: ScanCache;
  private scanned = new Map<string, Scan>();
  private scriptsMemo: Record<string, string> | null = null;
  private states = new Map<string, string>();
  private facts: MainFacts | null = null;
  /** `tools`: the programs already looked at by the planner of the same run before this one. */
  constructor(readonly c: Config, readonly W: string, readonly tools = toolchain(c, W), commit?: string) {
    this.tree = new Tree(W, commit);
    this.resolver = new Resolver(this.tree);
    this.store = new TestStore(storeDir(c));
    this.scans = new ScanCache(join(this.store.dir, "scan-cache.json"));
  }
  save(): void {
    this.scans.save();
  }
  /**
   * What file p imports. It is kept for all later plans under the content that was read here: the file may have been saved since the files were listed, and with its
   * new imports under its old hash, whoever has it as it was would lack a dependency for good, and stay green when that one changes.
   */
  private scan(p: string): Scan {
    const keyOf = (id: string) => `${id}:${loaderOf(p)}`;
    let s = this.scanned.get(p) ?? this.scans.get(keyOf(this.tree.hash(p)));
    if (!s) {
      let data: Buffer;
      try {
        data = this.tree.read(p);
      } catch (e) {
        throw new Error(`cannot read ${p}: ${errText(e)}`);
      }
      const key = keyOf(this.tree.idOf(p, data));
      s = this.scans.get(key);
      if (!s) {
        try {
          s = scanSource(data.toString("utf8"), p);
        } catch (e) {
          throw new Error(`cannot parse ${p}: ${errText(e)}`);
        }
        this.scans.set(key, s);
      }
    }
    this.scanned.set(p, s);
    return s;
  }
  /** The `vixtab-test-deps` globs of a unit file. */
  private commentGlobs(unit: string): string[] {
    if (JS_FILE.test(unit)) return this.scan(unit).depsComment;
    try {
      return depsCommentGlobs(this.tree.read(unit).toString("utf8"));
    } catch {
      return [];
    }
  }
  /** The unit and its import closure, and every reason it is wide; lacks: it imports a file by its path that is not there; named: paths of a `new URL` that are not there, in a comment maybe. Throws on a scan error. */
  closure(unit: string): { files: Set<string>; wide: string[]; lacks?: true; named?: string[] } {
    const files = new Set([unit]), wide: string[] = [], queue = [unit], named: string[] = [];
    let lacks = false;
    const add = (g: string) => {
      if (!files.has(g)) files.add(g), queue.push(g);
    };
    while (queue.length) {
      const f = queue.pop()!;
      if (!JS_FILE.test(f)) continue;
      const s = this.scan(f);
      if (s.spawns) wide.push(`starts processes: ${s.spawns} in ${f}`);
      if (s.locates) wide.push(`finds files relative to its source: ${f}`);
      if (s.computed) wide.push(`imports a computed path: ${f}`);
      for (const spec of s.specs) {
        const r = this.resolver.resolve(f, spec);
        if (r === null) (lacks ||= spec.startsWith(".") || isAbsolute(spec)), wide.push(`cannot resolve '${spec}' in ${f}`);
        else if (r !== "external") r.forEach(add);
      }
      for (const u of s.urls) {
        const base = posix.normalize(posix.join(posix.dirname(f), u)).replace(/\/+$/, "");
        const hit = base === ".." || base.startsWith("../") ? [] : this.tree.has(base) ? [base] : this.tree.under(base === "." ? "" : base);
        if (hit.length) hit.forEach(add);
        else named.push(base), wide.push(`cannot resolve new URL('${u}') in ${f}`);
      }
    }
    return { files, wide, ...(lacks ? { lacks } : {}), ...(named.length ? { named } : {}) };
  }
  private pairs(paths: Iterable<string>): [string, string][] {
    return [...paths].sort().map((p) => [p, this.tree.hash(p)]);
  }
  /** Whether a step's units are observed (observedStep: its `observe`, else its runner). */
  observed(step: TestStep): boolean {
    return this.observation(step).on;
  }
  /** observedStep of a step in this worktree: whether it is observed, and its runner. */
  observation(step: TestStep): { on: boolean; runner: Runner } {
    this.scriptsMemo ??= packageScripts(() => (this.tree.has("package.json") ? this.tree.read("package.json").toString("utf8") : null));
    return observedStep(step, this.scriptsMemo);
  }
  /**
   * A path's state now, as an observed variant keeps it: "f" its content (blob id, 20 hex; "dir" a folder, "-" absent), "s"
   * what it is ("f", "d", "o", "-"), "d" its listing (a hash of its sorted names, "-" not a folder). Memoized. Of a commit: by the files that it has.
   */
  state(kind: "f" | "s" | "d", p: string): string {
    const k = `${kind}\0${p}`;
    let v = this.states.get(k);
    if (v !== undefined) return v;
    const abs = join(this.W, p);
    const what = () => {
      if (this.tree.commit) return this.tree.set.has(p) ? "f" : this.tree.names(p) ? "d" : "-";
      try {
        const st = statSync(abs);
        return st.isDirectory() ? "d" : st.isFile() ? "f" : "o";
      } catch {
        return "-";
      }
    };
    if (kind === "f") {
      try {
        v = this.tree.hash(p).slice(0, 20);
      } catch {
        v = what() === "d" ? "dir" : "-";
      }
    } else if (kind === "s") v = what();
    else {
      try {
        const names = this.tree.commit ? this.tree.names(p) : readdirSync(abs).sort();
        v = names ? sha256(names.join("\n")).slice(0, 20) : "-";
      } catch {
        v = "-";
      }
    }
    this.states.set(k, v);
    return v;
  }
  /** What differs between an observed variant and now: each path, what happened, and how the unit used it. */
  variantChanges(v: ObservedVariant): { path: string; what: string; how: "used" | "looked up" | "listed" }[] {
    const out: { path: string; what: string; how: "used" | "looked up" | "listed" }[] = [];
    const diff = (m: Record<string, string>, kind: "f" | "s", how: "used" | "looked up") => {
      for (const [p, h] of Object.entries(m)) {
        const now = this.state(kind, p);
        if (now !== h) out.push({ path: p, what: now === "-" ? "removed" : h === "-" ? "added" : "changed", how });
      }
    };
    diff(v.files, "f", "used");
    diff(v.stats, "s", "looked up");
    for (const [p, h] of Object.entries(v.dirs)) if (this.state("d", p) !== h) out.push({ path: `${p}/`, what: "listing changed", how: "listed" });
    return out;
  }
  /** What is recorded of an observed unit on inputs that are as they are now, also what a red speaks against. Without `r` the record is read anew. */
  fits(u: UnitPlan, r = this.store.peek(u.okey!) as ObservedRecord | null): ObservedVariant[] {
    const same = (m: Record<string, string>, kind: "f" | "s" | "d") => typeof m === "object" && Object.entries(m).every(([p, h]) => this.state(kind, p) === h);
    return Array.isArray(r?.observed) ? r.observed.filter((v) => v && same(v.files, "f") && same(v.stats, "s") && same(v.dirs, "d")) : [];
  }
  /**
   * The green record of an observed unit. With a record of what it used, that decides (its static key misses what it read at run time); without one yet, the static key does.
   */
  private observedGreen(u: UnitPlan, noCache = false): void {
    u.orec = noCache ? null : this.store.getObserved(u.okey!);
    u.fits = u.orec ? this.fits(u, u.orec) : undefined;
    const v = u.fits?.find((x) => this.store.stands(variantKey(u.okey!, x), x));
    u.green = noCache ? null : u.orec ? (v ? asGreen(u, v) : null) : this.store.get(u.key!);
  }
  /**
   * A planned unit with what the verification of main found: learned dependencies join its key (a file by its contents, a folder
   * by the names in it), and while it is red on main only a green run after that counts.
   */
  private withFacts(u: UnitPlan, noCache = false): UnitPlan {
    this.facts ??= mainFacts(this.c);
    const id = unitId(u.step, u.unit), deps = this.facts.learned.get(id), red = this.facts.red.get(id);
    if (deps && u.key) {
      const pairs = new Map<string, string>(), from = new Map<string, string>();
      for (const d of deps) {
        const p = d.kind === "dir" ? `${d.path || "."}/` : d.path;
        const names = () => sha256([...new Set(this.tree.under(d.path).map((f) => f.slice(d.path ? d.path.length + 1 : 0).split("/")[0]))].join("\n"));
        pairs.set(p, d.kind === "dir" ? names() : this.tree.has(d.path) ? this.tree.hash(d.path) : "-");
        from.set(p, d.from);
      }
      const list = [...pairs].sort((a, b) => (a[0] < b[0] ? -1 : 1)), digest = digestPairs(list), reaches = u.reaches;
      const add = (xs: [string, string][]) => [...xs.filter(([p]) => !pairs.has(p)), ...list];
      const keyed = (key: string) => sha256(`learned\0${key}\0${digest}`);
      Object.assign(u, { bare: u.key, key: keyed(u.key), learned: from, files: u.files && add(u.files) });
      u.reaches = (p) => !!reaches?.(p) || from.has(p) || from.has(`${posix.dirname(p)}/`);
      if (u.okey) Object.assign(u, { okey: keyed(u.okey), spairs: add(u.spairs!) }), this.observedGreen(u, noCache);
      else u.green = noCache ? null : this.store.get(u.key!);
    }
    if (isApart(this.facts.apart, u)) u.apart = true;
    if (red) {
      u.red = red;
      // By the rounds, which cannot be equal by chance; a record or a red test of an older vixtab: by their times.
      const g = u.green, after = !g || (g.round !== undefined && red.round ? g.round >= red.round : Date.parse(g.at) > Date.parse(red.at));
      if (!after) u.green = null;
    } else if (u.bare && !u.green && !noCache && this.store.get(u.bare)) {
      const changed = this.changes(u)?.filter((x) => u.learned!.has(x.path)).map((x) => x.path);
      u.byLearned = changed?.length ? changed : [...u.learned!.keys()];
    }
    return u;
  }
  /** The last run of this step without files in this worktree was green on the same inputs. */
  ranHere(u: UnitPlan): boolean {
    return !!u.key && ranIn(this.W, u.step)[u.step] === u.key;
  }
  /** What was asked of the steps that ran here (made.ts), each once. */
  readonly stands = new Map<string, Stands>();
  private seen: Seen = new Map();
  /** One that ran here: what it made is as it was, as far as that is known. It may take a look through a folder: for a step that is about to be left out. */
  stillHere(u: UnitPlan): boolean {
    if (!this.stands.has(u.step)) this.stands.set(u.step, madeStands(this.W, u.step, u.key!, this.seen));
    return this.stands.get(u.step)!.stands;
  }
  /** Plan one step: its units, their keys, and which are green already (unless noCache). needed: the steps that run again although they are green (neededHere). */
  plan(step: TestStep, o: { noCache?: boolean; needed?: Map<string, string> } = {}): StepPlan {
    const t = this.tree, tools = this.tools.of(step.run), base = { step: step.name, run: step.run, tools: toolchainKey(tools), platform: PLATFORM }, wholeTree = isWholeTree(step);
    const green = (key: string | null) => (key && !o.noCache ? this.store.get(key) : null);
    const isInput = step.inputs ? globMatcher(step.inputs) : null;
    let inputs: [string, string][];
    try {
      const m = isInput;
      inputs = this.pairs(m ? t.files.filter(m) : step.files ? [] : t.files);
    } catch (e) {
      const error = `cannot hash the step's inputs: ${errText(e)}`;
      const units = step.files ? t.files.filter(globMatcher(step.files)) : [""];
      return { step, wholeTree, error, units: units.map((unit) => ({ step: step.name, run: step.run, unit, key: null, files: null, wide: null, error, green: null })) };
    }
    const inputsDigest = digestPairs(inputs);
    if (!step.files) {
      const key = unitKey({ ...base, unit: "", inputs: inputsDigest, deps: "" }), neededBy = o.needed?.get(step.name);
      const u = this.withFacts({ step: step.name, run: step.run, tools, unit: "", key, files: inputs.length <= LAST_FILES_MAX ? inputs : null, wide: null, error: null, green: green(key), reaches: isInput ?? (() => true) }, o.noCache);
      return { step, wholeTree, error: null, units: [u.green && neededBy ? { ...u, green: null, neededBy } : u] };
    }
    const units = t.files.filter(globMatcher(step.files)), unitSet = new Set(units);
    const depMatchers = step.deps.map((d) => ({ m: globMatcher([d.units]), globs: d.globs, units: d.units }));
    const observed = this.observed(step);
    const globMemo = new Map<string, (p: string) => boolean>();
    const globOf = (g: string) => {
      if (!globMemo.has(g)) globMemo.set(g, globMatcher([g]));
      return globMemo.get(g)!;
    };
    const coverMemo = new Map<string, string[]>();
    const covered = (globs: string[]) => {
      const k = globs.join("\0");
      if (!coverMemo.has(k)) coverMemo.set(k, t.files.filter(globMatcher(globs)));
      return coverMemo.get(k)!;
    };
    let wideBase: { digest: string; pairs: [string, string][] } | null = null; // every file but the step's units
    const named = new Map<UnitPlan, string[]>();
    const plans = units.map((unit): UnitPlan => {
      try {
        const entries = depMatchers.filter((d) => d.m(unit)), comment = this.commentGlobs(unit);
        const cover = [...entries.flatMap((d) => d.globs), ...comment];
        const cl: ReturnType<Planner["closure"]> = JS_FILE.test(unit) ? this.closure(unit) : { files: new Set([unit]), wide: ["not a JS/TS file (no import scan)"] };
        let deps: string, files: [string, string][] | null, wide: string | null = null, reaches: (p: string) => boolean;
        if (cl.wide.length && !cover.length) {
          const uniq = [...new Set(cl.wide)];
          wide = uniq[0] + (uniq.length > 1 ? `; +${uniq.length - 1} more` : "");
          wideBase ??= (() => {
            const pairs = this.pairs(t.files.filter((p) => !unitSet.has(p)));
            return { digest: digestPairs(pairs), pairs };
          })();
          // Every file but the other units — except the units its own closure imports (a shared helper that is a unit too).
          const own = this.pairs([...cl.files].filter((p) => unitSet.has(p)));
          deps = sha256(`wide\0${wideBase.digest}\0${digestPairs(own)}`);
          files = wideBase.pairs.length < LAST_FILES_MAX ? [...wideBase.pairs, ...own].sort((a, b) => (a[0] < b[0] ? -1 : 1)) : null;
          reaches = (p) => !unitSet.has(p) || cl.files.has(p);
        } else {
          const set = new Set(cl.files);
          if (cover.length) for (const p of covered(cover)) set.add(p);
          const pairs = this.pairs(set);
          deps = digestPairs(pairs);
          files = pairs;
          const more = cover.length ? globMatcher(cover) : null;
          reaches = (p) => set.has(p) || !!isInput?.(p) || !!more?.(p); // one that is gone too
        }
        const key = unitKey({ ...base, unit, inputs: inputsDigest, deps });
        const all = files ? [...inputs, ...files] : null;
        const plan: UnitPlan = { step: step.name, run: step.run, tools, unit, key, files: all && all.length <= LAST_FILES_MAX ? all : null, wide, error: null, green: null, reaches };
        // A wide one has every file but the other units in its key, so also what something is made of there.
        if (t.commit && (!wide || observed)) {
          if (cl.lacks) plan.lacks = true;
          else if (cl.named) named.set(plan, cl.named);
        }
        if (observed) {
          // The observed key: the static parts without the wide fallback; what the unit really used is in its variants.
          const set = new Set(cl.files);
          if (cover.length) for (const p of covered(cover)) set.add(p);
          const spairs = this.pairs(set);
          plan.okey = unitKey({ ...base, unit, inputs: inputsDigest, deps: `observed\0${digestPairs(spairs)}` });
          plan.spairs = [...inputs, ...spairs];
          plan.cover = [
            ...entries.flatMap((d) => d.globs.filter((g) => !g.startsWith("!")).map((g) => ({ label: `deps "${d.units}" → "${g}"`, m: globOf(g) }))),
            ...comment.filter((g) => !g.startsWith("!")).map((g) => ({ label: `vixtab-test-deps "${g}"`, m: globOf(g) })),
          ];
          this.observedGreen(plan, o.noCache);
        } else plan.green = green(key);
        return this.withFacts(plan, o.noCache);
      } catch (e) {
        return { step: step.name, run: step.run, unit, key: null, files: null, wide: null, error: errText(e), green: null };
      }
    });
    if (named.size) {
      const there = t.ignored([...new Set([...named.values()].flat())]);
      for (const [u, paths] of named) if (paths.some((p) => there.has(p))) u.lacks = true;
    }
    return { step, wholeTree: false, error: null, units: plans };
  }
  /** Why a unit runs (it has no green record): an error, --no-cache, no record yet, or what changed since its last green run. */
  why(u: UnitPlan, noCache = false): string {
    return this.reason(u, noCache).text;
  }
  /**
   * The files of a unit that changed since its last green run of the same command, programs and platform (an observed one's:
   * among its static parts); null when that cannot be told.
   */
  changes(u: UnitPlan): FileChange[] | null {
    const last = this.store.getLast(u.step, u.unit);
    return !last || last.run !== u.run || !last.tools || programsChanged(last.tools, u.tools ?? []) || last.platform !== PLATFORM ? null : this.sinceLast(u, last);
  }
  /** changes() against a last green run of the same command and platform. */
  private sinceLast(u: UnitPlan, last: LastGreen): FileChange[] | null {
    const now = last.okey && u.spairs ? u.spairs : u.files;
    if (!last.files || !now) return null;
    // Observed then and not now: it kept its static parts without the wide fallback, so a file it does not name tells nothing.
    return diffFiles(last.files, now).filter((x) => !last.okey || !!u.spairs || x.what !== "added");
  }
  /**
   * why() with its kind. An observed unit names what changed among the files it used ("loaded by the test or a process it
   * ran"); a file that came in only through a deps entry or a vixtab-test-deps glob, and that its last observed run did not
   * use, says so: "through deps … → …; the tracer saw no use of it". `change`: the first file
   * named ("<path> <what>"); `label`: for a deps reason, the entry ('deps "test/**" → "src/**"').
   */
  reason(u: UnitPlan, noCache = false): Reason {
    // An observed unit is keyed on what it used, not on every file, once it has an observed set.
    const wide = u.wide && !u.orec?.observed.length && !this.lastUsed(u) ? ` (wide — ${u.wide})` : "";
    const list = (xs: string[]) => `${xs.slice(0, 3).join(", ")}${xs.length > 3 ? ` (+${xs.length - 3} more)` : ""}`;
    if (u.error) return { text: `cannot be checked, so it runs: ${u.error}`, kind: "error" };
    if (noCache) return { text: `--no-cache${wide}`, kind: "nocache" };
    if (u.neededBy) return { text: `green already, but ${this.stands.get(u.step)?.why ?? "not run in this worktree since"}; runs again: ${u.neededBy}`, kind: "needed" };
    if (u.red) return { text: `red on main, ${redSince(u.red)}: it runs until it is green`, kind: "red" };
    // An observed one: on the inputs that it used, once these are known.
    if (u.orec ? u.fits?.length : u.key && this.store.getRed(u.key) && this.store.wasGreen(u.key)) return { text: "red since it was green on the same inputs: it runs until it is green", kind: "lost" };
    if (u.orec?.observed.length) {
      const ch = this.variantChanges(u.orec.observed[0]);
      if (ch.length) return { text: list(ch.map((x) => `${x.path} ${x.what} (${x.how} by the test or a process it ran)`)), kind: "used", change: `${ch[0].path} ${ch[0].what}` };
    }
    const last = this.store.getLast(u.step, u.unit);
    if (!last) return { text: `no green record${wide}`, kind: "new" };
    if (last.run !== u.run) return { text: `command changed${wide}`, kind: "command" };
    if (!last.tools) return { text: `last green with an older vixtab, which did not record the versions of the programs it ran${wide}`, kind: "tools" };
    const tools = programsChanged(last.tools, u.tools ?? []);
    if (tools) return { text: `its command runs other programs than before: ${tools}${wide}`, kind: "tools", change: tools };
    if (last.platform !== PLATFORM) return { text: `platform changed (${last.platform} → ${PLATFORM})${wide}`, kind: "platform" };
    // Its last green run was observed: what changed among its static parts, each said with where it comes from.
    const changes = this.sinceLast(u, last);
    if (!changes) return { text: `inputs changed since its last green run${wide}`, kind: "other" };
    if (last.okey && !u.spairs && !changes.length) return { text: `no green record on the static rules: its last green run was observed${wide}`, kind: "new" };
    if (!changes.length) return { text: u.okey && !last.okey ? `no observed set yet: this run records what it uses${wide}` : `no green record${wide}`, kind: "new" };
    const own = new Set([u.unit, ...this.closureOf(u)]);
    // A learned dependency: named with the commit it came from ("added": its last green run did not know it yet).
    const learned = (x: FileChange) => {
      const from = u.learned?.get(x.path)?.slice(0, 10);
      return from && `${x.path} ${x.what === "added" ? "is a dependency now" : x.what} (learned from ${from})`;
    };
    if (!last.okey || !last.obs || !u.spairs) {
      // No observed set, or not observed now: counted as the deps summary of a static step counts (its own files first, then a deps entry).
      const text = `${list(changes.map((x) => learned(x) ?? `${x.path} ${x.what}`))}${wide}`, said = (x: FileChange) => `${x.path} ${x.what}`;
      const mine = changes.find((x) => own.has(x.path));
      if (mine) return { text, kind: "own", change: said(mine) };
      for (const x of changes) {
        const by = u.cover?.find((c) => c.m(x.path));
        if (by) return { text, kind: "deps", change: said(x), label: by.label };
      }
      const taught = changes.find((x) => learned(x));
      if (taught) return { text, kind: "learned", change: said(taught) };
      return { text, kind: "other", change: said(changes[0]) };
    }
    const used = new Set(last.obs);
    const said = changes.map((x): Reason & { change: string } => {
      const change = `${x.path} ${x.what}`;
      if (own.has(x.path)) return { text: change, kind: "own", change };
      if (learned(x)) return { text: learned(x)!, kind: "learned", change };
      if (used.has(x.path)) return { text: `${change} (used by the test or a process it ran)`, kind: "used", change };
      const by = u.cover?.find((c) => c.m(x.path));
      if (by) return { text: `${change} (through ${by.label}; the tracer saw no use of it)`, kind: "deps", change, label: by.label, unused: true };
      return { text: change, kind: "other", change };
    });
    const rank: ReasonKind[] = ["own", "used", "learned", "other", "deps"];
    said.sort((a, b) => rank.indexOf(a.kind) - rank.indexOf(b.kind));
    const { text: _, ...first } = said[0];
    return { ...first, text: list(said.map((x) => x.text)) };
  }
  /** A unit's import closure (empty when it cannot be scanned). */
  private closureOf(u: UnitPlan): Set<string> {
    try {
      return JS_FILE.test(u.unit) ? this.closure(u.unit).files : new Set([u.unit]);
    } catch {
      return new Set([u.unit]);
    }
  }
  /**
   * Of these units, those that one of the `changed` files reaches on its own: the test file itself, a file it imports, one that its last
   * observed run used, a learned dependency. Not those that only a deps pattern, the step's inputs or a wide rule ties to it.
   */
  tied(units: UnitPlan[], changed: string[]): UnitPlan[] {
    const hit = new Set(changed.flatMap((f) => [f, `${posix.dirname(f)}/`])); // a folder of what a unit used, or learned: its names
    return units.filter((u) => [...this.closureOf(u), ...(this.lastUsed(u) ?? []), ...(u.learned?.keys() ?? [])].some((f) => hit.has(f)));
  }
  /**
   * Record a green unit (and what it saw, for later explanations, unless `last` is false: recordObserved wrote it), of a run that began at `began`. false: another
   * run was red on the same inputs since then, so it is not recorded.
   */
  record(u: UnitPlan, rec: Omit<GreenRecord, "step" | "unit">, last = true, began?: number): boolean {
    if (!u.key) return false;
    const round = (this.facts ??= mainFacts(this.c)).rounds, full = { ...rec, round, step: u.step, ...(u.unit ? { unit: u.unit } : {}) };
    if (!this.store.put(u.key, full, began)) return false;
    // Also under its key without the learned dependencies: a later run then knows when only they made it run (byLearned).
    if (u.bare) this.store.put(u.bare, full, began);
    if (!last) return true;
    const files = u.files ? Object.fromEntries(u.files.map(([p, h]) => [p, h.slice(0, 12)])) : undefined;
    const recent = [...this.recentMs(u.step, u.unit), rec.ms].slice(-RECENT_KEEP);
    const first = u.unit ? undefined : tookHere(this.W, u.step, rec.ms) ? rec.ms : this.store.getLast(u.step, u.unit)?.first;
    this.store.putLast(u.step, u.unit, { key: u.key, at: rec.at, run: u.run, tools: u.tools, platform: PLATFORM, ...(files ? { files } : {}), recent, ...(first === undefined ? {} : { first }) });
    return true;
  }
  /**
   * `u` was red on the inputs that it had when it was planned (TestStore.red): nothing says any more that it is green there. An observed one: what it used on other inputs still
   * counts. Whether something counted until now.
   */
  red(u: UnitPlan): boolean {
    const s = this.store, had = u.fits?.length ? asGreen(u, u.fits[0]) : null;
    if (u.okey) s.putRed(anyInputs(u.okey), u, u.okey); // before the look at what is recorded: who records something after that sees it
    const took = this.against(u, u.fits ?? []);
    if (u.bare && (had || (u.key && s.wasGreen(u.key)))) s.red(u.bare, u);
    return (!!u.key && s.red(u.key, u, had)) || took;
  }
  /** The same for what was recorded of an observed one, on the inputs as they are now, while it ran: after red(u), by a planner of after the run. */
  redMeanwhile(u: UnitPlan): boolean {
    const fits = this.fits(u);
    if (fits.length && u.key) this.store.keepWas(u.key, asGreen(u, fits[0]));
    return this.against(u, fits);
  }
  private against(u: UnitPlan, vs: ObservedVariant[]): boolean {
    const stood = vs.filter((v) => this.store.stands(variantKey(u.okey!, v), v));
    for (const v of vs) this.store.putRed(variantKey(u.okey!, v), u, u.okey);
    return stood.length > 0;
  }
  /** Whether `u` was green on the inputs that it has now, whatever came after. An observed one: by what it used, once that is known. */
  greenOnce(u: UnitPlan): boolean {
    return u.okey && this.store.peek(u.okey) ? this.fits(u).length > 0 : !!u.key && this.store.wasGreen(u.key);
  }
  /**
   * Record what an observed unit used in a green run (`set`, from its trace) as a variant of its observed key, before
   * record(u, rec, false). The files it used must have the same contents now as in `pre`, the planner of before the run; else it returns
   * why it was not recorded (null: recorded). Its last green then keeps its static pairs and every path it used. began: see record.
   */
  recordObserved(u: UnitPlan, set: ObservedSet, rec: Omit<GreenRecord, "step" | "unit">, pre: Planner, began?: number): string | null {
    if (!u.okey || !u.spairs) return "not an observed unit";
    const skip = new Set(u.spairs.map(([p]) => p));
    const files: Record<string, string> = {}, stats: Record<string, string> = {}, dirs: Record<string, string> = {};
    for (const p of [...set.files].sort()) {
      if (skip.has(p)) continue;
      const h = this.state("f", p);
      if (pre.state("f", p) !== h) return `${p} changed during the run`;
      files[p] = h;
    }
    for (const p of [...set.stats].sort()) if (!skip.has(p)) stats[p] = this.state("s", p);
    for (const p of [...set.dirs].sort()) dirs[p] = this.state("d", p);
    const v: ObservedVariant = { at: rec.at, ms: rec.ms, worktree: rec.worktree, head: rec.head, ticket: rec.ticket, phase: rec.phase, round: (this.facts ??= mainFacts(this.c)).rounds, began: began ?? Date.now(), files, stats, dirs };
    // What a red run used is not known, so none may have been red since this one began.
    const alone = () => this.store.stands(anyInputs(u.okey!), v), counts = (x: ObservedVariant) => this.store.stands(variantKey(u.okey!, x), x);
    if (!alone()) return RED_SOMEWHERE;
    const same = (a: ObservedVariant) => JSON.stringify([a.files, a.stats, a.dirs]) === JSON.stringify([files, stats, dirs]);
    const old = (this.store.getObserved(u.okey)?.observed ?? []).filter((x) => x && !same(x));
    this.store.put(u.okey, { ...rec, step: u.step, ...(u.unit ? { unit: u.unit } : {}), observed: [v, ...old.filter(counts), ...old.filter((x) => !counts(x))].slice(0, OBSERVED_KEEP) } as ObservedRecord, v.began);
    if (!alone()) return this.against(u, [v]), RED_SOMEWHERE;
    const obs = [...set.files, ...set.stats, ...[...set.dirs].map((d) => `${d}/`)].sort();
    const pairs = new Map(u.spairs);
    const recent = [...this.recentMs(u.step, u.unit), rec.ms].slice(-RECENT_KEEP);
    this.store.putLast(u.step, u.unit, {
      key: u.key ?? u.okey, okey: u.okey, at: rec.at, run: u.run, tools: u.tools, platform: PLATFORM,
      ...(pairs.size <= LAST_FILES_MAX ? { files: Object.fromEntries([...pairs].map(([p, h]) => [p, h.slice(0, 12)])) } : {}),
      ...(obs.length <= LAST_FILES_MAX ? { obs } : {}),
      recent,
    });
    return null;
  }
  /** The paths an observed unit used in its last green run (folders listed end in "/"); null when it has none. */
  lastUsed(u: { step: string; unit: string }): string[] | null {
    const last = this.store.getLast(u.step, u.unit);
    return last?.okey && Array.isArray(last.obs) ? last.obs : null;
  }
  /** 1 hash of what the commit that is planned has of all that unit `u` depends on; undefined: that is not known, or not all of it is in the commit. An observed one: its static parts, and all that is recorded of what it used and that is so there (fits): beside another file it may have used more than alone. */
  dependsOn(u: UnitPlan): string | undefined {
    if (!u.key || u.lacks) return undefined;
    if (!u.okey) return u.key;
    const fits = this.fits(u).map((v) => variantKey(u.okey!, v)).sort();
    return fits.length ? sha256(fits.join("\0")) : undefined;
  }
  /** What a unit's last green run took (its JUnit time scaled to its run's wall time, or its share of its run); null: none. */
  lastMs(u: UnitPlan): number | null {
    return this.lastMsOf(u.step, u.unit);
  }
  /** lastMs of a step's unit by name ("" for a step without files). */
  lastMsOf(step: string, unit: string): number | null {
    const last = this.store.getLast(step, unit);
    const ms = last ? this.store.peek(last.key)?.ms : undefined;
    return typeof ms === "number" && ms >= 0 ? ms : null;
  }
  /** The times of a unit's recent green runs (ms, oldest first); a record of an older vixtab: its last green time alone. */
  recentMs(step: string, unit: string): number[] {
    const last = this.store.getLast(step, unit);
    if (!last) return [];
    if (Array.isArray(last.recent)) return last.recent.filter((x) => typeof x === "number" && x >= 0);
    const ms = this.lastMsOf(step, unit);
    return ms === null ? [] : [ms];
  }
  /**
   * What a step without files may take in this worktree, by what was measured: its last time here. It never was green here: the longest of its recent
   * times and of its last run in a new worktree, as what it builds is not here yet and the last run may have found it there. null: no time is known.
   */
  mayTakeHere(u: UnitPlan): number | null {
    const known = [...this.recentMs(u.step, u.unit), this.store.getLast(u.step, u.unit)?.first].filter((x) => x !== undefined);
    return tookIn(this.W, u.step) ?? (known.length ? Math.max(...known) : null);
  }
  /** How long units are expected to run, one after another: their lastMs; a unit never green counts as the mean of the others. null: none was. */
  expectedMs(units: UnitPlan[]): number | null {
    const known: number[] = [];
    for (const u of units) {
      const ms = this.lastMs(u);
      if (ms !== null) known.push(ms);
    }
    if (!known.length) return null;
    const sum = known.reduce((a, b) => a + b, 0);
    return Math.round(sum + (sum / known.length) * (units.length - known.length));
  }
}

// ── JUnit reports ────────────────────────────────────────────────────────────────────────────────────────────────────────

const xmlText = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()],
  );
const attrs = (s: string) => Object.fromEntries([...s.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map((m) => [m[1], xmlText(m[2])]));

/**
 * Per unit of a JUnit XML report: its test cases, whether one failed (or its suite had an error), their time in ms. A test
 * case belongs to the unit named by its `file` attribute, else its suite's (bun writes them relative to the working
 * directory, with the platform's separators; absolute when outside it), else its classname or a suite name that is one of
 * `units` (vitest, jest). An error of a suite outside any test case fails the units of that suite.
 */
function junitStats(xml: string, units: string[], root: string): Map<string, { cases: number; failed: boolean; ms: number }> {
  const known = new Map(units.map((u) => [IS_WIN ? u.toLowerCase() : u, u]));
  const toUnit = (v: string | undefined): string | undefined => {
    if (!v) return undefined;
    let p = v.replace(/\\/g, "/");
    if (isAbsolute(p) || /^[A-Za-z]:\//.test(p)) p = isInside(p, root) ? norm(relative(root, p)) : p;
    p = p.replace(/^(\.\/)+/, "");
    return known.get(IS_WIN ? p.toLowerCase() : p);
  };
  const stats = new Map<string, { cases: number; failed: boolean; ms: number }>();
  const stat = (u: string) => stats.get(u) ?? (stats.set(u, { cases: 0, failed: false, ms: 0 }), stats.get(u)!);
  const suites: Record<string, string>[] = [];
  let tc: { unit?: string; failed: boolean; ms: number } | null = null;
  const suiteUnit = () => {
    for (let i = suites.length - 1; i >= 0; i--) {
      const u = toUnit(suites[i].file) ?? toUnit(suites[i].name);
      if (u) return u;
    }
    return undefined;
  };
  const endCase = () => {
    if (tc?.unit) {
      const s = stat(tc.unit);
      s.cases++;
      s.ms += tc.ms;
      if (tc.failed) s.failed = true;
    }
    tc = null;
  };
  for (const m of xml.matchAll(/<(\/?)(testsuite|testcase|failure|error)\b([^>]*?)(\/?)>/g)) {
    const [, close, tag, rest, selfClose] = m;
    if (tag === "testsuite") {
      if (close) suites.pop();
      else if (!selfClose) suites.push(attrs(rest));
    } else if (tag === "testcase") {
      if (close) endCase();
      else {
        const a = attrs(rest);
        tc = { unit: toUnit(a.file) ?? suiteUnit() ?? toUnit(a.classname), failed: false, ms: Math.round(Number(a.time || 0) * 1000) };
        if (selfClose) endCase();
      }
    } else if (!close) {
      if (tc) tc.failed = true;
      else {
        const u = suiteUnit();
        if (u) stat(u).failed = true;
      }
    }
  }
  return stats;
}

/** The units of a JUnit XML report whose test cases all passed (at least one, none failed or in error), with their time in ms. */
export function junitPassed(xml: string, units: string[], root: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [u, s] of junitStats(xml, units, root)) if (s.cases > 0 && !s.failed) out.set(u, s.ms);
  return out;
}

/**
 * Finds which of `files` a run's output points into: an error's location as every runner prints it, "<path>:<line>" (any
 * separator; any case on Windows; relative or absolute). A path alone, such as a runner's heading of a file, is none.
 */
export class Located {
  readonly files = new Set<string>();
  private known: Map<string, string>;
  private re: RegExp;
  constructor(files: string[]) {
    this.known = new Map(files.map((f) => [IS_WIN ? f.toLowerCase() : f, f]));
    // The longest first: "x/a.test.ts" and not "a.test.ts" of another folder.
    const all = [...this.known.keys()].sort((a, b) => b.length - a.length).map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    this.re = new RegExp(`(?<![\\w.$-])(${all.join("|")}):\\d`, "g");
  }
  push(text: string): void {
    if (!/:\d/.test(text)) return;
    const t = text.replace(ANSI, "").replace(/\\/g, "/");
    for (const m of (IS_WIN ? t.toLowerCase() : t).matchAll(this.re)) this.files.add(this.known.get(m[1])!);
  }
}

/**
 * What a run proves: the units it may record green; the files of a run that exited 0 which it does not answer for (absent:
 * their tests are not in its report); why units that did not fail in it are not credited (null: there are none).
 */
export type Credit = { units: Set<string>; absent: string[]; why: string | null };
/**
 * The one decision of which units a run records green ("" for a step without files).
 *
 * Without a {report} (`xml` undefined) the exit code is the only witness: 0 credits every unit, anything else none. With one,
 * a run answers only for the files its report names: a unit is credited when it has test cases there that all passed. A run
 * can exit 0 without having reached every file (a test that calls process.exit(0)); a report that is missing or cut off
 * answers for none. A complete report whose tests name none of the files (some runners leave them out) says no more than the
 * exit code, which then decides as without one.
 *
 * A red run credits less, because a runner reports an error under the test that runs when it is thrown, not under the file
 * that caused it (a timer left behind):
 *  - no unit when the report does not account for the red: it holds no failure, or the runner's summary counts more
 *    (`counted`), and no file is missing from it that would explain that (one that failed to load); or an error outside the
 *    tests is left that nothing explains (`errors`, strayError), as the file it came from is in the report as passed;
 *  - not a unit that an error of the run points into (`located`: from the output; the report's texts are read here).
 */
export function creditedUnits(r: { code: number; files: string[]; root: string; xml?: string | null; counted?: number | null; errors?: Errors[]; summed?: boolean; located?: ReadonlySet<string> }): Credit {
  const credit = (units: string[], why: string | null = null, absent: string[] = []): Credit => ({ units: new Set(units), absent, why });
  const list = (us: string[]) => `${us.slice(0, 3).join(", ")}${us.length > 3 ? ` (+${us.length - 3} more)` : ""}`;
  const all = r.files.length ? r.files : [""], xml = r.xml;
  if (xml === undefined) return credit(r.code ? [] : all);
  if (xml === null || !/(?:<\/testsuites?>|<testsuites?\b[^>]*\/>)\s*$/.test(xml))
    return r.code ? credit([]) : credit([], xml === null ? "it wrote no JUnit report" : "its JUnit report is not complete", r.files);
  const failures = junitFailures(xml, r.files, r.root).length, stats = junitStats(xml, r.files, r.root), tests = /<testcase\b/.test(xml);
  const passed = r.files.filter((u) => stats.get(u)?.cases && !stats.get(u)!.failed), absent = r.files.filter((u) => !stats.get(u)?.cases);
  if (!r.code) {
    if (!stats.size && !failures && tests) return credit(all);
    const red = failures ? `its JUnit report holds ${failures} failure${failures === 1 ? "" : "s"}` : "";
    if (!r.files.length) return credit([], red || "its JUnit report holds no test");
    return credit(passed, [absent.length ? `its JUnit report has no test of ${list(absent)}` : "", red].filter(Boolean).join("; ") || null, absent);
  }
  // Failures that the report does not hold (a red run without any has at least one), against the files not in it at all.
  const unheld = Math.max((r.counted ?? 0) - failures, failures ? 0 : 1);
  if (unheld > absent.length || strayError(r.errors ?? [], failures))
    return credit([], passed.length ? `it failed for a reason that its JUnit report does not hold${r.summed ? ` (${SUMMED})` : ""}` : null);
  const at = new Located(r.files);
  at.push(xmlText(xml));
  const source = passed.filter((u) => at.files.has(u) || r.located?.has(u));
  return credit(passed.filter((u) => !source.includes(u)), source.length ? `an error of it points into ${list(source)}` : null);
}

/** The units of a JUnit XML report with at least one test case, passed or not, with the time of their test cases in ms. */
export function junitTimes(xml: string, units: string[], root: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [u, s] of junitStats(xml, units, root)) if (s.cases > 0 && Number.isFinite(s.ms) && s.ms >= 0) out.set(u, s.ms);
  return out;
}

/**
 * Each unit's share of a run's wall time `ms`: its JUnit time (`times`, junitTimes) scaled so that the run's units add up to
 * `ms` (imports and setup happen outside the test cases). A unit missing from the report gets the equal share ms / units
 * and the others share the rest; no report, or times that sum to 0 ⇒ the equal share for every unit.
 */
export function unitTimes(ms: number, units: string[], times: Map<string, number> | null): Map<string, number> {
  const equal = ms / Math.max(1, units.length), timed = times ? units.filter((u) => times.has(u)) : [];
  const sum = timed.reduce((a, u) => a + times!.get(u)!, 0), rest = ms - equal * (units.length - timed.length);
  return new Map(units.map((u) => [u, Math.round(sum > 0 && times!.has(u) ? (rest * times!.get(u)!) / sum : equal)]));
}

/** A part of a split step: its units (in the order given) and their expected time (ms; a count when no time is known). */
export type SplitPart = { units: string[]; ms: number };
/** A split step's deal: its parts, how many units had a known time, each unit's expected time as dealt. */
export type SplitDeal = { parts: SplitPart[]; known: number; est: Map<string, number> };

/**
 * `split`: deal units into at most n parts by expected time — longest first into the lightest part (LPT; ties: the unit
 * name, then the part with fewer units, then the lower number). `ms`: a unit's last green time; a unit never green counts as
 * the mean of the known ones (1 when none is known: a deal by count). Fewer units than n ⇒ fewer parts, never an empty one.
 */
export function dealParts(units: { unit: string; ms: number | null }[], n: number): SplitDeal {
  const known = units.flatMap((u) => (u.ms === null ? [] : [u.ms]));
  const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  const est = new Map(units.map((u) => [u.unit, u.ms ?? mean])), at = new Map(units.map((u, i) => [u.unit, i]));
  const bins = Array.from({ length: Math.min(Math.max(1, n), units.length) }, (): SplitPart => ({ units: [], ms: 0 }));
  const longest = [...units].sort((a, b) => est.get(b.unit)! - est.get(a.unit)! || (a.unit < b.unit ? -1 : a.unit > b.unit ? 1 : 0));
  for (const u of longest) {
    const bin = bins.reduce((best, x) => (x.ms < best.ms || (x.ms === best.ms && x.units.length < best.units.length) ? x : best));
    bin.units.push(u.unit);
    bin.ms += est.get(u.unit)!;
  }
  for (const b of bins) b.units.sort((x, y) => at.get(x)! - at.get(y)!), (b.ms = Math.round(b.ms));
  return { parts: bins, known: known.length, est };
}

/** Seconds for people: "249 s", "4.5 s" under 10 s. */
export const fmtSec = (ms: number) => `${ms < 9950 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)} s`;

/** How many parts a split deals into: `n`, and for split "auto" how it was chosen (note), else null. */
export type SplitChoice = { n: number; note: string | null };

/**
 * The number of parts of a split step for units with these expected times (null: never green; as dealParts, the mean of the
 * known ones). A number: itself. "auto" (SplitAuto): n = min(maxParts, ceil(sum / slowest)) — more parts than sum / slowest
 * cannot shorten the longest part, which is at least the slowest unit — at least 1; maxParts = max when given, else
 * floor(cpus / cpusPerPart) capped at 32 (at least 1). No known time: by count, min(maxParts, units). The note says it all:
 * "auto: 2901 s / slowest 249 s ⇒ 12, capped at 8 by 44 CPUs / 5 per part". granted: the CPUs the run's slot got when they are
 * fewer than it asked for, and what a part uses (servedBy) — no more parts than these serve, whatever max says.
 */
export function splitChoice(split: number | SplitAuto, times: (number | null)[], cpus: number, granted: Granted | null = null): SplitChoice {
  if (typeof split === "number") return { n: split, note: null };
  const per = split.cpusPerPart ?? SPLIT_CPUS_PER_PART, fit = (x: number, each: number) => Math.min(32, Math.max(1, Math.floor(x / each)));
  let max = split.max ?? fit(cpus, per), cap = split.max ? `max ${split.max}` : `${cpus} CPUs / ${per} per part`;
  if (granted && fit(granted.cpus, granted.per) < max) [max, cap] = [fit(granted.cpus, granted.per), `the ${granted.cpus} CPUs granted / ${Number(granted.per.toFixed(1))} per part`];
  const known = times.filter((x): x is number => x !== null);
  const mean = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 0;
  const est = times.map((x) => x ?? mean), sum = est.reduce((a, b) => a + b, 0), slowest = Math.max(0, ...est);
  let want: number, how: string;
  if (!known.length || slowest <= 0) [want, how] = [times.length, `${times.length} files by count`];
  else [want, how] = [Math.ceil(sum / slowest - 1e-9), `${fmtSec(sum)} / slowest ${fmtSec(slowest)} ⇒ ${Math.ceil(sum / slowest - 1e-9)}`];
  const n = Math.max(1, Math.min(max, want));
  return { n, note: `auto: ${how}${n < want ? `, capped at ${n} by ${cap}` : ""}` };
}

/**
 * The floor of a split or group: when the slowest unit takes at least half the longest part, more parts cannot shorten the
 * run below it — "floor: test/slow.test.ts 249 s — more parts cannot go below it; speed it up or split the file". null otherwise.
 */
export function floorLine(units: { unit: string; ms: number }[], longestMs: number): string | null {
  if (!units.length || !(longestMs > 0)) return null;
  const slow = units.reduce((a, b) => (b.ms > a.ms || (b.ms === a.ms && b.unit < a.unit) ? b : a));
  return slow.ms >= longestMs / 2 ? `floor: ${slow.unit} ${fmtSec(slow.ms)} — more parts cannot go below it; speed it up or split the file` : null;
}

/** Whether a JUnit XML report was written to its end: its root element is closed. */
const writtenOut = (xml: string) => {
  const root = /<(testsuites?)\b[^<>]*?(\/?)>/.exec(xml);
  return !!root && (!!root[2] || xml.trimEnd().endsWith(`</${root[1]}>`));
};

/**
 * The failed test cases of a JUnit XML report: one per test case with a failure or error element (its type, its message — the
 * element's first text line when it has none — and its time), and one per failure or error of a suite outside its test cases
 * (a hook: test "(suite <name>)"). Units are found as junitPassed finds them; a test case's name gets its classname in front
 * ("grp > slow one", bun) unless that is the unit's file (vitest).
 */
export function junitFailures(xml: string, units: string[], root: string): TestFailure[] {
  const known = new Map(units.map((u) => [IS_WIN ? u.toLowerCase() : u, u]));
  const toUnit = (v: string | undefined): string | undefined => {
    if (!v) return undefined;
    let p = v.replace(/\\/g, "/");
    if (isAbsolute(p) || /^[A-Za-z]:\//.test(p)) p = isInside(p, root) ? norm(relative(root, p)) : p;
    p = p.replace(/^(\.\/)+/, "");
    return known.get(IS_WIN ? p.toLowerCase() : p);
  };
  const suites: Record<string, string>[] = [], out: TestFailure[] = [];
  const suiteUnit = () => {
    for (let i = suites.length - 1; i >= 0; i--) {
      const u = toUnit(suites[i].file) ?? toUnit(suites[i].name);
      if (u) return u;
    }
    return undefined;
  };
  let tc: { unit?: string; test: string; ms: number; failed: boolean } | null = null;
  for (const m of xml.matchAll(/<(\/?)(testsuite|testcase|failure|error)\b([^>]*?)(\/?)>/g)) {
    const [whole, close, tag, rest, selfClose] = m;
    if (tag === "testsuite") {
      if (close) suites.pop();
      else if (!selfClose) suites.push(attrs(rest));
    } else if (tag === "testcase") {
      if (close) tc = null;
      else {
        const a = attrs(rest), unit = toUnit(a.file) ?? suiteUnit() ?? toUnit(a.classname);
        const cls = a.classname && a.classname !== a.name && !toUnit(a.classname) ? `${a.classname} > ` : "";
        tc = selfClose ? null : { unit, test: `${cls}${a.name ?? "(unnamed)"}`, ms: Math.round(Number(a.time || 0) * 1000), failed: false };
      }
    } else if (!close) {
      const a = attrs(rest);
      let body = "";
      if (!selfClose) {
        const from = (m.index ?? 0) + whole.length, end = xml.indexOf(`</${tag}>`, from);
        if (end > from) body = xmlText(xml.slice(from, end).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"));
      }
      const message = (a.message || body.split("\n").find((l) => l.trim()) || "").trim();
      if (tc) {
        if (tc.failed) continue; // one failure per test case
        tc.failed = true;
        out.push({ unit: tc.unit, test: tc.test, type: a.type ?? tag, message, ms: tc.ms });
      } else {
        const s = suites.at(-1);
        out.push({ unit: suiteUnit(), test: `(suite ${s?.name ?? "?"})`, type: a.type ?? tag, message, ms: null });
      }
    }
  }
  return out;
}

// ── Order: groups, after, fail-fast ──────────────────────────────────────────────────────────────────────────────────────

/** The steps cut into what runs together: consecutive steps of one group, else one step each. */
export function stepBlocks(steps: TestStep[]): TestStep[][] {
  const out: TestStep[][] = [];
  for (const s of steps) {
    const last = out.at(-1);
    if (s.group && last?.[0].group === s.group) last.push(s);
    else out.push([s]);
  }
  return out;
}

/**
 * One run of a step that ran something: when it ended, how long its commands ran, green or red. cpus: the CPUs it used (the
 * CPU time of its commands and all they started, those of every part, / ms) in how many `parts` side by side (absent: 1);
 * absent: not measured, or parts of it were stopped.
 */
export type StepRun = { at: string; ms: number; ok: boolean; cpus?: number; parts?: number };
const RUNS_KEEP = 20, RUN_NAMES_MAX = 200;
export const stepRunsFile = (c: Config) => join(storeDir(c), "step-runs.json");

/**
 * The recent runs of each step of a project (<home>/test-cache/step-runs.json, shared by its worktrees; the last 20 per step,
 * 200 step names): runCachedTests adds one for each step that ran something and ended green or red — not a cached step, nor
 * one stopped by a red sibling or the time limit. What tests.order "fail-fast" orders by, and what the CPUs a run holds come
 * from (usedCpus). Read-modify-write without a lock: of two runs ending at the same moment, one sample may be lost.
 */
export class StepRuns {
  private data: Record<string, StepRun[]> | null = null;
  constructor(readonly file: string) {}
  private read(): Record<string, StepRun[]> {
    try {
      const j = JSON.parse(readFileSync(this.file, "utf8"));
      const out: Record<string, StepRun[]> = {};
      if (j?.v === 1 && j.steps && typeof j.steps === "object")
        for (const [k, v] of Object.entries(j.steps)) if (Array.isArray(v)) out[k] = v.filter((r) => r && typeof r.ms === "number" && r.ms >= 0 && typeof r.ok === "boolean");
      return out;
    } catch {
      return {};
    }
  }
  get(name: string): StepRun[] {
    return (this.data ??= this.read())[name] ?? [];
  }
  add(name: string, run: StepRun): void {
    try {
      const all = this.read();
      all[name] = [...(all[name] ?? []), run].slice(-RUNS_KEEP);
      const lastAt = (k: string) => Date.parse(all[k].at(-1)?.at ?? "") || 0;
      for (const k of Object.keys(all).sort((a, b) => lastAt(b) - lastAt(a)).slice(RUN_NAMES_MAX)) delete all[k];
      mkdirSync(dirname(this.file), { recursive: true });
      writeAtomic(this.file, JSON.stringify({ v: 1, steps: all }));
      this.data = all;
    } catch {} // a lost sample only makes the order a run older
  }
}

/**
 * The CPUs that a step's run in `n` parts is expected to use: the highest of its recorded runs (StepRun.cpus; null: none
 * measured). The highest and not the median: on a crowded machine a run waits for CPUs, so its time stretches while its CPU
 * time stays and the ratio falls — a median would then hold less and admit still more runs. An odd run fades when it leaves
 * the history. A run in more parts counts with the share of n of them; one in fewer as it is: a file that ran alone says
 * little about what the others use.
 */
export function usedCpus(runs: StepRun[], n = 1): number | null {
  const used = runs.flatMap((r) => (typeof r.cpus === "number" && r.cpus > 0 ? [r.cpus * Math.min(1, n / Math.max(1, r.parts ?? 1))] : []));
  return used.length ? Math.max(...used) : null;
}

/**
 * How soon a block of steps tends to fail: the chance that one of its steps fails (from their recent runs) over its mean run
 * time in minutes (a group's: its longest step's, as they run at the same time; at least 1 s). For one step that is its failures
 * per minute of run time. 0 when none of its steps has failed recently, or has run at all.
 */
export function failRate(block: TestStep[], runsOf: (name: string) => StepRun[]): { rate: number; fails: number; runs: number } {
  let pass = 1, ms = 0, fails = 0, runs = 0;
  for (const s of block) {
    const rs = runsOf(s.name);
    if (!rs.length) continue;
    const f = rs.filter((r) => !r.ok).length;
    pass *= 1 - f / rs.length;
    ms = Math.max(ms, rs.reduce((a, r) => a + r.ms, 0) / rs.length);
    fails += f;
    runs += rs.length;
  }
  return { rate: fails ? (1 - pass) / (Math.max(ms, 1000) / 60_000) : 0, fails, runs };
}

/**
 * tests.order "fail-fast": the blocks (stepBlocks) in the order that reaches a red step soonest. In every order, a step runs after each
 * step that it builds on (buildsOn) and that has something to run; one that it names in `after` is waited for in any case. Of the blocks that
 * may run, first one with nothing to run (`idle`: every unit green, it costs nothing), then the highest failRate, then the config's order. A
 * group stays together. merge.gateWorktree changes nothing here: what is kept is not what a step that runs is about to make.
 * notes: one per block for the order line ("types (nothing to run)", "lint (2 red of 9 runs)", "unit+e2e").
 */
export function failFastOrder(blocks: TestStep[][], o: { idle: (s: TestStep) => boolean; runs: (name: string) => StepRun[] }): { blocks: TestStep[][]; notes: string[] } {
  const steps = blocks.flat(), placed = new Set<string>(), waits = new Map(steps.map((s, i) => [s.name, buildsOn(steps, i).filter((a) => steps.some((x) => x.name === a && (s.after || !o.idle(x))))]));
  const info = blocks.map((b, index) => ({ b, index, idle: b.every(o.idle), ...failRate(b, o.runs) }));
  const ready = (x: (typeof info)[number]) => x.b.every((s) => waits.get(s.name)!.every((a) => placed.has(a)));
  const better = (x: (typeof info)[number], y: (typeof info)[number]) => (x.idle !== y.idle ? x.idle : x.rate !== y.rate ? x.rate > y.rate : x.index < y.index);
  const out: TestStep[][] = [], notes: string[] = [];
  for (let left = [...info]; left.length; ) {
    const can = left.filter(ready);
    const pick = (can.length ? can : left).reduce((best, x) => (better(x, best) ? x : best));
    left = left.filter((x) => x !== pick);
    for (const s of pick.b) placed.add(s.name);
    out.push(pick.b);
    const label = pick.b.map((s) => s.name).join("+");
    notes.push(pick.idle ? `${label} (nothing to run)` : pick.fails ? `${label} (${pick.fails} red of ${pick.runs} runs)` : label);
  }
  return { blocks: out, notes };
}

/** <store>/start-costs.json: per observed step, its runner's start cost in ms (StartCosts). */
export const startCostsFile = (c: Config) => join(storeDir(c), "start-costs.json");

/**
 * The start cost of each observed step's runner: how long one of its processes takes to reach its first test file, as the
 * tracer measures it (readTraces), averaged over recent runs (a new sample weighs 1/4). What isolation compares against.
 */
export class StartCosts {
  private map: Record<string, number> = {};
  private dirty = false;
  constructor(private file: string) {
    try {
      const j = JSON.parse(readFileSync(file, "utf8"));
      if (j && typeof j === "object") for (const [k, v] of Object.entries(j)) if (typeof v === "number" && v >= 0) this.map[k] = v;
    } catch {}
  }
  get(step: string): number | null {
    return this.map[step] ?? null;
  }
  add(step: string, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    const prev = this.map[step];
    this.map[step] = Math.round(prev === undefined ? ms : prev * 0.75 + ms * 0.25);
    this.dirty = true;
  }
  save(): void {
    if (!this.dirty) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeAtomic(this.file, JSON.stringify(this.map));
      this.dirty = false;
    } catch {} // a lost sample only delays isolation
  }
}

/**
 * Whether an observed step's `n` files to run (in `runs` batches) each run in a process of their own: when the extra starts,
 * (n - runs) × the runner's start cost, stay within 10 % of the files' expected time; else the tracer attributes per file
 * inside the batches. Unknown start cost or times: batches (this run measures them). VIXTAB_OBSERVE_ISOLATE=1 / 0 forces it.
 */
export function isolation(n: number, runs: number, expectedMs: number | null, startMs: number | null, force = process.env.VIXTAB_OBSERVE_ISOLATE): { isolate: boolean; why: string } {
  if (force === "1" || force === "0") return { isolate: force === "1", why: `VIXTAB_OBSERVE_ISOLATE=${force}` };
  if (n <= runs) return { isolate: true, why: n === 1 ? "1 file" : "one file per run already" };
  if (startMs === null) return { isolate: false, why: "the runner's start time is not known yet: this run measures it" };
  if (expectedMs === null) return { isolate: false, why: "no run time known yet" };
  const extra = (n - runs) * startMs, each = `${n - runs} more starts of ${secs(startMs)}s`;
  return extra <= expectedMs * 0.1
    ? { isolate: true, why: `${each} = ~${fmtDuration(extra)}, within 10 % of ~${fmtDuration(expectedMs)}` }
    : { isolate: false, why: `one process per file would add ~${fmtDuration(extra)} (${each}), over 10 % of ~${fmtDuration(expectedMs)}` };
}

/** A positive whole number from a variable's text, else null. */
const positiveInt = (v: string | undefined) => {
  const x = Number(v);
  return Number.isInteger(x) && x > 0 ? x : null;
};

// ── Running ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

let cmdShell: boolean | undefined;
/** A path or file name for the step's shell: bash (single quotes) or cmd.exe when no bash was found (double quotes). */
function shellQuote(s: string): string {
  if (/^[\w./@%+=:,-]+$/.test(s)) return s;
  cmdShell ??= shellCommand("")[0].toLowerCase().includes("cmd.exe");
  return cmdShell ? `"${s}"` : `'${s.split("'").join(`'\\''`)}'`;
}

/** Split units into runs whose {files} text stays under the command-line budget (VIXTAB_TEST_BATCH_CHARS, 24 000). */
export function batches(units: string[], budget = Number(process.env.VIXTAB_TEST_BATCH_CHARS) || 24_000): string[][] {
  const out: string[][] = [];
  let cur: string[] = [], len = 0;
  for (const u of units) {
    const n = shellQuote(`./${u}`).length + 1;
    if (cur.length && len + n > budget) out.push(cur), (cur = []), (len = 0);
    cur.push(u);
    len += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

let boxes = 0;
/**
 * How a test run is held besides its slot (as vixtab heavy): low CPU priority and heavy.mem's cap with heavy.cap's mechanism.
 * Linux: the cap's wrappers (or nice), which exec the command; Windows: BELOW_NORMAL and a job object with the memory limit.
 */
export function heavyBox(c: Config, cmd: string[], capMB = c.heavy.memMB, say: (l: string) => void = console.error): RunBox {
  const RAISES = "heavy.mem in vixtab.config.json";
  if (!IS_WIN) {
    const capped = host.cappedArgv(cmd, capMB, c.heavy.cap, true);
    const nice = capped ? null : which("nice");
    return { argv: capped?.argv ?? (nice ? [nice, "-n", "10", ...cmd] : cmd), outOfMemory: () => overCap(capped?.cap, capMB, RAISES) };
  }
  const job = `Local\\vixtab-tests-${process.pid}-${++boxes}`;
  return {
    started: (pid) => {
      try {
        setPriority(pid, 10);
      } catch {} // ended already
      if (!host.contain(pid, job, capMB)) say(`  vixtab: the tests could not be put in a job object — not capped at ${fmtMB(capMB)}`);
    },
    stop: (pid) => void host.stopGroup(pid, job, true),
    outOfMemory: () => overCap(job, capMB, RAISES),
  };
}

/**
 * A slot taken for one step's runs: the VIXTAB_HEAVY_SLOT value for its commands (null: none of its own), its release (ok: HeavyRelease) and,
 * for a slot of its own, its CPUs (VIXTAB_HEAVY_CPUS set when declared, removed when not; absent: passed through; fewer than
 * `want`: split "auto" runs fewer parts).
 */
export type StepSlot = { marker: string | null; release: (ok?: boolean) => void; cpus?: SlotCpus };

/**
 * The heavy slot of a step's runs: none inside a run that holds one (VIXTAB_HEAVY_SLOT), else one of the machine's pool.
 * claim: the CPUs it asks for (default the project's declaration; what a step used: stepClaim). expectMs: how long the runs are
 * expected to take (null: not known). work: what it is for its memory. waits: hears why it waits, at each look.
 */
export async function heavySlotFor(
  c: Config, note: string, say: (l: string) => void, claim?: CpuClaim, expectMs: number | null = null, work?: SlotWork, waits?: (reason: string) => void,
): Promise<StepSlot> {
  const inside = inheritedSlot();
  if (inside) return { marker: null, release: () => {} };
  let told = false;
  const rel = await takeHeavySlot(c, {
    capMB: c.heavy.memMB,
    ...work,
    note,
    claim,
    expectMs,
    onWait: (reason) => {
      if (!told) say(`  … waiting for a heavy slot of this machine: ${reason}`);
      told = true;
      waits?.(reason);
    },
  });
  return { marker: slotMarker(rel.slot), release: rel, cpus: { cpus: rel.cpus, declared: rel.declared, used: rel.used, want: rel.want } };
}

export type CachedTestsOptions = {
  /** false: do not print the line about test files in no step (a merge prints it itself, once, before its run). */
  uncovered?: boolean;
  /** Run every unit and refresh the cache. */
  noCache?: boolean;
  /** Only this step. */
  step?: string;
  /** Steps to run instead of the project's (a merge's explicit test command as one whole-tree step). */
  steps?: TestStep[];
  /** Recorded with each green record (else VIXTAB_PHASE). */
  phase?: string;
  /** Extra environment for the commands (a merge: VIXTAB_PHASE, VIXTAB_BASE, …). */
  env?: Record<string, string | undefined>;
  /**
   * The environment the commands start from (default process.env): a merge's own, whose removed variables (a stale
   * VIXTAB_TESTED, the merge.select ones) must stay removed.
   */
  baseEnv?: Record<string, string | undefined>;
  /** The planner to start with (one that already planned the steps for a preview: its hashes and scans are reused). */
  planner?: Planner;
  /** Told when each step starts and as its units finish (a progress record: phase or counts, expected time). */
  progress?: TestProgress;
  /** Where status and progress lines go (default stdout). */
  onLine?: (line: string) => void;
  /** The commands' stdout goes to this process's stderr. */
  toStderr?: boolean;
  /** Time limit of all the runs together, in seconds (0 = none): the runs are stopped, code 124, timedOut. */
  timeoutSec?: number;
  /** Take a heavy slot for each step that runs something (default true). */
  heavy?: boolean;
  /** How a step's slot is taken (default heavySlotFor); claim: the CPUs it asks for; expectMs: how long its runs should take. */
  slot?: (note: string, claim?: CpuClaim, expectMs?: number | null) => Promise<StepSlot>;
  /** Priority and cap of each run (default heavyBox). */
  box?: (cmd: string[]) => RunBox;
  /** Only these units (test files; "" for a step without files); no step run is logged for the order "fail-fast". */
  units?: string[];
  /** The same run once more: what is there of `units` in the same steps, parts and commands, in that order (with `noCache`, and `units` those of the run). */
  like?: SameRun;
  /** Whether a unit that passes is recorded green (absent: each). */
  records?: (u: { step: string; unit: string }) => boolean;
  /** What runs after them in the same worktree (neededHere). */
  final?: Final;
  /**
   * The run judges reds: it goes to its end, whatever is red in it. Neither the steps of a group nor the parts of a split step stop each other, and the steps after a
   * red one run. Not those that build on it, which it hides (mute), but in the same run once more (`like`): they have run after it there. Those that build on one that
   * did not come to its end run in no case: nobody knows what is there of it.
   */
  everyUnit?: boolean;
  /** Stops the runs (their process trees); what passed before is recorded. */
  signal?: AbortSignal;
  /** false: a unit that fails as it fails on main makes the run red too (the verification of main itself). */
  knownRed?: boolean;
  /** What is tested is a commit of main without any ticket: see the top of room.ts. */
  main?: boolean;
  /** A merge: the tests known to be red on the commit of main that it is on. Failing the same way, they stop nothing; what is listed of another commit does. Absent: what is listed. */
  mainRed?: RedTest[];
  /** A step that these build on was red on this commit in an earlier run (redBelow). */
  below?: string;
  /** The files that this run is about, against the commit of main below it; asked only when something is red after a step that is red on main. Absent, undefined: not known. */
  changed?: () => string[] | undefined;
};
/**
 * How a unit that ran to its end did. ok: it passed (retried: only when it ran again, merge.retry; unproven: its
 * run does not show that it passed, creditedUnits); tests: the names of its
 * failed tests (null: none was named; []: nor does the red run say that it is this file, as others were in it or it was killed); known: it fails as it does on main, which does not make the run red. below: a step it builds on
 * was red (redBelow): red, it names no test; green, it is unproven and not recorded, as it may have run on what an older commit left. slow: red only by
 * time limits, under load (merge.retry). cut: something else ended its command, without a failed test (cutOff). inputs: what it was red on (inputsOf); absent also
 * when it did not end by itself, and with `below`. noted: this red is in flaky.jsonl already (redHere).
 */
export type UnitOutcome = { step: string; unit: string; ok: boolean; retried?: boolean; unproven?: boolean; tests?: string[] | null; known?: RedTest; below?: string; slow?: true; cut?: true; inputs?: string; noted?: true };
/**
 * What runCachedTests tells a progress record. step: step `i` of `n` starts, `toRun` of its `units` run (0: all green already),
 * expected to take `expectedMs` (from the units' last green runs; null: unknown); files: a step with files. done: how many of
 * the step's units to run have finished — while a batch runs, as its runner's output names them (a unit counts once the next
 * one is named: src/core/unitprogress.ts), the rest at the batch's end. rest: the step is expected to end in `ms` (from its
 * units' last green runs and how far its runs are), told as they move and every 2 s; only when a unit time is known, never
 * during a retry.
 */
export type TestProgress = {
  /** The step about to start waits for its heavy slot (why, and its place in the line; told again at each look); `step` follows. */
  wait?(reason: string): void;
  step(s: { i: number; n: number; name: string; toRun: number; units: number; files: boolean; expectedMs: number | null }): void;
  done(n: number): void;
  rest?(ms: number): void;
  /**
   * The parts of a split step as they run (null: the split ended): each one's units done of its total, expected length from
   * its own start (its units' times as dealt, moved as it runs; null: unknown) and state; told as they move and every 2 s,
   * never during a retry.
   */
  parts?(list: ProgressPart[] | null): void;
  /** A retry of step `name` starts (`files` to run, 0: the whole command; expected from their last green runs) or ends. */
  retry?(s: { name: string; start: boolean; files: number; expectedMs: number | null }): void;
};

/**
 * The parts of a split step as a progress record holds them (ProgressPart), from when they start (`now()` at the call): each
 * one's units done (tick), its expected length from that start — the time so far plus its lane's rest; once the rest is 0
 * the length stays (past it: longer than usual) — and its state once it ended. `now`: the clock (tests inject one).
 */
export function partsReport(names: string[], totals: number[], lanes: { rest(): number | null }[], now: () => number = Date.now) {
  const t0 = now(), startedAt = new Date(t0).toISOString();
  const done = names.map(() => 0), state = names.map((): ProgressPart["state"] => "running"), exp = names.map((): number | null => null);
  return {
    tick(k: number, n: number): void {
      done[k] += n;
    },
    ended(k: number, s: ProgressPart["state"]): void {
      state[k] = s;
    },
    list(): ProgressPart[] {
      const el = now() - t0;
      return names.map((name, k) => {
        if (state[k] === "running") {
          const rest = lanes[k].rest();
          if (rest !== null && (rest > 0 || exp[k] === null)) exp[k] = Math.max(1, Math.round(el + rest));
        }
        return { name, done: done[k], total: totals[k], expectedMs: exp[k], startedAt, state: state[k] };
      });
    },
  };
}
/** status "stopped": a step of a group stopped when a sibling went red (no ::vixtab-step-done line, no step run recorded). */
export type StepResult = { name: string; ran: number; cached: number; code: number; sec: number; status: "ok" | "fail" | "cached" | "stopped" };
/** retried: each test case run again on timeouts under load (also in flaky.jsonl); retry: their time and files, null: none; run: what ran, and how; died: a runner of it did not come to its end: cutOff without a failed test, or out of memory. */
export type CachedTestsResult = {
  code: number; timedOut: boolean; ran: number; cached: number; summary: string[]; steps: StepResult[]; retried: RetryRecord[]; retry: RetryTiming | null;
  units: UnitOutcome[]; run: SameRun; died?: true;
  /** Units whose command came to its end, was red, and has them as passed, but for a reason that may be theirs (creditedUnits). below: or a red step that was asked for hid them (everyUnit). What is neither here nor in `units` did not end (saidOf). */
  mute: { step: string; unit: string; below?: string }[];
  /** A run of it came up against its memory cap and wrote no report: which one, and what raises the cap. It says nothing about its units, which are missing in `units`, as after a time-out. */
  outOfMemory?: string;
  /** A run of it met a full drive (room.ts), and what it ran: nothing began after that, and whatever was red may be so for want of room. It has no units, whatever its report says. */
  noRoom?: { room: NoRoom; what: string };
};

/** The steps `vixtab test` runs: the configured ones, else the `test` string as one step keyed on the whole tree. */
export function configuredSteps(c: Config): TestStep[] {
  if (c.tests) return c.tests.steps;
  if (c.test.trim()) return [{ name: "tests", run: c.test, files: null, inputs: null, deps: [] }];
  throw new VixError(
    'no tests configured: add "tests" (steps, see the README\'s "Incremental tests") or a "test" command to vixtab.config.json',
    2,
  );
}

/** The steps a command works on: the configured ones (or o.steps), only o.step when given (exit 2 when no step has that name). */
export function pickSteps(c: Config, o: { steps?: TestStep[]; step?: string }): TestStep[] {
  const all = o.steps ?? configuredSteps(c);
  if (!o.step) return all;
  const one = all.filter((s) => s.name === o.step);
  if (!one.length) throw new VixError(`no step named '${o.step}' (steps: ${all.map((s) => s.name).join(", ")})`, 2);
  return one;
}
/** The names of test files when tests.testFiles is absent (a Bun glob each). */
export const DEFAULT_TEST_FILES = ["**/*.test.*", "**/*.spec.*", "**/*_test.go", "**/test_*.py", "**/*_test.py", "**/tests/**/*.rs"];

/**
 * The test files of the tree that no step's `files` matches (sorted). A test file matches tests.testFiles; absent, the common
 * test names (DEFAULT_TEST_FILES) — but then only in folders where some step's `files` matches something (a folder, an
 * ancestor or a descendant of one), so a project whose steps run no per-file units gets no noise. tests.testFiles [] turns
 * the check off. Never changes what runs.
 */
export function uncoveredTestFiles(c: Config, tree: { files: string[] }): string[] {
  const t = c.tests;
  if (!t || t.testFiles?.length === 0) return [];
  const covers = t.steps.filter((s) => s.files).map((s) => globMatcher(s.files!));
  if (!covers.length) return [];
  const isTest = globMatcher(t.testFiles ?? DEFAULT_TEST_FILES);
  const covered = (p: string) => covers.some((m) => m(p));
  const dirs = t.testFiles ? null : new Set(tree.files.filter(covered).map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "")));
  const near = (d: string) => {
    for (const x of dirs!) if (x === d || (x && d.startsWith(`${x}/`)) || (d && x.startsWith(`${d}/`))) return true;
    return false;
  };
  return tree.files.filter((p) => isTest(p) && !covered(p) && (!dirs || near(p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""))).sort();
}

/** The one line that names uncovered test files (up to 10); "" when there are none. */
export function uncoveredLine(files: string[]): string {
  if (!files.length) return "";
  const names = files.slice(0, 10).join(", ") + (files.length > 10 ? `, … and ${files.length - 10} more` : "");
  return `tests: ${files.length} test file${files.length > 1 ? "s" : ""} in no step — ${names} (add ${files.length > 1 ? "them" : "it"} to a step's files, or a catch-all step such as ["test/**/*.test.ts", "!…"])`;
}

/**
 * Whether a unit's failed run fails as it does on main (`red`): every failed test is red there too, or neither report names a
 * test and the unit is a test file (a whole command says too little). Any other red has no name, and equals none: that of a file which did not end, or
 * of files that were red together without a test's name (tests: []), and one of a commit where a step that it builds on was red (below), as what the file itself says there is not known.
 * Those are compared by what they were red on (sameInputs, redkey.ts).
 */
export function sameRed(red: Pick<RedTest, "unit" | "tests" | "below">, tests: string[] | null): boolean {
  if (red.below) return false;
  if (red.tests?.length) return !!tests?.length && tests.every((t) => red.tests!.includes(t));
  return !!red.unit && !red.tests && !tests;
}
/** What is known red on main (`reds`, entries of one unit) that a failed run of the unit (`tests`) shows no more than: one entry, or several together when main does not fail the same way each time. */
export function redAsKnown(reds: RedTest[], tests: string[] | null): RedTest | undefined {
  const one = reds.find((r) => sameRed(r, tests)), all = [...new Set(reds.flatMap((r) => r.tests ?? []))];
  return one ?? (tests?.length && tests.every((t) => all.includes(t)) ? { ...reds[0], tests: all } : undefined);
}

const greenLine = (p: StepPlan) => `${p.step.name}: ${p.wholeTree ? "already green on this exact tree" : "already green on identical inputs"}`;

export const ticketOf = (W: string) => process.env.VIXTAB_TICKET || /(?:^|[\\/])wt-([A-Z][A-Z0-9]*-\d+)$/.exec(W)?.[1] || undefined;
const headOf = (W: string) => refAt(W, "HEAD");
const secs = (ms: number) => (ms / 1000).toFixed(1);
/** The worktree's folder for VixTab's own files in its git folder (outside the tree), and HEAD ("" before the first commit). */
function gitInfo(W: string): { dir: string; head: string } {
  try {
    return { dir: `${norm(gitDirs(W).dir)}/vixtab`, head: headOf(W) };
  } catch {
    throw new VixError(`not a git worktree: ${W}`, 2);
  }
}

/**
 * Which `deps` entries make units run (--explain's summary): a unit to run whose changed files (since its last green run) are
 * all outside its own import closure and the step's inputs counts once for each entry glob that matches one of them —
 * '46 through deps "test/**" → "extension/**" (extension/extension.js changed)'; the units with a changed file in their own
 * closure or the inputs come first ("12 through their own files or imports"). "" when no deps entry makes a unit run.
 */
export function depsCause(pl: Planner, step: TestStep, run: UnitPlan[]): string {
  if (!run.length || (!step.deps.length && !run.some((u) => u.learned || u.red))) return "";
  const inputs = step.inputs ? globMatcher(step.inputs) : null;
  const entries = step.deps.flatMap((d) => {
    const m = globMatcher([d.units]);
    return d.globs.filter((g) => !g.startsWith("!")).map((g) => ({ m, gm: globMatcher([g]), label: `deps "${d.units}" → "${g}"`, units: 0, hits: [] as string[] }));
  });
  let direct = 0, red = 0;
  const learned: string[] = [];
  for (const u of run) {
    if (u.red) red++;
    if (u.error || u.red) continue;
    const ch = pl.changes(u);
    if (!ch?.length) continue;
    let own: Set<string>;
    try {
      own = pl.closure(u.unit).files;
    } catch {
      continue; // cannot tell: not counted
    }
    if (ch.some((x) => own.has(x.path) || inputs?.(x.path))) {
      direct++;
      continue;
    }
    const taught = ch.find((x) => u.learned?.has(x.path));
    if (taught) learned.push(`${taught.path} ${taught.what}`);
    for (const e of entries) {
      if (!e.m(u.unit)) continue;
      const hit = ch.filter((x) => e.gm(x.path));
      if (!hit.length) continue;
      e.units++;
      for (const h of hit) if (!e.hits.includes(`${h.path} ${h.what}`)) e.hits.push(`${h.path} ${h.what}`);
    }
  }
  const byDeps = entries.filter((e) => e.units).map((e) => `${e.units} through ${e.label} (${e.hits[0]}${e.hits.length > 1 ? `, +${e.hits.length - 1} more` : ""})`);
  if (learned.length) byDeps.push(`${learned.length} through learned dependencies (${learned[0]})`);
  if (red) byDeps.push(`${red} red on main`);
  return byDeps.length ? [...(direct ? [`${direct} through their own files or imports`] : []), ...byDeps].join(", ") : "";
}

/**
 * --explain's summary of an observed step's files to run, after its step line: how many run for each reason, with the first
 * file named — "2 through files they used (src/core/board.ts changed), 44 through deps "test/**" → "src/**"
 * (src/core/util.ts changed; the tracer saw none of them use it)". "" when nothing runs.
 */
function observedCause(pl: Planner, run: UnitPlan[]): string {
  const order: ReasonKind[] = ["own", "used", "learned", "red", "lost", "other", "new", "command", "tools", "platform", "error", "deps", "nocache"];
  type Group = { kind: ReasonKind; label?: string; unused?: boolean; n: number; change?: string };
  const groups = new Map<string, Group>();
  for (const u of run) {
    const r = pl.reason(u), k = `${r.kind}\0${r.label ?? ""}\0${r.unused ? 1 : 0}`;
    const g = groups.get(k) ?? { kind: r.kind, label: r.label, unused: r.unused, n: 0, change: r.change };
    g.n++;
    groups.set(k, g);
  }
  const say = (g: Group) => {
    const ex = g.change ? ` (${g.change})` : "";
    switch (g.kind) {
      case "own": return `${g.n} through their own files or imports`;
      case "used": return `${g.n} through files they used${ex}`;
      case "deps": return `${g.n} through ${g.label} (${g.change}${g.unused ? "; the tracer saw none of them use it" : ""})`;
      case "learned": return `${g.n} through learned dependencies${ex}`;
      case "red": return `${g.n} red on main`;
      case "lost": return `${g.n} red since ${g.n > 1 ? "they were" : "it was"} green on the same inputs`;
      case "other": return ex ? `${g.n} through other files${ex}` : `${g.n} with changed inputs`;
      case "new": return `${g.n} with no green record`;
      case "command": return `${g.n} whose command changed`;
      case "tools": return `${g.n} whose command runs other programs than before${ex}`;
      case "platform": return `${g.n} last green on another platform`;
      case "error": return `${g.n} that cannot be checked`;
      case "nocache": return `${g.n} with --no-cache`;
    }
  };
  return [...groups.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || Number(!!a.unused) - Number(!!b.unused) || b.n - a.n).map(say).join(", ");
}
/** The share of a project's source files that makes an observed set "almost everything" (the hint to load lazily). */
const MOST_SOURCES = 0.8;

/**
 * --explain's lines for an observed step, after its files: how many files have an observed set; per deps
 * entry, what the files with one used of it; and, once, a file whose observed
 * set covers most of the project's source files (it cannot get narrower until the code it runs loads less).
 */
function observedLines(pl: Planner, step: TestStep, units: UnitPlan[]): string[] {
  const out: string[] = [];
  const used = new Map<string, Set<string>>();
  for (const u of units) {
    const l = pl.lastUsed(u);
    if (l) used.set(u.unit, new Set(l));
  }
  const runner = pl.observation(step).runner;
  const none = units.some((u) => pl.store.getLast(u.step, u.unit))
    ? "no file has an observed set yet (their green runs recorded none: the run says why)"
    : "no file has an observed set yet (a green run records them)";
  out.push(`  observed${runner ? ` (${runner})` : ""}: ${used.size ? `${used.size} of ${units.length} files have an observed set` : none}`);
  if (!used.size) return out;
  for (const d of step.deps) {
    const of = globMatcher([d.units]), mine = units.filter((u) => of(u.unit)), seen = mine.filter((u) => used.has(u.unit));
    if (!seen.length) continue;
    for (const g of d.globs.filter((x) => !x.startsWith("!"))) {
      const files = pl.tree.files.filter(globMatcher([g]));
      if (!files.length) continue;
      const hit = files.filter((f) => seen.some((u) => used.get(u.unit)!.has(f))).length;
      out.push(`  deps "${d.units}" → "${g}" (${files.length} files): the ${seen.length} files with an observed set used ${hit} of them (keep the entry: tracing is experimental and can miss a use)`);
    }
  }
  const tests = (c: Config) => (c.tests?.steps ?? []).filter((s) => s.files).map((s) => globMatcher(s.files!));
  const isUnit = tests(pl.c);
  const sources = pl.tree.files.filter((f) => JS_FILE.test(f) && !f.includes("node_modules/") && !isUnit.some((m) => m(f)));
  if (sources.length >= 10) {
    const big = [...used].map(([u, s]) => ({ u, n: sources.filter((f) => s.has(f)).length })).filter((x) => x.n >= sources.length * MOST_SOURCES).sort((a, b) => b.n - a.n);
    if (big.length) {
      out.push(`  ${big[0].u} used ${big[0].n} of ${sources.length} source files (it or the CLI it spawns loads almost everything): load commands lazily to make its reruns smaller${big.length > 1 ? ` (+${big.length - 1} more files like it)` : ""}`);
    }
  }
  return out;
}

/** What runs after the steps in the same worktree, and which of them it builds on, as TestStep.after: merge.final. */
export type Final = { after?: string[] } | null;
/** The names of the steps that `x` builds on by itself: those in its `after`; when it says nothing, each without files of those `above` it. */
const basis = (x: { after?: string[] }, above: TestStep[]): string[] => x.after ?? above.filter((s) => !s.files).map((s) => s.name);
/** The names of the steps that step `i` builds on by itself. What runs beside it is not above it. */
const buildsOn = (steps: TestStep[], i: number) => basis(steps[i], steps.slice(0, i).filter((s) => !s.group || s.group !== steps[i].group));
/**
 * The step without files among the `red` ones of a run that step `name` builds on, itself or through another: what the step says there, red or green,
 * may come of what is missing or of what an older commit left. merge.gateWorktree changes nothing about that.
 */
export function redBelow(steps: TestStep[], name: string, red: ReadonlySet<string>): string | undefined {
  const i = steps.findIndex((s) => s.name === name);
  if (i < 0 || !red.size) return undefined;
  for (const s of buildsOn(steps, i)) {
    const found = red.has(s) && steps.some((x) => x.name === s && !x.files) ? s : redBelow(steps, s, red);
    if (found) return found;
  }
  return undefined;
}
/** The steps without files that step `name` builds on, itself or through others, as redBelow goes through them. */
export function basedOn(steps: TestStep[], name: string): TestStep[] {
  const all = new Set([name]);
  for (const s of all) for (const x of buildsOn(steps, steps.findIndex((k) => k.name === s))) all.add(x);
  return steps.filter((s) => s.name !== name && !s.files && all.has(s.name));
}
/** The steps that say nothing while step `name` is red (redBelow), and those of them whose `after` does not say what they build on. */
export function hiddenBy(steps: TestStep[], name: string): { steps: string[]; silent: string[] } {
  const on = steps.filter((s) => redBelow(steps, s.name, new Set([name])) === name);
  return { steps: on.map((s) => s.name), silent: on.filter((s) => !s.after).map((s) => s.name) };
}
/**
 * The steps without files that run again although they are green, because a step with something to run, or `final`, builds on them. The green record
 * may be of another worktree, or older than the last clean of this one, and what the step makes is not here then. Not one whose last run
 * in this worktree was green on the same inputs, while what it made is still there (Planner.stillHere). What builds on a step:
 *  - `after` names steps: those; []: none
 *  - it says nothing: every one above it that does not run beside it, as any of them may be a build
 * So in every worktree, also with merge.gateWorktree: what is kept there is another commit's. One that is not green is among them, for a run of some steps or files only: what builds on it is not tested before it has run. Step → why.
 * due: whether a unit has to run.
 */
export function neededHere(pl: Planner, steps: TestStep[], due = (u: UnitPlan): boolean => !u.green, final: Final = null): Map<string, string> {
  const here = new Map(steps.filter((s) => !s.files).map((s) => [s.name, pl.plan(s).units[0]])), away = new Set([...here].filter(([, u]) => !u.green || !pl.ranHere(u)).map(([name]) => name)); // a note of a green run here counts only beside its record
  const asks = away.size < here.size && madeKnown(pl.W), needs = new Map<string, string>(), out = new Map<string, string>();
  const need = (what: string, x: { after?: string[] }, on: string[]) => {
    const why = x.after ? `${what} needs what it makes` : `${what} does not say what it builds on ("after": [] = nothing)`;
    for (const s of on) if (!needs.has(s)) needs.set(s, why);
  };
  if (final) need("merge.final", final, basis(final, steps));
  for (let i = steps.length; i-- && (away.size || asks); ) {
    const step = steps[i], u = here.get(step.name), by = needs.get(step.name), why = u && (away.has(step.name) || (by && asks && !pl.stillHere(u))) ? by : undefined;
    if (why) out.set(step.name, why);
    if (i && (why || pl.plan(step).units.some(due))) need(step.name, step, buildsOn(steps, i));
  }
  return out;
}

/**
 * The steps of a run (o.step: one is asked for) and, of these, the ones that run again although they are green (needed: neededHere over all steps). What
 * is asked for is tested on what this tree makes, so the steps that it builds on run first; `first`: a line for each of those not asked for.
 */
function runSteps(pl: Planner, c: Config, o: { steps?: TestStep[]; step?: string; noCache?: boolean; units?: string[]; final?: Final }): { steps: TestStep[]; needed: Map<string, string>; first: string[] } {
  const all = pickSteps(c, { steps: o.steps }), asked = new Set(pickSteps(c, o).map((s) => s.name)), whole = !o.step && !o.units;
  const due = (u: UnitPlan) => asked.has(u.step) && (o.noCache || !u.green) && (!o.units || o.units.includes(u.unit));
  const needed = o.noCache && whole ? new Map<string, string>() : neededHere(pl, all, due, o.final);
  const steps = all.filter((s) => asked.has(s.name) || needed.has(s.name));
  const first = steps.filter((s) => !asked.has(s.name)).map((s) => {
    const by = steps.filter((x) => buildsOn(all, all.indexOf(x)).includes(s.name)), silent = by.filter((x) => !x.after).map((x) => x.name);
    return `${s.name} runs first: ${by.map((x) => x.name).join(", ")} ${by.length > 1 ? "build" : "builds"} on it${silent.length ? ` ("after" of ${silent.join(", ")} says what it builds on, [] = nothing)` : ""}`;
  });
  return { steps, needed, first };
}
/**
 * `reds`, which build on the steps `on`, were red in worktree W: that speaks against those of them, and of what they build on, that did not run for it (`ran`).
 * What they made may be gone, or changed, since they were green here, so they run again the next time (neededHere), with all that they build on or that builds
 * on them, also what has just run: else 2 of them could run in turn for ever, and never together. Not for a red that was the same after that (redCounts):
 * returns the steps that stay although they did not run. reds: none when nobody says what is red. Not said after a time-out: a build and tests that take
 * longer than the limit together would start from the build each time.
 */
export function distrust(W: string, steps: TestStep[], on: string[], reds: string[], ran: ReadonlySet<string> = new Set(), stands?: Map<string, Stands>): string[] {
  const under = new Map(steps.map((s, i) => [s.name, buildsOn(steps, i)])), builds = new Set(steps.filter((s) => !s.files).map((s) => s.name));
  const reach = (from: string[], over: (s: string) => boolean) => {
    const all = new Set(from.filter(over));
    for (const s of all) for (const x of under.get(s) ?? []) if (over(x)) all.add(x);
    return all;
  };
  // Below a test step: no red has that run again (neededHere passes on what is due only), so nothing waits for it. Its record goes as ever.
  const near = reach(on, (s) => builds.has(s)), below = [...reach(on, () => true)].filter((s) => builds.has(s) && !near.has(s) && !ran.has(s));
  let chains: string[][] = [];
  for (const { name } of steps.filter((s) => near.has(s.name))) {
    const linked = chains.filter((c) => under.get(name)!.some((x) => c.includes(x)));
    chains = [...chains.filter((c) => !linked.includes(c)), [...linked.flat(), name]];
  }
  const green = ranIn(W), against = chains.filter((chain) => redCounts(W, chain, green, ran, reds, stands));
  for (const s of [...below, ...against.flat()]) ranNot(W, s);
  return chains.filter((chain) => !against.includes(chain)).flat().filter((s) => !ran.has(s));
}
/** The steps that `final` builds on by itself. */
export const finalOn = (steps: TestStep[], final: Final): string[] => (final ? basis(final, steps) : []);

/** `vixtab test --explain`: per step, which units would run and why (a split step: also its planned parts); runs nothing. */
export function explainTests(c: Config, W: string, o: { noCache?: boolean; step?: string; steps?: TestStep[] } = {}): string[] {
  const pl = new Planner(c, W), out: string[] = [];
  try {
    let { steps, needed, first } = runSteps(pl, c, o);
    const unc = uncoveredLine(uncoveredTestFiles(c, pl.tree));
    if (unc) out.push(unc);
    out.push(...first);
    const blocks = stepBlocks(steps), how = { noCache: o.noCache, needed };
    if (blocks.length > 1 && c.tests?.order === "fail-fast") {
      const runs = new StepRuns(stepRunsFile(c));
      const ff = failFastOrder(blocks, { idle: (s) => !pl.plan(s, how).units.some((u) => !u.green), runs: (x) => runs.get(x) });
      out.push(`order: fail-fast — ${ff.notes.join(", ")}`);
      steps = ff.blocks.flat();
    }
    for (const step of steps) {
      const p = pl.plan(step, how);
      const run = p.units.filter((u) => !u.green);
      if (!step.files) {
        out.push(run.length ? `${step.name}: would run — ${pl.why(run[0], o.noCache)}` : greenLine(p));
        continue;
      }
      if (!p.units.length) {
        out.push(`${step.name}: no file matches ${step.files.join(" ")}`);
        continue;
      }
      const observed = !o.noCache && pl.observed(step);
      // The observed summary once a file to run has an observed set; until then, the deps summary of a static step.
      const traced = observed && run.some((u) => u.orec?.observed.length || pl.lastUsed(u));
      const cause = o.noCache ? "" : traced ? observedCause(pl, run) : depsCause(pl, step, run);
      out.push(`${step.name}: ${run.length}/${p.units.length} files would run (${p.units.length - run.length} already green on identical inputs)${cause ? `: ${cause}` : ""}`);
      for (const u of run) out.push(`  ${u.unit}: ${pl.why(u, o.noCache)}`);
      if (observed) out.push(...observedLines(pl, step, p.units));
      const d = planParts(pl, step, run);
      if (!d) continue;
      if (d.parts.length < 2) out.push(`  in 1 part (${d.auto}): its files run in one run`);
      else {
        // The planned parts, each with its files and their expected seconds (a unit never green: the mean of the known ones).
        out.push(`  in ${d.parts.length} parts ${d.known ? "by time" : "by count, no run time known yet"} (${d.auto ?? `split ${step.split}`}):`);
        const sec = (u: UnitPlan) => `${secs(d.est.get(u.unit)!)}s${pl.lastMs(u) === null ? " (never green: the mean)" : ""}`;
        for (const [k, part] of d.parts.entries()) {
          const head = `${step.name}#${k + 1}${d.known ? ` ~${secs(part.ms)}s` : ""}, ${part.units.length} file${part.units.length === 1 ? "" : "s"}`;
          out.push(`  ${head}: ${part.units.map((u) => (d.known ? `${u.unit} ${sec(u)}` : u.unit)).join(", ")}`);
        }
      }
      const fl = d.known ? floorLine(run.filter((u) => pl.lastMs(u) !== null).map((u) => ({ unit: u.unit, ms: d.est.get(u.unit)! })), dealMs(d)!) : null;
      if (fl) out.push(`  ${fl}`);
    }
  } finally {
    pl.save();
  }
  return out;
}

/**
 * What a run of the steps would run, planned before it (a merge prints it): units to run, units green, expected time; claim:
 * the CPUs one slot held over all of it asks for (the most any step or group is known to use; null: the default weight). steps: those that run, of
 * all their units together, atOnce commands at a time.
 */
export type CachePreview = { line: string; toRun: number; cached: number; expectedMs: number | null; claim: CpuClaim; steps: string[]; of: number; atOnce: number };

/**
 * One line for a merge, before its run, of what the cache saves: "unit 3/29 files to run (26 already green on identical
 * inputs), types already green". noCache (a full run): every unit runs. final: see neededHere. Plans with `pl`, which the run can then reuse.
 */
export function cachePreview(pl: Planner, steps: TestStep[], noCache = false, final: Final = null): CachePreview {
  const parts: string[] = [], live = new Map<TestStep, number>(), runs = new StepRuns(stepRunsFile(pl.c)); // live: in how many parts
  const needed = neededHere(pl, steps, undefined, final);
  let toRun = 0, cached = 0, of = 0, expected = 0, known = false;
  for (const step of steps) {
    const p = pl.plan(step, { noCache, needed }), n = p.units.length, todo = p.units.filter((u) => !u.green), d = planParts(pl, step, todo);
    toRun += todo.length;
    cached += n - todo.length;
    if (todo.length) (of += n), live.set(step, d?.parts.length ?? 1);
    const ms = !todo.length ? 0 : d ? dealMs(d) : pl.expectedMs(todo);
    if (ms !== null) [expected, known] = [expected + ms, known || todo.length > 0];
    const name = step.name;
    if (step.files && !n) parts.push(`${name} no file matches ${step.files.join(" ")}`);
    else if (!todo.length) parts.push(step.files ? `${name} all ${n} files already green on identical inputs` : `${name} already green${p.wholeTree ? " on this exact tree" : ""}`);
    else if (step.files) parts.push(`${name} ${todo.length}/${n} files to run${d && d.parts.length > 1 ? ` in ${d.parts.length} parts` : ""} (${noCache ? "full run: the cache is not used" : `${n - todo.length} already green on identical inputs`})`);
    else parts.push(`${name} to run${noCache ? " (full run)" : todo[0].neededBy ? ` (${todo[0].neededBy})` : ""}`);
  }
  const atOnce = Math.max(1, ...stepBlocks(steps).map((b) => b.reduce((n, s) => n + (live.get(s) ?? 0), 0)));
  const claims = stepBlocks(steps).map((b) => (b.length > 1 ? groupClaim(pl.c, b.filter((s) => live.has(s)), runs) : live.has(b[0]) ? stepClaim(pl.c, b[0], live.get(b[0])!, runs) : null));
  return { line: parts.join(", "), toRun, cached, expectedMs: known ? expected : null, claim: mostOf(pl.c, claims), steps: [...live.keys()].map((s) => s.name), of, atOnce };
}

/**
 * What to run of a change before it is handed over to be tested with others: the test files due that are tied to it (Planner.tied). A
 * step without files joins when one of them needs it (neededHere), or when it is due and takes no longer than they are expected to, also in this
 * worktree (Planner.mayTakeHere). rest: how many other units are due, which the batch runs; long: the steps among them that are left out for their time.
 */
export function quickUnits(pl: Planner, steps: TestStep[], changed: string[]): { units: { step: string; unit: string }[]; rest: number; long: string[] } {
  const due = steps.map((step) => ({ step, units: pl.plan(step).units.filter((u) => !u.green) }));
  const files = due.flatMap((d) => (d.step.files ? pl.tied(d.units, changed) : [])), ms = pl.expectedMs(files) ?? 0, tied = new Set(files.map((u) => unitId(u.step, u.unit)));
  const needed = neededHere(pl, steps, (u) => tied.has(unitId(u.step, u.unit))), quick = (u?: UnitPlan) => !!u && files.length > 0 && (pl.mayTakeHere(u) ?? Infinity) <= ms;
  const whole = due.filter((d) => !d.step.files && (needed.has(d.step.name) || quick(d.units[0])));
  const long = files.length ? due.filter((d) => !d.step.files && d.units.length && !whole.includes(d)).map((d) => d.step.name) : [];
  const units = [...whole.map((d) => ({ step: d.step.name, unit: "" })), ...files.map((u) => ({ step: u.step, unit: u.unit }))];
  return { units, rest: due.reduce((n, d) => n + (whole.includes(d) ? 0 : d.units.length), 0) - files.length, long };
}

/** The CPUs a step uses in `n` parts: n × cpusPerPart when its split gives it, else what its runs used (usedCpus); null: not known. */
export function stepCpus(step: TestStep, n: number, runs: StepRuns): number | null {
  const given = typeof step.split === "object" ? step.split.cpusPerPart : null;
  return given ? n * given : usedCpus(runs.get(step.name), n);
}
/** What a run of a step in `n` parts asks of the heavy pool: the CPUs it uses; split "auto" starts with 1 part's. */
export function stepClaim(c: Config, step: TestStep, n: number, runs: StepRuns): CpuClaim {
  const cpus = stepCpus(step, n, runs);
  return usedClaim(c, cpus, cpus !== null && typeof step.split === "object" ? cpus / n : cpus);
}
/** What the steps of a group ask for: they run at the same time, so the sum of what each is known to use. */
function groupClaim(c: Config, steps: TestStep[], runs: StepRuns): CpuClaim {
  const used = steps.map((s) => stepCpus(s, 1, runs)).filter((x): x is number => x !== null);
  return usedClaim(c, used.length ? used.reduce((a, b) => a + b, 0) : null);
}
/** The CPUs a slot got, fewer than its run asked for, and what 1 part of the run uses. */
export type Granted = { cpus: number; per: number };
/**
 * What the slot `got` serves of a split "auto" step planned in `n` parts, when it was granted less than it asked for (null: it
 * runs as planned). A part counts with what the step used, for declared CPUs with what the plan counted it with; not known:
 * as planned.
 */
export function servedBy(step: TestStep, n: number, runs: StepRuns, got: SlotCpus | undefined | null): Granted | null {
  if (typeof step.split !== "object" || !got || got.want === undefined || got.cpus >= got.want) return null;
  const used = stepCpus(step, n, runs);
  if (!got.used) return { cpus: got.cpus, per: step.split.cpusPerPart ?? SPLIT_CPUS_PER_PART };
  return used === null ? null : { cpus: got.cpus, per: used / n };
}
/** The claim that covers each of these (one slot held over several steps): the most CPUs, the highest minimum. */
function mostOf(c: Config, claims: CpuClaim[]): CpuClaim {
  const some = claims.filter((x): x is NonNullable<CpuClaim> => x !== null);
  if (c.heavy.cpus || !some.length) return configClaim(c);
  return { cpus: Math.max(...some.map((x) => x.cpus)), minCpus: Math.max(...some.map((x) => x.minCpus ?? x.cpus)), used: true };
}

/** A test command as one step keyed on the whole tree (the `test` string without `tests`, a merge's command after `--`). */
export const wholeTreeStep = (run: string): TestStep => ({ name: "tests", run, files: null, inputs: null, deps: [] });

/**
 * A command keyed on the whole tree: its green record on the exact tree (null: none), how long its last green run took (null:
 * never green), what to do before it runs, how to record a green run, and to take that away for a red one (redHere; whether there was a record; noted: its retry has said in flaky.jsonl what it is).
 */
export type TreeGate = { green: GreenRecord | null; expectedMs: number | null; starts(): void; ends(): void; record(ms: number, phase?: string): boolean; red(r: { code: number; timedOut: boolean; outOfMemory?: string | null }, phase?: string, noted?: boolean): boolean };

/**
 * The whole-tree key of `step` (wholeTreeStep) in worktree W, as vixtab test computes it, so a merge on the exact tree the
 * session tested green does not run the command again. green: null when there is no record, with noCache (a full run), or
 * when the tree could not be hashed (then it runs). record: a green run, kept only when the tree did not change meanwhile. final: see neededHere.
 */
export function treeGate(c: Config, W: string, step: TestStep, noCache = false, final: Final = null): TreeGate {
  let unit: UnitPlan | null = null, expectedMs: number | null = null, began = Date.now(), pl: Planner;
  const tools = toolchain(c, W);
  try {
    pl = new Planner(c, W, tools);
    unit = pl.plan(step, { noCache, needed: neededHere(pl, [step], undefined, final) }).units[0] ?? null;
    if (unit) expectedMs = pl.expectedMs([unit]);
    pl.save();
  } catch {} // no key: the command runs, and nothing is recorded
  return {
    green: unit?.green ?? null,
    expectedMs,
    starts: () => ((began = Date.now()), ranStarts(W, step.name)),
    ends: () => ranEnds(W),
    red(r, phase, noted = false) {
      if (r.timedOut || r.outOfMemory || fromOutside(r.code) || !unit) return false;
      const after = () => {
        const pl = new Planner(c, W, tools);
        return { pl, units: pl.plan(step, { noCache: true }).units };
      };
      return redHere(c, W, pl, [{ u: unit, tests: null, alone: !noted }], after, phase).lost.length > 0;
    },
    record(ms, phase) {
      if (!unit?.key) return false;
      try {
        const pl = new Planner(c, W, tools);
        if (pl.plan(step, { noCache: true }).units[0]?.key !== unit.key) return false;
        if (!pl.record(unit, { at: nowIso(), ms, worktree: norm(W), head: headOf(W), ticket: ticketOf(W), phase, kind: "test" }, true, began)) return false;
        ranGreen(W, step.name, unit.key);
        pl.store.pruneLater();
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * The CPUs of a run in `slot` (VIXTAB_HEAVY_CPUS as a step alone would get it, else the machine's) shared by `count` runs: what
 * each may use, never what it is known to use.
 * weight: what each counts with in its processor group — a share of what the run holds, not of the whole machine: 4 undeclared
 * parts at a quarter of the machine each would make a half-idle group look full and send the rest to a full one.
 */
export function cpuShare(c: Config, slot: StepSlot, count: number, base: Record<string, string | undefined>): { budget: number; share: number; weight: number } {
  const env = { ...base }, each = (n: number) => Math.max(1, Math.floor(n / count));
  if (slot.cpus) setCpusEnv(env, slot.cpus);
  const budget = positiveInt(env[CPUS_ENV]) ?? machineCpus();
  return { budget, share: each(budget), weight: each(runCpus(c, slot.cpus?.cpus, env)) };
}

/**
 * The CPUs split "auto" plans with, before the run's slot is taken (granted fewer, it plans again: runSplit): the run's
 * VIXTAB_HEAVY_CPUS (inherited from a slot it runs in), else heavy.cpus when the project declares it, else the machine's CPUs.
 */
export function splitCpus(c: Config, env: Record<string, string | undefined> = process.env): number {
  return positiveInt(env[CPUS_ENV]) ?? c.heavy?.cpus ?? machineCpus();
}

/** A split step's plan: its parts (units and expected ms), how many units had a time, their estimates, split "auto"'s note. */
type SplitPlan = Omit<SplitDeal, "parts"> & { parts: { units: UnitPlan[]; ms: number }[]; auto: string | null };
/**
 * A split step's units to run dealt into parts (dealParts, by their last green times; the number of parts from splitChoice);
 * null: no split, or fewer than 2 units. One part only when split "auto" chose 1 (the files then run in one run). granted: a
 * slot that got fewer CPUs than it asked for (splitChoice).
 */
function planParts(pl: Planner, step: TestStep, todo: UnitPlan[], cpus = splitCpus(pl.c), granted: Granted | null = null): SplitPlan | null {
  if (!step.split || !step.files || todo.length < 2) return null;
  const times = todo.map((u) => ({ unit: u.unit, ms: pl.lastMs(u) })), ch = splitChoice(step.split, times.map((x) => x.ms), cpus, granted);
  const d = dealParts(times, ch.n), byName = new Map(todo.map((u) => [u.unit, u]));
  return { ...d, parts: d.parts.map((p) => ({ units: p.units.map((x) => byName.get(x)!), ms: p.ms })), auto: ch.note };
}
/** The parts of an earlier run (Item.runs) as a deal; null: fewer than 2. */
function sameParts(pl: Planner, runs: string[][][], todo: UnitPlan[]): SplitPlan | null {
  if (runs.length < 2) return null;
  const byName = new Map(todo.map((u) => [u.unit, u])), { known, est } = dealParts(todo.map((u) => ({ unit: u.unit, ms: pl.lastMs(u) })), 1);
  return { known, est, auto: null, parts: runs.map((r) => ({ units: r.flat().map((x) => byName.get(x)!), ms: Math.round(r.flat().reduce((ms, x) => ms + est.get(x)!, 0)) })) };
}
/** A deal's expected time: its longest part's (the parts run at the same time); null when no unit's time is known. */
const dealMs = (d: { parts: { ms: number }[]; known: number }) => (d.known ? Math.max(...d.parts.map((p) => p.ms)) : null);
/**
 * "unit: 41 files to run in 4 parts by time: #1 9 files ~8m, …" (by count when no unit's time is known); split "auto" says how
 * it chose: "… in 8 parts by time (auto: 2901 s / slowest 249 s ⇒ 12, capped at 8 by 44 CPUs / 5 per part): …".
 */
function partsLine(name: string, d: { parts: { units: unknown[]; ms: number }[]; known: number; auto: string | null }): string {
  const count = d.parts.reduce((a, p) => a + p.units.length, 0);
  const each = d.parts.map((p, k) => `#${k + 1} ${p.units.length} file${p.units.length === 1 ? "" : "s"}${d.known ? ` ~${fmtDuration(p.ms)}` : ""}`);
  const auto = d.auto ? (d.known ? ` (${d.auto})` : `; ${d.auto}`) : "";
  return `${name}: ${count} files to run in ${d.parts.length} parts ${d.known ? "by time" : `by count (no run time known yet${auto})`}${d.known ? auto : ""}: ${each.join(", ")}`;
}

/** A unit that was red in a run that says something of it. tests: its failed tests (UnitOutcome); alone: it is this unit's own: nothing else ran that can have made it red (redrun.ts). */
type RedHere = { u: UnitPlan; tests: string[] | null; alone: boolean };
/** Said of 1 unit that lost its record. */
export const LOST = "red on inputs that were green before: it runs again until it is green";
/** Green once and red once on the same inputs (`key`; ok: they are still the same) is what a flaky test is: noted once for these inputs. Whether it was now. */
function noteFlaky(c: Config, W: string, store: TestStore, key: string, u: { step: string; unit: string }, tests: string[] | null, ok: () => boolean, phase?: string): boolean {
  if (!store.noteOnce(key, u, ok)) return false;
  recordFlaky(c.home, ticketOf(W), (tests?.length ? tests : [NO_NAME]).map((test) => retryRecord({ unit: u.unit, test, type: "", message: "", ms: null }, loadOf(null, 0, null, 0), u.step, phase, "passed")));
  return true;
}
/**
 * These units were red: whatever says that they are green on the inputs that they had before the run counts no more, so the next run runs them (Planner.red). It is noted as
 * flaky when the red is the unit's own; in a run with others it may be theirs, and the next run asks it; and only when its inputs are the same after the run. after: these units
 * after the run, planned anew only for that note and for observed units. lost: those that had a record.
 */
function redHere(c: Config, W: string, pl: Planner, reds: RedHere[], after: () => { pl: Planner; units: UnitPlan[] }, phase?: string): { lost: RedHere[]; noted: RedHere[] } {
  const lost = new Set(reds.filter((x) => pl.red(x.u))), noted: RedHere[] = [];
  const again = ({ u }: RedHere) => (!!u.okey || pl.greenOnce(u)) && after().units.some((y) => y.unit === u.unit && y.key === u.key) && after().pl.greenOnce(u);
  for (const x of reds) {
    try {
      // Only now, with the marks of all of them: a green run beside this one that has not seen them has recorded what it used.
      if (x.u.okey && after().pl.redMeanwhile(x.u)) lost.add(x);
      if (x.alone && !!x.u.key && noteFlaky(c, W, pl.store, x.u.key, x.u, x.tests, () => again(x), phase)) noted.push(x);
    } catch (e) {
      if (x.u.okey) unheard(x.u, e); // the tree cannot be read any more; of the others the mark says it all
    }
  }
  return { lost: [...lost], noted };
}

/** A red run: its exit code, its failed test cases (none known: no report), whether it was the runner that failed (runnerError), whether it ran out of memory (then it stops no other one: each has a cap of its own), or of room (what runs goes on: it may need none). */
type Red = { code: number; failures: TestFailure[]; broken: boolean; memory?: true; room?: true };
/**
 * A red run that is no test failure: the command could not start (exit 126, 127) or was killed or crashed (128 and more) with
 * no failed test in a report. A run that ends red without a report is none: bun writes no report when no file loads.
 */
const runnerError = (code: number, failures: TestFailure[] | null | undefined) => code === 126 || code === 127 || (code >= 128 && !failures?.length);
/**
 * What a run ends with that had no say in it: the command could not start (126, 127), or a signal ended it (128 + its number, at most 64). No other code from 128 up:
 * some runners end with one of their own when a test is red (255: PHP, Perl, `exit -1`).
 */
const cutOff = (code: number) => code === 126 || code === 127 || (code > 128 && code <= 128 + 64);
/**
 * Of these, the signals by which somebody else ends a run (HUP, INT, KILL, TERM): that says nothing of what it ran. Any other one a program gets for a fault of its own, and Git
 * Bash ends with 127 for some crashes of Windows: on the same inputs it may do so each time.
 */
const fromOutside = (code: number) => [1, 2, 9, 15].includes(code - 128);
/** Who ended a run of `count` files that ended like that (cutOff). */
type Cut = "outside" | "one of them" | "itself";
const cutBy = (code: number, count: number): Cut => (fromOutside(code) ? "outside" : count > 1 ? "one of them" : "itself");
/**
 * What a red part of a split (or step of a group) says at once: its failed tests, what still runs beside it and for how long,
 * and what becomes of that — "unit#2: red — test/b.test.ts "t"; still running: unit#1 (~2m left) — …". The caller passes no
 * `others` for a later red run of the same part (its files may run one per process): the first line said it.
 */
function redLine(name: string, r: Red, others: { name: string; rest: number | null }[], stop: boolean): string {
  const what = r.memory ? "out of memory" : r.room ? "a full drive" : `red — ${r.broken ? `exit ${r.code}, the runner failed, not a test` : r.failures.length ? failureList(r.failures) : `exit ${r.code}`}`;
  const run = others.map((x) => `${x.name}${x.rest ? ` (~${fmtDuration(x.rest)} left)` : ""}`).join(", ");
  return `${name}: ${what}${!run ? "" : stop ? `; stopping ${run}` : `; still running: ${run} — their green files are recorded, the run stays red`}`;
}

/**
 * Run the steps in worktree W, skipping the units already green on identical inputs; stop at the first failing step (code = its
 * exit code). Steps run in the config's order, or with tests.order "fail-fast" in failFastOrder's (the order is printed:
 * `order: fail-fast — …`). Consecutive steps of one group run at the same time (runGroup below); a step with split runs its
 * units in parts at the same time (runSplit); any other step alone. Each step that runs something — each group — takes a heavy slot of the machine (none inside a run that holds one) and runs capped
 * (heavyBox) through runBounded, so a time limit stops the whole process tree. Prints, per step, `::vixtab-step <i>/<n>
 * <name>`, one summary line, the command's output, `::vixtab-step-done <name> <s> ok|fail|cached`.
 * A green unit is recorded only when its key is still the same after the run (nothing it depends on changed meanwhile); each
 * step that ran and ended green or red adds one sample to the project's step runs (StepRuns: what fail-fast orders by).
 * A merge (src/core/mainline.ts gateTests) runs its tests through here with its own environment (baseEnv), slot, box and
 * time limit, so a unit green in the session, another worktree or the merge's pre phase does not run again.
 */
export async function runCachedTests(c: Config, W: string, o: CachedTestsOptions = {}): Promise<CachedTestsResult> {
  const say = o.onLine ?? ((l: string) => console.log(l));
  const deadline = o.timeoutSec ? Date.now() + o.timeoutSec * 1000 : 0;
  const took = readTook(c);
  const result: CachedTestsResult = { code: 0, timedOut: false, ran: 0, cached: 0, summary: [], steps: [], retried: [], retry: null, units: [], run: [], mute: [] };
  const phase = o.phase ?? process.env.VIXTAB_PHASE;
  const line = (l: string) => (say(l), result.summary.push(l));
  /** The units that have to run, by unitId: each needs a result of its own for a green run (allAnswered). */
  const owed = new Map<string, string>();
  let pl = o.planner ?? new Planner(c, W), info: ReturnType<typeof gitInfo> | null = null;
  const { steps: configured, needed, first } = runSteps(pl, c, o), n = configured.length;
  const gi = () => (info ??= gitInfo(W));
  const runs = new StepRuns(stepRunsFile(c));
  const starts = new StartCosts(startCostsFile(c));
  if (o.uncovered !== false) {
    try {
      const unc = uncoveredLine(uncoveredTestFiles(c, pl.tree));
      if (unc) line(unc);
    } catch {} // a warning only
  }
  for (const l of first) line(l);
  /** A step that runs only for the units asked for, where red is red (knownRed false): its own red is not the question, the units answer for themselves. */
  const aside = (s: TestStep) => o.knownRed === false && !!o.units && needed.has(s.name) && !o.units.includes("");
  /** The steps of the config: this run may be of some of them only. */
  const every = c.tests?.steps ?? configured;
  // Without inputs a step runs again after each edit anyway: whether its work is still there saves nothing.
  const watched = (name: string) => every.some((s) => s.name === name && !s.files && !!s.inputs) && (every.some((_, i) => buildsOn(every, i).includes(name)) || finalOn(every, c.merge.final).includes(name));
  const stood = pl.stands, made = new MadeRun(W, { steps: every.map((s) => s.name), watched, stands: stood, ran: () => ranIn(W), outside: () => foldersOf(W, Object.keys(c.env), { ...(o.baseEnv ?? process.env), ...o.env }) });
  /** The steps without files that were red here as they are on main, with main's red. */
  const excused = new Map<string, RedTest>();
  /** The steps without files that this run began and that have not come out green in it, whatever the reason: red, out of memory or of time, stopped. What they make is missing, or an older one. */
  const unmade = new Set<string>();
  /** The one of these that `s` builds on; or the step that was red before this run on this commit. */
  const below = (s: TestStep) => o.below ?? redBelow(configured, s.name, unmade);
  const boxOf = o.box ?? ((x: string[]) => heavyBox(c, x, c.heavy.memMB, say));
  const takeSlot = (its: Item[], name: string, how: string, claim: CpuClaim, expectMs: number | null, atOnce = 1): Promise<StepSlot> => {
    const note = `vixtab test ${name}${how} in ${basename(W)}`, size = { files: its.reduce((k, it) => k + it.todo.length, 0), of: its.reduce((k, it) => k + it.of, 0) };
    // Each of the commands that run at the same time has a cap of its own (heavyBox).
    const work = { what: `test ${name} x${atOnce}`, size, boundMB: host.capsWhole(c.heavy.cap) ? c.heavy.memMB * atOnce : null };
    return o.heavy === false ? Promise.resolve({ marker: null, release: () => {} }) : o.slot ? o.slot(note, claim, expectMs) : heavySlotFor(c, note, say, claim, expectMs, work, o.progress?.wait?.bind(o.progress));
  };

  /**
   * One step of this run: its position, plan, units to run, how many it has in all, start, and the prefix of its lines (a step of a group, a part).
   * A part of a split step: the step's item with the part's units, label "<step>#<k>" and part "<k>/<N>" (VIXTAB_TEST_PART).
   * pre: the planner that planned it (what the files were before its runs); obs: how its runs are traced (null: not). runs: its parts and their commands, as
   * they were in the run that is made once more (like).
   */
  type Item = { step: TestStep; i: number; plan: StepPlan; todo: UnitPlan[]; of: number; t0: number; prefix: string; label?: string; part?: string; pre: Planner; obs: Obs | null; runs?: string[][][] };
  /** An observed step's runs: its tracer and whether each file runs in its own process (isolate) or in batches. */
  type Obs = { t: { file: string; VAR: string }; isolate: boolean };
  /**
   * What its runs did: the first red code, the time limit, stopped by a red sibling, out of memory (CachedTestsResult), the units that passed, the run time, the
   * CPU time of its commands and what they started (null: not measured); of an
   * observed step, each traced file's trace (tracing records only a file whose run exited 0: not one of inRed). failed: the
   * units that failed (their failed tests; null: not named); known: those that fail as they do on main; unproven: those
   * that did not fail in their run and that it does not prove either (creditedUnits); mute: those of them whose run was red.
   * again: those that passed when time limits had them run again, whatever else was red then. nameless: of the unproven ones, the files whose
   * last run, alone or known from its record, exited 0 without a test of them in the report — and whether they hide others
   * (Nameless). slow: of the failed ones, those that failed only by time limits, under load; twice: those that failed in the retry too; cut: those in a run that something else ended
   * (cutOff), and what: somebody else (fromOutside), one of its several files, nobody knows which, or the unit itself. began: when its commands started (ms).
   */
  type Ran = { began: number; code: number; timedOut: boolean; stopped: boolean; outOfMemory?: string; noRoom?: true; passed: Map<string, number>; ms: number; cpuMs: number | null; retry?: RetryTiming; traces: Map<string, UnitTrace>; inRed: Set<string>; failed: Map<string, string[] | null>; known: Map<string, RedTest>; unproven: Set<string>; mute: Set<string>; again: Set<string>; nameless: Map<string, boolean>; slow: Set<string>; twice: Set<string>; cut: Map<string, Cut> };
  /** One run of a step: its exit code, time, files, report and its failures (null: unreadable; undefined: without one), output watch, the files its output points into, load. */
  type Once = { code: number; ms: number; files: string[]; failures: TestFailure[] | null | undefined; xml: string | null | undefined; watch: OutputWatch | null; located: Located | null; load: Load };
  /** A red run (of the files `run`) whose timeouts run again: `files`, those with timeouts or all of the run (Verdict.all). */
  type Pending = { timeouts: TestFailure[]; load: Load; files: string[]; run: string[] };
  const creditOf = (x: Once) => creditedUnits({ code: x.code, files: x.files, root: W, xml: x.xml, counted: x.watch?.failures(), errors: x.watch?.errors(), summed: x.watch?.summed(), located: x.located?.files });
  const detail = (it: Item, l: string) => say(it.prefix ? it.prefix + l.trimStart() : l);
  const start = (step: TestStep, i: number, prefix = ""): Item => {
    const t0 = Date.now();
    say(`::vixtab-step ${i + 1}/${n} ${step.name}`);
    const all = pl.plan(step, { noCache: o.noCache, needed }), plan = o.units && !needed.has(step.name) ? { ...all, units: all.units.filter((u) => o.units!.includes(u.unit)) } : all;
    const todo = plan.units.filter((u) => !u.green), there = new Set(todo.map((u) => u.unit));
    for (const u of todo) if (u.okey) u.fits ??= pl.fits(u); // --no-cache asked no record: what a red here speaks against is known only before the run
    const runs = o.like?.find((x) => x.step === step.name)?.parts.map((p) => p.map((fs) => fs.filter((x) => there.has(x))).filter((fs) => fs.length)).filter((p) => p.length);
    if (runs) {
      const at = new Map(runs.flat(2).map((x, k) => [x, k]));
      todo.sort((a, b) => (at.get(a.unit) ?? at.size) - (at.get(b.unit) ?? at.size));
    }
    result.cached += plan.units.length - todo.length;
    if (!step.files && todo.length) unmade.add(step.name);
    if (!aside(step)) for (const u of todo) owed.set(unitId(step.name, u.unit), u.unit || `step ${step.name}`);
    return { step, i, plan, todo, of: all.units.length, t0, prefix, pre: pl, obs: null, ...(runs?.length ? { runs } : {}) };
  };
  const done = (it: Item, status: StepResult["status"], code: number) => {
    const sec = (Date.now() - it.t0) / 1000;
    result.steps.push({ name: it.step.name, ran: it.todo.length, cached: it.plan.units.length - it.todo.length, code, sec, status });
    if (status !== "stopped") say(`::vixtab-step-done ${it.step.name} ${sec.toFixed(1)} ${status}`);
  };
  /** The step's summary line; false (and its done line) when it has nothing to run. */
  const announce = (it: Item): boolean => {
    const { step, plan, todo } = it;
    if (step.files && !plan.units.length) {
      line(`${step.name}: no file matches ${step.files.join(" ")}`);
      done(it, "ok", 0);
      return false;
    }
    if (!todo.length) {
      line(step.files ? `${step.name}: all ${plan.units.length} files already green on identical inputs` : greenLine(plan));
      done(it, "cached", 0);
      return false;
    }
    if (step.files) {
      line(`${step.name}: ${todo.length}/${plan.units.length} files to run (${o.noCache ? "--no-cache" : `${plan.units.length - todo.length} already green on identical inputs`})`);
      for (const u of todo) if (u.error) detail(it, `  ${u.unit}: ${pl.why(u)}`);
      const wide = todo.filter((u) => u.wide).length;
      if (wide && !o.noCache) detail(it, `  (${wide} of them wide: they depend on every file — vixtab test --explain says why)`);
    } else line(`${step.name}: to run — ${pl.why(todo[0], o.noCache)}`);
    return true;
  };
  /**
   * Run the step's units in batches inside `slot`. A step runs every batch even after a red one (more units get recorded),
   * unless what runs beside it stops with it: a step of a group and a part of a split (`signal`) tell each red batch to
   * onRed, which may stop them all (stopOnRed, a runner that failed).
   * Files that a run of several does not answer for although it exited 0 (creditedUnits) run again after the batches, each alone.
   * A red batch whose failures are all timeouts under load (merge.retry, retryVerdict) is not red yet: the step goes on, then
   * runs those timeouts again once (retryStep) — its units with a report and files, else the whole command — and is red only
   * when they fail again. What passed only on retry is not in `passed` (never recorded green).
   */
  const exec = async (
    it: Item, slot: StepSlot, g: { tick: (k: number) => void; lane: UnitLane; moved?: () => void; cpus?: number; weight?: number; signal?: AbortSignal; onRed?: (r: Red) => void },
  ): Promise<Ran> => {
    if (!it.step.files) ranStarts(W, it.step.name);
    made.starts(it.step.name, !!it.step.files);
    const { step, todo, obs } = it, out: Ran = { began: Date.now(), code: 0, timedOut: false, stopped: false, passed: new Map(), ms: 0, cpuMs: 0, traces: new Map(), inRed: new Set(), failed: new Map(), known: new Map(), unproven: new Set(), mute: new Set(), again: new Set(), nameless: new Map(), slow: new Set(), twice: new Set(), cut: new Map() };
    const name = it.label ?? step.name, R = c.merge.retry, hasReport = step.run.includes("{report}"), perUnit = !!step.files && hasReport;
    // The file count follows the runner's output only when someone reads the progress (watching pipes the output).
    const watching = !!o.progress && !!step.files;
    // Several processor groups: the part goes to the one with the most room now, and its runs (a batch each, 1 per file when
    // its files run alone, the retries) share that placement while it is young: its CPUs count once in the group's load.
    const place = partPlacer();
    const expected = (files: string[]) => pl.expectedMs(step.files ? todo.filter((u) => files.includes(u.unit)) : todo);
    /** One run of the step with these files (tag: its report's name); null when it was stopped, hit the time limit, ended without a report after it came up against its memory cap or met a full drive: it says nothing. */
    const halt = (why: "stopped" | "timedOut") => {
      out[why] = true;
      return null;
    };
    /**
     * `see`: the batch's output lines go to `line` (the file count), and a bun test run under CLAUDECODE=1 runs without it so
     * that bun prints every file's path, its output passed on as bun would have printed it (bunQuietFilter over `paths`).
     */
    const once = async (files: string[], tag: string, see?: { line: (l: string) => void; paths: UnitPaths }, trace?: string): Promise<Once | null> => {
      if (g.signal?.aborted || result.noRoom) return halt("stopped");
      const left = deadline ? deadline - Date.now() : 0;
      if (deadline && left <= 0) return halt("timedOut");
      const report = hasReport ? `${gi().dir}/test-report-${fileKey(step.name)}${it.part ? `-p${it.part.split("/")[0]}` : ""}-${tag}.xml` : "";
      if (report) mkdirSync(join(report, ".."), { recursive: true }), rmSync(report, { force: true });
      const cmdLine = step.run.split("{files}").join(files.map((u) => shellQuote(`./${u}`)).join(" ")).split("{report}").join(shellQuote(report));
      const env: Record<string, string | undefined> = { ...(o.baseEnv ?? process.env), ...o.env, VIXTAB_TEST_STEP: step.name, VIXTAB_TEST_FILES: files.join("\n") };
      if (it.part) env.VIXTAB_TEST_PART = it.part;
      else delete env.VIXTAB_TEST_PART; // not a part: an inherited one (a vixtab test inside a part) is not its own
      if (slot.marker) env[SLOT_ENV] = slot.marker;
      if (slot.cpus) setCpusEnv(env, slot.cpus);
      if (g.cpus) env[CPUS_ENV] = String(g.cpus);
      if (trace && obs) Object.assign(env, traceEnv(obs.t, { dir: trace, root: W, unit: files.length === 1 ? files[0] : null }, env));
      const bun = !!see && bunPathsFor(step.run, env);
      if (bun) delete env.CLAUDECODE;
      const cmd = shellCommand(cmdLine);
      // Without a report the output is the only witness of what failed: watched when a whole retry may follow. With per-file
      // results, watched for the runner's summary line (a red run credits, and a per-file retry runs, only what the report accounts for).
      const watch = perUnit || (R.timeouts && R.whole && !hasReport) ? new OutputWatch(timeoutRegex(R)) : null;
      const located = perUnit && files.length > 1 ? new Located(files) : null;
      // A slot that holds what the steps use covers the largest of them: this one weighs what it uses itself (g.weight).
      const box = o.heavy === false ? boxOf(cmd) : place(boxOf(cmd), runCpus(c, g.weight ?? (slot.cpus?.used ? null : slot.cpus?.cpus), env), env);
      const clock = cpuClock(), b0 = Date.now();
      const r = await runBounded(cmd, W, env, !!o.toStderr, left > 0 ? left : 0, box, undefined, {
        signal: g.signal, prefix: it.prefix || undefined,
        capture: watch || see ? (l) => (watch?.push(l), located?.push(l), see?.line(l)) : undefined,
        filter: bun ? bunQuietFilter(see!.paths) : undefined,
        meter: (child) => host.cpuMeter(child),
        room: { paths: writesTo(c, W, env), took, main: o.main },
      });
      const ms = Date.now() - b0, cpuAvg = cpuAvgSince(clock, box.group);
      out.ms += ms;
      out.cpuMs = out.cpuMs === null || r.cpuMs === null ? null : out.cpuMs + r.cpuMs;
      if (r.stopped) return halt("stopped");
      if (r.timedOut) return halt("timedOut");
      const of = `${name}${files.length ? ` (${files.slice(0, 5).join(", ")}${files.length > 5 ? `, +${files.length - 5} more` : ""})` : ""}`;
      if (r.noRoom) {
        out.code ||= r.code;
        [out.noRoom, result.died] = [true, true];
        result.noRoom ??= { room: r.noRoom, what: of };
        line(`tests: did not finish: ${noRoomText(r.noRoom)} — ${of}`);
        g.onRed?.({ code: r.code, failures: [], broken: false, room: true });
        return null;
      }
      let xml: string | null | undefined;
      if (report) {
        xml = null;
        try {
          xml = readFileSync(report, "utf8");
        } catch {} // no report: nothing can be told about the failures, and each unit gets an equal share of the time
      }
      if (r.outOfMemory) {
        const said = `${of} ${r.outOfMemory}`;
        // A refused allocation need not be the end: with its report written to the end the run has said what is red, and that counts.
        if (xml && writtenOut(xml)) line(`tests: ran to its end, but ${said}`);
        else {
          out.code ||= r.code;
          result.died = true;
          result.outOfMemory ??= out.outOfMemory ??= said;
          line(`tests: did not finish: out of memory — ${said}`);
          g.onRed?.({ code: r.code, failures: [], broken: false, memory: true });
          return null;
        }
      }
      const failures = r.code === 0 || xml === undefined ? undefined : xml === null ? null : junitFailures(xml, files, W);
      if (cutOff(r.code) && !failures?.length) result.died = true;
      return { code: r.code, ms, files, failures, xml, watch, located, load: loadOf(cpuAvg, ms, expected(files), R.minCpu) };
    };
    const verdictOf = (x: Once) =>
      retryVerdict(R, {
        code: x.code, ...(hasReport ? { failures: x.failures ?? null } : {}), watch: x.watch, perUnit, load: x.load,
        ...(perUnit ? { files: x.files, passed: new Set(x.xml ? junitPassed(x.xml, x.files, W).keys() : []) } : {}),
      });
    /** The failed tests of unit `u` among `fs`, those of a red run of `files`; none named: null when it was alone in that run, which ended by itself (cutOff), else []. */
    const failedIn = (u: string, fs: TestFailure[] | null | undefined, files: string[], code: number) => {
      const names = [...new Set((fs ?? []).filter((f) => !step.files || f.unit === u).map((f) => f.test))];
      return names.length || files.length > 1 || cutOff(code) ? names : null;
    };
    const pending: Pending[] = [];
    const groups = step.files ? (it.runs?.flat() ?? runsOf(it, todo.map((u) => u.unit))) : [[]], planned = groups.length;
    if (!result.run.some((x) => x.step === step.name)) result.run.push({ step: step.name, parts: [] });
    result.run.find((x) => x.step === step.name)!.parts[it.part ? Number(it.part.split("/")[0]) - 1 : 0] = step.files ? [...groups] : [[""]];
    /** Of each run of several files that exited 0: those it did not answer for. The ones not known to have no test run again at the end, each alone. */
    const silent: string[][] = [];
    for (const [b, files] of groups.entries()) {
      const again = b >= planned; // counted done already in its first run
      if (planned > 1 && !again && !g.signal?.aborted && !obs?.isolate) detail(it, `  run ${b + 1}/${planned}: ${files.length} files`);
      const lane = g.lane;
      if (!again) lane.begin(step.files ? files : todo.map((u) => u.unit));
      const see = watching && !again ? { paths: lane.paths()!, line: (l: string) => { const k = lane.line(l); if (k) g.tick(k), g.moved?.(); } } : undefined;
      // An observed run's trace folder, in the worktree's git folder (outside the tree, so the tracer leaves it out).
      const trace = obs ? join(gi().dir, `trace-${fileKey(step.name)}${it.part ? `-p${it.part.split("/")[0]}` : ""}-${b + 1}`) : undefined;
      if (trace) rmSync(trace, { recursive: true, force: true }), mkdirSync(trace, { recursive: true });
      const x = await once(files, String(b + 1), see, trace);
      const rest = lane.end(); // the batch's units not counted while it ran (a step without files: its 1 unit)
      if (trace) {
        if (x) {
          const tr = readTraces(trace, files);
          for (const [u, t] of tr.units) out.traces.set(u, t);
          if (tr.startMs !== null) starts.add(step.name, tr.startMs);
        }
        tidy(trace, { recursive: true });
      }
      if (!x && out.outOfMemory && !out.stopped && !out.timedOut && !g.signal?.aborted) {
        if (!again) g.tick(rest);
        continue; // that run alone: the others have a cap of their own
      }
      if (!x) break;
      const credit = creditOf(x);
      if (!again) g.tick(rest);
      g.moved?.();
      // Each unit's time: its JUnit time scaled to the run's wall time (unitTimes), else an equal share of it.
      const times = () => (step.files ? unitTimes(x.ms, files, x.xml ? junitTimes(x.xml, files, W) : null) : new Map([["", x.ms]]));
      for (const [u, t] of times()) {
        if (!credit.units.has(u)) continue;
        out.passed.set(u, t);
        if (x.code) out.inRed.add(u);
      }
      const named = step.files && x.xml ? junitPassed(x.xml, files, W) : null, units = step.files ? files : [""];
      const alone = files.length > 1 ? credit.absent.filter((u) => o.noCache || !isNameless(it, u)) : [];
      for (const u of units) {
        if (credit.units.has(u) || alone.includes(u)) continue;
        if (x.code === 0 || named?.has(u)) out.unproven.add(u);
        if (x.code && named?.has(u)) out.mute.add(u);
        if (credit.absent.includes(u)) out.nameless.set(u, false);
      }
      if (files.length > 1 && credit.absent.length) silent.push(credit.absent);
      if (alone.length) {
        groups.push(...alone.map((u) => [u]));
        detail(it, `  (${alone.length} of ${files.length} files run again, each alone: the run exited 0, but ${credit.why})`);
      } else if (credit.why && !credit.absent.length)
        detail(it, `  (${credit.units.size ? `${credit.units.size} of ${files.length} files` : "nothing"} of this ${x.code ? "red" : "green"} run recorded green: ${credit.why})`);
      if (x.code === 0) continue;
      if (cutOff(x.code)) for (const u of units) out.cut.set(u, cutBy(x.code, units.length));
      // A unit red on main runs alone (runsOf), so its failures are its own. After a red step of main it is not asked how each file failed, only what it depends on.
      const hid = below(step), asked = files.length < 2 ? units : hid ? units.filter((u) => !named?.has(u)) : [], why = new Map<string, string[]>();
      for (const u of asked) {
        const k = knownRed(it, u, failedIn(u, x.failures, files, x.code), out.cut.has(u), hid);
        if (!k) continue;
        out.known.set(u, k.red), out.failed.set(u, failedIn(u, x.failures, files, x.code));
        why.set(k.why, [...(why.get(k.why) ?? []), u || k.it]);
        if (!step.files) excused.set(step.name, k.red);
      }
      for (const [w, us] of why) line(`${name}: ${us[0]}${us.length > 1 ? ` (+${us.length - 1} more)` : ""} ${w}, so it stops nothing here`);
      if (asked.length && asked.every((u) => out.known.has(u))) continue;
      if (aside(step)) {
        out.failed.set("", failedIn("", x.failures, files, x.code));
        line(`${name}: red here (exit ${x.code}); what was asked for runs all the same`);
        continue;
      }
      if (R.timeouts && x.load.signal)
        for (const u of units) {
          const fs = (x.failures ?? []).filter((f) => !step.files || f.unit === u);
          if (fs.length && fs.every((f) => isTimeout(f, timeoutRegex(R)))) out.slow.add(u);
        }
      const v = verdictOf(x);
      if (v.retry) {
        for (const u of units) if (!credit.units.has(u)) out.slow.add(u);
        if (v.all && files.length > 1) detail(it, `  (the retry repeats all ${files.length} files of this run: ${v.all})`);
        pending.push({ timeouts: v.timeouts, load: v.load, files: v.all || !perUnit ? files : [...new Set(v.timeouts.map((f) => f.unit!))], run: files });
        continue;
      }
      if (v.why) line(`${name}: ${v.why}`);
      out.code ||= x.code;
      for (const u of units) if (!named?.has(u) || files.length < 2) out.failed.set(u, failedIn(u, x.failures, files, x.code)); // alone, it is the red one, whatever its report holds
      g.onRed?.({ code: x.code, failures: x.failures ?? [], broken: runnerError(x.code, x.failures) });
      if (g.signal?.aborted) break;
    }
    if (out.nameless.size) {
      const us = [...out.nameless.keys()];
      line(`${name}: ${us.length} ${us.length === 1 ? "file" : "files"} exited 0 without a test in the JUnit report, so not recorded green: ${us.join(", ")}`);
      // Missing from the same report as a file that has tests when it runs alone: one of these ends the runner.
      for (const u of us) out.nameless.set(u, !out.stopped && !out.timedOut && silent.some((fs) => fs.includes(u) && fs.some((f) => !out.nameless.has(f))));
    }
    if (!pending.length || out.stopped || out.timedOut) return out;
    if (out.code) {
      line(`${name}: no retry of its ${pending.reduce((a, p) => a + p.timeouts.length, 0)} timeout(s) — the step failed for another reason too`);
      for (const p of pending) for (const u of step.files ? p.run : [""]) if (!out.passed.has(u) && !out.unproven.has(u)) out.failed.set(u, failedIn(u, p.timeouts, p.run, 0));
      return out;
    }
    const red = await retryStep(it, out, pending, { once, verdictOf, perUnit, expected, failedIn });
    if (red) g.onRed?.(red);
    return out;
  };
  /**
   * The retries of one step's timeouts (`pending`, from its red runs): at most merge.retry.max runs, each announced and judged
   * (passed on retry / failed again on retry), each retried test case a RetryRecord (the result, flaky.jsonl). A second retry
   * (max 2) only when the first run again failed only on timeouts under load. Red: out.code, and the red run (null: not red).
   */
  const retryStep = async (
    it: Item, out: Ran, pending: Pending[],
    k: { once: (files: string[], tag: string) => Promise<Once | null>; verdictOf: (x: Once) => ReturnType<typeof retryVerdict>; perUnit: boolean; expected: (files: string[]) => number | null; failedIn: (u: string, fs: TestFailure[] | null, files: string[], code: number) => string[] | null },
  ): Promise<Red | null> => {
    const { step } = it, name = it.label ?? step.name, R = c.merge.retry, t0 = Date.now(), recs: RetryRecord[] = [];
    let cases = pending.flatMap((p) => p.timeouts.map((f) => ({ f, load: p.load })));
    let files = [...new Set(pending.flatMap((p) => p.files))];
    const count = step.files ? files.length : 0;
    retrying++;
    try {
      for (let attempt = 1; ; attempt++) {
        line(`${name}: ${retryLine(cases.map((x) => x.f), cases[0].load, step.files ? files : null, attempt, R.max)}`);
        o.progress?.retry?.({ name, start: true, files: step.files ? files.length : 0, expectedMs: k.expected(files) });
        let code = 0, again: TestFailure[] | null = [], last: Once | null = null, runs = 0;
        /** Those that a red run of it does not have as passed. */
        const lost = new Set<string>();
        try {
          for (const [b, part] of (step.files ? runsOf(it, files) : [[]]).entries()) {
            const x = await k.once(part, `retry${attempt}-${b + 1}`);
            if (!x) break;
            if (x.code === 0) {
              // A file it does not name did not pass: the test that timed out was not seen again.
              const absent = creditedUnits({ code: 0, files: part, root: W, xml: x.xml }).absent;
              for (const u of part) absent.includes(u) ? (out.again.delete(u), out.unproven.add(u)) : out.again.add(u);
              if (absent.length) (code ||= 1), (again = again && [...again, ...cases.flatMap((y) => (absent.includes(y.f.unit!) ? [y.f] : []))]);
              continue;
            }
            [code, last, runs] = [code || x.code, x, runs + 1];
            if (cutOff(x.code)) for (const u of step.files ? part : [""]) out.cut.set(u, cutBy(x.code, part.length));
            again = again && x.failures ? [...again, ...x.failures] : null;
            const good = creditOf(x).units, named = x.xml ? junitPassed(x.xml, part, W) : null;
            for (const u of part) {
              good.has(u) ? out.again.add(u) : out.again.delete(u);
              if (!named?.has(u)) lost.add(u);
              else if (!good.has(u)) out.mute.add(u);
            }
          }
        } finally {
          o.progress?.retry?.({ name, start: false, files: 0, expectedMs: null });
        }
        if (out.stopped || out.outOfMemory || out.noRoom) return null; // stopped by a red sibling, or without memory or room (said already): no verdict
        const failedAgain = (f: TestFailure) => out.timedOut || (code !== 0 && (!again || again.some((a) => a.unit === f.unit && a.test === f.test)));
        for (const x of cases) recs.push(retryRecord(x.f, x.load, step.name, phase, failedAgain(x.f) ? "failed" : "passed"));
        if (out.timedOut) return null;
        if (!code) {
          line(`${name}: passed on retry — ${failureList(cases.map((x) => x.f))} (not recorded green: a test must pass the first time to be cached)`);
          return null;
        }
        if (attempt < R.max && runs === 1 && last) {
          const v = k.verdictOf(last);
          if (v.retry) {
            line(`${name}: failed again on retry, timeouts under load again — ${failureList(v.timeouts)}`);
            cases = v.timeouts.map((f) => ({ f, load: v.load }));
            if (k.perUnit && !v.all) files = [...new Set(cases.map((x) => x.f.unit!))];
            continue;
          }
        }
        line(`${name}: failed again on retry: ${again?.length ? failureList(again) : `exit ${code}`}`);
        out.code = code;
        if (!again?.every((f) => isTimeout(f, timeoutRegex(R)))) out.slow.clear(); // the second time by something else
        for (const u of step.files ? files : [""]) if (!again?.length || !step.files || lost.has(u) || again.some((f) => f.unit === u)) out.failed.set(u, k.failedIn(u, again, files, code)), out.twice.add(u);
        return { code, failures: again ?? [], broken: runnerError(code, again) };
      }
    } finally {
      retrying--;
      out.retry = { ms: Date.now() - t0, files: count, passed: !out.code && !out.timedOut && !out.stopped };
      if (recs.length) {
        result.retried.push(...recs);
        recordFlaky(c.home, ticketOf(W) ?? null, recs);
      }
      result.retry = addRetry(result.retry, out.retry);
    }
  };
  /**
   * Record the units of `it` that passed, each only if its key did not change while it ran; an observed unit with a trace,
   * whose run had no failure, also records what it used (Planner.recordObserved) when its observed key and
   * those files did not change meanwhile. A file without a test in its report is noted (Nameless).
   */
  const record = (it: Item, r: Ran) => {
    const { step, todo } = it;
    if ((r.passed.size || r.nameless.size) && !below(step)) {
      const after = replan(it);
      const keyNow = new Map(after.units.map((u) => [u.unit, u.key])), okeyNow = new Map(after.units.map((u) => [u.unit, u.okey]));
      const rec = { at: nowIso(), worktree: norm(W), head: gi().head, ticket: ticketOf(W), phase, kind: "test" as const };
      let moved = 0, beside = 0;
      const untraced: string[] = [];
      for (const u of todo) {
        if (o.records && !o.records(u)) continue;
        const before = u.unit ? pl.store.getNameless(step.name, u.unit) : null, hides = r.nameless.get(u.unit);
        if (before && r.passed.has(u.unit)) pl.store.putNameless(step.name, u.unit, null);
        if (hides !== undefined && u.key && keyNow.get(u.unit) === u.key) pl.store.putNameless(step.name, u.unit, { key: u.key, hides: hides || !!before?.hides });
        if (!r.passed.has(u.unit) || !u.key) continue;
        const ms = r.passed.get(u.unit)!, same = keyNow.get(u.unit) === u.key;
        let observed = false;
        const t = it.obs ? r.traces.get(u.unit) : undefined;
        if (t && !t.ok) untraced.push(`${u.unit}: ${t.why}`);
        else if (t?.ok && r.inRed.has(u.unit)) untraced.push(`${u.unit}: its run had a failure`);
        else if (t?.ok && u.okey && okeyNow.get(u.unit) === u.okey) {
          const why = pl.recordObserved(u, t.set, { ...rec, ms }, it.pre, r.began);
          observed = !why;
          if (why) untraced.push(`${u.unit}: ${why}`);
        }
        const held = same && pl.record(u, { ...rec, ms }, !observed, r.began); // an observed one has its last green written already
        if (held && !step.files) ranGreen(W, step.name, u.key), made.green(step.name, u.key, ms);
        if (same && !held) beside++;
        if (!same && !observed) moved++;
      }
      if (beside) detail(it, `  (${beside} green ${beside === 1 ? "unit" : "units"} not recorded: ${pl.observed(step) ? RED_SOMEWHERE : RED_BESIDE})`);
      if (moved) detail(it, `  (${moved} green ${moved === 1 ? "unit" : "units"} not recorded: ${moved === 1 ? "a file it depends on" : "files they depend on"} changed during the run)`);
      if (untraced.length) detail(it, `  (${untraced.length} green ${untraced.length === 1 ? "file" : "files"} without an observed set, kept on the static rules — ${untraced[0]}${untraced.length > 1 ? `; +${untraced.length - 1} more` : ""})`);
      pl.store.pruneLater();
    }
  };
  /** The step of `it` planned anew after its runs, once: what its files are now. */
  const replan = (it: Item): StepPlan => {
    if (!replanned.has(it)) pl.save(), replanned.set(it, (pl = new Planner(c, W, pl.tools)).plan(it.step, { noCache: true }));
    return replanned.get(it)!;
  };
  const replanned = new WeakMap<Item, StepPlan>();
  /**
   * What was red speaks against what was green on the same inputs (redHere), whatever made it run. Not a red that says nothing of the unit: a step that it builds on
   * is red, 1 time only time limits under load (red again in the retry it counts: a test that hangs looks like load itself), or somebody ended its run before a test of it was
   * named. After a crash of several files any may be the one; but who judges the reds itself (knownRed false) asks each of them, and takes a run that does not end for no answer.
   * Nor, in the verification's worktree, one that main's list has as red only there: it would run again everywhere else after each round.
   */
  const refute = (it: Item, r: Ran): ReturnType<typeof redHere> => {
    const { step } = it, on = new Set(basedOn(every, step.name).map((s) => s.name)), all = unitsOfRun(result.run);
    // Who judges the reds itself (knownRed false) knows more: it tells a flaky one from one that only lacks something in that worktree. The retry has noted its own.
    const own = (unit: string) => o.knownRed !== false && !r.twice.has(unit) && all.every((x) => (x.step === step.name && x.unit === unit) || (!x.unit && on.has(x.step)));
    const there = r.failed.size && samePath(W, verifyWorktreeOf(c)) ? readVerify(c).red.filter((x) => x.passes && x.step === step.name) : [];
    const reds = below(step) ? [] : it.todo.flatMap((u): RedHere[] => {
      const tests = r.failed.get(u.unit), cut = tests?.length ? undefined : r.cut.get(u.unit);
      const silent = (r.slow.has(u.unit) && !r.twice.has(u.unit)) || cut === "outside" || (cut === "one of them" && o.knownRed === false);
      return tests === undefined || silent || (tests?.length && there.some((x) => x.unit === u.unit && tests.every((t) => x.tests?.includes(t)))) ? [] : [{ u, tests, alone: own(u.unit) }];
    });
    const x = redHere(c, W, pl, reds, () => ({ units: replan(it).units, pl }), phase), names = x.lost.map((y) => y.u.unit).filter(Boolean);
    const said = names.length > 1 ? `red on inputs that were green before: each runs again until it is green` : LOST;
    if (x.lost.length) line(`${it.label ?? step.name}: ${names.length ? `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` (+${names.length - 5} more)` : ""} ` : ""}${said}${x.noted.length ? " (vixtab flaky)" : ""}`);
    return x;
  };
  /**
   * Whether unit `unit` of `it`, which failed in `tests` after the red step `hid`, if any, is main's red: which, and why (it: what a step without files is called
   * there). By its names; else by what it ran on (redkey.ts): main was red on the same, or nothing of it was changed and the step below it is main's.
   */
  const knownRed = (it: Item, unit: string, tests: string[] | null, cut: boolean, hid?: string): { red: RedTest; it: string; why: string } | undefined => {
    const named = redAsKnown(redsOf(it, unit, !o.mainRed), tests), at = (r: RedTest) => `${c.branch} at ${(r.on?.sha ?? r.seen).slice(0, 10)}`;
    if (named) return { red: named, it: "it", why: `fails as it does on ${c.branch}, ${redSince(named)} — not by this change` };
    if (cut || o.knownRed === false) return undefined;
    const u = it.todo.find((x) => x.unit === unit)!, what = `step ${u.step}`, by = hid ? excused.get(hid) : undefined, changed = by && o.changed?.();
    if (by && changed && untouched(it.pre, u, basedOn(every, u.step), changed))
      return { red: { ...by, step: u.step, unit, tests: null, below: hid, inputs: undefined }, it: what, why: `is red after step ${hid}, which is red on ${at(by)}, and nothing that it depends on was changed — not by this ticket` };
    const main = hid ? [] : (o.mainRed ?? (u.red ? [seenLast(u.red)] : [])).filter((r) => r.step === u.step && r.unit === unit && r.inputs && !r.passes && !r.passed);
    const here = main.length ? { tests, inputs: inputsOf(it.pre, u, basedOn(every, u.step)) } : null, red = main.find((r) => sameInputs(r, here!));
    return red && { red, it: what, why: `is red on ${at(red)} on the same inputs, ${redSince(red)} — not by this ticket` };
  };
  /** What the caller (mainRed) and, with `noted`, main's verification know of a unit of `it` that is red there. */
  const redsOf = (it: Item, unit: string, noted = true): RedTest[] => {
    if (o.knownRed === false) return [];
    const listed = it.todo.find((u) => u.unit === unit)?.red;
    return [...(o.mainRed ?? []).filter((r) => r.step === it.step.name && r.unit === unit && r.tests?.length !== 0), ...(listed && noted ? [listed] : [])].filter((r) => !r.passes && !r.below && !r.beside); // red in the verification's worktree only, beside other files only, or without a word of its own: a failure here is this change's
  };
  /** Red on main only together with other files: alone it says what this change does to it. A merge knows (mainRed) whether that is so on the main that it is on; to anybody else each that was seen counts. */
  const apart = (it: Item, unit: string) => o.knownRed !== false && (o.mainRed ? isApart(o.mainRed, { step: it.step.name, unit }) : !!it.todo.find((u) => u.unit === unit)?.apart);
  /** Whether a file is known to have no test in the report on these inputs, alone (Nameless). */
  const isNameless = (it: Item, unit: string) => {
    const key = it.todo.find((u) => u.unit === unit)?.key;
    return !!key && pl.store.getNameless(it.step.name, unit)?.key === key;
  };
  /**
   * The runs of an item's files: one per file when its observed runs isolate, else batches under the command-line budget, and
   * alone a file that would hide others: one red on main (its failures, or what others do to it: apart), one that ended a run before the others (Nameless).
   */
  const runsOf = (it: Item, files: string[]) => {
    if (it.obs?.isolate) return files.map((x) => [x]);
    const solo = new Set(files.filter((x) => redsOf(it, x).length > 0 || apart(it, x) || pl.store.getNameless(it.step.name, x)?.hides));
    return [...batches(files.filter((x) => !solo.has(x))), ...[...solo].map((x) => [x])];
  };
  /**
   * How an item of an observed step is traced (null: not observed, or the tracer cannot run): its tracer, and whether each
   * file runs in its own process — when the extra starts cost at most 10 % of the step's expected time (isolation), else the
   * tracer attributes per file inside the batches. One line says the choice.
   */
  const observation = (it: Item): Obs | null => {
    const { step, todo } = it;
    if (!step.files || !todo.length || !pl.observed(step)) return null;
    let t: { file: string; VAR: string };
    try {
      t = ensureTracer(pl.store.dir);
    } catch (e) {
      detail(it, `  (not observed: cannot write the tracer — ${errText(e)})`);
      return null;
    }
    if ({ ...(o.baseEnv ?? process.env), ...o.env }[t.VAR] !== undefined) {
      detail(it, "  (not observed: this run is inside a traced run of the same project)");
      return null;
    }
    try {
      it.pre.tree.snapshot();
    } catch {} // a file changed during the run then goes unseen in what it used — as on the static rules
    const d = isolation(todo.length, batches(todo.map((u) => u.unit)).length, pl.expectedMs(todo), starts.get(step.name));
    detail(it, `  observed: ${d.isolate ? "one process per file" : "each file traced inside its batch"} (${d.why})`);
    return { t, isolate: d.isolate };
  };
  /** What the units of `it` did (the ones that ran to their end), and which of them ran only because of a learned dependency. */
  const taught: { u: UnitPlan; red: boolean }[] = [];
  /** The steps that stay although something that builds on them was red without them (distrust), and which steps those reds are of. */
  const stay = new Map<string, Set<string>>();
  /** Said once, at the end: a red after another one may have them run again after all. */
  const sayStay = () => {
    const green = ranIn(W), names = [...stay.keys()].filter((x) => green[x]), by = new Set(names.flatMap((x) => [...stay.get(x)!])), [it, has] = names.length > 1 ? ["them", "they"] : ["it", "it"];
    if (names.length) line(`${[...by].join(", ")}: not run again for this red: ${names.join(", ")}. What ${has} made is unchanged, and the same was red after ${has} had run again for it. To run ${it} all the same: ${names.map((x) => `vixtab test --step ${x} --no-cache`).join(", then ")}`);
  };
  const outcome = (it: Item, r: Ran) => {
    const whole = !r.stopped && !r.timedOut && !r.code, red = below(it.step), { noted } = refute(it, r);
    for (const u of it.todo) {
      const failed = r.failed.has(u.unit), mute = r.mute.has(u.unit), tests = red ? null : (r.failed.get(u.unit) ?? null);
      // Its own run exited 0: that another one of the step is red says nothing about it.
      const ok = !failed && (r.passed.has(u.unit) || r.again.has(u.unit) || whole || (r.unproven.has(u.unit) && !mute));
      if (!ok && !failed) {
        if (mute) result.mute.push({ step: it.step.name, unit: u.unit, ...(red ? { below: red } : {}) });
        continue;
      }
      if (ok && !it.step.files) unmade.delete(it.step.name);
      const inputs = failed && !red && !r.cut.has(u.unit) && !r.slow.has(u.unit) && tests?.length !== 0 ? inputsOf(it.pre, u, basedOn(every, u.step)) : undefined;
      result.units.push({
        step: it.step.name, unit: u.unit, ok, ...(!ok || (r.passed.has(u.unit) && !red) ? {} : red || r.unproven.has(u.unit) ? { unproven: true } : { retried: true }), ...(failed ? { tests } : {}), ...(inputs ? { inputs } : {}), ...(red ? { below: red } : {}), ...(failed && r.slow.has(u.unit) ? { slow: true } : {}), ...(failed && r.cut.has(u.unit) && !tests?.length ? { cut: true } : {}), ...(noted.some((x) => x.u === u) ? { noted: true } : {}),
        ...(r.known.has(u.unit) ? { known: r.known.get(u.unit) } : {}),
      });
      if (u.byLearned) taught.push({ u, red: failed });
    }
    // All steps of the config: a run of some files gets only those that it needs, and one that is green here is not among them.
    const all = c.tests?.steps ?? [], at = all.findIndex((s) => s.name === it.step.name);
    const failed = [...r.failed].filter(([u]) => !r.known.has(u));
    // By its tests, where they are named: another one of the same file may be red for what the first is not. A command of several files that names none: not said.
    const reds = failed.some(([, tests]) => tests && !tests.length) ? [] : failed.flatMap(([u, tests]) => (tests ?? [""]).map((t) => `${unitId(it.step.name, u)}\0${t}`));
    if (at < 0 || r.timedOut || !failed.length) return;
    for (const s of distrust(W, all, buildsOn(all, at), reds, new Set(result.units.map((u) => u.step)), stood)) stay.set(s, (stay.get(s) ?? new Set()).add(it.step.name));
  };
  /** After the step's runs: record what passed, its step run, its done line. */
  const settle = (it: Item, r: Ran, red?: string) => {
    result.ran += it.todo.length;
    outcome(it, r);
    record(it, r);
    finish(it, r, red);
  };
  /** The end of a step: its step run (not when stopped, out of time, memory or room) and its done line. */
  const finish = (it: Item, r: Pick<Ran, "code" | "timedOut" | "stopped" | "outOfMemory" | "noRoom" | "ms" | "cpuMs"> & { parts?: number }, red?: string) => {
    const { step } = it;
    if (r.stopped) {
      line(`${step.name}: stopped${red ? ` — ${red} failed` : ""}`);
      return done(it, "stopped", 0);
    }
    if (r.timedOut) return done(it, "fail", TESTS_TIMEOUT_EXIT);
    const used = r.cpuMs && r.ms ? { cpus: Number((r.cpuMs / r.ms).toFixed(2)), ...(r.parts ? { parts: r.parts } : {}) } : {};
    if (!o.units && !r.outOfMemory && !r.noRoom) runs.add(step.name, { at: nowIso(), ms: r.ms, ok: r.code === 0, ...used });
    done(it, r.code ? "fail" : "ok", r.code);
  };

  /** Units' expected times: their last green runs, a unit never green the mean of the others (as pl.expectedMs); null: none known. */
  const estOf = (units: UnitPlan[]): Map<string, number> | null => {
    const ms = units.map((u) => pl.lastMs(u)), known = ms.filter((x): x is number => x !== null);
    if (!known.length) return null;
    const mean = known.reduce((a, b) => a + b, 0) / known.length;
    return new Map(units.map((u, k) => [u.unit, ms[k] ?? mean]));
  };
  const laneOf = (it: Item) => new UnitLane(it.todo.map((u) => u.unit), estOf(it.todo), W);
  /** Retries running now (their own phase and estimate: no rest is told meanwhile). */
  let retrying = 0;
  /**
   * The expected rest of the step that runs, told to the progress hook as its lanes move (`tell`) and every 2 s: the longest
   * rest of its lanes (a lane without a known unit time counts 0). Nothing when no lane has one (the step keeps the estimate
   * it started with), while a retry runs, or when the rest is 0 (the estimate stays: past it, "longer than usual").
   */
  const etaOf = (lanes: UnitLane[]): { tell: () => void; stop: () => void } => {
    const hook = o.progress?.rest?.bind(o.progress);
    if (!hook || !lanes.some((l) => l.known)) return { tell: () => {}, stop: () => {} };
    const tell = () => {
      if (retrying) return;
      const ms = Math.max(...lanes.map((l) => l.rest() ?? 0));
      if (ms > 0) hook(ms);
    };
    const timer = setInterval(tell, 2000);
    timer.unref?.();
    return { tell, stop: () => clearInterval(timer) };
  };
  /**
   * A split's parts told to the progress hook (partsReport) at once, as they move (`tell`), when one ends and every 2 s —
   * not while a retry runs (its own phase) — and null when the split ends (`stop`).
   */
  const partsOf = (parts: Item[], lanes: UnitLane[]) => {
    const hook = o.progress?.parts?.bind(o.progress);
    if (!hook) return { tick: (_k: number, _n: number) => {}, ended: (_k: number, _s: ProgressPart["state"]) => {}, tell: () => {}, stop: () => {} };
    const rep = partsReport(parts.map((p) => p.label ?? p.step.name), parts.map((p) => p.todo.length), lanes);
    const tell = () => {
      if (!retrying) hook(rep.list());
    };
    tell();
    const timer = setInterval(tell, 2000);
    timer.unref?.();
    return {
      tick: (k: number, n: number) => rep.tick(k, n),
      ended: (k: number, s: ProgressPart["state"]) => (rep.ended(k, s), tell()),
      tell,
      stop: () => (clearInterval(timer), hook(null)),
    };
  };

  /** What stops runs that go on side by side: a red one among them, or the caller (o.signal). */
  const stopper = (): AbortController => {
    const ac = new AbortController();
    if (o.signal?.aborted) ac.abort();
    else o.signal?.addEventListener("abort", () => ac.abort(), { once: true });
    return ac;
  };
  /** A step alone. false: the run stops (red, or the time limit). */
  const runAlone = (step: TestStep, i: number): Promise<boolean> => runItem(start(step, i));
  /** note: a line after the step's summary (split "auto" that chose one part). */
  const runItem = async (it: Item, note?: string): Promise<boolean> => {
    const { step, i } = it;
    const begin = () =>
      o.progress?.step({
        i: i + 1, n, name: step.name, toRun: it.todo.length, units: it.plan.units.length, files: !!step.files,
        expectedMs: it.todo.length ? pl.expectedMs(it.todo) : 0,
      });
    if (!announce(it)) return begin(), true;
    if (note) line(note);
    it.obs = observation(it);
    const slot = await takeSlot([it], step.name, "", stepClaim(c, step, 1, runs), pl.expectedMs(it.todo));
    begin();
    return runAll(it, slot);
  };
  /** They ran to their end, and were green. */
  const allGreen = (rs: (Ran | undefined)[]) => rs.every((r) => !!r && !r.code && !r.timedOut && !r.stopped);
  /** The step's units in one run after the other, inside `slot` (released at the end). */
  const runAll = async (it: Item, slot: StepSlot): Promise<boolean> => {
    const lane = laneOf(it), eta = etaOf([lane]);
    let r: Ran | null = null, fin = 0;
    try {
      r = await exec(it, slot, { tick: (k) => o.progress?.done((fin += k)), lane, moved: eta.tell, signal: o.signal, weight: slot.cpus?.used ? stepClaim(c, it.step, 1, runs)?.cpus : undefined });
    } finally {
      eta.stop();
      slot.release(!!r && allGreen([r]));
    }
    settle(it, r);
    if (r.timedOut) [result.timedOut, result.code] = [true, TESTS_TIMEOUT_EXIT];
    else if (r.code) result.code ||= r.code;
    return !result.code;
  };

  /**
   * The steps of one group at the same time, in one heavy slot that holds the CPUs they are known to use (groupClaim). The run's
   * CPU budget — VIXTAB_HEAVY_CPUS as a step alone would get it (a declared grant, or inherited), else the machine's CPUs — is
   * shared equally by the steps that run something (at least 1 each, in their own VIXTAB_HEAVY_CPUS); their output is prefixed `[<step>] ` line by line. The first red step stops its siblings (their
   * process trees) and the run: steps apart from each other would not have started after it either. A step with stopOnRed
   * false lets them finish (the run is red all the same), and so does a run that judges reds (everyUnit). The progress hook sees the group as one step (its name, all its units).
   * Last, the floor line (floorLine) when one file of its steps took at least half the longest step.
   */
  const runGroup = async (block: TestStep[], i0: number): Promise<boolean> => {
    const items = block.map((s, j) => start(s, i0 + j, `[${s.name}] `));
    const busy = items.filter((it) => it.todo.length);
    const exp = busy.map((it) => pl.expectedMs(it.todo)), expected = !busy.length ? 0 : exp.every((x) => x === null) ? null : Math.max(...exp.map((x) => x ?? 0));
    const begin = () =>
      o.progress?.step({
        i: i0 + block.length, n, name: block[0].group ?? block[0].name, toRun: busy.reduce((a, it) => a + it.todo.length, 0),
        units: items.reduce((a, it) => a + it.plan.units.length, 0), files: busy.length > 0 && busy.every((it) => !!it.step.files),
        expectedMs: expected,
      });
    const live = items.filter((it) => announce(it));
    if (!live.length) return begin(), true;
    for (const it of live) it.obs = observation(it);
    const slot = await takeSlot(live, live.map((it) => it.step.name).join("+"), "", groupClaim(c, live.map((it) => it.step), runs), expected, live.length);
    begin();
    const ac = stopper(), lanes = live.map(laneOf), eta = etaOf(lanes);
    let red: Item | null = null, stopping: Item | null = null, redCode = 0, fin = 0;
    const running = new Set(live), told = new Set<Item>(), outs: Ran[] = [], timed: { unit: string; ms: number }[] = [];
    try {
      const { budget, share, weight } = cpuShare(c, slot, live.length, { ...(o.baseEnv ?? process.env), ...o.env });
      say(`group ${block[0].group}: ${live.map((it) => it.step.name).join(", ")} at the same time, ${share} of ${budget} CPUs each (VIXTAB_HEAVY_CPUS)`);
      const all = await Promise.allSettled(
        live.map(async (it, j) => {
          try {
            const r = await exec(it, slot, {
              cpus: share, weight, signal: ac.signal, tick: (k) => o.progress?.done((fin += k)), lane: lanes[j], moved: eta.tell,
              onRed: (x) => {
                if (ac.signal.aborted) return;
                red ??= it;
                if (!o.everyUnit && (it.step.stopOnRed !== false || x.broken)) (stopping = it), ac.abort();
                else line(redLine(it.step.name, x, told.has(it) ? [] : live.flatMap((q, k) => (q !== it && running.has(q) ? [{ name: q.step.name, rest: lanes[k].rest() }] : [])), false));
                told.add(it);
              },
            });
            running.delete(it);
            if (red === it) redCode = r.code;
            outs.push(r);
            if (it.step.files) for (const [unit, ms] of r.passed) timed.push({ unit, ms });
            settle(it, r, (stopping as Item | null)?.step.name);
          } catch (e) {
            ac.abort(); // an error stops the siblings too, and is thrown once they are gone
            throw e;
          }
        }),
      );
      const err = all.find((x): x is PromiseRejectedResult => x.status === "rejected");
      if (err) throw err.reason;
    } finally {
      eta.stop();
      slot.release(outs.length === live.length && allGreen(outs));
    }
    const fl = floorLine(timed, Math.max(0, ...outs.map((r) => r.ms)));
    if (fl) line(fl);
    if (redCode) result.code ||= redCode;
    if ((!redCode || o.everyUnit) && outs.some((r) => r.timedOut)) [result.timedOut, result.code] = [true, result.code || TESTS_TIMEOUT_EXIT];
    return !result.code;
  };

  /**
   * A step with split: its units to run dealt into parts by time (planParts), which run at the same time in one heavy slot
   * like the steps of a group — the run's CPU budget shared equally, output prefixed `[<step>#<k>] `, VIXTAB_TEST_PART
   * "<k>/<N>". The slot holds the CPUs the parts are known to use (stepClaim); granted fewer, "auto" runs as many parts as these
   * serve.
   * A red part says so at once (redLine) and the others finish, so that their green units are recorded and the next run
   * starts from there; stopOnRed, or a runner that failed, stops them, and so does any red part in a merge's tests
   * under the merge lock (every push to main waits for it), unless stopOnRed is false. Each part records its
   * green units when it ends; then one line per part, and the step's own result, step run (its longest part's time) and done line: ok only when every part is. The progress
   * hook sees the step (its units, the longest part's estimate, then the longest rest of its parts by their units' times as
   * dealt) and each part (partsReport: its files done, expected length and state; the record's `parts`, one bar per part).
   * The number of parts: splitChoice (split "auto" chooses it from the units' times and the run's CPUs, splitCpus, and the
   * parts line says how). Fewer than 2 parts: the step runs alone. Last, the floor line (floorLine) when one file took at
   * least half the longest part.
   */
  const runSplit = async (step: TestStep, i: number): Promise<boolean> => {
    const it = start(step, i), cpus = splitCpus(c, { ...(o.baseEnv ?? process.env), ...o.env }), planned = it.runs ? sameParts(pl, it.runs, it.todo) : planParts(pl, step, it.todo, cpus);
    const onePart = (p: SplitPlan) => `${step.name}: 1 part (${p.auto}): its files run in one run`;
    if (!planned || planned.parts.length < 2) return runItem(it, planned?.auto ? onePart(planned) : undefined);
    announce(it);
    line(partsLine(step.name, planned));
    it.obs = observation(it);
    const most = planned.parts.length, auto = typeof step.split === "object";
    const slot = await takeSlot([it], step.name, ` (${auto ? "up to " : ""}${most} parts)`, stepClaim(c, step, most, runs), dealMs(planned), most);
    const short = servedBy(step, most, runs, slot.cpus), again = short && !it.runs && planParts(pl, step, it.todo, cpus, short), d = again && again.parts.length < most ? again : planned;
    o.progress?.step({ i: i + 1, n, name: step.name, toRun: it.todo.length, units: it.plan.units.length, files: true, expectedMs: dealMs(d) });
    if (d.parts.length < 2) return line(onePart(d)), runAll(it, slot);
    if (d !== planned) line(partsLine(step.name, d));
    const N = d.parts.length;
    const parts = d.parts.map((p, k): Item => ({ ...it, todo: p.units, prefix: `[${step.name}#${k + 1}] `, label: `${step.name}#${k + 1}`, part: `${k + 1}/${N}`, ...(it.runs ? { runs: [it.runs[k]] } : {}) }));
    const ac = stopper(), outs: Ran[] = [];
    const lanes = parts.map((p) => new UnitLane(p.todo.map((u) => u.unit), d.known ? new Map(p.todo.map((u) => [u.unit, d.est.get(u.unit) ?? 0])) : null, W));
    const eta = etaOf(lanes), each = partsOf(parts, lanes);
    const running = new Set(parts), told = new Set<Item>();
    let red: Item | null = null, stopping: Item | null = null, fin = 0;
    try {
      const { budget, share, weight } = cpuShare(c, slot, N, { ...(o.baseEnv ?? process.env), ...o.env });
      say(`split ${step.name}: ${N} parts at the same time, ${share} of ${budget} CPUs each (VIXTAB_HEAVY_CPUS)`);
      const all = await Promise.allSettled(
        parts.map(async (p, k) => {
          try {
            outs[k] = await exec(p, slot, {
              cpus: share, weight, signal: ac.signal, tick: (x) => (each.tick(k, x), o.progress?.done((fin += x))), lane: lanes[k],
              moved: () => (eta.tell(), each.tell()),
              onRed: (x) => {
                if (ac.signal.aborted) return;
                red ??= p;
                const stop = !o.everyUnit && ((step.stopOnRed ?? phase === "locked") || x.broken);
                line(redLine(p.label!, x, told.has(p) && !stop ? [] : parts.flatMap((q, j) => (q !== p && running.has(q) ? [{ name: q.label!, rest: lanes[j].rest() }] : [])), stop));
                told.add(p);
                if (stop) (stopping = p), ac.abort();
              },
            });
            running.delete(p);
            const r = outs[k];
            each.ended(k, r.code ? "fail" : r.stopped || r.timedOut ? "stopped" : "ok");
            outcome(p, r);
            record(p, r);
          } catch (e) {
            ac.abort(); // an error stops the other parts too, and is thrown once they are gone
            throw e;
          }
        }),
      );
      const err = all.find((x): x is PromiseRejectedResult => x.status === "rejected");
      if (err) throw err.reason;
    } finally {
      eta.stop();
      each.stop();
      slot.release(allGreen(parts.map((_, k) => outs[k])));
    }
    const first = red as Item | null, by = stopping as Item | null, code = (first ? outs[parts.indexOf(first)].code : 0) || (outs.find((r) => r.code)?.code ?? 0);
    for (const [k, p] of parts.entries()) {
      const r = outs[k], est = d.known ? ` (expected ~${fmtDuration(d.parts[k].ms)})` : "";
      const state = r.outOfMemory ? "out of memory" : r.noRoom ? "a full drive" : r.code ? `fail (exit ${r.code})` : r.stopped ? `stopped${by && by !== p ? ` — ${by.label} failed` : ""}` : r.timedOut ? "stopped by the time limit" : "ok";
      line(`${p.label}: ${state} — ${p.todo.length} file${p.todo.length === 1 ? "" : "s"} in ${fmtDuration(r.ms)}${est}`);
    }
    const fl = floorLine(outs.flatMap((r) => [...r.passed].map(([unit, ms]) => ({ unit, ms }))), Math.max(...outs.map((r) => r.ms)));
    if (fl) line(fl);
    result.ran += it.todo.length;
    const timedOut = (!code || !!o.everyUnit) && outs.some((r) => r.timedOut), stopped = !code && !timedOut && outs.some((r) => r.stopped);
    // A part cut short says too little about the CPUs that all of them use.
    const cpuMs = outs.some((r) => r.stopped || r.timedOut || r.cpuMs === null) ? null : outs.reduce((a, r) => a + r.cpuMs!, 0);
    finish(it, { code, timedOut, stopped, ms: Math.max(...outs.map((r) => r.ms)), cpuMs, parts: N, outOfMemory: outs.find((r) => r.outOfMemory)?.outOfMemory, noRoom: outs.find((r) => r.noRoom)?.noRoom });
    if (code) result.code ||= code;
    if (timedOut) [result.timedOut, result.code] = [true, result.code || TESTS_TIMEOUT_EXIT];
    return !result.code;
  };

  /** No red is not green: whatever kept a unit from running (a step stopped, a run cut short), a run without its result is red. */
  const allAnswered = () => {
    for (const u of result.units) if (u.ok || u.known) owed.delete(unitId(u.step, u.unit));
    if (!owed.size || result.code) return;
    result.code = 1;
    const names = [...owed.values()];
    line(`tests: no result for ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}: ${o.signal?.aborted ? "the run was stopped" : "the run is not green"}`);
  };

  const inputOf = (step: string, file: string) => every.some((s) => s.name === step && s.inputs && globOf(s.inputs)(file));
  const globs = new Map<string[], (p: string) => boolean>(), globOf = (g: string[]) => globs.get(g) ?? globs.set(g, globMatcher(g)).get(g)!;

  try {
    let blocks = stepBlocks(configured);
    if (o.like) {
      // What it builds on and was here at that time comes first.
      const order = o.like.map((x) => x.step), at = (b: TestStep[]) => Math.min(...b.map((s) => order.indexOf(s.name)).filter((k) => k >= 0), ...(b.some((s) => order.includes(s.name)) ? [] : [-1]));
      blocks = blocks.map((b) => ({ b, at: at(b) })).sort((x, y) => x.at - y.at).map((x) => x.b);
    } else if (blocks.length > 1 && c.tests?.order === "fail-fast") {
      const how = { noCache: o.noCache, needed }, ff = failFastOrder(blocks, { idle: (s) => !pl.plan(s, how).units.some((u) => !u.green), runs: (x) => runs.get(x) });
      blocks = ff.blocks;
      say(`order: fail-fast — ${ff.notes.join(", ")}`);
    }
    let i = 0;
    /**
     * The step that hides `s` in a run that goes on after it: one that has not come out green (unmade). What builds on it runs all the same only when the step ended by
     * itself, red, and that is main's, or nobody asked for the step (aside), or it was so in the run that is made once more (like).
     */
    const hidden = (s: TestStep): { by: string; red: boolean } | undefined => {
      const red = (name: string) => result.units.find((u) => u.step === name && !u.cut);
      const by = redBelow(configured, s.name, new Set([...unmade].filter((name) => !red(name) || !(o.like || red(name)!.known || aside(configured.find((x) => x.name === name)!)))));
      return by ? { by, red: !!red(by) } : undefined;
    };
    for (const whole of blocks) {
      const block = whole.filter((s) => !hidden(s));
      for (const s of whole) {
        const h = hidden(s);
        if (!h) continue;
        const units = pl.plan(s, { noCache: o.noCache, needed }).units.filter((u) => !u.green && (!o.units || o.units.includes(u.unit)));
        if (units.length) line(`${s.name}: not run — step ${h.by}, which it builds on, ${h.red ? "is red" : "did not come to its end"}`);
        // After a step that says nothing, nothing is said of these either.
        for (const u of units) h.red ? result.mute.push({ step: s.name, unit: u.unit, below: h.by }) : owed.set(unitId(s.name, u.unit), u.unit || `step ${s.name}`);
      }
      i += whole.length - block.length;
      if (!block.length) continue;
      const go = block.length > 1 ? await runGroup(block, i) : block[0].split ? await runSplit(block[0], i) : await runAlone(block[0], i);
      i += block.length;
      made.blockEnds(() => pl.tree.files, inputOf);
      if (!go && (!o.everyUnit || result.timedOut || result.noRoom || o.signal?.aborted)) return result;
    }
    allAnswered();
    return result;
  } finally {
    if (stay.size) sayStay();
    made.ends();
    ranEnds(W);
    pl.save();
    starts.save();
    try {
      if (taught.length) {
        await updateLearned(c, (deps) => {
          for (const { u, red } of taught) {
            for (const d of deps) {
              if (d.step !== u.step || d.unit !== u.unit || !u.byLearned!.includes(d.kind === "dir" ? `${d.path || "."}/` : d.path)) continue;
              d.runs++;
              if (red) d.red++;
            }
          }
        });
      }
    } catch {} // counts only
  }
}

// ── vixtab cache run: one command of a project's own gate script ─────────────────────────────────────────────────────────

/** Who recorded a green entry, for people: "T-035 locked", "wt-T-035", "main checkout". */
export function recordOrigin(r: GreenRecord): string {
  const who = r.ticket ?? (r.worktree ? basename(r.worktree) : "");
  return [who, r.phase].filter(Boolean).join(" ") || "recorded";
}

/** The root of the worktree that contains `cwd`. */
export const worktreeRoot = (cwd = process.cwd()) => checkoutOf(cwd)?.top ?? norm(gitOk(cwd, "rev-parse", "--show-toplevel").trim());

/**
 * `vixtab cache run`: key = hash(name, command, platform, the folder it runs in, contents of the files matching `inputs`;
 * null = every file, and the programs the command starts). Green on identical inputs ⇒ prints `cached green: <name> (<who>, <age> ago)` and returns 0 without
 * running; else runs the command (no heavy slot of its own: it runs inside its caller's) and records a green run, or takes away what another one recorded meanwhile. Prints the
 * progress lines (`::vixtab-step` only with `progress`, "i/n").
 */
export async function cacheRun(c: Config, o: { name: string; inputs: string[] | null; cmd: string[]; label: string; progress?: string; cwd?: string }): Promise<number> {
  const cwd = o.cwd ?? process.cwd(), W = worktreeRoot(cwd), t0 = Date.now();
  if (o.progress) console.log(`::vixtab-step ${o.progress} ${o.name}`);
  const sub = norm(relative(W, cwd)) || ".";
  // A command given as separate words has 1 program, a command line (its label) those of its commands.
  const tools = toolchainKey(toolchain(c, W, cwd).of(commandLine(o.cmd) === o.label ? o.label : `"${o.cmd[0]}"`));
  const keyNow = (): string => {
    const tree = new Tree(W);
    const files = o.inputs ? tree.files.filter(globMatcher(o.inputs)) : tree.files;
    return unitKey({ step: o.name, run: o.label, tools, platform: PLATFORM, unit: "", cwd: sub, inputs: digestPairs(files.map((p) => [p, tree.hash(p)])), deps: "cache" });
  };
  const store = new TestStore(storeDir(c));
  let key: string | null = null;
  try {
    key = keyNow();
  } catch (e) {
    console.log(`${o.name}: cannot hash its inputs, so it runs: ${errText(e)}`);
  }
  const hit = key ? store.get(key) : null;
  if (hit) {
    console.log(`cached green: ${o.name} (${recordOrigin(hit)}, ${fmtDuration(Date.now() - Date.parse(hit.at))} ago)`);
    console.log(`::vixtab-step-done ${o.name} ${secs(Date.now() - t0)} cached`);
    return 0;
  }
  const r0 = Date.now();
  const r = await runBounded(o.cmd, cwd, process.env, false, 0, {}, undefined, { room: { paths: writesTo(c, W), took: readTook(c) } });
  if (r.noRoom) console.log(`${o.name}: did not finish: ${noRoomText(r.noRoom)} — nothing recorded`);
  /** None of its inputs changed while it ran. */
  const same = () => {
    try {
      return keyNow() === key;
    } catch {
      return false;
    }
  };
  if (r.code && key && !fromOutside(r.code) && !r.noRoom) {
    const u = { step: o.name, unit: "" };
    store.red(key, u);
    noteFlaky(c, W, store, key, u, null, () => store.wasGreen(key) && same(), process.env.VIXTAB_PHASE);
  }
  if (r.code === 0 && key) {
    if (same()) {
      const at = nowIso();
      if (!store.put(key, { at, ms: Date.now() - r0, worktree: W, head: headOf(W), step: o.name, ticket: ticketOf(W), phase: process.env.VIXTAB_PHASE, kind: "cache" }, r0)) console.log(`${o.name}: green, not recorded — ${RED_BESIDE}`);
      else store.putLast(o.name, "vixtab cache run", { key, at, run: o.label, platform: PLATFORM }); // so prune keeps it, however rarely it runs
      store.pruneLater();
    } else console.log(`${o.name}: green, not recorded — a file of its inputs changed during the run`);
  }
  console.log(`::vixtab-step-done ${o.name} ${secs(Date.now() - t0)} ${r.code === 0 ? "ok" : "fail"}`);
  return r.code;
}
