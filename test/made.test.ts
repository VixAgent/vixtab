// What a step without files has made, and whether it is still there (src/core/made.ts): how often a build runs while a test that builds on it is red.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { clockPassed, forgetMade, looks } from "../src/core/made.ts";
import { Planner, distrust, explainTests, finalOn, runCachedTests } from "../src/core/testcache.ts";
import { forgetRan } from "../src/core/ran.ts";
import { folderByLstat } from "../src/platform/folder.ts";
import { platform } from "../src/platform/index.ts";
import { LIMIT, concurrent } from "./e2e.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-made-"));
const saved: Record<string, string | undefined> = {}, share = looks.share;
const ENV = { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined };
beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  looks.share = 1000; // the steps here take no time: a look may take longer than they do on a busy machine
});
afterAll(() => {
  looks.share = share;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

const git = gitWith({ set: TESTER });
const put = (dir: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
};
// Each step does what does.json (outside the repository) says for it, 1 after the other:
//   w <file> [text]        writes it ("?": another name each time; <file>: what that file has; $CWD: where it runs), new …: only when it is not there, add …: at its end
//   cp|mv <file> <to>      red when it is not there;  rm <path>;  until <file>: waits for it
//   need <file> <text>     red unless that is in it
//   fail <test>            red, with a report that names this test
// Red, too: a test file with FAIL.
const DO = `import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const [name, ...args] = process.argv.slice(2), files = args.filter((a) => !a.startsWith("--")), report = args.find((a) => a.startsWith("--report="))?.slice(9), failed = [];
appendFileSync(process.env.DO_LOG, name + "\\n");
let red = files.some((f) => readFileSync(f, "utf8").includes("FAIL"));
const text = (t) => (t === "$CWD" ? process.cwd() : t?.startsWith("<") ? readFileSync(t.slice(1, -1), "utf8").trim() : (t ?? String(performance.now())));
for (const what of JSON.parse(readFileSync(process.env.DO, "utf8"))[name] ?? []) {
  const [how, to, more] = what.split(" "), on = to.replace("?", String(Date.now()));
  const above = dirname(["cp", "mv"].includes(how) ? more : on);
  if (["w", "new", "add", "cp", "mv"].includes(how) && !existsSync(above)) mkdirSync(above, { recursive: true });
  if (how === "w" || (how === "new" && !existsSync(on))) writeFileSync(on, text(more));
  if (how === "add") appendFileSync(on, text(more));
  if (how === "cp" || how === "mv") {
    if (!existsSync(on)) process.exit(1);
    how === "cp" ? copyFileSync(on, more) : renameSync(on, more);
  }
  if (how === "rm") rmSync(on, { recursive: true });
  if (how === "until") while (!existsSync(on)) await Bun.sleep(20);
  if (how === "need" && (!existsSync(on) || readFileSync(on, "utf8") !== text(more))) red = true;
  if (how === "fail") red = true, failed.push(on);
}
if (report) writeFileSync(report, "<testsuites>" + files.map((f) => '<testsuite name="' + f + '" file="' + f + '">' + ["fine", ...failed].map((t) => '<testcase name="' + t + '" file="' + f + '">' + (t === "fine" ? "" : '<failure message="x"/>') + "</testcase>").join("") + "</testsuite>").join("") + "</testsuites>");
process.exit(red ? 1 : 0);
`;
const build = (name = "build", extra: object = {}) => ({ name, run: `bun do.mjs ${name}`, inputs: ["do.mjs", "src/**"], ...extra }), unit = (extra: object = {}) => ({ name: "unit", run: "bun do.mjs unit {files}", files: "test/*.test.ts", inputs: ["do.mjs"], ...extra });

/** Until the clock that stamps files has moved on: it goes in steps, and what somebody does in the one in which a run ended cannot be told from what the run did. */
function nextStep(): void {
  const f = join(root, "clock"), now = () => (writeFileSync(f, "x"), statSync(f).mtimeMs), at = now();
  while (now() <= at + 0.001) Bun.sleepSync(1);
}

let n = 0;
/** A project with these steps, and what they do. */
function project(does: Record<string, string[]>, steps: object[] = [build(), unit()], config: object = {}, files: Record<string, string> = {}) {
  let dir = join(root, `r${++n}`), c = null as unknown as ReturnType<typeof loadConfig>;
  const home = `${dir}.vixtab`, log = `${dir}.log`, what = `${dir}.json`;
  put(dir, { "do.mjs": DO, ".gitignore": "dist/\ndist2/\ncoverage/\n.ide/\n*.log\nout\n*.js\n", "src/a.ts": "1\n", "test/a.test.ts": "// a\n", ...files });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  put(home, { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "512M" }, tests: { steps }, ...config }) });
  c = loadConfig(dir);
  const now = (d: Record<string, string[]>) => writeFileSync(what, JSON.stringify(d));
  now(does);
  let edits = 0;
  const lines: string[] = [];
  /** A run after an edit of the test file (red, or green): the steps that it starts. text "": the steps say by themselves whether it is red, and then so does the answer. */
  const run = async (text = "FAIL", o: { W?: string; edit?: boolean; env?: Record<string, string>; more?: object } = {}) => {
    const W = o.W ?? dir;
    if (o.edit !== false) put(W, { "test/a.test.ts": `// ${text} ${++edits}\n` });
    writeFileSync(log, "");
    lines.length = 0;
    const r = await runCachedTests(c, W, { onLine: (l) => lines.push(l), heavy: false, env: { DO_LOG: log, DO: what, ...o.env }, ...o.more });
    if (text) expect(r.code === 0).toBe(!text.includes("FAIL"));
    nextStep();
    return readFileSync(log, "utf8").split("\n").filter(Boolean).join(" ") + (!text && r.code ? ": red" : "");
  };
  /** So many runs, all red: the steps of each. `before`: done before each but the first. */
  const reds = async (times: number, before: (k: number) => void = () => {}) => {
    const all: string[] = [];
    for (let k = 0; k < times; k++) {
      if (k) before(k);
      all.push(await run());
    }
    return all;
  };
  const state = (W = dir) => {
    const f = join(git(W, "rev-parse", "--path-format=absolute", "--git-dir").trim(), "vixtab", "made.json");
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
  };
  /** The project's folder gets another name, with the one that has its records. */
  const move = (to: string) => (renameSync(dir, to), renameSync(home, `${to}.vixtab`), (dir = to), (c = loadConfig(to)));
  return { get dir() { return dir; }, get c() { return c; }, now, run, reds, state, move, lines, at: (p: string) => join(dir, p) };
}
/** today: how it is without a look. twice: the red has the build run again, once. */
const both = "build unit", only = "unit", today = [both, only, both, only, both], twice = [both, only, both, only, only, only];

