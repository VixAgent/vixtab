// A red run that came up against its memory cap says so, with the cap, its peak and what raises the cap. Without a report it did not finish and is no red test: nothing is
// recorded of it, green or red, and the ticket is not said to be red. Asked of the cap itself (Platform.capHit), so nothing is said of a run that is red for another reason. Real memory: hoard.ts.
import { afterAll, describe, expect } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { askUnits } from "../src/core/mainline.ts";
import { Planner, StepRuns, runCachedTests, stepRunsFile } from "../src/core/testcache.ts";
import { check, fresh, files as repo, merged } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { TESTER, gitWith } from "./git.ts";
import { AREAS, FILES, STEPS, handRepo, unitsOf } from "./handrepo.ts";
import { ASK, CAP, CAPS, GOES_ON, HOARD, usedUp } from "./hoard.ts";
import { test } from "./quiet.ts";

const { root, project } = handRepo("vixtab-memory-"), git = gitWith({ set: TESTER }), SAID = "did not finish: out of memory — ";
/** What a test file, or the command of merge.final, does while src/h.ts says so: takes all the memory it gets, or ends red without a word. */
const as = `if (readFileSync("src/h.ts", "utf8").includes("hoards")) { ${HOARD} }\nif (readFileSync("src/h.ts", "utf8").includes("ends")) process.exit(1);\n`;
const hoarding = `import { readFileSync } from "node:fs";\n${as}`;

