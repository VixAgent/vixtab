// The selective merge gate (config merge.select): which tests a change needs. Pure: the changed files, the config's globs and
// the workspace's packages (read through a Tree, so tests bring their own) give a Selection. Each changed file counts by the
// first rule it meets:
//  1. it matches `full`, or it is the Cargo.toml or Cargo.lock of the workspace folder → the full test command;
//  2. it matches an `owners` glob → those packages (a folder outside the packages that some packages' tests read);
//  3. it lies inside a workspace package → that package (also when it matches `ignore`: packages/a/README.md counts for a).
//     The packages: those of a package.json / pnpm-workspace.yaml workspace and the crates of a Cargo workspace in the
//     workspace folder, both when it has both;
//  4. it matches `ignore` → nothing;
//  5. anything else (in the workspace folder but in no package, or unknown) → full.
// Over the files: any full → full; else any package → affected: those packages and every package that depends on them,
// transitively; else (all ignored) → docs (the `docs` command) or skip. A workspace that cannot be read, or an owners entry
// that names no package of it, makes it full with the reason: an error never means fewer tests.
// The merge (mainline.ts selectionOf) adds --full and what the verification of main learned, and for a batch built again on a main that moved, main's
// changes since it was tested (lockedSelection).
import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";

export type SelectConfig = {
  /** Globs (repo-relative, Bun.Glob) of files that need no tests. */
  ignore: string[];
  /** Command for a change whose files all match `ignore`; null: no tests. */
  docs: string | null;
  /** Globs of files whose change needs the full test command (root config, lockfile, shared tooling). */
  full: string[];
  /** Folder of the workspace root, repo-relative ("" = the repo root); null: no workspace (skip, docs or full only). */
  workspace: string | null;
  /** Glob → package names: files outside the packages (shared data some packages' tests read) count for those packages. */
  owners: Record<string, string[]>;
  /**
   * Command run instead of `test` for an affected selection; {packages}: the names, shell-quoted; {packages:<prefix>}: each
   * name after <prefix> and a space ({packages:-p} → -p a -p b). null: `test`.
   */
  affected: string | null;
};

export type SelectionKind = "skip" | "docs" | "full" | "affected";
/**
 * How one changed file counts: it matches `full`, an `owners` glob (pkgs: its packages), it is in a package (pkgs: that one),
 * it matches `ignore`, it is in the workspace folder but in no package, unknown (outside the workspace, in no glob), or it
 * needed the workspace, which could not be read.
 */
export type FileClass = { file: string; as: "full" | "owners" | "package" | "ignore" | "no-package" | "unknown" | "unread"; pkgs?: string[] };
export type Selection = {
  kind: SelectionKind;
  reason: string;
  /** affected: the package names (the changed ones and their dependents), sorted; otherwise empty. */
  packages: string[];
  /** Their folders, repo-relative with "/", in the same order. */
  dirs: string[];
  /** The packages that hold changed files themselves. */
  changed: string[];
  /** Packages in the workspace (0: not read). */
  total: number;
  files: FileClass[];
  /** Full because the run was made full (--full): it runs every test, the test cache unused. */
  forced?: boolean;
};