describe("a test stays red and only it changes: 6 runs", () => {
  concurrent("the build runs again once for it, whatever else the tests write; then a line says why not, and what to do", async () => {
    const p = project({ build: ["w dist/a.js", "w dist/sub/b.js", "w dist2/c.js"], unit: ["w coverage/x.info", "w run.log"] }), said: number[] = [];
    const line = "unit: not run again for this red: build. What it made is unchanged, and the same was red after it had run again for it. To run it all the same: vixtab test --step build --no-cache";
    for (const steps of twice) expect(await p.run()).toBe(steps), said.push(p.lines.filter((l) => l === line).length);
    expect(said).toEqual([0, 0, 0, 1, 1, 1]);
    expect(p.state().steps.build.in.sort()).toEqual(["dist/", "dist2/"]);
    // Asked for by hand it runs, and then the red counts again.
    expect([await p.run("ok", { edit: false, more: { step: "build", noCache: true } }), ...(await p.reds(4))]).toEqual(["build", only, both, only, only]);
  }, LIMIT);

  for (const [says, more, then] of [
    ["every 2nd run, as it may use what that one makes", {}, ["types build unit", only, "types build unit", only, "types build unit", only]],
    ["twice when its `after` says that it does not", { after: [] }, ["types build unit", only, "types build unit", only, "types unit", only]],
  ] as [string, object, string[]][])
    concurrent(`a build below a type check, of which nothing can be seen, runs ${says}`, async () => {
      expect(await project({ build: ["w dist/a.js"] }, [build("types"), build("build", more), unit()]).reds(6)).toEqual(then);
    }, LIMIT);

  concurrent("2 builds, and only the input of one is edited: both run again together, and then they are at rest", async () => {
    const p = project({ gen: ["w dist/a.js"], pack: ["w dist2/a.js"] }, [build("gen"), build("pack", { inputs: ["do.mjs", "pack.json"] }), unit()], {}, { "pack.json": "1" });
    expect(await p.run()).toBe("gen pack unit");
    put(p.dir, { "pack.json": "2" });
    expect(await p.reds(6)).toEqual(["pack unit", "gen pack unit", only, only, only, only]);
    expect(p.lines.filter((l) => l.includes("not run again"))).toEqual(["unit: not run again for this red: gen, pack. What they made is unchanged, and the same was red after they had run again for it. To run them all the same: vixtab test --step gen --no-cache, then vixtab test --step pack --no-cache"]);
  }, LIMIT);

  concurrent("a step whose parts are all red: said once, and what the lower build made is looked at once", async () => {
    const files = Object.fromEntries(["b", "c", "d"].map((x) => [`test/${x}.test.ts`, "// FAIL\n"]));
    const p = project({ gen: ["w dist/a.js"], pack: ["w dist2/a.js"] }, [build("gen"), build("pack", { after: ["gen"] }), unit({ after: ["pack"], split: 4 })], {}, files), said: number[] = [], steps: string[] = [];
    for (let k = 0; k < 5; k++) steps.push([...new Set((await p.run()).split(" "))].join(" ")), said.push(p.lines.filter((l) => l.includes("not run again")).length);
    expect([steps, said]).toEqual([["gen pack unit", only, "gen pack unit", only, only], [0, 0, 0, 1, 1]]);
  }, LIMIT);

  concurrent("2 files in 1 command that names no test: nobody says that it is the same red, so each counts", async () => {
    const p = project({ build: ["w dist/a.js"] }, undefined, {}, { "test/b.test.ts": "// b\n" });
    expect(await p.reds(5)).toEqual(today);
  }, LIMIT);

  concurrent("a build under a test step on which another one builds: only the upper one runs again for a red, once", async () => {
    const e2e = { name: "e2e", run: "bun do.mjs e2e {files}", files: "e2e/*.ts", inputs: ["do.mjs"] }, p = project({ build: ["w dist/a.js"], pack: ["w dist2/a.js"], e2e: ["fail own"] }, [build(), unit({ after: ["build"] }), build("pack", { after: ["unit"] }), { ...e2e, after: ["pack"] }], {}, { "e2e/x.ts": "0" });
    const all: string[] = [];
    for (let k = 1; k < 6; k++) all.push(await p.run("", { edit: false })), put(p.dir, { "e2e/x.ts": `${k}` });
    expect(all).toEqual(["build unit pack e2e", "e2e", "pack e2e", "e2e", "e2e"].map((x) => `${x}: red`));
  }, LIMIT);

  concurrent("a test step that builds on a test step", async () => {
    const e2e = { name: "e2e", run: "bun do.mjs e2e {files}", files: "e2e/*.ts", inputs: ["do.mjs"], after: ["unit"] }, p = project({ build: ["w dist/a.js"] }, [build(), unit({ after: ["build"] }), e2e], {}, { "e2e/x.ts": "0" });
    expect(await p.run("ok")).toBe("build unit e2e");
    put(p.dir, { "e2e/x.ts": "1" });
    expect([await p.run("ok", { edit: false }), await p.run("ok")]).toEqual(["e2e", only]);
  }, LIMIT);

  concurrent("another test of the same file is red: the build runs again for that one, too", async () => {
    const p = project({ build: ["w dist/a.js"], unit: ["fail one"] }, [build(), unit({ run: "bun do.mjs unit --report={report} {files}" })]), red = (s: string) => `${s}: red`, all: string[] = [];
    for (let k = 0; k < 4; k++) all.push(await p.run(""));
    p.now({ build: ["w dist/a.js"], unit: ["fail one", "fail two"] });
    for (let k = 0; k < 4; k++) all.push(await p.run(""));
    p.now({ build: ["w dist/a.js"], unit: ["fail two"] });
    all.push(await p.run(""));
    expect(all).toEqual([both, only, both, only, only, both, only, only, only].map(red));
  }, LIMIT);

  // What is not known stays as it was: the red drops the record, and every 2nd run builds.
  const outside = join(root, "outside");
  for (const [says, does, how] of [
    ["the step makes nothing", { build: [] }, {}],
    ["it writes to a folder outside that the config names", { build: ["w dist/a.js", `w ${outside}/env/a.js`] }, { config: { env: { SHARED: `${outside}/env` } }, env: { SHARED: `${outside}/env` } }],
    ["it writes through a link that leads out of the worktree", { build: ["w dist/a.js", "w out/a.js"] }, { link: `${outside}/link` }],
    ["the same, relative to the worktree", { build: ["w dist/a.js", "w ../shared-out/a.js"] }, { config: { env: { SHARED: "../shared-out" } }, env: { SHARED: "../shared-out" } }],
    ["the tests write where it does", { build: ["w dist/a.js"], unit: ["w dist/cache.json"] }, {}],
  ] as [string, Record<string, string[]>, { config?: object; env?: Record<string, string>; link?: string }][])
    concurrent(`as without a look: ${says}`, async () => {
      const p = project(does, undefined, how.config);
      if (how.link) mkdirSync(how.link, { recursive: true }), symlinkSync(how.link, p.at("out"), "junction");
      if (how.env) mkdirSync(resolve(p.dir, how.env.SHARED), { recursive: true });
      const all: string[] = [];
      for (let k = 0; k < today.length; k++) all.push(await p.run("FAIL", { env: how.env }));
      expect(all).toEqual(today);
    }, LIMIT);

  concurrent("as without a look, too: the step has written outside before, and has nothing to do there now", async () => {
    const env = { SHARED: join(outside, "env3") }, p = project({ build: ["w dist/a.js", `w ${env.SHARED}/a.js`] }, undefined, { env }), all: string[] = [];
    mkdirSync(env.SHARED, { recursive: true });
    await p.run("ok", { env });
    p.now({ build: ["w dist/a.js"] });
    put(p.dir, { "src/a.ts": "2\n" });
    for (let k = 0; k < 5; k++) all.push(await p.run("FAIL", { env }));
    expect(all).toEqual(today);
  }, LIMIT);

  concurrent("it changes a file that git does not ignore, or somebody edits one meanwhile: known while that is as it was, then as without a look", async () => {
    // Also one that a step's `files` name.
    const p = project({ build: ["w dist/a.js", "w gen.ts", "w test/gen.test.ts"] }, [build(), unit({ files: "test/a.test.ts" }), unit({ name: "gen", files: "test/gen.*.ts", run: "bun do.mjs gen {files}", after: [] })]);
    const reds = async (k: number) => (await p.reds(k)).map((x) => x.replace(" gen", ""));
    expect(await reds(6)).toEqual(twice);
    for (const f of ["gen.ts", "test/gen.test.ts"]) {
      writeFileSync(p.at(f), "// x");
      expect(await reds(4)).toEqual([only, both, only, only]);
    }
    expect(p.state().steps.build.beside.sort()).toEqual(["gen.ts", "test/gen.test.ts"]);
    // It leaves them alone now: they are still what it made, also when it runs again. Not one that somebody has changed and that it leaves so.
    const again = async () => (await p.run("ok", { edit: false, more: { step: "build", noCache: true } }), p.state().steps.build.beside?.sort());
    p.now({ build: ["w dist/a.js"] });
    put(p.dir, { "src/a.ts": "2\n" });
    expect([(await p.run("ok")).replace(" gen", ""), await again()]).toEqual([both, ["gen.ts", "test/gen.test.ts"]]);
    writeFileSync(p.at("test/gen.test.ts"), "// y");
    expect(await again()).toEqual(["gen.ts"]);
  }, LIMIT);

  concurrent("a link that leads out of the worktree and a folder in env that the step does not write are no reason", async () => {
    const env = { SHARED: join(outside, "env2") }, p = project({ build: ["w dist/a.js"] }, undefined, { env });
    mkdirSync(env.SHARED, { recursive: true }), mkdirSync(join(outside, "link2")), symlinkSync(join(outside, "link2"), p.at("out"), "junction");
    await Bun.sleep(50);
    const all: string[] = [];
    for (let k = 0; k < 6; k++) all.push(await p.run("FAIL", { env }));
    expect(all).toEqual(twice);
  }, LIMIT);
  concurrent("a variable that is no folder, and one that leads to a folder with the worktree in it, are no reason", async () => {
    const env = { BASE: "/", UP: "..", MODE: "test", ON: "1" }, p = project({ build: ["w dist/a.js"] }, undefined, { env }), all: string[] = [];
    for (let k = 0; k < 6; k++) all.push(await p.run("FAIL", { env }));
    expect(all).toEqual(twice);
  }, LIMIT);
});