describe.skipIf(!CAPS)("a run comes up against its memory cap", () => {
  concurrent("vixtab heavy: what ran, the cap, the most it held and what raises it; nothing of a run that is red for another reason", async () => {
    const p = await project("heavy", {}, { ...FILES, "hoard.ts": HOARD, "talks.ts": `setInterval(() => console.log("x".repeat(1000)), 0);\nawait Bun.sleep(100);\n${HOARD}`, "red.ts": "process.exit(1);" });
    for (const [file, said] of [["hoard.ts", true], ["talks.ts", true], ["red.ts", false]] as const) {
      const r = await p.vt(p.P, "heavy", "--mem", CAP, "--", process.execPath, file), line = r.err.split("\n").find((l) => l.includes(SAID)) ?? "";
      expect([file, r.code !== 0, line]).toEqual([file, true, said ? expect.stringMatching(usedUp("--mem or heavy.mem in vixtab.config.json")) : ""]);
      expect(line.includes(file)).toBe(said);
    }
  });

  describe("vixtab test", () => {
    const saved = process.env.VIXTAB_TEST_BATCH_CHARS;
    /** Each file in a run of its own, or all in one. */
    const each = (own: boolean) => void (own ? (process.env.VIXTAB_TEST_BATCH_CHARS = "1") : delete process.env.VIXTAB_TEST_BATCH_CHARS);
    afterAll(() => void (saved === undefined ? delete process.env.VIXTAB_TEST_BATCH_CHARS : (process.env.VIXTAB_TEST_BATCH_CHARS = saved)));
    const green = 'import { test } from "bun:test";\ntest("is green", () => {});\n';
    let n = 0;
    /** A committed project with this step; run: what a run says of its units, and what is left to run. */
    const repo = (files: Record<string, string>, step: object = {}) => {
      const dir = join(root, `step${++n}`), home = `${dir}.vixtab`;
      for (const d of ["src", "test"]) mkdirSync(join(dir, d), { recursive: true });
      mkdirSync(home);
      for (const [f, text] of Object.entries({ "package.json": "{}", ...files })) writeFileSync(join(dir, f), text);
      writeFileSync(join(home, "vixtab.config.json"), JSON.stringify({ tests: { steps: [{ ...STEPS.steps[0], ...step }] }, heavy: { mem: CAP } }));
      git(dir, "init", "-q", "-b", "main");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "init");
      const c = loadConfig(dir), run = async () => {
        const lines: string[] = [], r = await runCachedTests(c, dir, { onLine: (l) => lines.push(l), heavy: false, toStderr: true });
        return {
          red: r.code !== 0, memory: r.outOfMemory, units: r.units.map((u) => [u.unit, u.ok, ...(u.ok ? [] : [u.tests])]).sort(), said: lines.filter((l) => l.includes("memory cap")), text: lines.join("\n"),
          kept: new StepRuns(stepRunsFile(c)).get("unit").length, left: new Planner(c, dir).plan(c.tests!.steps[0]).units.filter((u) => !u.green).map((u) => u.unit),
        };
      };
      return { dir, run };
    };
    const [A, B, C] = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"], CAPPED = usedUp("heavy.mem in vixtab.config.json");

    test("the file whose run ended without a report has no answer, the others have theirs; no time of that run is kept", async () => {
      each(true);
      const { dir, run } = repo({ "src/h.ts": "// hoards\n", [A]: green, [B]: `// vixtab-test-deps: src/h.ts\n${hoarding}${green}`, [C]: green }), x = await run();
      expect([x.red, x.memory, x.units, x.said, x.left, x.kept]).toEqual([true, expect.stringMatching(CAPPED), [[A, true], [C, true]], [`tests: ${SAID}${x.memory}`], [B], 0]);
      expect(x.memory).toStartWith(`unit (${B}) came up against`);
      writeFileSync(join(dir, "src/h.ts"), "// ends\n");
      const y = await run();
      expect([y.red, y.memory, y.units, y.said, y.kept]).toEqual([true, undefined, [[B, false, null]], [], 1]);
    });

    test.skipIf(!GOES_ON)("a run that was refused memory, went on and wrote its report did finish: its red test is named, its green file recorded, and the cap is said beside it", async () => {
      each(false);
      const x = await repo({ [A]: `import { expect, test } from "bun:test";\ntest("goes on", () => { ${ASK} });\ntest("adds up", () => expect(1 + 1).toBe(3));\n`, [B]: green }).run();
      expect([x.red, x.memory, x.units, x.said, x.left, x.kept]).toEqual([true, undefined, [[A, false, ["adds up"]], [B, true]], [expect.stringMatching(CAPPED)], [A], 1]);
      expect(x.said[0]).toStartWith(`tests: ran to its end, but unit (${A}, ${B}) came up against`);
    });

    test("a report that breaks off is none", async () => {
      each(false);
      const half = `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], '<testsuites><testsuite name="${A}" file="${A}"><testcase name="t" file="${A}"/></testsuite>');\n${HOARD}\n`;
      const x = await repo({ [A]: green, "half.ts": half }, { run: `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} half.ts {report} {files}` }).run();
      expect([x.red, x.memory, x.units, x.left]).toEqual([true, expect.stringMatching(CAPPED), [], [A]]);
    });

    test("a part of a split step that runs out of memory stops no other part", async () => {
      each(false);
      const pid = join(root, "hoards.pid"); // a is still running when the run of b has ended, and VixTab has seen it
      const waits = `import { existsSync, readFileSync } from "node:fs";\nimport { test } from "bun:test";\nconst on = () => { try { return !existsSync(${JSON.stringify(pid)}) || process.kill(Number(readFileSync(${JSON.stringify(pid)}, "utf8")), 0); } catch { return false; } };\nwhile (on()) await Bun.sleep(50);\nawait Bun.sleep(2000);\ntest("is green", () => {});\n`;
      const x = await repo({ [A]: waits, [B]: `await Bun.write(${JSON.stringify(pid)}, String(process.pid));\n${HOARD}\n${green}` }, { split: 2 }).run();
      expect([x.red, x.memory, x.units, x.left]).toEqual([true, expect.stringMatching(CAPPED), [[A, true]], [B]]);
      expect(x.text).toMatch(/unit#\d: out of memory; still running: unit#\d/);
    });
  });

  concurrent("the verification of main: a file without an answer from a run out of memory, and green alone, is not a flaky one", async () => {
    // Takes all the memory it gets in its first run only.
    const once = `import { existsSync, writeFileSync } from "node:fs";\nimport { test } from "bun:test";\nif (!existsSync(process.env.RUNS_LOG! + ".once")) { writeFileSync(process.env.RUNS_LOG! + ".once", ""); ${HOARD} }\ntest("is green", () => {});\n`;
    const p = await project("verify", { tests: STEPS, merge: { mem: CAP } }, { "package.json": "{}", "test/a.test.ts": once }), r = await p.vt(p.P, "verify"), text = r.out + r.err;
    expect([r.code, text]).toEqual([0, expect.stringMatching(usedUp("merge.mem in vixtab.config.json"))]);
    expect(text).toContain("test/a.test.ts: no answer from a run out of memory, then green alone on the same commit");
    expect((await p.ok("flaky")).out).toStartWith("No test needed a retry");
  });

  concurrent("a merge: the ticket comes back with that, not with red tests; nothing that was green runs again, nor the build that merge.final needs; the ticket gets in once it takes less", async () => {
    // The step's memory and that of merge.final, and a test command without steps.
    const files = { ...repo, "src/h.ts": "// fine\n", "final.ts": hoarding }, steps = [{ name: "build", run: check("build", "builds"), inputs: ["package.json"] }, ...STEPS.steps], final = `${JSON.stringify(process.execPath.replaceAll("\\", "/"))} final.ts`;
    for (const [name, more, what] of [["final", { tests: { steps }, merge: { mem: CAP, final: { run: final, after: ["build"] } } }, "merge.final "], ["whole", { tests: undefined, test: final, merge: { mem: CAP } }, "the test command "]] as const) {
      const p = await project(name, more, files), { id, W } = await p.worked({ "src/h.ts": "// hoards\n" });
      const r = await p.vt(p.P, "ticket", "merge", id), text = r.out + r.err;
      expect([name, r.code !== 0, text]).toEqual([name, true, expect.stringMatching(usedUp("merge.mem in vixtab.config.json"))]);
      expect(text).toContain(`Tests did not finish: out of memory — ${what}came up against`);
      expect([p.events("failed").map((e) => [e.id, e.reason]), text.includes("Tests failed")]).toEqual([[[id, "out-of-memory"]], false]);
      if (name === "final") expect(unitsOf(p.runs())).toEqual([...AREAS, "build"].sort());
      await p.change(W, { "src/h.ts": "// takes less\n" }, id);
      await p.ok("ticket", "merge", id);
      expect([p.runs(), p.events("merged").map((e) => e.id)]).toEqual([[], [id]]);
    }
  });

  describe("a build, once, on what an older one has left", () => {
    // Makes dist.txt of src/a.ts, which the test reads; takes all the memory it gets when a mark is there, and removes the mark.
    const bun = JSON.stringify(process.execPath.replaceAll("\\", "/")), files = {
      "package.json": "{}", ".gitignore": "dist.txt\n", "src/a.ts": "export const v = 1;\n",
      "build.ts": `import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";\nconst mark = process.env.RUNS_LOG + ".hoard";\nif (existsSync(mark)) { rmSync(mark); ${HOARD} }\nwriteFileSync("dist.txt", readFileSync("src/a.ts", "utf8"));\n`,
      "test/a.test.ts": `import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\nimport "../src/a.ts";\ntest("the build is good", () => expect(readFileSync("dist.txt", "utf8")).not.toContain("bad"));\n`,
    }, steps = [{ name: "build", run: `${bun} build.ts`, inputs: ["src/**", "build.ts"] }, STEPS.steps[0]];
    /** A ticket whose worktree has a good build, and then a change that makes a bad one. */
    const built = async (name: string) => {
      const p = await project(name, { tests: { steps, testFiles: [] }, merge: { mem: CAP, gateWorktree: true } }, files, { VIXTAB_VERIFY: "0" }), t = await p.worked({ "src/a.ts": "export const v = 2;\n" }), mark = join(p.dir, "runs.log.hoard");
      expect((await p.vt(t.W, "test")).code).toBe(0);
      await p.change(t.W, { "src/a.ts": "export const v = 3; // bad\n" }, "bad");
      writeFileSync(mark, "");
      return { p, t, mark };
    };

    concurrent("before a hand-over: its test is not recorded green on the older one, so the ticket with the bad build does not get in", async () => {
      const { p, t, mark } = await built("older"), one = await p.vt(p.P, "ticket", "hand-over", t.id);
      expect([one.code !== 0, one.err, existsSync(mark)]).toEqual([true, expect.stringContaining("out of memory — build came up against"), false]);
      expect([(await p.vt(p.P, "ticket", "merge", t.id)).code !== 0, merged(p), await fresh(p, `${bun} build.ts && bun test`)]).toEqual([true, [], 0]);
    });

    concurrent("below the only file that is asked for: that file has not run, so it is neither red nor green", async () => {
      const { p, t } = await built("asked"), c = loadConfig(p.P), [make, unit] = c.tests!.steps;
      const a = await askUnits(c, t.W, [make, unit], [{ step: "unit", unit: "test/a.test.ts" }], { phase: "pre", base: "HEAD", timeoutSec: 60, vars: { RUNS_LOG: join(p.dir, "runs.log") } }, { heavy: false });
      expect([a.reds, a.done, a.unended, a.outOfMemory]).toEqual([[], false, [{ step: "build", unit: "" }], expect.stringContaining("build came up against")]);
      expect(new Planner(c, t.W).plan(unit).units.map((u) => !!u.green)).toEqual([false]);
    });
  });
});