/** Read access to a checkout, paths repo-relative with "/": a file's text (null: none), the subfolders of a folder. */
export type Tree = { read(path: string): string | null; dirs(path: string): string[] };
const missing = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");
export function treeAt(root: string): Tree {
  return {
    read: (p) => {
      try {
        return readFileSync(join(root, p), "utf8");
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    dirs: (p) => {
      try {
        return readdirSync(join(root, p || "."), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch (e) {
        if (missing(e)) return [];
        throw e;
      }
    },
  };
}

/** A folder as the selection writes it: "/" separators, no "./" in front, no "/" at the end; "." is "". */
export const relDir = (p: string) => p.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "").replace(/^\.$/, "");
const under = (dir: string, path: string) => (dir ? `${dir}/${path}` : path);
/** File or folder `path` lies in folder `dir` ("" holds everything). */
export const inside = (path: string, dir: string) => dir === "" || path === dir || path.startsWith(`${dir}/`);

export const fullSelection = (reason: string, files: FileClass[] = []): Selection => ({ kind: "full", reason, packages: [], dirs: [], changed: [], total: 0, files });

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const listed = (xs: FileClass[]) => `${xs[0].file}${xs.length > 1 ? ` and ${xs.length - 1} more` : ""}`;
const matcher = (globs: string[]) => {
  const gs = globs.map((g) => new Bun.Glob(g));
  return (f: string) => gs.some((g) => g.match(f));
};

/** A workspace package: its name, folder (repo-relative) and the workspace packages it depends on. */
export type Pkg = {
  name: string;
  dir: string;
  deps: string[];
  /** A crate of the Cargo workspace (otherwise a package of the package.json / pnpm workspace). */
  cargo?: boolean;
  /**
   * The [package] of the Cargo workspace's root manifest: its folder is the workspace folder, so it holds no file (a file
   * there counts as in no package: full), but it is in the graph, a dependent of the crates it uses.
   */
  root?: boolean;
};
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
/** The manifest that makes a folder a package, and the folders a pattern never looks into (nor into dot folders). */
type Kind = { manifest: string; skip: Set<string>; pattern: string };
const JS: Kind = { manifest: "package.json", skip: new Set(["node_modules"]), pattern: "the workspace pattern" };
const CARGO: Kind = { manifest: "Cargo.toml", skip: new Set(["node_modules", "target"]), pattern: "the Cargo workspace member" };
/** Folders a workspace's patterns may visit, together: past that the selection gives up (full). */
export const MAX_DIRS = 20_000;

function jsonAt(tree: Tree, path: string): any {
  const text = tree.read(path);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${path}: invalid JSON (${(e as Error).message})`);
  }
}

/** One entry of a YAML block list: plain, 'single' or "double" quoted; anything else (a mapping, a tag, a flow list) throws. */
function yamlScalar(s: string): string {
  const q = s[0];
  if (q === "'" || q === '"') {
    const end = s.indexOf(q, 1);
    if (end > 0 && /^\s*(#.*)?$/.test(s.slice(end + 1))) return s.slice(1, end);
  } else {
    const v = s.replace(/\s+#.*$/, "").trim();
    if (v && !/^[[\]{}&*!|>%@`'"]/.test(v) && !/:(\s|$)/.test(v)) return v;
  }
  throw new Error(`pnpm-workspace.yaml: cannot read the packages entry '${s.trim()}'`);
}

/**
 * The `packages:` list of a pnpm-workspace.yaml (null: it has no `packages:` key). Only a plain block list of strings;
 * anything else (a flow list, nested values) throws.
 */
export function pnpmPackages(text: string): string[] | null {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^packages\s*:/.test(l));
  if (at < 0) return null;
  if (!/^packages\s*:\s*(#.*)?$/.test(lines[at])) throw new Error(`pnpm-workspace.yaml: packages is not a plain list ('${lines[at].trim()}')`);
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const m = /^\s*-\s+(.*)$/.exec(line);
    if (m) out.push(yamlScalar(m[1]));
    else if (/^\S/.test(line)) break; // the next key
    else throw new Error(`pnpm-workspace.yaml: cannot read the packages line '${line.trim()}'`);
  }
  return out;
}

/**
 * The package patterns of the package.json workspace: pnpm-workspace.yaml `packages:`, else package.json `workspaces` (a list
 * or { packages }). null: neither (no such file, or a package.json without `workspaces`).
 */
export function workspacePatterns(tree: Tree, ws: string): string[] | null {
  const yaml = tree.read(under(ws, "pnpm-workspace.yaml"));
  const fromYaml = yaml === null ? null : pnpmPackages(yaml);
  if (fromYaml) return fromYaml;
  const path = under(ws, "package.json"), pj = jsonAt(tree, path);
  if (pj?.workspaces === undefined) return null;
  const w = Array.isArray(pj.workspaces) ? pj.workspaces : pj.workspaces?.packages;
  if (!Array.isArray(w) || !w.every((x) => typeof x === "string")) throw new Error(`${path}: workspaces is not a list of patterns`);
  return w;
}

/** The folders (relative to the workspace) that match one pattern and hold the manifest of `kind`. */
function expand(tree: Tree, ws: string, pattern: string, budget: { left: number }, kind: Kind): string[] {
  const p = relDir(pattern);
  if (!p) return [];
  if (p.split("/").includes("..") || /^([a-z]:|\/)/i.test(p)) throw new Error(`${kind.pattern} '${pattern}' leaves the workspace folder`);
  const segs = p.split("/"), fixed = segs.findIndex((s) => /[*?[\]{}]/.test(s));
  const isPkg = (d: string) => tree.read(under(ws, `${d}/${kind.manifest}`)) !== null;
  if (fixed < 0) return isPkg(p) ? [p] : [];
  const g = new Bun.Glob(p), deepest = segs.some((s) => s.includes("**")) ? Infinity : segs.length;
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (--budget.left < 0) throw new Error(`the workspace patterns reach more than ${MAX_DIRS} folders`);
    if (depth > fixed && g.match(dir) && isPkg(dir)) out.push(dir);
    if (depth >= deepest) return;
    for (const d of tree.dirs(under(ws, dir))) if (!kind.skip.has(d) && !d.startsWith(".")) walk(dir ? `${dir}/${d}` : d, depth + 1);
  };
  walk(segs.slice(0, fixed).join("/"), fixed);
  return out;
}

/** The packages of the package.json workspace whose patterns are `patterns`, each with the packages of that workspace it uses. */
function readJsPackages(tree: Tree, ws: string, patterns: string[], budget: { left: number }): Pkg[] {
  const not = patterns.filter((x) => x.startsWith("!")).map((x) => new Bun.Glob(relDir(x.slice(1))));
  const found = new Set<string>();
  for (const x of patterns) if (!x.startsWith("!")) for (const d of expand(tree, ws, x, budget, JS)) if (!not.some((n) => n.match(d))) found.add(d);
  const pkgs: Pkg[] = [], where = new Map<string, string>();
  for (const d of [...found].sort()) {
    const dir = under(ws, d), path = `${dir}/package.json`, pj = jsonAt(tree, path);
    if (!isTable(pj)) throw new Error(`${path} is not a JSON object`);
    if (typeof pj.name !== "string" || !pj.name) throw new Error(`${path} has no name`);
    if (where.has(pj.name)) throw new Error(`2 packages are named ${pj.name}: ${where.get(pj.name)} and ${dir}`);
    const deps = new Set<string>();
    for (const f of DEP_FIELDS) {
      const o = pj[f];
      if (o === undefined) continue;
      if (!isTable(o)) throw new Error(`${path}: ${f} is not an object`);
      for (const k of Object.keys(o)) deps.add(k);
    }
    pkgs.push({ name: pj.name, dir, deps: [...deps] });
    where.set(pj.name, dir);
  }
  return pkgs.map((p) => ({ ...p, deps: p.deps.filter((d) => d !== p.name && where.has(d)) }));
}

const isTable = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x);
function tomlAt(tree: Tree, path: string): any {
  const text = tree.read(path);
  if (text === null) return null;
  try {
    return Bun.TOML.parse(text);
  } catch (e) {
    throw new Error(`${path}: invalid TOML (${(e as Error).message.replace(/^TOML Parse error:\s*/, "")})`);
  }
}
/** A path written in a Cargo manifest of folder `from`, as a repo-relative folder; null: it leaves the repository. */
function cargoPath(from: string, p: string): string | null {
  const s = p.replace(/\\/g, "/");
  if (/^([a-z]:|\/)/i.test(s)) return null;
  const d = relDir(posix.normalize(posix.join(from || ".", s)));
  return d === ".." || d.startsWith("../") ? null : d;
}
/** The dependency tables of a Cargo manifest, also under [target.'<cfg>'] (the underscore spellings are old aliases). */
const CARGO_DEP_TABLES = ["dependencies", "dev-dependencies", "build-dependencies", "dev_dependencies", "build_dependencies"] as const;
function cargoDeps(m: Record<string, any>, path: string): [string, unknown][] {
  const out: [string, unknown][] = [];
  const add = (where: string, t: unknown) => {
    if (t === undefined) return;
    if (!isTable(t)) throw new Error(`${path}: ${where} is not a table`);
    out.push(...Object.entries(t));
  };
  for (const f of CARGO_DEP_TABLES) add(f, m[f]);
  if (m.target === undefined) return out;
  if (!isTable(m.target)) throw new Error(`${path}: target is not a table`);
  for (const [cfg, t] of Object.entries(m.target)) {
    if (!isTable(t)) throw new Error(`${path}: target.${cfg} is not a table`);
    for (const f of CARGO_DEP_TABLES) add(`target.${cfg}.${f}`, t[f]);
  }
  return out;
}