describe("what the build made is gone or changed", () => {
  for (const [says, act, why] of [
    ["its folder is deleted", (d) => rmSync(join(d, "dist"), { recursive: true }), "dist/ is gone"],
    ["1 file of it is deleted", (d) => rmSync(join(d, "dist/sub/b.js")), "dist/ has changed"],
    ["1 file of it is changed, and its times are set back", (d) => (writeFileSync(join(d, "dist/sub/b.js"), "x"), utimesSync(join(d, "dist/sub/b.js"), 1, 1)), "dist/ has changed"],
    ["a file is added to it", (d) => writeFileSync(join(d, "dist/more.js"), "x"), "dist/ has changed"],
    ["another folder is put in its place", (d) => (renameSync(join(d, "dist"), join(d, "dist2")), mkdirSync(join(d, "dist"))), "dist/ has changed"],
  ] as [string, (dir: string) => void, string][])
    for (const color of why.endsWith("gone") ? ["FAIL", "ok"] : ["ok"])
      concurrent(`${says}: it runs again at once, once, while the test is ${color === "ok" ? "green" : "red"}`, async () => {
        const p = project({ build: ["w dist/a.js", "w dist/sub/b.js"] });
        if (color === "ok") expect([await p.run(color), await p.run(color)]).toEqual([both, only]);
        else expect(await p.reds(5)).toEqual(twice.slice(0, 5));
        await Bun.sleep(20);
        act(p.dir);
        put(p.dir, { "test/a.test.ts": `// ${color} x\n` });
        const said = `build: would run — green already, but ${why}; runs again: unit does not say what it builds on ("after": [] = nothing)`;
        // Asking changes nothing.
        expect([1, 2].map(() => explainTests(p.c, p.dir).filter((l) => l.startsWith("build")))).toEqual([[said], [said]]);
        expect([await p.run(color, { edit: false }), await p.run(color), await p.run(color)]).toEqual([both, only, color === "ok" ? only : both]);
      }, LIMIT);

  concurrent("a folder that is deleted again and again is made again each time", async () => {
    const p = project({ build: ["w dist/a.js"] });
    expect(await p.reds(4, () => rmSync(p.at("dist"), { recursive: true }))).toEqual([both, both, both, both]);
  }, LIMIT);

  concurrent("the test deletes it: red without it, and then it is built", async () => {
    const p = project({ build: ["w dist/a.js"], unit: ["rm dist"] });
    expect(await p.run("ok")).toBe(both);
    p.now({ build: ["w dist/a.js"] });
    expect([await p.run(), await p.run(), await p.run(), await p.run()]).toEqual([only, both, only, only]);
  }, LIMIT);

  concurrent("a run that was killed: who changed what is not known, so it is as without a look", async () => {
    const p = project({ build: ["w dist/a.js"] });
    await p.run("ok");
    const f = join(p.dir, ".git/vixtab/made.json"), s = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(f, JSON.stringify({ ...s, end: 0 }));
    rmSync(p.at("dist"), { recursive: true });
    expect([await p.run(), await p.run(), await p.run()]).toEqual([only, both, only]);
  }, LIMIT);

  concurrent("an incremental build that writes 1 file of many: the others count too, also those that it never wrote while VixTab looked", async () => {
    const p = project({ build: ["w dist/a.js"] });
    put(p.dir, { "dist/old/by-hand.js": "x" });
    expect(await p.reds(5)).toEqual([both, only, both, only, only]);
    rmSync(p.at("dist/old"), { recursive: true });
    expect((await p.reds(1))[0]).toBe(both);
    // It has nothing to do on the next inputs: what it made before is still what it made.
    p.now({ build: [] });
    put(p.dir, { "src/a.ts": "2\n" });
    expect(await p.reds(5)).toEqual([both, only, both, only, only]);
    rmSync(p.at("dist"), { recursive: true });
    expect((await p.reds(1))[0]).toBe(both);
  }, LIMIT);
});

