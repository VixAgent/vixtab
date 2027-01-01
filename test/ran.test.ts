// What a worktree notes of the steps that ran in it (src/core/ran.ts), with 2 runs in 1 worktree: a build of which only a half is there is never taken for one that
// is here. What is lost costs a run.
import { afterAll, describe, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { forgetRan, ranEnds, ranGreen, ranIn, ranNot, ranStarts, tookHere, tookIn } from "../src/core/ran.ts";
import { gitDirs } from "../src/core/run.ts";
import { runCachedTests } from "../src/core/testcache.ts";
import { IS_WIN, fileHooks } from "../src/core/util.ts";
import { TESTER, gitWith } from "./git.ts";
import { hold } from "./hold.ts";
import { test } from "./quiet.ts";
import { STAY } from "./temp.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-ran-")), git = gitWith({ set: TESTER }), rename = fileHooks.rename;
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = join(import.meta.dir, "../src/cli.ts"), env = { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_VERIFY: "0" };
/** app: writes dist/app from src.txt, and is red after that while src.txt says so. uses: red unless dist/app is what src.txt says. */
const STEP = `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const src = readFileSync("src.txt", "utf8"), [name] = process.argv.slice(2);
appendFileSync(process.env.TC_LOG, name + "\\n");
if (name === "app") { mkdirSync("dist", { recursive: true }); writeFileSync("dist/app", src); if (src.includes("red")) process.exit(1); }
if (name === "uses" && readFileSync("dist/app", "utf8").includes("red") !== src.includes("red")) process.exit(1);
`;
let n = 0;
function repo() {
  const dir = join(root, `r${++n}`), home = `${dir}.vixtab`, log = join(root, `r${n}.log`);
  const step = (name: string, inputs: string[], after: string[]) => ({ name, run: `bun step.mjs ${name}`, inputs, after });
  for (const [p, text] of Object.entries({ "step.mjs": STEP, "src.txt": "good\n", "lint.txt": "1\n", "uses.txt": "1\n", ".gitignore": "dist/\n" })) mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), text);
  mkdirSync(home);
  writeFileSync(join(home, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 4, mem: "512M" }, tests: { testFiles: [], steps: [step("app", ["src.txt"], []), step("lint", ["lint.txt"], []), step("uses", ["src.txt", "uses.txt"], ["app"])] } }));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  writeFileSync(log, "");
  const c = loadConfig(dir), run = async (step?: string) => (await runCachedTests(c, dir, { onLine: () => {}, heavy: false, env: { TC_LOG: log }, step })).code;
  const ran = () => ((x) => (writeFileSync(log, ""), x))(readFileSync(log, "utf8").split("\n").filter(Boolean));
  return { dir, log, run, ran, put: (p: string, text: string) => writeFileSync(join(dir, p), text) };
}

