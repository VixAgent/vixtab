// The tests of this project print no summary of the test runs they start (test/quiet.ts): else a red run of the suite counts more
// failures than its report holds, and its green files run again.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseStepLine } from "../src/core/progress.ts";
import { DEFAULT_RETRY, OutputWatch, timeoutRegex } from "../src/core/retry.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-quiet-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a red run of several files prints 1 summary, its own; the output of what a red test started is there with a prefix, that of a green one is not", () => {
  const from = (f: string) => JSON.stringify(join(import.meta.dir, f));
  writeFileSync(join(root, "a.test.ts"), `import { runBounded } from ${from("../src/core/run.ts")};
import { test } from ${from("quiet.ts")};
const run = (name: string, capture = true) => runBounded([process.execPath, "-e", \`console.log("\${name}\\\\n 1 pass\\\\n 3 fail"); console.error(" 1 error")\`], ${JSON.stringify(root)}, process.env, false, 0, {}, undefined, capture ? { capture: () => {} } : {});
test("green", async () => void (await run("of green")));
test("not piped by itself", async () => void (await run("of the third", false)));
test("red", async () => { await run("of red"); throw new Error("red"); });
test("says green", () => console.log("::vixtab-step-done said-by-green 1.0 ok"));
test("says red", () => { console.log("::vixtab-step-done said-by-red 1.0 fail"); throw new Error("red"); });
test("never ends", async () => { await run("of the last"); await new Promise(() => {}); }, 3000);
`);
  // The next files of the same process: the last test of b never ends, and c prints for itself.
  writeFileSync(join(root, "b.test.ts"), `import { runBounded } from ${from("../src/core/run.ts")};
import { test } from ${from("quiet.ts")};
test("never ends either", async () => { await runBounded([process.execPath, "-e", "console.log('of b\\\\n 4 fail')"], ${JSON.stringify(root)}, process.env, false, 0, {}, undefined, { capture: () => {} }); await new Promise(() => {}); }, 3000);
`);
  writeFileSync(join(root, "c.test.ts"), 'import { test } from "bun:test";\ntest("c", () => void process.stdout.write("of c itself\\n"));\n');
  const r = Bun.spawnSync([process.execPath, "test", "./a.test.ts", "./b.test.ts", "./c.test.ts"], { cwd: root, env: { ...process.env, CLAUDECODE: undefined }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const text = `${r.stdout}${r.stderr}`, w = new OutputWatch(timeoutRegex(DEFAULT_RETRY));
  for (const l of text.split("\n")) w.push(l);
  expect([r.exitCode, w.failures(), w.summed(), w.errors()]).toEqual([1, 4, false, []]);
  // Its lines too, but for those of this file that bun shows around the error.
  const steps = text.split("\n").map((l) => l.trimEnd()).filter((l) => l.includes("::vixtab-step") && !l.includes("test("));
  expect([steps, steps.filter((l) => parseStepLine(l))]).toEqual([["  | ::vixtab-step-done said-by-red 1.0 fail"], []]);
  expect(["of green", "of the third", "of red", "of the last", "of b"].map((x) => text.includes(`  | ${x}`))).toEqual([false, false, true, true, true]);
  expect(text).toMatch(/^of c itself\r?$/m);
  expect(text).toMatch(/^ {2}\|  3 fail\r?$/m);
}, LIMIT);

test("every test file that runs tests in its own process takes `test` from quiet.ts", () => {
  const files = [...new Bun.Glob("*.test.ts").scanSync({ cwd: import.meta.dir })].filter((f) => f !== "quiet.test.ts");
  const loud = files.filter((f) => {
    const text = readFileSync(join(import.meta.dir, f), "utf8");
    return /\b(runCachedTests|askUnits)\(/.test(text) && !text.includes('import { test } from "./quiet.ts";');
  });
  expect(loud).toEqual([]);
});