/**
 * The crates of the Cargo workspace in folder `ws` (null: no Cargo.toml there, or one without [workspace]): the folders of
 * its [workspace] members (globs) that hold a Cargo.toml, minus those in or matching an `exclude` entry, and the root
 * manifest's own [package] if it has one. Each depends on the crates its path dependencies point at, in [dependencies],
 * [dev-dependencies], [build-dependencies] and their [target.'…'] forms: `path = "…"`, `workspace = true` through the root's
 * [workspace.dependencies], or a registry dependency that the root's [patch] points at a crate. Throws, with why, on
 * anything it cannot read.
 */
export function readCargoWorkspace(tree: Tree, ws: string, budget = { left: MAX_DIRS }): Pkg[] | null {
  const rootPath = under(ws, "Cargo.toml"), root = tomlAt(tree, rootPath);
  if (root?.workspace === undefined) return null;
  const w = root.workspace;
  if (!isTable(w)) throw new Error(`${rootPath}: workspace is not a table`);
  for (const k of ["members", "exclude"]) {
    if (w[k] !== undefined && !(Array.isArray(w[k]) && w[k].every((x: unknown) => typeof x === "string"))) throw new Error(`${rootPath}: workspace.${k} is not a list of strings`);
  }
  const excluded = ((w.exclude ?? []) as string[]).map(relDir).filter(Boolean);
  const out = (d: string) => excluded.some((e) => inside(d, e) || new Bun.Glob(e).match(d));
  const found = new Set<string>();
  for (const m of (w.members ?? []) as string[]) for (const d of expand(tree, ws, m, budget, CARGO)) if (!out(d)) found.add(d);
  const wsDeps = w.dependencies ?? {}, patch = root.patch ?? {};
  if (!isTable(wsDeps)) throw new Error(`${rootPath}: workspace.dependencies is not a table`);
  if (!isTable(patch)) throw new Error(`${rootPath}: patch is not a table`);
  const patched = new Map<string, string>(); // crate name → the folder [patch] puts in its place
  for (const [src, t] of Object.entries(patch)) {
    if (!isTable(t)) throw new Error(`${rootPath}: patch.${src} is not a table`);
    for (const [k, v] of Object.entries(t)) {
      const d = isTable(v) && typeof v.path === "string" ? cargoPath(ws, v.path) : null;
      if (d !== null) patched.set(typeof v.package === "string" ? v.package : k, d);
    }
  }
  const crates: { name: string; dir: string; path: string; m: Record<string, any>; root?: boolean }[] = [];
  const add = (dir: string, path: string, m: unknown, isRoot = false) => {
    if (!isTable(m) || !isTable(m.package) || typeof m.package.name !== "string" || !m.package.name) throw new Error(`${path} has no [package] name`);
    const twin = crates.find((c) => c.name === m.package.name);
    if (twin) throw new Error(`2 Cargo packages are named ${twin.name}: ${twin.dir || "."} and ${dir || "."}`);
    crates.push({ name: m.package.name, dir, path, m, ...(isRoot ? { root: true } : {}) });
  };
  if (root.package !== undefined) add(ws, rootPath, root, true);
  for (const d of [...found].sort()) add(under(ws, d), `${under(ws, d)}/Cargo.toml`, tomlAt(tree, `${under(ws, d)}/Cargo.toml`));
  const atDir = new Map(crates.map((c) => [c.dir, c.name]));
  return crates.map((c) => {
    const deps = new Set<string>();
    for (const [key, v] of cargoDeps(c.m, c.path)) {
      let e = v, from = c.dir;
      if (isTable(v) && v.workspace === true) {
        if (!Object.hasOwn(wsDeps, key)) throw new Error(`${c.path}: ${key} has workspace = true, but ${rootPath} has no workspace.dependencies.${key}`);
        e = wsDeps[key];
        from = ws;
      }
      const dir = isTable(e) && typeof e.path === "string" ? cargoPath(from, e.path) : patched.get(isTable(e) && typeof e.package === "string" ? e.package : key);
      const name = dir === null || dir === undefined ? undefined : atDir.get(dir);
      if (name && name !== c.name) deps.add(name);
    }
    return { name: c.name, dir: c.dir, deps: [...deps].sort(), cargo: true, ...(c.root ? { root: true } : {}) };
  });
}

