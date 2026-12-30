// Observed dependencies (tests.steps[].observe: true): what each test file, and every process it starts, really loaded and
// read. Experimental and off by default: a use the hooks do not see leaves the file out of the set, and a test that depends on
// it is then skipped wrongly.
//
// A step's test runs start with a small tracer preloaded in every bun process (BUN_OPTIONS "--preload=<tracer>") and every
// node process (NODE_OPTIONS --import=<tracer>), appended to what the variables already hold. The tracer records, per
// process, into its own file of the run's trace folder: modules resolved (Bun.plugin onResolve, node module.registerHooks),
// files read, paths stat'ed and folders listed (node:fs, its promises, Bun.file), and processes started without it — only
// paths inside the worktree, outside .git and node_modules (packages count through the lockfile in the step's inputs). It
// never changes behaviour or output: each hook falls through to the original, and nothing is printed.
//
// Attribution: a run of one test file (one process per file) gives the file in the tracer's settings, inherited by every
// process it starts. A run of several files in one process (bun test runs them one after another) says nothing: the tracer
// switches to a test file when that process resolves it as an entry, passes it to the processes it starts from then on,
// and also notes, for each load and read, the module that asked (import edges, and for reads the module whose top-level code
// is on the stack), so that a file importing a module another file loaded first still gets what that module loaded.
// readTraces turns a run's folder into one observed set per test file, or the reason it has none: then the file keeps the
// static rules (src/core/testcache.ts).
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeAtomic } from "./util.ts";

/** Bumped when the tracer's output changes: a new tracer file, older ones are left alone. */
export const TRACER_VERSION = 1;

/** What a test file used: files read or loaded, paths stat'ed, folders listed (repo-relative, "/"). */
export type ObservedSet = { files: Set<string>; stats: Set<string>; dirs: Set<string> };
/** A test file's trace: its set, or why it has none (the file then keeps the static rules). */
export type UnitTrace = { ok: true; set: ObservedSet } | { ok: false; why: string };

/**
 * The tracer. Written to a file as `(<this function's source>)(VAR, SELF)`, so it must not use anything outside its own body:
 * only globals and process.getBuiltinModule. VAR: the environment variable with its settings (JSON {dir, root, unit});
 * SELF: the tracer file's path.
 */
