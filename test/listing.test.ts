// Whoever plans tests lists the files of the worktree as they are at that moment: a listing from before would be a wrong green. Each way in which files change
// between 2 plans is tried here with each kind of change, and what is kept of a file for later plans (its imports).
import { afterAll, beforeAll, describe, expect, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { git as gitOf } from "../src/core/run.ts";
import { Planner, runCachedTests, storeDir } from "../src/core/testcache.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-listing-")), git = gitWith({ set: TESTER }), saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries({ VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined })) (saved[k] = process.env[k]), v === undefined && delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

/** The kinds of change, as the shell makes them in the worktree. */
const CHANGES = { made: "echo 1 > src/new", deleted: "rm src/b", renamed: "mv src/b src/c", changed: "echo 2 > src/b" };
/** What a listing says after each: the files of src, and whether src/b is as it was. */
const AFTER: Record<keyof typeof CHANGES, [string[], boolean]> = { made: [["src/b", "src/new"], true], deleted: [[], false], renamed: [["src/c"], false], changed: [["src/b"], false] };
const KINDS = Object.keys(CHANGES) as (keyof typeof CHANGES)[];

let n = 0;
/** A committed project whose only step does what the file `do` beside the project says, and is keyed on every file. */
function project() {
  const dir = join(root, `p${++n}`), home = `${dir}.vixtab`, script = join(home, "do.sh").replace(/\\/g, "/");
  for (const [p, text] of Object.entries({ [`${dir}/src/b`]: "1\n", [script]: "", [`${home}/vixtab.config.json`]: JSON.stringify({ tests: { steps: [{ name: "all", run: `bash '${script}'` }] } }) })) mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, text);
  git(dir, "init", "-q", "-b", "main"), git(dir, "add", "-A"), git(dir, "commit", "-q", "-m", "init");
  const c = loadConfig(dir), was = new Planner(c, dir).tree.hash("src/b");
  const said = (t = new Planner(c, dir).tree): [string[], boolean] => [t.files.filter((f) => f.startsWith("src/")), t.set.has("src/b") && t.hash("src/b") === was];
  const run = () => runCachedTests(c, dir, { onLine: () => {}, heavy: false, toStderr: true, uncovered: false });
  return { dir, c, said, run, does: (text: string) => writeFileSync(script, text), step: c.tests!.steps[0] };
}
/** How many listings `f` makes. */
async function listings(f: () => unknown): Promise<number> {
  const spawned = spyOn(Bun, "spawnSync");
  try {
    await f();
    return spawned.mock.calls.filter(([cmd]) => (cmd as unknown as string[]).includes("ls-files")).length;
  } finally {
    spawned.mockRestore();
  }
}