/**
 * The packages of the workspace in folder `ws` (repo-relative, "" = the root): those of a package.json / pnpm workspace,
 * each with the packages of that workspace it names in dependencies, devDependencies, peerDependencies or
 * optionalDependencies, and the crates of a Cargo workspace (readCargoWorkspace), both when the folder has both. Throws, with
 * why, on anything it cannot read, when the folder has neither, and when a package and a crate have the same name.
 */
export function readWorkspace(tree: Tree, ws: string): Pkg[] {
  const budget = { left: MAX_DIRS }, patterns = workspacePatterns(tree, ws);
  const js = patterns ? readJsPackages(tree, ws, patterns, budget) : [];
  const cargo = readCargoWorkspace(tree, ws, budget);
  if (!patterns && !cargo) {
    throw new Error(`no workspace in ${ws || "the repository root"}: no workspaces in package.json, no packages in pnpm-workspace.yaml, no [workspace] in Cargo.toml`);
  }
  const names = new Set(js.map((p) => p.name)), clash = (cargo ?? []).find((p) => names.has(p.name));
  if (clash) throw new Error(`a package.json package and a Cargo crate are both named ${clash.name}`);
  return [...js, ...(cargo ?? [])];
}

/** The packages that depend on `changed`, directly or through others, with `changed` themselves (cycles are fine). */
export function dependentsOf(pkgs: Pkg[], changed: string[]): string[] {
  const users = new Map<string, string[]>();
  for (const p of pkgs) for (const d of p.deps) users.set(d, [...(users.get(d) ?? []), p.name]);
  const seen = new Set(changed), queue = [...changed];
  while (queue.length) for (const u of users.get(queue.shift()!) ?? []) if (!seen.has(u)) seen.add(u), queue.push(u);
  return [...seen].sort();
}

