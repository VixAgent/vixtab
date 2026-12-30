// The selective merge gate's choice (src/core/select.ts), on in-memory trees: which tests a change needs.
import { describe, expect, test } from "bun:test";
import {
  type SelectConfig, type Tree, classify, dependentsOf, fillPackages, lockedSelection, pnpmPackages, quotePackages, readWorkspace, select,
  selectionLabel, selectionLine, selectionSummary,
} from "../src/core/select.ts";

/** A tree from path → text; folders are the paths' prefixes. */
function tree(files: Record<string, string | object>): Tree {
  const text = Object.fromEntries(Object.entries(files).map(([p, t]) => [p, typeof t === "string" ? t : JSON.stringify(t)]));
  return {
    read: (p) => text[p] ?? null,
    dirs: (p) => {
      const pre = p ? `${p}/` : "";
      return [...new Set(Object.keys(text).filter((f) => f.startsWith(pre)).map((f) => f.slice(pre.length).split("/")).filter((s) => s.length > 1).map((s) => s[0]))];
    },
  };
}

// a ← b ← @s/c ← web (each depends on the one before); d alone; e depends on d through peerDependencies.
const ws = {
  "package.json": { name: "root", private: true, workspaces: ["packages/*", "apps/*"] },
  "packages/a/package.json": { name: "a" },
  "packages/b/package.json": { name: "b", dependencies: { a: "workspace:*", lodash: "^4" } },
  "packages/c/package.json": { name: "@s/c", devDependencies: { b: "*" } },
  "packages/d/package.json": { name: "d" },
  "packages/e/package.json": { name: "e", peerDependencies: { d: "*" } },
  "packages/a/node_modules/x/package.json": { name: "x" },
  "apps/web/package.json": { name: "web", optionalDependencies: { "@s/c": "*" } },
};
const cfg = (more: Partial<SelectConfig> = {}): SelectConfig => ({
  ignore: ["docs/**", "**/*.md"], docs: null, full: ["bun.lock", "package.json"], workspace: "", owners: { "content/**": ["d"] }, affected: null,
  ...more,
});
const T = tree(ws);

