// The import graph of src/: no import cycle, and the merge code loaded only by the commands that merge. In a cycle every file
// reaches every other, so an edit of any of them makes the tests of all of them run. Type-only imports do not count (they are
// gone when the code runs); neither do `await import()`s, which load a module only when that code runs.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "vixtab-imports-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Each .ts file under `dir` and the .ts files it imports statically, as paths relative to `dir` with forward slashes. */
function importsOf(dir: string): Map<string, string[]> {
  const scanner = new Bun.Transpiler({ loader: "ts" });
  const name = (file: string) => relative(dir, file).replace(/\\/g, "/");
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")).sort();
  return new Map(files.map((f) => {
    const found = scanner.scanImports(readFileSync(join(dir, f), "utf8").replace(/^#!.*/, ""));
    const own = found.filter((i) => i.kind === "import-statement" && i.path.startsWith(".") && i.path.endsWith(".ts"));
    return [name(join(dir, f)), own.map((i) => name(resolve(dir, dirname(f), i.path)))];
  }));
}

/** The import cycles, each as "a.ts > b.ts > a.ts" (not every one of a tangle, but none only when there is none). */
function cyclesIn(graph: Map<string, string[]>): string[] {
  const finished = new Set<string>(), path: string[] = [], cycles: string[] = [];
  const walk = (file: string) => {
    const at = path.indexOf(file);
    if (at >= 0) return void cycles.push([...path.slice(at), file].join(" > "));
    if (finished.has(file)) return;
    path.push(file);
    for (const next of graph.get(file) ?? []) walk(next);
    path.pop();
    finished.add(file);
  };
  for (const file of graph.keys()) walk(file);
  return cycles;
}

/** Every file that loading `file` loads. */
function loadedBy(graph: Map<string, string[]>, file: string): Set<string> {
  const seen = new Set<string>(), todo = [file];
  for (let f = todo.pop(); f !== undefined; f = todo.pop()) {
    if (seen.has(f)) continue;
    seen.add(f);
    todo.push(...(graph.get(f) ?? []));
  }
  return seen;
}

describe("imports of src/", () => {
  const src = importsOf(join(import.meta.dir, "..", "src"));

  test("there is no import cycle", () => {
    expect(src.size).toBeGreaterThan(50);
    // A cycle here? Move what both files need into a module of its own that imports neither (as core/format.ts, core/maingit.ts).
    expect(cyclesIn(src)).toEqual([]);
  });

  test("boards, sessions and the ticket command do not load the merge code", () => {
    for (const file of ["core/boardstore.ts", "core/tabs.ts", "core/progress.ts", "core/testcache.ts", "commands/session.ts", "commands/ticket.ts", "commands/wait.ts"]) {
      const loaded = loadedBy(src, file);
      expect(loaded.size, file).toBeGreaterThan(1);
      expect([...loaded].filter((f) => /^core\/(mainline|mergehistory|batch)\.ts$/.test(f)), file).toEqual([]);
    }
  });

  test("the scan finds a cycle, and leaves out type-only and dynamic imports", () => {
    const put = (name: string, text: string) => writeFileSync(join(root, name), text);
    put("a.ts", `#!/usr/bin/env bun\nimport { b } from "./b.ts";\nexport const a = () => b;\n`);
    put("b.ts", `import { c } from "./c.ts";\nexport const b = () => c;\n`);
    put("c.ts", `import type { A } from "./a.ts";\nimport { type B } from "./b.ts";\nexport const c = async (x: A | B) => [x, await import("./a.ts")];\n`);
    expect(cyclesIn(importsOf(root))).toEqual([]);
    put("c.ts", `import { a } from "./a.ts";\nexport const c = () => a;\n`);
    expect(cyclesIn(importsOf(root))).toEqual(["a.ts > b.ts > c.ts > a.ts"]);
    put("c.ts", `export { a } from "./a.ts";\n`);
    expect(cyclesIn(importsOf(root))).toEqual(["a.ts > b.ts > c.ts > a.ts"]);
  });
});