export function vixtabTracer(VAR: string, SELF: string): void {
  const G = globalThis as any, P = process as any;
  const flag = `__vixtabTrace_${VAR}`;
  if (G[flag]) return;
  G[flag] = true;
  let cfg: any = null;
  try {
    cfg = JSON.parse(P.env[VAR] || "null");
  } catch {}
  if (!cfg || typeof cfg.dir !== "string" || typeof cfg.root !== "string") return;
  const get = (n: string): any => {
    try {
      return typeof P.getBuiltinModule === "function" ? P.getBuiltinModule(n) : null;
    } catch {
      return null;
    }
  };
  const fs = get("node:fs"), path = get("node:path"), url = get("node:url"), cp = get("node:child_process"), mod = get("node:module");
  if (!fs || !path || !url) return;
  const O = { open: fs.openSync, write: fs.writeSync, stat: fs.statSync, real: fs.realpathSync };
  const win = P.platform === "win32", fold = (s: string) => (win ? s.toLowerCase() : s);
  const root = String(path.resolve(cfg.root)).replace(/[\\/]+$/, ""), rootF = fold(root);
  const self = fold(path.resolve(SELF)), MARK = path.basename(SELF);
  const multi = !cfg.unit;
  let unit: string = cfg.unit || "";
  const units: Set<string> = new Set(multi ? String(P.env.VIXTAB_TEST_FILES || "").split("\n").filter(Boolean) : []);

  // ── Output: one file per process, each new line written at once (a killed process loses nothing it saw) ──
  let fd = -1;
  const seen = new Set<string>();
  const emit = (line: string) => {
    if (fd === -2 || seen.has(line)) return;
    seen.add(line);
    try {
      if (fd < 0) {
        fd = O.open.call(fs, path.join(cfg.dir, `${P.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.trace`), "a");
        O.write.call(fs, fd, `#vixtab-trace 1\t${multi ? "multi" : "unit"}\t${P.pid}\t${P.ppid ?? 0}\n`);
      }
      O.write.call(fs, fd, `${line}\n`);
    } catch {
      fd = -2;
    }
  };
  const toPath = (p: any): string | null => {
    if (typeof p === "string") return p.startsWith("file:") ? url.fileURLToPath(p) : p;
    if (p instanceof URL) return p.protocol === "file:" ? url.fileURLToPath(p) : null;
    if (p && ArrayBuffer.isView(p)) return new TextDecoder().decode(p as any);
    return null;
  };
  /** A path inside the worktree, repo-relative ("." = the root); null outside it, in .git or node_modules, or the tracer. */
  const rel = (p: any, base?: string | null): string | null => {
    try {
      const s = toPath(p);
      if (!s || s.includes("\0")) return null;
      const abs = String(path.resolve(base || P.cwd(), s)), f = fold(abs);
      if (f === self) return null;
      if (f !== rootF && !(f.startsWith(rootF) && (f[rootF.length] === "\\" || f[rootF.length] === "/"))) return null;
      const r = abs.slice(root.length + 1).replace(/\\/g, "/") || ".";
      if (r === ".git" || r.startsWith(".git/") || `/${r}/`.includes("/node_modules/")) return null;
      return r;
    } catch {
      return null;
    }
  };
  /** In a process of several test files: the worktree files whose top-level code is on the stack ("a|b"). */
  const FRAME = /^\s*at (?:async )?(?:(.*?) \()?(.*?):\d+:\d+\)?\s*$/;
  const fromStack = (): string => {
    if (!multi) return "";
    const E = Error as any, lim = E.stackTraceLimit, out = new Set<string>();
    try {
      E.stackTraceLimit = 200;
      for (const l of String(new Error().stack || "").split("\n")) {
        const m = FRAME.exec(l);
        if (!m || (m[1] && !m[1].includes("<anonymous>"))) continue;
        const r = rel(m[2]);
        if (r) out.add(r);
      }
    } catch {
    } finally {
      E.stackTraceLimit = lim;
    }
    return [...out].join("|");
  };
  const ev = (k: string, r: string, from: string) => emit(`${k}\t${unit}\t${r}\t${from}`);
  const fsEv = (k: string, p: any) => {
    const r = rel(p);
    if (r) ev(k, r, fromStack());
  };

  // ── Hooks: each wrapper records, then calls the original with the same (or, for a child's settings, adjusted) arguments ──
  // A function is marked by the tracer that wrapped it (flag): the tracer of another project's run, loaded first in the same
  // process (vixtab testing vixtab), has wrapped it too, and both must see the call.
  const wrap = (obj: any, name: string, fix: (a: any[]) => any[] | void, after?: (r: any) => void) => {
    const f = obj?.[name];
    if (typeof f !== "function" || f[flag]) return;
    const w = function (this: any, ...a: any[]) {
      let b = a;
      try {
        b = fix(a) || a;
      } catch {}
      const r = f.apply(this, b);
      if (after) {
        try {
          after(r);
        } catch {}
      }
      return r;
    };
    for (const k of Reflect.ownKeys(f)) {
      if (k === "length" || k === "name" || k === "prototype") continue;
      try {
        Object.defineProperty(w, k, Object.getOwnPropertyDescriptor(f, k)!);
      } catch {}
    }
    try {
      Object.defineProperty(w, "name", { value: f.name });
      Object.defineProperty(w, "length", { value: f.length });
    } catch {}
    (w as any)[flag] = true;
    try {
      obj[name] = w;
    } catch {}
  };
  const reading = (flags: any) => (typeof flags === "string" ? !/^[wa]/.test(flags) : typeof flags === "number" ? (flags & 3) !== 1 : true);
  const fsHooks = (o: any, sync: boolean) => {
    if (!o) return;
    const one = (k: string) => (a: any[]) => fsEv(k, a[0]);
    for (const n of sync ? ["readFileSync", "readFile", "createReadStream"] : ["readFile"]) wrap(o, n, one("r"));
    for (const n of sync ? ["openSync", "open"] : ["open"]) wrap(o, n, (a) => (reading(a[1]) ? fsEv("r", a[0]) : undefined));
    for (const n of sync ? ["existsSync", "exists", "statSync", "stat", "lstatSync", "lstat", "accessSync", "access", "realpathSync", "realpath"] : ["stat", "lstat", "access", "realpath"]) wrap(o, n, one("s"));
    for (const n of sync ? ["readdirSync", "readdir", "opendirSync", "opendir"] : ["readdir", "opendir"]) wrap(o, n, one("d"));
  };
  fsHooks(fs, true);
  fsHooks(fs.promises, false);
  fsHooks(get("node:fs/promises"), false);

  // Processes: what a child runs inside the worktree counts as read; a child that may run JS without the tracer makes the
  // trace incomplete ("x"); a child of a process of several test files gets the current one.
  const JS_EXE = /^(?:bun|bunx|node|nodejs|npx|npm|pnpm|yarn|tsx|ts-node|deno|sh|bash|zsh|dash|cmd|powershell|pwsh|env|cross-env)$/i;
  const exeName = (s: string) => String(path.basename(String(s))).replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
  const isOpts = (x: any) => !!x && typeof x === "object" && !Array.isArray(x);
  const spawned = (exe: string, args: string[], opts: any, shell: boolean): any => {
    const cwd = isOpts(opts) && opts.cwd ? toPath(opts.cwd) : null;
    for (const s of [exe, ...args]) {
      if (typeof s !== "string" || s.length > 4096 || !/[\\/.]/.test(s)) continue;
      const r = rel(s.replace(/^["']|["']$/g, ""), cwd);
      if (!r || r === ".") continue;
      try {
        if (O.stat.call(fs, path.resolve(cwd || P.cwd(), s.replace(/^["']|["']$/g, ""))).isFile()) ev("r", r, fromStack());
      } catch {}
    }
    const e = isOpts(opts) ? opts.env : null;
    if (!isOpts(e)) return undefined; // inherits this process's environment: traced, with the current test file
    const name = exeName(exe).toLowerCase();
    const bunOk = String(e.BUN_OPTIONS ?? "").includes(MARK), nodeOk = String(e.NODE_OPTIONS ?? "").includes(MARK);
    const ok = typeof e[VAR] === "string" && (name === "bun" || name === "bunx" ? bunOk : name === "node" || name === "nodejs" ? nodeOk : bunOk && nodeOk);
    if (!ok) {
      const js = shell || JS_EXE.test(name) || /\.[cm]?[jt]sx?$/i.test(exe) || fold(String(path.resolve(exe))) === fold(String(P.execPath));
      if (js) ev("x", name || "?", "");
      return undefined;
    }
    if (multi && unit) {
      const cur = JSON.stringify({ ...cfg, unit });
      if (e[VAR] !== cur) return { ...opts, env: { ...e, [VAR]: cur } };
    }
    return undefined;
  };
  const cpFix = (kind: "file" | "shell" | "fork") => (a: any[]) => {
    const i = a.findIndex((x, k) => k > 0 && isOpts(x));
    const opts = i > 0 ? a[i] : undefined;
    const list = Array.isArray(a[1]) ? a[1].map(String) : [];
    const words = kind === "shell" ? String(a[0]).trim().split(/\s+/) : [];
    const exe = kind === "fork" ? String(P.execPath) : kind === "shell" ? words[0] || "" : String(a[0]);
    const rest = kind === "fork" ? [String(a[0]), ...list] : kind === "shell" ? words.slice(1) : list;
    const next = spawned(exe, rest, opts, kind === "shell" || !!opts?.shell);
    if (!next) return;
    const b = [...a];
    b[i] = next;
    return b;
  };
  // A child's pid with the current test file: Bun.spawn without `env` gives a child the environment this process started
  // with, not the current one, so its trace is matched to the test file through its pid (or its parent's, through a shell).
  const child = (r: any) => {
    if (typeof r?.pid === "number" && r.pid > 0) ev("c", String(r.pid), "");
  };
  if (cp) {
    for (const n of ["spawn", "spawnSync", "execFile"]) wrap(cp, n, cpFix("file"), child);
    wrap(cp, "execFileSync", cpFix("file"));
    wrap(cp, "exec", cpFix("shell"), child);
    wrap(cp, "execSync", cpFix("shell"));
    wrap(cp, "fork", cpFix("fork"), child);
  }
  const setUnit = (r: string) => {
    unit = r;
    try {
      P.env[VAR] = JSON.stringify({ ...cfg, unit: r });
    } catch {}
  };
  /** A module resolved to `abs`, asked by `importer` (null: an entry — in a process of several test files, maybe one of them). */
  let timed = false;
  const moduleSeen = (abs: string, importer: string | null) => {
    let p = abs;
    if (p.includes("node_modules")) {
      try {
        p = O.real.call(fs, p);
      } catch {}
    }
    const r = rel(p);
    if (!r) return;
    if (multi && !importer && units.has(r)) setUnit(r);
    ev("m", r, importer ? (rel(importer) ?? "") : "");
    // The runner's start cost: how long this process took to get to its first test file (what one more process costs).
    if (!importer && !timed && r === unit) {
      timed = true;
      emit(`t\t${unit}\t${Math.round(Number(P.uptime?.() ?? 0) * 1000)}\t`);
    }
  };
  const B = G.Bun;
  if (B) {
    wrap(B, "file", (a) => fsEv("r", a[0]));
    const bunFix = (a: any[]) => {
      if (Array.isArray(a[0])) {
        const [exe, ...rest] = a[0].map(String);
        const next = spawned(exe, rest, a[1], false);
        if (next) return [a[0], next, ...a.slice(2)];
      } else if (isOpts(a[0]) && Array.isArray(a[0].cmd)) {
        const [exe, ...rest] = a[0].cmd.map(String);
        const next = spawned(exe, rest, a[0], false);
        if (next) return [next, ...a.slice(1)];
      }
    };
    wrap(B, "spawn", bunFix, child);
    wrap(B, "spawnSync", bunFix, child);
    // Bun.resolveSync goes through every plugin, this one and another tracer's: while any tracer resolves, none records (that
    // inner call's importer is not the module that asked).
    const BUSY = "__vixtabTraceResolving";
    try {
      B.plugin({
        name: "vixtab-trace",
        setup(b: any) {
          b.onResolve({ filter: /.*/ }, (a: any) => {
            if (G[BUSY] || /^(?:node|bun):/.test(a.path)) return undefined;
            G[BUSY] = true;
            try {
              const imp = a.importer && path.isAbsolute(a.importer) ? String(a.importer) : null;
              const res = B.resolveSync(a.path, imp ? path.dirname(imp) : P.cwd());
              if (typeof res === "string" && path.isAbsolute(res)) moduleSeen(res, imp);
            } catch {
            } finally {
              G[BUSY] = false;
            }
            return undefined;
          });
        },
      });
    } catch {}
  } else if (mod && typeof mod.registerHooks === "function") {
    try {
      mod.registerHooks({
        resolve(spec: string, ctx: any, next: any) {
          const r = next(spec, ctx);
          try {
            if (r && typeof r.url === "string" && r.url.startsWith("file:")) {
              const imp = typeof ctx?.parentURL === "string" && ctx.parentURL.startsWith("file:") ? url.fileURLToPath(ctx.parentURL) : null;
              moduleSeen(url.fileURLToPath(r.url), imp);
            }
          } catch {}
          return r;
        },
      });
    } catch {}
  }
  try {
    mod?.syncBuiltinESMExports?.();
  } catch {}
}

/** The tracer file of a store and the variable with its settings (one per store, so traced runs of other projects nest). */
export function tracerFor(store: string): { file: string; VAR: string } {
  const id = new Bun.CryptoHasher("sha256").update(store).digest("hex").slice(0, 10);
  const file = join(store, "tracer", `vixtab-trace-${TRACER_VERSION}-${id}.mjs`).replace(/\\/g, "/");
  return { file, VAR: `VIXTAB_TRACE_${id}` };
}

/** Write the tracer file of a store when missing or different; returns it. Throws when it cannot be written. */
export function ensureTracer(store: string): { file: string; VAR: string } {
  const t = tracerFor(store);
  const src = `// Written by vixtab test: traces what this process loads and reads (see src/core/observe.ts).\n(${vixtabTracer.toString()})(${JSON.stringify(t.VAR)}, ${JSON.stringify(t.file)});\n`;
  let cur: string | null = null;
  try {
    cur = readFileSync(t.file, "utf8");
  } catch {}
  if (cur !== src) {
    mkdirSync(join(t.file, ".."), { recursive: true });
    writeAtomic(t.file, src);
  }
  return t;
}

/**
 * The environment of a traced run: the tracer's settings (unit: the one test file of the run, null: several, attributed by
 * the tracer) and the preload appended to BUN_OPTIONS and NODE_OPTIONS (kept as they are when they already load it).
 */
export function traceEnv(t: { file: string; VAR: string }, o: { dir: string; root: string; unit: string | null }, base: Record<string, string | undefined>): Record<string, string> {
  const add = (cur: string | undefined, token: string) => (cur?.includes(basename(t.file)) ? cur : cur?.trim() ? `${cur} ${token}` : token);
  const preload = `--preload=${t.file}`;
  return {
    [t.VAR]: JSON.stringify({ dir: o.dir, root: o.root, unit: o.unit }),
    BUN_OPTIONS: add(base.BUN_OPTIONS, /\s/.test(preload) ? `"${preload}"` : preload),
    NODE_OPTIONS: add(base.NODE_OPTIONS, `--import=${pathToFileURL(t.file).href}`),
  };
}

type Event = { k: string; unit: string; path: string; from: string };
type Proc = { multi: boolean; pid: string; ppid: string; events: Event[] };

/** The trace files of a run's folder, one per traced process. */
function readProcs(dir: string): Proc[] {
  const procs: Proc[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".trace"));
  } catch {}
  for (const n of names) {
    let text = "";
    try {
      text = readFileSync(join(dir, n), "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    const head = /^#vixtab-trace 1\t(multi|unit)\t(\d+)\t(\d+)$/.exec(lines[0] ?? "");
    if (!head) continue;
    const events: Event[] = [];
    for (const l of lines.slice(1)) {
      const [k, unit, p, from] = l.split("\t");
      if (k && p !== undefined) events.push({ k, unit: unit ?? "", path: p, from: from ?? "" });
    }
    procs.push({ multi: head[1] === "multi", pid: head[2], ppid: head[3], events });
  }
  return procs;
}

/**
 * One observed set per test file of a run from its trace folder, and the runner's start cost (the mean time its processes
 * took to reach their first test file; null: not seen). A file has one only when a traced process loaded it as
 * itself (a run whose runner was not traced, or that crashed before it, has none) and no process of it started JS without
 * the tracer. A process started by a test file counts for it (matched by its pid, or its parent's through a shell, when it
 * did not get the file in its settings); what a process did outside any test file (a runner's own start, setup files)
 * counts for every file of the run, except the run's other test files (a runner finding them).
 */
export function readTraces(dir: string, units: string[]): { units: Map<string, UnitTrace>; startMs: number | null } {
  const procs = readProcs(dir);
  const starts = procs.flatMap((p) => p.events.filter((e) => e.k === "t").map((e) => Number(e.path))).filter((x) => Number.isFinite(x) && x >= 0);
  // Which test file started a process: the "c" line of the process that started it, or of a shell in between.
  const started = new Map<string, { unit: string; by: Proc }>();
  for (const p of procs) for (const e of p.events) if (e.k === "c" && !started.has(e.path)) started.set(e.path, { unit: e.unit, by: p });
  const unitOf = (p: Proc, depth = 0): string => {
    const s = started.get(p.pid) ?? started.get(p.ppid);
    if (!s || depth > 32) return "";
    return s.unit || unitOf(s.by, depth + 1);
  };
  // Each process's lines with their test file ("" outside any), and, in a process of several test files, its edges: an
  // importer to what it resolved, a module whose top-level code ran to what it read — a later test file that imports the
  // module gets them, though the module ran only once in that process.
  const views = procs.map((p) => {
    const u = p.multi ? unitOf(p) : "";
    const events = p.events.filter((e) => e.k !== "c" && e.k !== "t").map((e) => (u && !e.unit ? { ...e, unit: u } : e));
    const edges = new Map<string, Event[]>();
    if (p.multi && !u) {
      for (const e of events) {
        if (e.k === "x" || !e.from) continue;
        for (const f of e.from.split("|")) {
          if (!edges.has(f)) edges.set(f, []);
          edges.get(f)!.push(e);
        }
      }
    }
    return { events, edges };
  });
  const all = views.flatMap((v) => v.events);
  const lostAll = all.find((e) => e.unit === "" && e.k === "x");
  const out = new Map<string, UnitTrace>(), unitSet = new Set(units);
  for (const u of units) {
    const own = all.filter((e) => e.unit === u);
    if (!own.some((e) => e.k === "m" && e.path === u)) {
      out.set(u, { ok: false, why: "no traced process loaded it (its runner is not traced, or did not get that far)" });
      continue;
    }
    const lost = own.find((e) => e.k === "x") ?? lostAll;
    if (lost) {
      out.set(u, { ok: false, why: `it started ${lost.path} without the tracer (an environment without it)` });
      continue;
    }
    const set: ObservedSet = { files: new Set(), stats: new Set(), dirs: new Set() };
    for (const v of views) {
      const done = new Set<string>(), queue: string[] = [];
      const add = (e: Event) => {
        if (e.k === "x") return;
        (e.k === "d" ? set.dirs : e.k === "s" ? set.stats : set.files).add(e.path);
        if ((e.k === "m" || e.k === "r") && !done.has(e.path)) done.add(e.path), queue.push(e.path);
      };
      // Outside any test file, a runner finding the run's test files (node --test stats and reads them all) is not a use.
      for (const e of v.events) if (e.unit === u || (e.unit === "" && (e.path === u || !unitSet.has(e.path)))) add(e);
      while (queue.length) for (const e of v.edges.get(queue.pop()!) ?? []) add(e);
    }
    for (const p of set.files) set.stats.delete(p);
    out.set(u, { ok: true, set });
  }
  return { units: out, startMs: starts.length ? Math.round(starts.reduce((a, b) => a + b, 0) / starts.length) : null };
}

// ── Which steps are observed ─────────────────────────────────────────────────────────────────────────────────────────────

/** The runner a step's command starts, as far as the tracer is concerned. */
export type Runner = "bun" | "node" | "vitest" | "jest" | null;

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * The test runner of a command line: `bun test`, `bun <file>`, `node --test`, `node <file>`; a package script (`bun run x`,
 * `npm test`, `npm run x`, `pnpm x`, `yarn x`) by its text in package.json; vitest and jest through npx, bunx, pnpm dlx/exec
 * or yarn. The part of a `&&`/`;`/`|` chain that holds {files} (else the last part) decides. null: unknown.
 */
export function detectRunner(run: string, scripts: Record<string, string> = {}, depth = 0): Runner {
  if (depth > 4) return null;
  const parts = run.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  const part = parts.find((p) => p.includes("{files}")) ?? parts[parts.length - 1] ?? "";
  const w = part.split(/\s+/).filter((x) => !ENV_ASSIGN.test(x));
  const base = (s: string | undefined) => (s ?? "").replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
  const tool = (s: string | undefined): Runner => {
    const b = base(s);
    return b === "vitest" ? "vitest" : b === "jest" ? "jest" : null;
  };
  let [a, b, c] = w;
  if (base(a) === "cross-env" || base(a) === "env") [a, b, c] = w.slice(1);
  const exe = base(a);
  const script = (name: string | undefined) => (name && typeof scripts[name] === "string" ? detectRunner(scripts[name], scripts, depth + 1) : null);
  if (exe === "bun") {
    if (b === "test") return "bun";
    if (b === "x") return tool(c) ?? null;
    if (b === "run") return script(c) ?? (c && /\.[cm]?[jt]sx?$/i.test(c) ? "bun" : null);
    if (b && /\.[cm]?[jt]sx?$/i.test(b)) return "bun";
    return script(b);
  }
  if (exe === "bunx" || exe === "npx") return tool(b === "--bun" ? c : b);
  if (exe === "node" || exe === "nodejs") return w.includes("--test") || (b && /\.[cm]?[jt]sx?$/i.test(b)) ? "node" : null;
  if (exe === "vitest" || exe === "jest") return tool(exe);
  if (exe === "npm") return b === "test" || b === "t" ? script("test") : b === "run" || b === "run-script" ? script(c) : null;
  if (exe === "pnpm" || exe === "yarn") return b === "dlx" || b === "exec" ? tool(c) : b === "run" ? script(c) : (script(b) ?? tool(b));
  return null;
}

/** The scripts of the package.json at the root of a worktree, or of a commit, which `read` gives ({} when there is none). */
export function packageScripts(read: () => string | null): Record<string, string> {
  try {
    const j = JSON.parse(read() ?? "null");
    return j && typeof j.scripts === "object" && j.scripts ? j.scripts : {};
  } catch {
    return {};
  }
}

/**
 * Whether a step's units are observed: only with `observe` true, and never for a step without files. Absent, "auto" and false
 * keep the static rules: the tracer can miss a use, so a project opts in ("auto" is kept for the day it can choose). vitest
 * and jest load test modules through their own loaders, which the tracer cannot see: their files then get no observed set.
 */
export function observedStep(step: { files: string[] | null; run: string; observe?: boolean | "auto" }, scripts: Record<string, string>): { on: boolean; runner: Runner } {
  const runner = detectRunner(step.run, scripts);
  return { on: !!step.files && step.observe === true, runner };
}