describe("2 runs in 1 worktree", () => {
  test("a build starts and is red while another step notes that it is green: what the build has left is not here", async () => {
    const r = repo();
    expect([await r.run(), r.ran()]).toEqual([0, ["app", "lint", "uses"]]);
    r.put("src.txt", "red\n");
    r.put("lint.txt", "2\n");
    let other: number | null = null;
    fileHooks.rename = (from, to) => {
      // Another process runs the build, from its start to its end, right before this one's note is there.
      if (other === null && /[\\/]vixtab[\\/]ran/.test(to)) other = Bun.spawnSync([process.execPath, cli, "test", "--step", "app"], { cwd: r.dir, env: { ...process.env, ...env, TC_LOG: r.log } }).exitCode;
      rename(from, to);
    };
    try {
      expect(await r.run("lint")).toBe(0);
    } finally {
      fileHooks.rename = rename;
    }
    expect([other, r.ran().sort(), readFileSync(join(r.dir, "dist/app"), "utf8")]).toEqual([1, ["app", "lint"], "red\n"] as never);
    r.put("src.txt", "good\n");
    r.put("uses.txt", "2\n");
    expect([await r.run("uses"), r.ran(), existsSync(join(r.dir, "dist/app")) && readFileSync(join(r.dir, "dist/app"), "utf8")]).toEqual([0, ["app", "uses"], "good\n"]);
  }, LIMIT);

  test("the same build twice at once: what the first to end has made is not known to be here, whichever ends last, also when that one is stopped", async () => {
    const r = repo(), W = r.dir, other = join(root, "other.ts"), lib = JSON.stringify(join(import.meta.dir, "../src/core/ran.ts"));
    // Another process: "s" starts the build, "g" ends it green, "r" red.
    writeFileSync(other, `import { ranEnds, ranGreen, ranStarts } from ${lib};
const [W] = process.argv.slice(2);
for await (const l of console) (l === "s" ? ranStarts(W, "app") : l === "g" ? (ranGreen(W, "app", "theirs"), ranEnds(W)) : ranEnds(W), console.log(l));
`);
    const start = () => {
      const p = Bun.spawn([process.execPath, other, W], { stdin: "pipe", stdout: "pipe", stderr: "inherit" }), out = p.stdout.getReader();
      return { p, say: async (l: string) => (p.stdin.write(`${l}\n`), await p.stdin.flush(), void (await out.read())) };
    };
    const now = () => ranIn(W).app, ours = (key?: string) => (key ? ranGreen(W, "app", key) : ranStarts(W, "app"));
    const said: unknown[] = [];
    for (const [last, first] of [["g", true], ["r", true], ["stopped", true], ["g", false], ["r", false]] as const) {
      const o = start(), end = () => (ours("ours"), ranEnds(W));
      ours();
      await o.say("s");
      if (first) end();
      said.push([last, now()]); // the other one still writes
      if (last === "stopped") o.p.kill();
      else await o.say(last);
      if (!first) end();
      o.p.stdin.end();
      await o.p.exited;
      said.push(now());
      // The next run alone: known again.
      ours();
      ours("alone");
      ranEnds(W);
      said.push(now());
    }
    expect(said).toEqual(["g", "r", "stopped", "g", "r"].flatMap((x) => [[x, undefined], undefined, "alone"]));
  }, LIMIT);

  test("a note that cannot be read is that of a run under way as long as its process is there, and goes after that", async () => {
    const r = repo(), W = r.dir, dir = join(W, ".git/vixtab/ran"), p = Bun.spawn([process.execPath, "-e", STAY], { stdio: ["ignore", "ignore", "ignore"] });
    const build = () => (ranStarts(W, "app"), ranGreen(W, "app", "key"), ranEnds(W), ranIn(W).app);
    expect(build()).toBe("key");
    writeFileSync(join(dir, `${readdirSync(dir)[0].split(".")[0]}.${p.pid}-1`), "");
    expect(build()).toBeUndefined();
    p.kill(); // the test's own child
    await p.exited;
    expect([build(), readdirSync(dir).length]).toEqual(["key", 1]);
  }, LIMIT);

  test("a note of an older vixtab is there: it may have run any step here since, so nothing is known of a step until that one has run again", async () => {
    const r = repo(), at = join(r.dir, ".git/vixtab/ran.json");
    expect([await r.run(), ranIn(r.dir).app !== undefined]).toEqual([0, true]);
    writeFileSync(at, "{}");
    expect(ranIn(r.dir)).toEqual({});
    r.ran();
    r.put("uses.txt", "2\n");
    expect([await r.run("uses"), r.ran(), existsSync(at), Object.keys(ranIn(r.dir)).sort()]).toEqual([0, ["app", "uses"], false, ["app", "uses"]]);
    // The build was made anew by that one, from other files; a step that needs no build runs first.
    r.put("dist/app", "red\n");
    writeFileSync(at, "{}");
    r.put("lint.txt", "2\n");
    r.put("uses.txt", "3\n");
    expect([await r.run("lint"), await r.run(), r.ran()]).toEqual([0, 0, ["lint", "app", "uses"]]);
  }, LIMIT);

  test.skipIf(!IS_WIN)("another program holds a note open: what it says does not count when the step or an older vixtab has run since, and no clean goes on beside it", async () => {
    const r = repo(), W = r.dir, dir = join(W, ".git/vixtab/ran"), at = join(W, ".git/vixtab/ran.json"), green = (step: string) => (ranStarts(W, step), ranGreen(W, step, "key"), ranEnds(W));
    green("app");
    const free = await hold(join(dir, readdirSync(dir)[0]));
    try {
      ranNot(W, "app");
      expect(ranIn(W)).toEqual({});
      writeFileSync(at, "{}");
      green("lint");
      expect([existsSync(at), ranIn(W)]).toEqual([true, {}]);
      expect(() => forgetRan(W)).toThrow(/E(BUSY|PERM|ACCES)/);
    } finally {
      await free();
    }
    green("lint");
    expect([existsSync(at), ranIn(W)]).toEqual([false, { lint: "key" }]);
    forgetRan(W);
    expect([ranIn(W), existsSync(dir)]).toEqual([{}, false]);
  }, LIMIT);

  test("how long a step took is known for this worktree only, also after a clean; its first run is the one that found nothing here, not the next after a red one", () => {
    const r = repo(), W = r.dir, other = `${W}-other`;
    git(W, "worktree", "add", "-q", "--detach", other);
    /** A run of `step` that took `ms`, or was red: whether it was the first one, and what is known then. */
    const run = (dir: string, step: string, ms?: number) => {
      ranStarts(dir, step);
      const first = ms === undefined ? "red" : tookHere(dir, step, ms);
      ranEnds(dir);
      return [first, tookIn(dir, step)];
    };
    expect([tookIn(W, "app"), run(W, "app", 1700), run(W, "app", 40), run(W, "app")]).toEqual([null, [true, 1700], [false, 40], ["red", 40]]);
    forgetRan(W);
    expect([run(W, "app", 50), tookIn(other, "app"), tookIn(W, "lint")]).toEqual([[false, 50], null, null]);
    expect([run(other, "app"), run(other, "app"), run(other, "app", 30)]).toEqual([["red", null], ["red", null], [false, 30]]);
  }, LIMIT);

  test("a worktree where a vixtab that noted no times has run steps: none of its next runs is a first one, also after the clean before a batch, which takes the notes", () => {
    const r = repo(), at = (dir: string, name: string) => join(gitDirs(dir).dir, "vixtab", name);
    const first = (dir: string, step: string) => (ranStarts(dir, step), tookHere(dir, step, 46));
    let k = 0;
    /** A new worktree in which "app" ran, as an older vixtab leaves it. */
    const older = (end: (dir: string) => void) => {
      const dir = `${r.dir}-older${++k}`;
      git(r.dir, "worktree", "add", "-q", "--detach", dir);
      ranStarts(dir, "app"), end(dir), ranEnds(dir);
      rmSync(at(dir, "took"), { recursive: true });
      return dir;
    };
    const green = older((dir) => ranGreen(dir, "app", "key")), red = older(() => {}), cleaned = older((dir) => ranGreen(dir, "app", "key")), old = older((dir) => forgetRan(dir));
    forgetRan(cleaned);
    writeFileSync(at(old, "ran.json"), "{}");
    // "lint" may have run in an earlier batch, whose notes the clean after it took.
    expect([green, red, cleaned, old].map((dir) => [first(dir, "app"), first(dir, "lint")])).toEqual(Array(4).fill([false, false]));
    // A note of the step without its time, beside the times of others: an older vixtab ran it since.
    const mixed = `${r.dir}-mixed`;
    git(r.dir, "worktree", "add", "-q", "--detach", mixed);
    expect(first(mixed, "lint")).toBe(true);
    const had = readdirSync(at(mixed, "took"));
    ranStarts(mixed, "app"), ranEnds(mixed);
    for (const x of readdirSync(at(mixed, "took"))) if (!had.includes(x)) rmSync(join(at(mixed, "took"), x));
    expect([first(mixed, "app"), first(mixed, "uses")]).toEqual([false, true]);
  }, LIMIT);
});
