// The verification of main: while a step that the tests build on is red, a commit says nothing of the tests.
import { describe, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { concurrent } from "./e2e.ts";
import { type Project, STEPS, ran, verified, verifyRepo, wasVerified } from "./verifyrepo.ts";

const { project } = verifyRepo("vixtab-verifybuild-");

describe("a step that the tests build on is red", () => {
  const build = `nl='
' text= once=
for f in src/*; do while IFS= read -r l; do text=$text$l$nl; done < "$f"; done
[ ! -e "$OUTSIDE" ] || read -r once < "$OUTSIDE"
case $once$nl$text in "fail once$nl"* | *broken*) printf failed > "$OUTSIDE"; exit 4 ;; esac
[ -d target ] || mkdir target
printf %s "$text" > target/app
`;
  const FILES_ = {
    "package.json": JSON.stringify({ name: "demo", private: true }), ".gitignore": "target/\n", "build.sh": build, "src/a.txt": "good\n", "src/b.txt": "good\n",
    "test/a.test.ts": `// vixtab-test-deps: src/**\n${ran("a")}import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("the app is good", () => expect(readFileSync("target/app", "utf8")).not.toContain("bad"));\n`,
  };
  const tests = { steps: [{ name: "build", run: ". ./build.sh", inputs: ["build.sh", "src/**"] }, { name: "unit", run: STEPS.steps[0].run, files: "test/*.test.ts" }] };
  const red = (p: Project) => p.state().red.map((r) => [r.unit || r.step, r.why, r.sha, r.below, r.over]);

  concurrent("a commit where the build is red says nothing of a test: the search passes over it, and says so; the build's own commit is named meanwhile", async () => {
    const p = await project("silent", FILES_, { tests, merge: { gateKeep: [] } });
    await wasVerified(p);
    const broke = await p.pushed({ "src/a.txt": "broken\n" }, "breaks the build");
    const first = await p.vt(p.P, "verify");
    expect([first.code, red(p)]).toEqual([1, [["build", "commit", broke, undefined, undefined], ["test/a.test.ts", "no-base", undefined, "build", undefined]]]);
    expect(first.out).toContain(`test/a.test.ts is red on ${broke.slice(0, 10)}, after the red step build, which it builds on: what it says itself is known once that is green`);
    const why = `step build is red on ${broke.slice(0, 10)}, since ${broke.slice(0, 10)} (breaks the build); until it is green, nothing is known of unit ("after" of unit says what it builds on, [] = nothing)`;
    expect([first.out.includes(`RED: ${why}`), (await p.vt(p.P, "verify", "status")).out.includes(`red: ${why}`)]).toEqual([true, true]);
    // Broken while nobody could see it, then seen.
    const [, mended] = await p.past([{ "src/b.txt": "bad\n" }, "breaks a test meanwhile"], [{ "src/a.txt": "good\n" }, "mends the build"]), then = await p.vt(p.P, "verify");
    expect([then.code, red(p)]).toEqual([1, [["test/a.test.ts", "commit", mended, undefined, 2]]]);
    expect(then.out).toContain("or one of the 2 commits right before it, which say nothing of it");
    expect(p.events("main-red").at(-1)).toMatchObject({ commit: mended, over: 2, tests: ["the app is good"] });
    // Broken after the build was mended: that commit, for certain.
    await p.pushed({ "src/b.txt": "good\n" }, "mends the test");
    await verified(p);
    const [, , bad] = await p.past([{ "src/a.txt": "broken\n" }, "breaks the build again"], [{ "src/a.txt": "good\n" }, "mends it again"], [{ "src/b.txt": "bad\n" }, "breaks the test"], [{ "notes.txt": "n\n" }, "something else"]);
    expect([(await p.vt(p.P, "verify")).code, red(p)]).toEqual([1, [["test/a.test.ts", "commit", bad, undefined, undefined]]]);
  });

  concurrent("2 tests broken behind a red build: that build runs twice on the commit, not twice for each test", async () => {
    const p = await project("shared", { ...FILES_, "test/b.test.ts": FILES_["test/a.test.ts"].replaceAll("the app", "the same app") }, { tests });
    await wasVerified(p);
    const [, mended] = await p.past([{ "src/a.txt": "broken\n", "src/b.txt": "bad\n" }, "breaks the build, and tests that nobody can see"], [{ "src/a.txt": "good\n" }, "mends the build"]), r = await p.vt(p.P, "verify");
    expect([r.code, red(p).sort()]).toEqual([1, ["a", "b"].map((t) => [`test/${t}.test.ts`, "commit", mended, undefined, 1])]);
    expect([/says nothing of \S+: step build is red there, twice/g, /says nothing of \S+ either: step build is red there/g].map((x) => [...r.out.matchAll(x)].length)).toEqual([1, 1]);
  });

  concurrent("what is known of a test stays so while the build is red, also when it is green on what an older build left; the merge that mends both takes them off", async () => {
    const p = await project("stays", FILES_, { tests });
    await wasVerified(p);
    const bad = await p.pushed({ "src/b.txt": "bad\n" }, "breaks the test");
    expect([(await p.vt(p.P, "verify")).code, red(p)]).toEqual([1, [["test/a.test.ts", "commit", bad, undefined, undefined]]]);
    const broke = await p.pushed({ "src/a.txt": "broken\n" }, "breaks the build");
    writeFileSync(join(p.H, "wt-verify", "target", "app"), "good\n");
    const r = await p.vt(p.P, "verify");
    expect([r.code, red(p).sort(), r.out.includes("green again")]).toEqual([1, [["build", "commit", broke, undefined, undefined], ["test/a.test.ts", "commit", bad, undefined, undefined]], false]);
    await p.merged({ "src/a.txt": "good\n", "src/b.txt": "good\n" });
    expect([red(p), p.events("main-green").length]).toEqual([[], 2]);
    await verified(p);
  });

  concurrent("the build is red once, then green alone: a test that was green in between runs again, and its commit is named", async () => {
    const p = await project("between", FILES_, { tests });
    await wasVerified(p);
    const bad = await p.pushed({ "src/b.txt": "bad\n" }, "breaks the test");
    writeFileSync(p.own.OUTSIDE, "fail once");
    const r = await p.vt(p.P, "verify");
    expect([r.code, r.out.includes("build: red, then green alone on the same commit"), red(p)]).toEqual([1, true, [["test/a.test.ts", "commit", bad, undefined, undefined]]]);
    // The same with a commit that breaks nothing: verified.
    await p.pushed({ "src/b.txt": "good\n" }, "mends the test");
    writeFileSync(p.own.OUTSIDE, "fail once");
    expect((await verified(p)).out).toContain("build: red, then green alone on the same commit");
  });
});