// "Unchanged since the look" does not say that it is right. Without a look the test is green on the first run after the change or in 2 more: here too.
describe("what the steps made is unchanged, or a change of it cannot be seen, and the test is red for it: it comes right by itself", () => {
  type P = ReturnType<typeof project>;
  const heals = [`${only}: red`, both], chain = (first: string, second: string, more: object = {}) => [build(first), build(second, { inputs: ["do.mjs", `${second}.json`], after: [first] }), unit({ after: [second], ...more })];
  const group = [build("build", { group: "g" }), { name: "side", run: "bun do.mjs side {files}", files: "side/*.ts", inputs: ["do.mjs"], group: "g", after: [] }, unit({ after: ["build"] })];
  const incremental = { build: ["new packages/a/dist/i.js 1", "w packages/b/dist/i.js 1"], unit: ["need packages/a/dist/i.js 1"] };
  for (const [says, does, steps, files, act, then, first, config] of [
    ["a later step uses up what an earlier one made, and only that one's input is edited", { gen: ["w dist/tmp x"], pack: ["mv dist/tmp dist/app"], unit: ["need dist/app x"] }, chain("gen", "pack"), { "pack.json": "1" }, (p) => put(p.dir, { "pack.json": "2" }), ["pack: red", "gen pack unit"]],
    ["a later step changes it in place", { gen: ["w dist/a code"], sign: ["add dist/a +sig"], unit: ["need dist/a code+sig"] }, chain("gen", "sign"), { "sign.json": "1" }, (p) => put(p.dir, { "sign.json": "2" }), ["sign unit: red", "gen sign unit"]],
    ["a part of it was there before the first run, and the build leaves that alone", incremental, undefined, { "packages/a/p": "", "packages/a/dist/i.js": "1" }, (p) => rmSync(p.at("packages/a/dist"), { recursive: true }), heals],
    ["the same beside the sources", { build: ["new src/a.js 1", "w src/b.js 1"], unit: ["need src/a.js 1"] }, [build("build", { inputs: ["src/*.ts"] }), unit()], { "src/a.js": "1" }, (p) => rmSync(p.at("src/a.js")), heals],
    ["the folder of the project has another name, which is in it", { build: ["w dist/a $CWD"], unit: ["need dist/a $CWD"] }, undefined, {}, (p) => p.move(`${p.dir}-moved`), heals],
    ["the build reads a file that its inputs do not name", { build: ["w dist/a <conf.json>"], unit: ["need dist/a 2"] }, undefined, { "conf.json": "1" }, (p) => put(p.dir, { "conf.json": "2" }), heals, `${both}: red`],
    ["it writes outside, too, and a test leaves that changed", { build: ["w dist/a x", "w ../seen-by-none/db seeded"], unit: ["need ../seen-by-none/db seeded"] }, undefined, {}, () => put(root, { "seen-by-none/db": "used" }), heals],
    ["the same in a folder that the config's env names", { build: ["w dist/a x", "w ../in-env/lib 1"], unit: ["need ../in-env/lib 1"] }, undefined, {}, () => rmSync(join(root, "in-env"), { recursive: true }), heals, both, { env: { SHARED: "../in-env" } }],
    ["a test step of its group writes there after it", { build: ["w dist/a good"], side: ["until dist/a", "w dist/a broken"], unit: ["need dist/a good"] }, group, { "side/s.ts": "1" }, () => {}, heals, "build side unit: red"],
    ["somebody puts something else in its place while its group still runs", { build: ["w dist/a good"], side: ["until dist/a", "rm dist", "w dist/other x"], unit: ["need dist/a good"] }, group, { "side/s.ts": "1" }, () => {}, heals, "build side unit: red"],
    ["it makes a file that git does not ignore and that the files of a step name", { build: ["w dist/a x", "w side/s.ts good"], unit: ["need side/s.ts good"] }, [build(), unit(), { ...group[1], group: undefined }], {}, (p) => put(p.dir, { "side/s.ts": "bad" }), heals, "build unit side"],
    ["it makes a file that git does not ignore, and only when that is not there", { build: ["w dist/a x", "new gen.ts good"], unit: ["need gen.ts good"] }, undefined, {}, (p) => rmSync(p.at("gen.ts")), heals],
    ["the clock was ahead while it ran", { build: ["w dist/a good"], unit: ["need dist/a good"] }, undefined, {}, async (p) => {
      const s = p.state();
      for (const x of [s, s.steps.build]) x[x === s ? "end" : "at"] += 1000;
      writeFileSync(p.at(".git/vixtab/made.json"), JSON.stringify(s)), put(p.dir, { "dist/a": "bad" });
      await Bun.sleep(1100);
    }, heals],
  ] as [string, Record<string, string[]>, object[] | undefined, Record<string, string>, (p: P) => unknown, string[], string?, object?][])
    concurrent(says, async () => {
      const p = project(does, steps, config, files);
      await Bun.sleep(20);
      const env = (config as { env?: Record<string, string> })?.env, last = then.at(-1)!;
      expect((await p.run("", { env })).replace("side build", "build side")).toBe(first ?? last);
      await act(p);
      const all: string[] = [];
      for (let k = 0; k < then.length + 1; k++) all.push(await p.run("", { env }));
      expect(all).toEqual([...then, only]);
    }, LIMIT);

  concurrent("2 builds of a group, of which 1 empties the folder, after the other one", async () => {
    const p = project({ css: ["w dist/a.css x"], app: ["until dist/a.css", "rm dist", "w dist/a.js x"], unit: ["need dist/a.css x"] }, [build("css", { group: "g" }), build("app", { group: "g" }), unit()]), sorted = (s: string) => s.replace("app css", "css app");
    expect(sorted(await p.run(""))).toBe("css app unit: red");
    p.now({ css: ["until app.log", "w dist/a.css x"], app: ["rm dist", "w dist/a.js x", "w app.log"], unit: ["need dist/a.css x"] });
    expect([await p.run(""), sorted(await p.run("")), await p.run("")]).toEqual([`${only}: red`, "css app unit", only]);
  }, LIMIT);

  concurrent("3 steps change 1 file in turn, and the input of one is edited, after the test was red for a reason of its own", async () => {
    const does = { a: ["w dist/v 1"], b: ["add dist/v 2"], c: ["add dist/v 3"], unit: ["need dist/v 123"] }, up = (name: string, on: string) => build(name, { inputs: ["do.mjs", `${name}.json`], after: [on] }), all = "a b c unit";
    const p = project({ ...does, unit: ["fail own"] }, [build("a"), up("b", "a"), up("c", "b"), unit({ after: ["c"] })], {}, { "b.json": "1", "c.json": "1" });
    expect([await p.run(""), await p.run(""), await p.run(""), await p.run("")]).toEqual([all, only, all, only].map((x) => `${x}: red`));
    p.now(does);
    for (const x of ["b", "c"]) {
      put(p.dir, { [`${x}.json`]: "2" });
      expect([await p.run(""), await p.run(""), await p.run("")]).toEqual([`${x} unit: red`, all, only]);
    }
  }, LIMIT);

  concurrent("git worktree move, with the folder's name in it", async () => {
    const p = project({ build: ["w dist/a $CWD"], unit: ["need dist/a $CWD"] }), W = `${p.dir}-w`;
    git(p.dir, "worktree", "add", "-q", "--detach", W);
    expect(await p.run("", { W })).toBe(both);
    git(p.dir, "worktree", "move", W, `${W}2`);
    expect([await p.run("", { W: `${W}2` }), await p.run("", { W: `${W}2` })]).toEqual(heals);
  }, LIMIT);

  // The test was red for a reason of its own before, also after everything had run again for it.
  const db = join(root, "db-below");
  for (const [says, does, steps, files, act, then] of [
    ["nothing can be seen of what the lower one makes", { seed: [`w ${db} seeded`], build: ["w dist/a x"], unit: [`need ${db} seeded`] }, [build("seed"), build("build", { after: ["seed"] }), unit({ after: ["build"] })], {}, () => writeFileSync(db, "used"), ["seed build unit"]], // each red counts, also the last one before
    ["only the lower one has run again since: the other one is stale", { gen: ["w dist2/v <src/a.ts>"], pack: ["cp dist2/v dist/v"], unit: ["need dist/v 2"] }, chain("gen", "pack"), { "pack.json": "1" }, (p) => put(p.dir, { "src/a.ts": "2" }), ["gen unit: red", "gen pack unit"]],
    ["the upper one changes what the lower one made, and only that one's input is edited", { gen: ["w dist/v 1"], pack: ["add dist/v 2"], unit: ["need dist/v 12"] }, chain("gen", "pack"), { "pack.json": "1" }, (p) => put(p.dir, { "pack.json": "2" }), ["pack unit: red", "gen pack unit"]],
    ["the lower one makes a file that git does not ignore only when that is not there, and somebody deletes it", { gen: ["w dist2/v 1", "new gen.ts good"], pack: ["w dist/v 1"], unit: ["need gen.ts good"] }, chain("gen", "pack"), { "pack.json": "1" }, (p) => rmSync(p.at("gen.ts")), [`${only}: red`, "gen pack unit"]],
    ["the test reads what the lower one made, and somebody deletes that", { gen: ["w dist2/v 1"], pack: ["w dist/v 1"], unit: ["need dist2/v 1"] }, chain("gen", "pack"), { "pack.json": "1" }, (p) => rmSync(p.at("dist2"), { recursive: true }), [`${only}: red`, "gen pack unit"]],
  ] as [string, Record<string, string[]>, object[], Record<string, string>, (p: P) => unknown, string[]][])
    concurrent(`2 steps, 1 on the other, and the test was red before: ${says}`, async () => {
      const p = project({ ...does, unit: ["fail own"] }, steps, {}, files), all: string[] = [], each = steps.map((s) => (s as { name: string }).name).join(" ");
      for (let k = 0; k < 4; k++) all.push(await p.run(""));
      expect(all.slice(0, 3)).toEqual([`${each}: red`, `${only}: red`, `${each}: red`]);
      await act(p);
      p.now(does);
      all.length = 0;
      for (let k = 0; k < then.length + 1; k++) all.push(await p.run(""));
      expect(all).toEqual([...then, only]);
    }, LIMIT);
});

