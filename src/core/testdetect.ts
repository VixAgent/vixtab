// Which test runner a project uses, and the `tests` steps vixtab init writes for it (vixtab doctor suggests the same ones to a
// config without steps). Read-only: the repository's file list, its root package.json, Cargo.toml and runner configs, and the
// test files' text; no runner is started.
//
// - bun: the "test" script runs `bun test`, or a bun lockfile and nothing that names another runner.
// - vitest: the "test" script runs it, or package.json depends on it. Started through the package manager of the lockfile:
//   steps run in bash, without node_modules/.bin on PATH.
// - cargo: a Cargo.toml at the root. `cargo test` takes no file list, so the step is one unit (no files, no split), and it has
//   no inputs: every file of the repository counts, since crates read files from anywhere (include_str!, fixtures).
// - anything else (jest, mocha, a script that hides its runner, no test files yet): no step, and `none` says why. A wrong step
//   would be the merge gate, so a doubt means no step.
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { Config } from "./config.ts";
import { Tree } from "./testcache.ts";
import { native } from "./util.ts";

/** A step as written in vixtab.config.json. */
export type DetectedStep = { name: string; run: string; files?: string[]; inputs?: string[]; split?: "auto" };
export type TestDetection = {
  /** Each step with what it was detected from ("bun (bun.lock, 12 test files)"). */
  found: { step: DetectedStep; from: string }[];
  /** Why the project's (JS) tests got no step; null when they have one, or when there is only a Cargo project. */
  none: string | null;
};