describe("select: one change", () => {
  test("only ignored files: skip, or the docs command when set", () => {
    const s = select(cfg(), ["docs/guide/x.md", "NOTES.md"], T);
    expect([s.kind, s.reason, selectionLine(s), selectionLabel(s)]).toEqual(["skip", "docs only", "tests: skipped, docs only (2 files)", "skipped"]);
    const d = select(cfg({ docs: "bun run docs:check" }), ["docs/x.md"], T);
    expect([d.kind, selectionLine(d), selectionLabel(d)]).toEqual(["docs", "tests: docs check (1 file)", "docs"]);
    expect(select(cfg(), [], T)).toMatchObject({ kind: "skip", reason: "no changed files" });
    expect(selectionLine(select(cfg(), [], T))).toBe("tests: skipped, no changed files");
  });

  test("a file in `full` makes it full, whatever else changed (the root package.json only, not a package's)", () => {
    const s = select(cfg(), ["packages/a/x.ts", "bun.lock", "docs/x.md"], T);
    expect([s.kind, selectionLine(s)]).toEqual(["full", "tests: full (bun.lock changed)"]);
    expect(select(cfg(), ["bun.lock", "package.json"], T).reason).toBe("bun.lock and 1 more changed");
    expect(select(cfg(), ["packages/a/package.json"], T).kind).toBe("affected");
  });

  test("a change in package a: a and everything that depends on it, transitively, with their folders", () => {
    const s = select(cfg(), ["packages/a/src/x.ts", "docs/x.md"], T);
    expect(s).toMatchObject({ kind: "affected", packages: ["@s/c", "a", "b", "web"], dirs: ["packages/c", "packages/a", "packages/b", "apps/web"], changed: ["a"], total: 6 });
    expect(selectionLine(s)).toBe("tests: affected 4/6 packages (@s/c, a, b, web) from 2 changed files");
    expect(selectionLabel(s)).toBe("affected 4/6");
    expect(selectionSummary(s)).toEqual({ kind: "affected", reason: "1 changed package and their dependents", files: 2, packages: ["@s/c", "a", "b", "web"], total: 6 });
    // peerDependencies count; a leaf changes alone.
    expect(select(cfg(), ["packages/d/i.ts"], T).packages).toEqual(["d", "e"]);
    expect(select(cfg(), ["apps/web/page.tsx"], T).packages).toEqual(["web"]);
  });

  test("order: an ignored file inside a package counts for the package; an owners glob maps shared files to packages", () => {
    const s = select(cfg(), ["packages/d/README.md"], T);
    expect([s.kind, s.packages]).toEqual(["affected", ["d", "e"]]);
    expect(classify(cfg(), ["packages/d/README.md", "docs/a.md"], T).files).toEqual([
      { file: "docs/a.md", as: "ignore" },
      { file: "packages/d/README.md", as: "package", pkgs: ["d"] },
    ]);
    const o = select(cfg(), ["content/data/x.json"], T);
    expect([o.kind, o.packages, o.changed]).toEqual(["affected", ["d", "e"], ["d"]]);
    // owners comes before ignore, and full before owners.
    expect(select(cfg({ owners: { "docs/**": ["a"] } }), ["docs/x.md"], T).packages).toEqual(["@s/c", "a", "b", "web"]);
    expect(select(cfg({ owners: { "bun.lock": ["a"] } }), ["bun.lock"], T).kind).toBe("full");
  });

  test("a file in the workspace folder but in no package or owners glob, or outside every rule: full, with why", () => {
    expect(select(cfg(), ["tools/build.ts"], T)).toMatchObject({ kind: "full", reason: "no package or owners glob holds tools/build.ts, in the workspace folder" });
    const sub = tree({ "js/package.json": { workspaces: { packages: ["pkgs/*"] } }, "js/pkgs/a/package.json": { name: "a" } });
    const c = cfg({ workspace: "js", owners: {} });
    expect(select(c, ["scripts/x.sh"], sub)).toMatchObject({ kind: "full", reason: "scripts/x.sh matches no full, owners or ignore glob, outside the workspace" });
    expect(select(c, ["js/pkgs/a/x.ts", "docs/a.md"], sub)).toMatchObject({ kind: "affected", packages: ["a"], dirs: ["js/pkgs/a"] });
    expect(select(c, ["js/tsconfig.json"], sub).kind).toBe("full");
    // No workspace: skip, docs or full only.
    const none = cfg({ workspace: null, owners: {} });
    expect(select(none, ["src/x.ts"], T)).toMatchObject({ kind: "full", reason: "src/x.ts matches neither full nor ignore (no workspace set)" });
    expect(select(none, ["docs/x.md"], T).kind).toBe("skip");
  });

  test("a workspace that cannot be read, a bad package.json, an owners name that is no package: full, selection failed", () => {
    const bad = tree({ ...ws, "packages/b/package.json": "{ not json" });
    const s = select(cfg(), ["packages/a/x.ts"], bad);
    expect(s.kind).toBe("full");
    expect(s.reason).toStartWith("selection failed: packages/b/package.json: invalid JSON");
    expect(selectionLine(s)).toStartWith("tests: full (selection failed: ");
    expect(select(cfg(), ["packages/a/x.ts"], tree({ ...ws, "packages/d/package.json": { version: "1" } })).reason).toBe("selection failed: packages/d/package.json has no name");
    expect(select(cfg(), ["packages/a/x.ts"], tree({ ...ws, "package.json": { name: "root" } })).reason).toBe(
      "selection failed: no workspace in the repository root: no workspaces in package.json, no packages in pnpm-workspace.yaml, no [workspace] in Cargo.toml",
    );
    expect(select(cfg(), ["packages/a/x.ts"], tree({ ...ws, "package.json": { workspaces: { nohoist: ["x"] } } })).reason).toBe("selection failed: package.json: workspaces is not a list of patterns");
    expect(select(cfg({ owners: { "content/**": ["d", "zz"] } }), ["packages/a/x.ts"], T).reason).toBe("selection failed: merge.select.owners names zz, not a package of the workspace");
    expect(select(cfg(), ["packages/a/x.ts"], tree({ ...ws, "packages/z/package.json": { name: "a" } })).reason).toContain("2 packages are named a");
    // Even an ignored file inside the workspace folder cannot be told apart from a package's: full.
    expect(select(cfg(), ["docs/x.md"], bad).kind).toBe("full");
    // Files that need no workspace are classified without reading it.
    expect(select(cfg(), ["bun.lock"], bad).reason).toBe("bun.lock changed");
  });
});