describe("somebody else writes where the step does", () => {
  const ide = (p: { dir: string }) => () => put(p.dir, { ".ide/workspace.xml": String(performance.now()) });
  concurrent("the step runs again for it once; then it is as without a look", async () => {
    const p = project({ build: ["w dist/a.js", "w .ide/workspace.xml"] }), all: string[] = [];
    for (let k = 0; k < 5; k++) all.push(await p.run("ok")), ide(p)();
    expect(all).toEqual([both, both, only, only, only]);
    expect(await p.reds(4, ide(p))).toEqual([only, both, only, both]);
    // Also on other inputs.
    put(p.dir, { "src/a.ts": "2\n" });
    ide(p)();
    expect([await p.run("ok"), (ide(p)(), await p.run("ok"))]).toEqual([both, only]);
  }, LIMIT);

  concurrent("files with another name each time come and go: the step runs again once, sees that they are not its own, and no more for such a change", async () => {
    const p = project({ build: ["w dist/a.js", "w ?.log"] }), all: string[] = [];
    for (let k = 0; k < 5; k++) {
      all.push(await p.run("ok"));
      for (const f of readdirSync(p.dir)) if (f.endsWith(".log")) rmSync(p.at(f));
    }
    expect(all).toEqual([both, both, only, only, only]);
  }, LIMIT);

  concurrent("hard links to a file that it made, made and removed elsewhere, as package managers do for other worktrees", async () => {
    const p = project({ build: ["w dist/a.js", "w dist/b.js"] }), cache = join(root, `cache-${n}`), all: string[] = [];
    mkdirSync(cache);
    for (let k = 0; k < 6; k++) {
      all.push(await p.run("ok"));
      await Bun.sleep(20);
      if (k) rmSync(join(cache, "a.js"));
      linkSync(p.at("dist/a.js"), join(cache, "a.js"));
      readFileSync(p.at("dist/a.js")); // Windows shows it in the listing of the folder once the file was used here
    }
    expect(all).toEqual([both, both, only, only, only, only]);
  }, LIMIT);
});