/**
 * Each changed file classified by the rules at the top of this file, and the workspace as read: pkgs null when no file needed
 * it, or when it could not be read (`unread` says why; the files that needed it are "unread"). An owners entry that names no
 * package of the workspace counts as a workspace that cannot be read.
 */
export function classify(cfg: SelectConfig, changed: string[], tree: Tree): { files: FileClass[]; pkgs: Pkg[] | null; unread: string } {
  const isFull = matcher(cfg.full), isIgnored = matcher(cfg.ignore), ws = cfg.workspace;
  const cargoRoot = ws === null ? [] : [under(ws, "Cargo.toml"), under(ws, "Cargo.lock")];
  const owners = Object.entries(cfg.owners).map(([glob, names]) => ({ g: new Bun.Glob(glob), names }));
  const files = [...new Set(changed)].sort().map((file): FileClass => {
    if (isFull(file) || cargoRoot.includes(file)) return { file, as: "full" };
    const own = [...new Set(owners.filter((o) => o.g.match(file)).flatMap((o) => o.names))].sort();
    return own.length ? { file, as: "owners", pkgs: own } : { file, as: "unknown" };
  });
  const inWs = (f: string) => ws !== null && inside(f, ws);
  let pkgs: Pkg[] | null = null, unread = "";
  if (ws !== null && files.some((x) => x.as === "owners" || (x.as === "unknown" && inWs(x.file)))) {
    try {
      pkgs = readWorkspace(tree, ws);
      const known = new Set(pkgs.map((p) => p.name)), stray = [...new Set(Object.values(cfg.owners).flat())].filter((n) => !known.has(n));
      if (stray.length) throw new Error(`merge.select.owners names ${stray.join(", ")}, not ${stray.length > 1 ? "packages" : "a package"} of the workspace`);
    } catch (e) {
      pkgs = null;
      unread = (e instanceof Error ? e.message : String(e)).split("\n")[0];
    }
  }
  for (const x of files) {
    if (x.as === "owners" && !pkgs) x.as = "unread";
    if (x.as !== "unknown") continue;
    if (inWs(x.file) && !pkgs) {
      x.as = "unread";
      continue;
    }
    // The deepest packages that hold it: one, or a package.json package and a crate in the same folder.
    const holders = inWs(x.file) ? pkgs!.filter((p) => !p.root && inside(x.file, p.dir)) : [];
    const deepest = Math.max(...holders.map((p) => p.dir.length));
    if (holders.length) Object.assign(x, { as: "package", pkgs: holders.filter((p) => p.dir.length === deepest).map((p) => p.name).sort() });
    else if (isIgnored(x.file)) x.as = "ignore";
    else if (inWs(x.file)) x.as = "no-package";
  }
  return { files, pkgs, unread };
}