describe("workspace reading", () => {
  test("package.json workspaces as a list or { packages }; globs, ** without node_modules, exclusions; nested packages", () => {
    const t = tree({
      "package.json": { workspaces: { packages: ["libs/**", "!libs/old/**", "tools/cli"] } },
      "libs/x/package.json": { name: "x" },
      "libs/x/inner/package.json": { name: "x-inner", dependencies: { x: "1" } },
      "libs/x/node_modules/dep/package.json": { name: "dep" },
      "libs/old/y/package.json": { name: "old" },
      "tools/cli/package.json": { name: "cli", devDependencies: { "x-inner": "1", self: "1" } },
    });
    const pkgs = readWorkspace(t, "");
    expect(pkgs.map((p) => [p.name, p.dir, p.deps])).toEqual([
      ["x", "libs/x", []],
      ["x-inner", "libs/x/inner", ["x"]],
      ["cli", "tools/cli", ["x-inner"]],
    ]);
    const c = cfg({ owners: {} });
    // The deepest package holds a file.
    expect(select(c, ["libs/x/inner/a.ts"], t).changed).toEqual(["x-inner"]);
    expect(select(c, ["libs/x/a.ts"], t).packages).toEqual(["cli", "x", "x-inner"]);
  });

  test("pnpm-workspace.yaml: a plain list (quotes, comments, exclusions); anything else falls back to full", () => {
    expect(pnpmPackages(`# pnpm\npackages:\n  - 'packages/*'\n  - "apps/**" # apps\n\n  - tools/x\n  - '!**/test/**'\ncatalog:\n  react: ^19\n`)).toEqual([
      "packages/*", "apps/**", "tools/x", "!**/test/**",
    ]);
    expect(pnpmPackages("onlyBuiltDependencies:\n  - esbuild\n")).toBeNull();
    expect(() => pnpmPackages("packages: ['a/*']\n")).toThrow("not a plain list");
    expect(() => pnpmPackages("packages:\n  - name: a\n")).toThrow("cannot read the packages entry");
    expect(() => pnpmPackages("packages:\n  - a\n    b\n")).toThrow("cannot read the packages line");
    const t = tree({ "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n", "packages/a/package.json": { name: "a" }, "packages/b/package.json": { name: "b", dependencies: { a: "workspace:^" } } });
    expect(select(cfg({ owners: {} }), ["packages/a/x.ts"], t).packages).toEqual(["a", "b"]);
    const flow = tree({ "pnpm-workspace.yaml": "packages: [packages/*]\n", "packages/a/package.json": { name: "a" } });
    expect(select(cfg({ owners: {} }), ["packages/a/x.ts"], flow)).toMatchObject({ kind: "full", reason: expect.stringContaining("selection failed: pnpm-workspace.yaml") });
    // A pattern may not leave the workspace folder.
    expect(() => readWorkspace(tree({ "package.json": { workspaces: ["../x/*"] } }), "")).toThrow("leaves the workspace folder");
  });

  test("dependents: transitive, cycles are fine", () => {
    const pkgs = [
      { name: "a", dir: "a", deps: ["c"] },
      { name: "b", dir: "b", deps: ["a"] },
      { name: "c", dir: "c", deps: ["b"] },
      { name: "d", dir: "d", deps: [] },
    ];
    expect(dependentsOf(pkgs, ["a"])).toEqual(["a", "b", "c"]);
    expect(dependentsOf(pkgs, ["d"])).toEqual(["d"]);
  });
});