describe("several steps write to the same folder", () => {
  const group = [build("tsc", { group: "g" }), build("css", { group: "g" }), unit()], gone = (p: { at: (f: string) => string }) => rmSync(p.at("dist"), { recursive: true });
  concurrent("side by side: each has what both made", async () => {
    const p = project({ tsc: ["w dist/a.js"], css: ["until dist/a.js", "w dist/a.css"] }, group), of = (s: string) => s.split(" ").sort().join(" ");
    const all = "css tsc unit";
    expect((await p.reds(5)).map(of)).toEqual([all, only, all, only, only]);
    gone(p);
    expect((await p.reds(5)).map(of)).toEqual([all, only, all, only, only]);
  }, LIMIT);

  concurrent("1 after the other, on a file of the first: what is there after the second is what both made", async () => {
    const p = project({ tsc: ["w dist/a.js", "w dist/b.js"], min: ["w dist/a.js"] }, [build("tsc"), build("min", { inputs: ["do.mjs", "src/**", "min.json"] }), unit()]);
    const all = "tsc min unit";
    expect(await p.reds(5)).toEqual([all, only, all, only, only]);
    writeFileSync(p.at("dist/b.js"), "x");
    expect((await p.reds(1))[0]).toBe(all);
    // Only the second has something to do: the first stays as it is. For a red both run again.
    put(p.dir, { "min.json": "{}" });
    git(p.dir, "add", "min.json");
    expect([await p.run("ok"), await p.run("ok"), ...(await p.reds(4))]).toEqual(["min unit", only, only, all, only, only]);
  }, LIMIT);

  concurrent("the folder has changed before the second one writes to it: that is not hidden", async () => {
    const p = project({ tsc: ["w dist/a.js"], min: ["w dist/m.js"] }, [build("tsc"), build("min", { inputs: ["min.json"], after: [] }), unit({ after: ["tsc", "min"] })]);
    put(p.dir, { "min.json": "1" });
    git(p.dir, "add", "min.json");
    expect(await p.run("ok")).toBe("tsc min unit");
    rmSync(p.at("dist/a.js"));
    put(p.dir, { "min.json": "2" });
    // The first run finds it by itself (the test has something to run and needs both).
    expect([await p.run("ok"), await p.run("ok")]).toEqual(["tsc min unit", only]);
  }, LIMIT);
});