/** The selection a change needs (see the top of this file). Never throws: a workspace it cannot read makes it full. */
export function select(cfg: SelectConfig, changed: string[], tree: Tree): Selection {
  const { files, pkgs, unread } = classify(cfg, changed, tree);
  const of = (as: FileClass["as"]) => files.filter((x) => x.as === as);
  const none = { packages: [], dirs: [], changed: [], total: pkgs?.length ?? 0, files };
  const full = (reason: string): Selection => ({ ...none, kind: "full", reason });
  if (!files.length) return { ...none, kind: "skip", reason: "no changed files" };
  if (of("full").length) return full(`${listed(of("full"))} changed`);
  if (of("unread").length) return full(`selection failed: ${unread}`);
  if (of("no-package").length) return full(`no package or owners glob holds ${listed(of("no-package"))}, in the workspace folder`);
  const unknown = of("unknown");
  if (unknown.length) {
    const verb = unknown.length > 1 ? "match" : "matches";
    return full(cfg.workspace === null ? `${listed(unknown)} ${verb} neither full nor ignore (no workspace set)` : `${listed(unknown)} ${verb} no full, owners or ignore glob, outside the workspace`);
  }
  const held = [...new Set(files.flatMap((x) => x.pkgs ?? []))].sort();
  if (!held.length) return { ...none, kind: cfg.docs ? "docs" : "skip", reason: "docs only" };
  const names = dependentsOf(pkgs!, held), dir = new Map(pkgs!.map((p) => [p.name, p.dir]));
  return { ...none, kind: "affected", reason: `${count(held.length, "changed package")} and their dependents`, packages: names, dirs: names.map((n) => dir.get(n)!), changed: held };
}

/**
 * The selection of a run on a main that moved, after a run with selection `pre`; main moved since the tested base by `main`'s files.
 * Every one of them ignored (none full, none in a package or an owners glob) and the branch itself the same ⇒ skip, whatever
 * the pre ran. Otherwise a full pre (a full change, --full) stays full, else what the ticket's and main's
 * changes need together.
 */
export function lockedSelection(cfg: SelectConfig, pre: Selection, ticket: string[], main: string[], branchMoved: boolean, tree: Tree): Selection {
  if (!branchMoved && main.length) {
    const m = classify(cfg, main, tree).files;
    if (m.every((x) => x.as === "ignore")) return { kind: "skip", reason: "main moved only in ignored files", packages: [], dirs: [], changed: [], total: pre.total, files: m };
  }
  if (pre.kind === "full") return pre;
  return select(cfg, [...ticket, ...main], tree);
}

/** A green vixtab gate --full: when, main's commit then, and how long its tests ran (the estimate of the next one). */
export type FullRun = { at: string; sha: string; ms?: number };

/** A word for a POSIX shell: as it is when safe, else in single quotes. */
export const shellWord = (s: string) => (/^[A-Za-z0-9@%+=:,./_-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
/** {packages} of merge.select.affected: the names, shell-quoted, space-separated. */
export const quotePackages = (names: string[]) => names.map(shellWord).join(" ");
/**
 * merge.select.affected with its placeholders filled in: {packages} → the names, shell-quoted, space-separated;
 * {packages:<prefix>} → each name after <prefix> and a space ({packages:-p} → -p a -p b; an empty prefix is {packages}).
 */
export const fillPackages = (cmd: string, names: string[]) =>
  cmd.replace(/\{packages(?::([^{}]*))?\}/g, (_, prefix?: string) => (prefix?.trim() ? names.map((n) => `${prefix.trim()} ${shellWord(n)}`).join(" ") : quotePackages(names)));

const names = (xs: string[], max = 10) => xs.slice(0, max).join(", ") + (xs.length > max ? ` and ${xs.length - max} more` : "");
/** The line ticket merge prints before a test run: "tests: affected 3/45 packages (a, b, c) from 7 changed files". */
export function selectionLine(s: Selection): string {
  const n = s.files.length;
  switch (s.kind) {
    case "skip":
      return `tests: skipped, ${s.reason}${n ? ` (${count(n, "file")})` : ""}`;
    case "docs":
      return `tests: docs check (${count(n, "file")})`;
    case "full":
      return `tests: full (${s.reason})`;
    case "affected":
      return `tests: affected ${s.packages.length}/${s.total} packages (${names(s.packages)}) from ${count(n, "changed file")}`;
  }
}
/** The kind in the merge timings line: "tests-pre 2m10s (affected 3/45)". */
export const selectionLabel = (s: Selection) => (s.kind === "affected" ? `affected ${s.packages.length}/${s.total}` : s.kind === "skip" ? "skipped" : s.kind);
/** A selection in the merged / failed event. */
export type SelectionSummary = { kind: SelectionKind; reason: string; files: number; packages?: string[]; total?: number };
export const selectionSummary = (s: Selection): SelectionSummary => ({
  kind: s.kind, reason: s.reason, files: s.files.length, ...(s.kind === "affected" ? { packages: s.packages, total: s.total } : {}),
});