// core ← my-util ← net ← win (path, workspace = true, a renamed dev-dependency, a target-specific build-dependency);
// core ← gen (a member outside crates/); log ← app (a registry dependency that [patch] points at the member).
const toml = (...lines: string[]) => `${lines.join("\n")}\n`;
const cargoWs = {
  "Cargo.toml": toml(
    "[workspace]", 'members = ["crates/*", "tools/gen"]', 'exclude = ["crates/old", "crates/exp-*"]', "",
    "[workspace.dependencies]", 'core = { path = "crates/core" }', 'serde = "1"', "",
    "[patch.crates-io]", 'log = { path = "crates/log" }',
  ),
  "Cargo.lock": "# lock\n",
  "crates/core/Cargo.toml": toml("[package]", 'name = "core"'),
  "crates/util/Cargo.toml": toml("[package]", 'name = "my-util"', "", "[dependencies]", "core.workspace = true", "serde = { workspace = true }"),
  "crates/net/Cargo.toml": toml("[package]", 'name = "net"', "", "[dev-dependencies]", 'u = { path = "../util", package = "my-util" }', 'tokio = "1"'),
  "crates/win/Cargo.toml": toml("[package]", 'name = "win"', "", "[target.'cfg(windows)'.build-dependencies]", 'net = { path = "../net" }'),
  "crates/log/Cargo.toml": toml("[package]", 'name = "log"'),
  "crates/app/Cargo.toml": toml("[package]", 'name = "app"', "", "[dependencies]", 'log = "0.4"'),
  "crates/old/Cargo.toml": toml("[package]", 'name = "old"'),
  "crates/exp-1/Cargo.toml": toml("[package]", 'name = "exp1"'),
  "crates/notes/README.md": "not a crate\n",
  "crates/core/target/debug/x/Cargo.toml": toml("[package]", 'name = "built"'),
  "tools/gen/Cargo.toml": toml("[package]", 'name = "gen"', "", "[dependencies]", 'core = { path = "../../crates/core", version = "0.1" }'),
};
const C = tree(cargoWs);
const rust = (more: Partial<SelectConfig> = {}) => cfg({ full: [], owners: {}, ...more });