// 1 after the other: they change what all tests here share.
describe("where nothing is looked at", () => {
  const looksOf = async (f: () => Promise<unknown>) => {
    const was = platform.folder;
    let k = 0;
    platform.folder = (...a) => (k++, was.apply(platform, a));
    try {
      await f();
    } finally {
      platform.folder = was;
    }
    return k;
  };
  for (const [says, steps, more] of [
    ["a step without inputs runs again after each edit anyway", [{ name: "build", run: "bun do.mjs build" }, unit()], {}],
    ["nothing builds on the step", [build(), unit({ after: [] })], {}],
    ["there is no step without files", [unit()], {}],
  ] as [string, object[], object][])
    test(`${says}: no look, and nothing is written`, async () => {
      const p = project({ build: ["w dist/a.js"] }, steps, more);
      expect(await looksOf(() => p.reds(3))).toBe(0);
      expect([p.state(), existsSync(p.at(".git/vixtab/clock"))]).toEqual([null, false]);
    }, LIMIT);

  test("everything is green: no look; a look that took too long is not tried again until the step takes twice as long", async () => {
    const p = project({ build: ["w dist/a.js"] });
    await p.run("ok");
    expect(await looksOf(() => p.run("ok", { edit: false }))).toBe(0);
    const was = looks.share, { folder } = platform;
    try {
      looks.share = 200 / p.state().steps.build.ms; // about 200 ms
      platform.folder = (...a) => (Bun.sleepSync(3000), folder.apply(platform, a));
      put(p.dir, { "src/a.ts": "2\n" });
      expect([await looksOf(() => p.run("ok")), p.state().steps.build.at, p.state().steps.build.slow > 0]).toEqual([1, undefined, true]);
      platform.folder = folder;
      looks.share = 0;
      expect(await p.reds(4)).toEqual([only, both, only, both]); // as without a look
      expect(p.state().steps.build.in).toEqual(["dist/"]); // for the next look: the step may write a part of it only
      const f = p.at(".git/vixtab/made.json"), s = p.state();
      s.steps.build.slow = 1e9;
      writeFileSync(f, JSON.stringify(s));
      looks.share = was;
      put(p.dir, { "src/a.ts": "3\n" });
      expect([await looksOf(() => p.run("ok")), p.state().steps.build.slow]).toEqual([0, 1e9]);
    } finally {
      looks.share = was;
      platform.folder = folder;
    }
  }, LIMIT);
});