const LOCKS = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json", "npm-shrinkwrap.json"];
/** How the package manager of a lockfile starts a program of node_modules/.bin (default: npx). */
const EXEC: Record<string, string> = { "bun.lock": "bunx", "bun.lockb": "bunx", "pnpm-lock.yaml": "pnpm exec", "yarn.lock": "yarn" };
/** The "setup" vixtab init writes for a lockfile: installs exactly what it locks, so a new worktree stays clean. */
const INSTALL: Record<string, string> = {
  "bun.lock": "bun install --frozen-lockfile",
  "bun.lockb": "bun install --frozen-lockfile",
  "pnpm-lock.yaml": "pnpm install --frozen-lockfile",
  "yarn.lock": "yarn install --frozen-lockfile",
  "package-lock.json": "npm ci",
  "npm-shrinkwrap.json": "npm ci",
};
const TSCONFIG = /^tsconfig[\w.-]*\.json$/;
const VITEST_CONFIG = /^(?:vite|vitest)\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/;
/** The test files each runner looks for by default; group 1 is the part a glob keeps (".test.ts"). */
const TEST_FILE = { bun: /[^/]([._](?:test|spec)\.[cm]?[jt]sx?)$/, vitest: /[^/](\.(?:test|spec)\.[cm]?[jt]sx?)$/ };
/** Runners by the command that starts them in a script. */
const IN_SCRIPT: [string, RegExp][] = [
  ["bun", /\bbun(?:\s+--?\S+)*\s+test(?![\w:.-])/],
  ["vitest", /\bvitest\b/],
  ["node --test", /\bnode\b[^&|;]*\s--test\b/],
  ...["jest", "mocha", "ava", "jasmine", "karma", "tap"].map((r): [string, RegExp] => [r, new RegExp(`(?<![\\w./@-])${r}(?![\\w./-])`)]),
];
const PLAYWRIGHT = /["']@playwright\/test["']/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (n: number) => `${n} test file${n === 1 ? "" : "s"}`;

/** The install command for the lockfile at the repository root, and that lockfile; null without one (Cargo needs none). */
export function detectSetup(tree: Pick<Tree, "set">): { run: string; from: string } | null {
  const lock = LOCKS.find((l) => tree.set.has(l));
  return lock ? { run: INSTALL[lock], from: lock } : null;
}

/** The steps for the tests of the repository at `root` (its tracked and untracked-not-ignored files). */
export function detectTests(root: string, tree: Pick<Tree, "files" | "set"> = new Tree(root)): TestDetection {
  const text = (p: string) => {
    try {
      return readFileSync(join(root, p), "utf8");
    } catch {
      return "";
    }
  };
  const js = detectJs(tree, text), cargo = tree.set.has("Cargo.toml") ? cargoStep(text("Cargo.toml")) : null;
  const found = [js.found, cargo].filter((x) => x !== null);
  return { found, none: js.found || (cargo && !js.none) ? null : js.none ?? "no bun, vitest or cargo tests found" };
}

function cargoStep(toml: string): TestDetection["found"][number] {
  let workspace = false;
  try {
    workspace = isObj((Bun.TOML.parse(toml) as Record<string, unknown>).workspace);
  } catch {} // cargo will say what is wrong with it
  return { step: { name: "cargo", run: workspace ? "cargo test --workspace" : "cargo test" }, from: `cargo (Cargo.toml${workspace ? ", a workspace" : ""})` };
}

function detectJs(tree: Pick<Tree, "files" | "set">, text: (p: string) => string): { found: TestDetection["found"][number] | null; none: string | null } {
  const no = (none: string | null) => ({ found: null, none });
  let pkg: Record<string, unknown> = {};
  if (tree.set.has("package.json"))
    try {
      const p = JSON.parse(text("package.json"));
      if (isObj(p)) pkg = p;
    } catch {
      return no("package.json: invalid JSON");
    }
  const obj = (k: string) => (isObj(pkg[k]) ? (pkg[k] as Record<string, unknown>) : {});
  const raw = obj("scripts").test, script = typeof raw === "string" && !/no test specified/.test(raw) ? raw.trim() : "";
  const deps = { ...obj("dependencies"), ...obj("devDependencies") }, lock = LOCKS.find((l) => tree.set.has(l));
  const named = IN_SCRIPT.filter(([, re]) => re.test(script)).map(([r]) => r), says = `package.json runs "${script}"`;
  if (named.length > 1) return no(`${named.join(" and ")} in one script: ${says}`);
  // The script decides, then the dependencies; a script that names no runner ("turbo run test") leaves bun a guess: no step.
  const runner = named[0] ?? ["vitest", "jest", "mocha", "ava", "jasmine", "karma", "tap"].find((r) => r in deps);
  if (!runner && script) return no(`${says}, which names no runner`);
  if (!runner && !lock?.startsWith("bun.")) return no(null);
  if (runner && runner !== "bun" && runner !== "vitest") return no(`${runner} (package.json)`);

  const kind = runner === "vitest" ? "vitest" : "bun", configs = tree.files.filter((p) => (kind === "bun" ? p === "bunfig.toml" : VITEST_CONFIG.test(p)));
  let base = "";
  if (kind === "bun" && configs.length)
    try {
      const t = (Bun.TOML.parse(text("bunfig.toml")) as { test?: { root?: unknown } }).test?.root; // where bun test looks for tests
      if (typeof t === "string") base = posix.join(t, "/").replace(/^(?:\.?\/)+/, "");
    } catch {}
  const all = tree.files.filter((p) => TEST_FILE[kind].test(p) && p.startsWith(base) && !/(?:^|\/)node_modules\//.test(p));
  const e2e = new Set(all.filter((p) => PLAYWRIGHT.test(text(p)))); // *.spec.ts too, but only Playwright can run them
  const own = all.filter((p) => !e2e.has(p));
  if (!own.length) return no(`${kind}, but no test files yet`);
  const files = [...new Set(own.map((p) => `${base}**/*${TEST_FILE[kind].exec(p)![1]}`))].sort();

  // The files that change every test's result without being imported: the lockfile, the configs, the files the runner's configs
  // name (bunfig's preload, vitest's setupFiles), the snapshots.
  const helpers = configs.flatMap((p) => [...text(p).matchAll(/["'`]([^"'`\n]+)["'`]/g)].map((m) => posix.normalize(m[1]))).filter((p) => tree.set.has(p));
  const inputs = [...new Set([...(lock ? [lock] : []), ...tree.files.filter((p) => p === "package.json" || TSCONFIG.test(p)), ...configs, ...helpers])];
  if (tree.files.some((p) => /(?:^|\/)__snapshots__\//.test(p))) inputs.push("**/__snapshots__/**");
  const run = kind === "bun"
    ? "bun test --reporter=junit --reporter-outfile={report} {files}"
    : `${EXEC[lock ?? ""] ?? "npx"} vitest run --reporter=default --reporter=junit --outputFile={report} {files}`; // default: what failed, and the progress
  const from = [named.length ? says : kind === "bun" ? lock! : "package.json", count(own.length), ...(e2e.size ? [`${count(e2e.size)} of Playwright left out`] : [])];
  return { found: { step: { name: "unit", run, files: [...files, ...without(all, e2e)], inputs, split: "auto" }, from: `${kind} (${from.join(", ")})` }, none: null };
}

/** "!" globs that leave `out` of `all`: the topmost folder that holds only such files, else the file. */
function without(all: string[], out: Set<string>): string[] {
  const globs = [...out].map((f) => {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = `${parts.slice(0, i).join("/")}/`;
      if (all.every((p) => !p.startsWith(dir) || out.has(p))) return `!${dir}**`;
    }
    return `!${f}`;
  });
  return [...new Set(globs)].sort();
}

/** What vixtab init prints about the tests: a line per step and what it was detected from, or why there is none and how to add one. */
export function detectionLines(d: TestDetection): string[] {
  const out = d.found.flatMap(({ step, from }) => [`  tests  : ${from} ⇒ step "${step.name}": vixtab test and the merge gate run it`, `  step   : ${JSON.stringify(step)}`]);
  if (d.none) out.push(`  tests  : no step written (${d.none}); to add one to the config: "tests": { "steps": [{ "name": "unit", "run": "<test command>" }] } (README: Incremental tests)`);
  return out;
}

/**
 * vixtab doctor's hint for a config without `tests`: the steps vixtab init would write, null when it has steps, there is no
 * config file (vixtab init will write one) or nothing was detected. `tests` replaces the "test" command, so the fix names it.
 */
export function stepsHint(c: Pick<Config, "repo" | "configFile" | "test" | "tests">, tree?: Tree): { detail: string; fix: string } | null {
  if (c.tests || !c.configFile) return null;
  const { found } = detectTests(c.repo, tree);
  if (!found.length) return null;
  return {
    detail: `no "tests" steps, so ${c.test ? "any change runs all the tests again" : "the merge gate has no default"}; vixtab init would write ${found.map((f) => JSON.stringify(f.step)).join(", ")} for ${found.map((f) => f.from).join(" and ")}`,
    fix: `add "tests": { "steps": [ … ] } with ${found.length > 1 ? "them" : "it"} to ${native(c.configFile)}${c.test ? ` (it replaces "test": ${JSON.stringify(c.test)}: keep what else that runs as steps of its own)` : ""}`,
  };
}
