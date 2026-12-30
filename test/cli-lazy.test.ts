// The CLI loads only the module of the command it runs.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-lazy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = join(import.meta.dir, "..", "src", "cli.ts");
const tracer = join(root, "trace.ts");
const out = join(root, "modules.json");
writeFileSync(tracer, `process.on("exit", () => require("node:fs").writeFileSync(process.env.TRACE_OUT, JSON.stringify(Object.keys(require.cache))));`);

/** The command modules a run of the CLI loaded. */
async function loaded(...args: string[]): Promise<string[]> {
  // outside any repository: `ticket list` fails after its module was loaded, which is all this looks at
  const p = Bun.spawn([process.execPath, "--preload", tracer, cli, ...args], {
    cwd: root,
    stdout: "ignore",
    stderr: "ignore",
    env: { ...process.env, TRACE_OUT: out, VIXTAB_REPO: "", GIT_CEILING_DIRECTORIES: tmpdir() },
  });
  await p.exited;
  const all: string[] = JSON.parse(readFileSync(out, "utf8"));
  return all.flatMap((k) => k.match(/[\\/]src[\\/]commands[\\/](\w+)\.ts$/)?.[1] ?? []).sort();
}

describe("cli loads only the command it runs", () => {
  test("no command module for the version and the command list", async () => {
    expect(await loaded("--version")).toEqual([]);
    expect(await loaded("--help")).toEqual([]);
    expect(await loaded("no-such-command")).toEqual([]);
  }, LIMIT);
  test("ticket list does not load unrelated commands", async () => {
    const m = await loaded("ticket", "list");
    expect(m).toContain("ticket");
    expect(m).not.toContain("remote");
    expect(m).not.toContain("heavy");
  }, LIMIT);
  test("help of one command loads that module", async () => {
    expect(await loaded("help", "lock")).toEqual(["lock"]);
    expect(await loaded("lock", "--help")).toEqual(["lock"]);
  }, LIMIT);
});