// The clock that stamps files goes in steps: what changes in the same one as a look, after it, would have its time.
test("what changes right after the clock was read for a look is later than it, each time", () => {
  const p = project({}), f = p.at("later.txt"), same: number[] = [];
  for (let k = 0; k < 50; k++) {
    const at = clockPassed(p.dir, performance.now() + LIMIT);
    writeFileSync(f, String(k));
    if (statSync(f).ctimeMs <= at) same.push(k);
  }
  expect(same).toEqual([]);
});
test("what changes right after the look is no part of what the look has seen", async () => {
  const p = project({ build: ["w dist/a.js"] }), { folder } = platform;
  let k = 0;
  try {
    expect(await p.reds(2)).toEqual([both, only]);
    // The third run builds: the look after that.
    platform.folder = (dir, each) => {
      const at = folder.call(platform, dir, each);
      if (dir.endsWith("dist") && !k++) put(p.dir, { "dist/a.js": "not of the build" });
      return at;
    };
    expect(await p.reds(3)).toEqual([both, only, both]); // as without a look; unseen, the last run would not build
  } finally {
    platform.folder = folder;
  }
}, LIMIT);

describe("the record of a step", () => {
  concurrent("is of this worktree: another one, and one that was cleaned but for a kept folder, build for themselves", async () => {
    const p = project({ build: ["w dist/a.js"] }), W = `${p.dir}-other`;
    git(p.dir, "worktree", "add", "-q", "--detach", W);
    expect([await p.run("ok"), await p.run("ok", { W }), await p.run("ok", { W })]).toEqual([both, both, only]);
    forgetRan(W); // as git clean of wt-merge does, with dist/ in merge.gateKeep
    expect([p.state(W), await p.run("ok", { W }), await p.run("ok", { W }), await p.run("ok")]).toEqual([null, both, only, only]);
  }, LIMIT);

  concurrent("merge.final is red: a build that it needs goes each time, and also when what it made is gone", async () => {
    const p = project({ build: ["w dist/a.js"] }, [build(), unit({ after: [] })], { merge: { final: { run: "true", after: ["build"] } } }), final = p.c.merge.final!, steps = p.c.tests!.steps;
    const red = () => distrust(p.dir, steps, finalOn(steps, final), ["merge.final"]), next = () => p.run("ok", { more: { final } });
    expect([await p.run("ok"), await next()]).toEqual([both, only]);
    for (let k = 0; k < 3; k++) {
      expect(red()).toEqual([]);
      expect(await next()).toBe(both);
    }
    rmSync(p.at("dist"), { recursive: true });
    expect(await next()).toBe(both);
    forgetMade(p.dir); // of an older VixTab: only that it ran is known
    expect(new Planner(p.c, p.dir).stillHere({ step: "build", unit: "" } as never)).toBe(true);
  }, LIMIT);
});

test("a folder's listing says what a look at each of its files says", () => {
  const dir = join(root, "listing", ...Array.from({ length: 6 }, (_, k) => `${k}`.repeat(50))); // longer than Windows takes without a prefix
  put(dir, Object.fromEntries(["a.txt", "with space", "ünï-日本.js", ...Array.from({ length: 3000 }, (_, k) => `file-with-a-longer-name-${k}`)].map((f) => [f, f])));
  mkdirSync(join(dir, "sub"));
  symlinkSync(join(dir, "sub"), join(dir, "link"), "junction");
  const of = (list: typeof folderByLstat) => {
    const all: string[] = [], own = list(dir, (e) => void all.push(`${e.name} ${e.kind} ${Math.floor(e.at + 0.01)}`));
    return [`${Math.floor(own + 0.01)}`, ...all.sort()];
  };
  expect(of(platform.folder)).toEqual(of(folderByLstat));
  expect(of(platform.folder).length).toBe(1 + readdirSync(dir).length);
  expect(() => platform.folder(join(dir, "none"), () => {})).toThrow();
  expect(() => platform.folder(dir, () => { throw new Error("enough"); })).toThrow("enough");
}, LIMIT);