describe("Cargo workspaces", () => {
  test("members globs minus exclude; path dependencies of every kind, workspace = true, [patch]; target/ is never a member", () => {
    expect(readWorkspace(C, "").map((p) => [p.name, p.dir, p.deps, p.cargo])).toEqual([
      ["app", "crates/app", ["log"], true],
      ["core", "crates/core", [], true],
      ["log", "crates/log", [], true],
      ["net", "crates/net", ["my-util"], true],
      ["my-util", "crates/util", ["core"], true],
      ["win", "crates/win", ["net"], true],
      ["gen", "tools/gen", ["core"], true],
    ]);
    const s = select(rust(), ["crates/core/src/lib.rs", "docs/x.md"], C);
    expect(s).toMatchObject({ kind: "affected", packages: ["core", "gen", "my-util", "net", "win"], changed: ["core"], total: 7 });
    expect(s.dirs).toEqual(["crates/core", "tools/gen", "crates/util", "crates/net", "crates/win"]);
    expect(selectionLine(s)).toBe("tests: affected 5/7 packages (core, gen, my-util, net, win) from 2 changed files");
    expect(select(rust(), ["crates/log/src/lib.rs"], C).packages).toEqual(["app", "log"]);
    expect(select(rust(), ["crates/win/build.rs", "crates/util/README.md"], C).packages).toEqual(["my-util", "net", "win"]);
    // An excluded crate, a folder without Cargo.toml: in no package, full.
    expect(select(rust(), ["crates/old/src/lib.rs"], C)).toMatchObject({ kind: "full", reason: "no package or owners glob holds crates/old/src/lib.rs, in the workspace folder" });
    expect(select(rust(), ["crates/exp-1/x.rs"], C).kind).toBe("full");
  });

  test("the workspace's Cargo.toml or Cargo.lock ⇒ full, even when ignored or owned; a crate's own Cargo.toml ⇒ that crate", () => {
    expect(select(rust(), ["Cargo.lock", "crates/core/x.rs"], C)).toMatchObject({ kind: "full", reason: "Cargo.lock changed" });
    expect(select(rust({ ignore: ["*.toml"], owners: { "Cargo.toml": ["core"] } }), ["Cargo.toml"], C).reason).toBe("Cargo.toml changed");
    expect(select(rust(), ["crates/app/Cargo.toml"], C).packages).toEqual(["app"]);
    // In a sub-folder workspace: its own Cargo.toml / Cargo.lock; workspace.dependencies paths are relative to it.
    const sub = tree(Object.fromEntries(Object.entries(cargoWs).map(([p, t]) => [`rust/${p}`, t])));
    const r = rust({ workspace: "rust" });
    expect(select(r, ["rust/Cargo.lock"], sub)).toMatchObject({ kind: "full", reason: "rust/Cargo.lock changed" });
    expect(select(r, ["rust/crates/core/a.rs"], sub)).toMatchObject({ kind: "affected", packages: ["core", "gen", "my-util", "net", "win"], dirs: ["rust/crates/core", "rust/tools/gen", "rust/crates/util", "rust/crates/net", "rust/crates/win"] });
  });

  test("a root [package]: in the graph as a dependent, but its folder holds no file (full)", () => {
    const t = tree({
      "Cargo.toml": toml("[package]", 'name = "cli"', "", "[workspace]", 'members = ["crates/*"]', "", "[dependencies]", 'core = { path = "crates/core" }'),
      "crates/core/Cargo.toml": toml("[package]", 'name = "core"'),
      "crates/other/Cargo.toml": toml("[package]", 'name = "other"'),
    });
    expect(select(rust(), ["crates/core/lib.rs"], t)).toMatchObject({ kind: "affected", packages: ["cli", "core"], dirs: ["", "crates/core"], total: 3 });
    expect(select(rust(), ["crates/other/lib.rs"], t).packages).toEqual(["other"]);
    expect(select(rust(), ["src/main.rs"], t)).toMatchObject({ kind: "full", reason: "no package or owners glob holds src/main.rs, in the workspace folder" });
  });

  test("a folder with package.json workspaces and a Cargo workspace: both graphs; a name in both ⇒ full", () => {
    const mixed = {
      "package.json": { private: true, workspaces: ["packages/*", "crates/bind"] },
      "packages/ui/package.json": { name: "ui" },
      // web's npm dependency "engine" is not the crate engine: no edge across the graphs.
      "packages/web/package.json": { name: "web", dependencies: { ui: "workspace:*", engine: "^1" } },
      "crates/bind/package.json": { name: "bind" },
      "Cargo.toml": toml("[workspace]", 'members = ["crates/*"]'),
      "crates/engine/Cargo.toml": toml("[package]", 'name = "engine"'),
      "crates/bind/Cargo.toml": toml("[package]", 'name = "bind-rs"', "[dependencies]", 'engine = { path = "../engine" }'),
    };
    const m = tree(mixed);
    expect(readWorkspace(m, "").map((p) => [p.name, !!p.cargo])).toEqual([["bind", false], ["ui", false], ["web", false], ["bind-rs", true], ["engine", true]]);
    expect(select(rust(), ["packages/ui/a.ts", "crates/engine/src/lib.rs"], m)).toMatchObject({ kind: "affected", packages: ["bind-rs", "engine", "ui", "web"], total: 5 });
    expect(select(rust(), ["crates/engine/src/lib.rs"], m).packages).toEqual(["bind-rs", "engine"]);
    // A folder that is a package and a crate: a file there counts for both.
    expect(classify(rust(), ["crates/bind/src/lib.rs"], m).files).toEqual([{ file: "crates/bind/src/lib.rs", as: "package", pkgs: ["bind", "bind-rs"] }]);
    // A package.json without workspaces next to a Cargo workspace: the crates alone.
    const onlyCargo = tree({ ...mixed, "package.json": { name: "tools", private: true } });
    expect(select(rust(), ["crates/engine/src/lib.rs"], onlyCargo)).toMatchObject({ packages: ["bind-rs", "engine"], total: 2 });
    const clash = tree({ ...mixed, "packages/ui/package.json": { name: "engine" } });
    expect(select(rust(), ["packages/ui/a.ts"], clash)).toMatchObject({ kind: "full", reason: "selection failed: a package.json package and a Cargo crate are both named engine" });
  });

  test("bad TOML, a member without a name, a missing workspace dependency, no workspace at all: full, selection failed", () => {
    const failed = (files: Record<string, string | object>, changed = "crates/core/x.rs") => select(rust(), [changed], tree({ ...cargoWs, ...files })).reason;
    expect(failed({ "Cargo.toml": "[workspace\nmembers = [" })).toStartWith("selection failed: Cargo.toml: invalid TOML (");
    expect(failed({ "crates/net/Cargo.toml": "[package]\nname = " })).toStartWith("selection failed: crates/net/Cargo.toml: invalid TOML (");
    expect(failed({ "crates/net/Cargo.toml": toml("[lib]", 'path = "x.rs"') })).toBe("selection failed: crates/net/Cargo.toml has no [package] name");
    expect(failed({ "crates/net/Cargo.toml": toml("[package]", 'name = "core"') })).toBe("selection failed: 2 Cargo packages are named core: crates/core and crates/net");
    expect(failed({ "crates/net/Cargo.toml": toml("[package]", 'name = "net"', "[dependencies]", "rand.workspace = true") })).toBe(
      "selection failed: crates/net/Cargo.toml: rand has workspace = true, but Cargo.toml has no workspace.dependencies.rand",
    );
    expect(failed({ "Cargo.toml": toml("[workspace]", 'members = "crates/*"') })).toBe("selection failed: Cargo.toml: workspace.members is not a list of strings");
    expect(failed({ "crates/net/Cargo.toml": toml("dependencies = 3", "[package]", 'name = "net"') })).toBe("selection failed: crates/net/Cargo.toml: dependencies is not a table");
    expect(failed({ "Cargo.toml": toml("[workspace]", 'members = ["../x/*"]') })).toBe("selection failed: the Cargo workspace member '../x/*' leaves the workspace folder");
    // A Cargo.toml without [workspace] (a single crate) is no workspace.
    expect(select(rust(), ["src/lib.rs"], tree({ "Cargo.toml": toml("[package]", 'name = "one"') })).reason).toBe(
      "selection failed: no workspace in the repository root: no workspaces in package.json, no packages in pnpm-workspace.yaml, no [workspace] in Cargo.toml",
    );
  });
});