describe("the files of the worktree between 2 plans", () => {
  for (const kind of KINDS) {
    test(`a file ${kind} is seen: by a program that VixTab starts, by a person or another process, by a test, and by whoever asks for the runs`, async () => {
      const own = project();
      expect(own.said()).toEqual([["src/b"], true]);
      gitOf(own.dir, "-c", `alias.x=!${CHANGES[kind]}`, "x"); // a setup, a build, a hook
      expect(own.said()).toEqual(AFTER[kind]);

      const person = project();
      expect(person.said()).toEqual([["src/b"], true]);
      const beside = Bun.spawn(["git", "-c", `alias.x=!${CHANGES[kind]}`, "x"], { cwd: person.dir, stdout: "ignore", stderr: "ignore" });
      expect(await beside.exited).toBe(0);
      expect(person.said()).toEqual(AFTER[kind]);

      // By the run itself: it is not green for what it has left, and the next run plans with the files as they are then.
      const tested = project();
      tested.does(`cd '${tested.dir.replace(/\\/g, "/")}' && ${CHANGES[kind]}\n`);
      expect((await tested.run()).code).toBe(0);
      const u = new Planner(tested.c, tested.dir).plan(tested.step).units[0];
      expect([u.green, tested.said()]).toEqual([null, AFTER[kind]]);
      tested.does("");
      const next = await tested.run();
      expect([next.code, next.ran, new Planner(tested.c, tested.dir).plan(tested.step).units[0].key]).toEqual([0, 1, u.key]);
      expect((await tested.run()).cached).toBe(1);

      // In the very moment after a run that had nothing to start: nothing was waited for, nothing was started since its listing.
      const at = project(), b = join(at.dir, "src/b");
      expect([(await at.run()).ran, (await at.run()).ran]).toEqual([1, 0]);
      ({ made: () => writeFileSync(join(at.dir, "src/new"), "1\n"), deleted: () => rmSync(b), renamed: () => renameSync(b, join(at.dir, "src/c")), changed: () => writeFileSync(b, "2\n") })[kind]();
      expect([(await at.run()).ran, at.said()]).toEqual([1, AFTER[kind]]);
    }, 60_000);
  }

  test("a plan, a run and the look after its tests each list them, a run with nothing to do once", async () => {
    const { dir, c, run } = project();
    expect(await listings(run)).toBe(2);
    expect(await listings(run)).toBe(1);
    writeFileSync(join(dir, "src/b"), "2\n");
    expect(await listings(() => (new Planner(c, dir), run()))).toBe(3);
  });

  test("a file that another process changes while the tests run keeps them from being recorded", async () => {
    const { dir, c, run, does, step } = project(), held = join(root, "held"), go = join(root, "go-on");
    const sh = (p: string) => p.replace(/\\/g, "/");
    does(`: > '${sh(held)}'; until [ -e '${sh(go)}' ]; do sleep 0.05; done\n`);
    const r = run();
    await until("the test runs", () => existsSync(held), {});
    writeFileSync(join(dir, "src/b"), "meanwhile\n"), writeFileSync(go, "");
    expect((await r).code).toBe(0);
    expect(new Planner(c, dir).plan(step).units[0].green).toBeNull();
    expect(readFileSync(join(dir, "src/b"), "utf8")).toBe("meanwhile\n");
  });

  /** A project with a test that imports src/a.ts, which imports src/dep.ts; `eol`: how its files end their lines. */
  const importing = (eol = "\n") => {
    const { dir, c } = project(), put = (p: string, text: string) => (mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), text.replaceAll("\n", eol)));
    const before = 'import { dep } from "./dep.ts";\nexport const a = dep;\n';
    put("src/a.ts", before), put("src/dep.ts", "export const dep = 1;\n"), put("test/a.test.ts", 'import { a } from "../src/a.ts";\nconsole.log(a);\n');
    const planner = () => new Planner(c, dir), imports = (pl: Planner) => [...pl.closure("test/a.test.ts").files].sort();
    return { dir, c, put, before, planner, imports, all: ["src/a.ts", "src/dep.ts", "test/a.test.ts"] };
  };

  test("a file saved after it was listed is kept with the imports of what was read: whoever has it as it was misses none", () => {
    for (const committed of [true, false]) {
      const { dir, put, before, planner, imports, all } = importing();
      if (committed) git(dir, "add", "-A"), git(dir, "commit", "-q", "-m", "files");
      const pl = planner();
      pl.tree.hash("src/a.ts");
      put("src/a.ts", "export const a = 1;\n"); // another process, between the listing and the look at its imports
      expect(imports(pl)).toEqual(["src/a.ts", "test/a.test.ts"]);
      pl.save();
      expect(imports(planner())).toEqual(["src/a.ts", "test/a.test.ts"]);
      put("src/a.ts", before);
      expect([committed, imports(planner())]).toEqual([committed, all]);
    }
  });

  test("imports are kept under git's id of the file, also when its lines end with CR LF in the worktree only", () => {
    const { dir, c, planner, imports, all } = importing("\r\n");
    const mine = (...a: string[]) => expect([a[0], gitOf(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a).code]).toEqual([a[0], 0]);
    mine("config", "core.autocrlf", "true"), mine("add", "-A"), mine("commit", "-q", "-m", "files");
    const pl = planner(), kept = () => Object.keys(JSON.parse(readFileSync(join(storeDir(c), "scan-cache.json"), "utf8")).entries).map((k) => k.split(":")[0]).sort();
    expect(imports(pl)).toEqual(all);
    pl.save();
    expect(kept()).toEqual(all.map((p) => git(dir, "rev-parse", `:${p}`).trim()).sort());
  });
});