describe("the locked re-run", () => {
  const pre = select(cfg(), ["packages/d/x.ts"], T); // d, e

  test("main moved only in ignored files: skip — also after a full pre; not when the branch itself moved", () => {
    const s = lockedSelection(cfg(), pre, ["packages/d/x.ts"], ["docs/a.md", "CHANGES.md"], false, T);
    expect([s.kind, s.reason, selectionLine(s)]).toEqual(["skip", "main moved only in ignored files", "tests: skipped, main moved only in ignored files (2 files)"]);
    const full = select(cfg(), ["bun.lock"], T);
    expect(lockedSelection(cfg(), full, ["bun.lock"], ["docs/a.md"], false, T).kind).toBe("skip");
    expect(lockedSelection(cfg(), pre, ["packages/d/x.ts"], ["docs/a.md"], true, T)).toMatchObject({ kind: "affected", packages: ["d", "e"] });
  });

  test("main touched a package (an ignored file inside one, an owners glob): the union of both changes", () => {
    expect(lockedSelection(cfg(), pre, ["packages/d/x.ts"], ["packages/a/README.md"], false, T).packages).toEqual(["@s/c", "a", "b", "d", "e", "web"]);
    expect(lockedSelection(cfg(), pre, ["packages/d/x.ts"], ["apps/web/x.ts"], false, T)).toMatchObject({ kind: "affected", packages: ["d", "e", "web"] });
    expect(lockedSelection(cfg(), pre, ["packages/d/x.ts"], ["content/x.json"], false, T).packages).toEqual(["d", "e"]);
    expect(lockedSelection(cfg(), pre, ["packages/d/x.ts"], ["bun.lock"], false, T).kind).toBe("full");
    // A docs-only ticket after main moved in code: what main's change needs.
    const docs = select(cfg(), ["docs/a.md"], T);
    expect(lockedSelection(cfg(), docs, ["docs/a.md"], ["packages/d/y.ts"], false, T).packages).toEqual(["d", "e"]);
    // A full pre that main moved in code stays full, with its reason.
    const forced = { ...pre, kind: "full" as const, reason: "--full", packages: [], dirs: [] };
    expect(lockedSelection(cfg(), forced, ["packages/d/x.ts"], ["packages/a/y.ts"], false, T)).toMatchObject({ kind: "full", reason: "--full" });
  });
});

test("{packages}: the names, shell-quoted only where needed; {packages:<prefix>}: each name after the prefix", () => {
  expect(quotePackages(["a", "@s/c", "x y", "it's"])).toBe(`a @s/c 'x y' 'it'\\''s'`);
  expect(quotePackages([])).toBe("");
  const names = ["a", "@s/c", "x y"];
  expect(fillPackages("cargo test {packages:-p} && bun run t {packages}", names)).toBe("cargo test -p a -p @s/c -p 'x y' && bun run t a @s/c 'x y'");
  expect(fillPackages("x {packages:--package} {packages: --filter } {packages:} $1 $$", ["a", "b"])).toBe("x --package a --package b --filter a --filter b a b $1 $$");
  expect(fillPackages("no placeholder", names)).toBe("no placeholder");
});
