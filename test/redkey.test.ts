// Whether a red that names no test is main's, by what it was red on (src/core/redkey.ts), and what a run makes of it (runCachedTests). End to end: batch-excuse
// (a step without files) and batch-samekey.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { mainWas } from "../src/core/mainline.ts";
import { inputsOf, onLater, runInputs, sameInputs, untouched } from "../src/core/redkey.ts";
import { type CachedTestsOptions, Planner, basedOn, runCachedTests } from "../src/core/testcache.ts";
import { type RedTest, redOn, updateLearned, updateVerify } from "../src/core/verifystate.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-redkey-")), git = gitWith({ set: TESTER }), saved = process.env.VIXTAB_MACHINE_LOCKS;
beforeAll(() => void (process.env.VIXTAB_MACHINE_LOCKS = join(root, "machine-locks")));
afterAll(() => {
  if (saved === undefined) delete process.env.VIXTAB_MACHINE_LOCKS;
  else process.env.VIXTAB_MACHINE_LOCKS = saved;
  rmSync(root, { recursive: true, force: true });
});

type Files = Record<string, string | null>;
const BASE = { "gen/a": "1\n", "src/a": "1\n", "pack/a": "1\n", "free/a": "1\n", "sub/bun.lock": "1\n", "notes.md": "1\n", "test/a.test.txt": "a\n", "test/b.test.txt": "b\n", "data/a/x": "1\n" };
/** gen, and build on it, are builds; pack builds on build; free on nothing; quiet does not say on what; all has no inputs; unit has 2 files, the first of which reads data/a. */
const STEPS = [
  { name: "gen", run: "true", inputs: ["gen/**"] }, { name: "build", run: "true", inputs: ["src/**"], after: "gen" }, { name: "pack", run: "true", inputs: ["pack/**"], after: "build" },
  { name: "free", run: "true", inputs: ["free/**"], after: [] }, { name: "quiet", run: "true", inputs: ["free/**"] }, { name: "all", run: "true", after: [] },
  { name: "unit", run: "true {files}", files: "test/*.test.txt", inputs: [], after: "build", deps: { "test/a.test.txt": ["data/a/**"], "test/b.test.txt": ["notes.md"] } },
];
let n = 0;
/** A project whose worktree is what `at` was given last on top of BASE (null: not there); it gives what plans that tree. */
function project(steps: object[] = STEPS, base: Files = BASE) {
  const dir = join(root, `r${++n}`), home = `${dir}.vixtab`;
  for (const d of [dir, home]) mkdirSync(d);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(home, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 1, mem: "512M" }, tests: { steps, testFiles: [] } }));
  const put = (files: Files) => {
    for (const [p, text] of Object.entries({ ...base, ...files })) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      if (text === null) rmSync(join(dir, p), { force: true });
      else writeFileSync(join(dir, p), text);
    }
    git(dir, "add", "-A");
  };
  put({});
  git(dir, "commit", "-q", "-m", "init");
  const c = loadConfig(dir), at = (files: Files = {}) => (put(files), new Planner(c, dir)), all = c.tests!.steps, on = (s: string) => basedOn(all, s);
  const unitOf = (pl: Planner, step: string, unit = "") => pl.plan(all.find((s) => s.name === step)!).units.find((u) => u.unit === unit)!;
  return { dir, c, all, on, at, unitOf, inputs: (pl: Planner, step: string, unit = "") => inputsOf(pl, unitOf(pl, step, unit), on(step)) };
}

describe("a run is on a later commit of main what it was while all that it runs on is the same there (runInputs)", () => {
  const X = "x.test.ts", M = "m.test.ts", N = "n.test.ts", V = "1;\n", W = "2;\n", GEN = 'import "./gen/x.json";\n';
  const base = { [X]: 'import "./lib/dep";\n', "lib/dep.js": 'import "./b.js";\n', "lib/b.js": V, [M]: V, "z.test.ts": V, "notes.md": "1\n", ".gitignore": "gen/\n" }, UNIT = { name: "unit", run: "true {files}", files: "*.test.ts", inputs: [] };
  const RUN = [{ step: "unit", parts: [[[M, N, X]]] }];
  /** What RUN runs on in the commits that have these changes to `base`; the worktree is as the last one of them left it, and has a gen/x.json. */
  const project2 = (steps: object[], more: Files = {}) => {
    const p = project(steps, { ...base, ...more });
    const commit = (changes: Files) => (p.at({ [N]: null, "lib/dep.ts": null, "bun.lock": null, ...changes }), git(p.dir, "commit", "-q", "--allow-empty", "-m", "c"), git(p.dir, "rev-parse", "HEAD").trim());
    mkdirSync(join(p.dir, "gen"));
    writeFileSync(join(p.dir, "gen/x.json"), "{}");
    return { ...p, commit, of: (sha: string, all = p.all) => runInputs(new Planner(p.c, p.dir, undefined, sha), all, p.on, RUN) };
  };
  test("what a file imports there, a file that is found first, a file that is gone, a lockfile, the command", () => {
    const p = project2([UNIT]), cases: [string, Files, boolean][] = [
      ["notes", { "notes.md": "2\n" }, true], ["a file that is not in the run", { "z.test.ts": W }, true], ["another file of the run", { [M]: W }, false], ["an import of an import", { "lib/b.js": W }, false],
      ["found before the one that is there", { "lib/dep.ts": V }, false], ["a file of the run that was not there", { [N]: V }, false], ["the import is gone", { "lib/dep.js": null }, false], ["a lockfile", { "bun.lock": "1\n" }, false],
    ];
    const first = p.commit({}), shas = cases.map(([, changes]) => p.commit(changes)), was = p.of(first);
    p.at({ [X]: V, "lib/dep.js": null, "lib/dep.ts": W }); // the ticket: nothing of it is in what a commit has
    expect(was).toMatch(/^[0-9a-f]{64}$/);
    expect(cases.map(([what], i) => [what, p.of(shas[i]) === was])).toEqual(cases.map(([what, , same]) => [what, same]));
    for (const steps of [[{ ...p.all[0], run: "true -v {files}" }], []]) expect(p.of(first, steps)).not.toBe(was);
  });
  test("a file imports what the commit has not and git ignores, though the worktree has it: nobody knows, unless every file is in its key", () => {
    const p = project2([UNIT]), DEPS = "// vixtab-test-deps: notes.md\n", url = (path: string) => `new URL("${path}", import.meta.url);\n`;
    const known = (text: string, more: Files = {}) => typeof p.of(p.commit({ [X]: text, ...more })) === "string";
    expect([DEPS + GEN, DEPS + url("./gen/x.json"), DEPS + url("./gen/")].map((text) => known(text))).toEqual([false, false, false]);
    // A path that git does not ignore is not there either, as a comment only speaks of it; one outside the repository is the same for every commit.
    expect([url("<path>"), url("./lib/none.ts"), url("../none.ts")].map((path) => known(`${DEPS}// ${path}`))).toEqual([true, true, true]);
    // What the file does not say, every file decides: what is made of one that has changed is made anew.
    const [first, notes] = ([{}, { "notes.md": "2\n" }] as Files[]).map((more) => p.of(p.commit({ [X]: GEN, ...more })));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(notes).not.toBe(first);
    // The worktree has other rules than the commit: nobody knows what git ignores there.
    const sha = p.commit({ [X]: DEPS + url("./lib/none.ts") });
    p.at({ ".gitignore": "none\n" });
    expect(p.of(sha)).toBeUndefined();
  });
  test("an observed file: also what it used in green runs, by each that is so there; not known as long as there is none", () => {
    const p = project2([{ ...UNIT, observe: true, run: "bun test {files} --reporter-outfile={report}" }], { [X]: V, "data/a": V });
    const [first, notes, data, listed] = ([{}, { "notes.md": "2\n" }, { "data/a": W }, { "data/b": V }] as Files[]).map(p.commit), all = () => [first, notes, data, listed].map((sha) => p.of(sha));
    const green = (unit: string, files: string[], dirs: string[] = [], change: Files = {}) => {
      const pl = p.at({ "data/b": null, ...change }), now = new Date().toISOString();
      expect(pl.recordObserved(p.unitOf(pl, "unit", unit), { files: new Set(files), stats: new Set(["data/none"]), dirs: new Set(dirs) }, { at: now, ms: 1, worktree: p.dir, head: first, kind: "test" }, pl)).toBeNull();
    };
    expect(all()).toEqual([undefined, undefined, undefined, undefined]);
    green(M, []);
    green(X, ["gen/x.json"]); // which git does not hold
    expect(all()).toEqual([undefined, undefined, undefined, undefined]);
    green(X, ["data/a"]);
    const read = all();
    expect(read[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(read.map((x) => x === read[0])).toEqual([true, true, false, true]);
    // Another version of the file, in the worktree of some ticket: what that used says nothing of this one. Nor does a red take away what is known.
    green(X, [], [], { [X]: W });
    const pl = p.at({ "data/b": null });
    pl.red(p.unitOf(pl, "unit", X));
    expect(all()).toEqual(read);
    // Beside another file it has listed a folder too: both are what it may use.
    green(X, [], ["data"]);
    const looked = all();
    expect(looked.map((x) => x === looked[0])).toEqual([true, true, false, false]);
    expect(looked[3]).toBe(read[0]);
  });
  test("a commit is read with 1 start of git for all that the worktree has in another way", () => {
    const names = Array.from({ length: 30 }, (_, i) => `lib/f${i}.js`), text = (i: number) => `${i < 29 ? `import "./f${i + 1}.js";\n` : ""}// ${"é".repeat(i)}\n`, all = Object.fromEntries(names.map((f, i) => [f, text(i)]));
    const p = project2([UNIT], { ...all, [X]: 'import "./lib/f0";\n' }), first = p.commit({}), trace = join(root, "trace.txt");
    p.at(Object.fromEntries(names.map((f) => [f, V])));
    process.env.GIT_TRACE = trace;
    try {
      const pl = new Planner(p.c, p.dir, undefined, first);
      expect(p.unitOf(pl, "unit", X).files!.map(([f]) => f)).toEqual([...names, X].sort());
      expect(names.map((f) => pl.tree.read(f).toString("utf8"))).toEqual(names.map((_, i) => text(i)));
    } finally {
      delete process.env.GIT_TRACE;
    }
    expect(readFileSync(trace, "utf8").split("\n").filter((l) => /built-in: git (cat-file|diff|ls-tree)/.test(l)).map((l) => /git (\S+)/.exec(l.split("built-in: ")[1])![1]).sort()).toEqual(["cat-file", "diff", "ls-tree"]);
  });
});

describe("the same inputs", () => {
  const p = project(), two = "2\n";
  for (const [says, step, change, same] of [
    ["nothing that it reads has changed", "build", { "notes.md": two, "pack/a": two, "free/a": two }, true],
    ["its own input", "build", { "src/a": two }, false],
    ["the build below it, which is green", "build", { "gen/a": two }, false],
    ["a build below through another one", "pack", { "gen/a": two }, false],
    ["a lockfile that no step names", "free", { "sub/bun.lock": two }, false],
    ["a new lockfile", "free", { "bun.lock": two }, false],
    ["a step that builds on nothing: another build", "free", { "src/a": two }, true],
    ["a step that does not say what it builds on: a build above it", "quiet", { "src/a": two }, false],
    ["a step without inputs: any file", "all", { "notes.md": two }, false],
    ["a file that is gone", "build", { "src/a": null }, false],
  ] as [string, string, Files, boolean][])
    test(`${says}: ${same ? "the same" : "others"}`, () => {
      const main = p.inputs(p.at(), step), here = p.inputs(p.at(change), step);
      expect([typeof main, typeof here, sameInputs({ tests: null, inputs: main }, { tests: null, inputs: here })]).toEqual(["string", "string", same]);
    });

  test("a key that was green once says nothing, whenever that was", () => {
    const pl = p.at(), of = (step: string) => typeof p.inputs(pl, step);
    expect([of("pack"), of("build")]).toEqual(["string", "string"]);
    pl.store.put(p.unitOf(pl, "pack").key!, { at: "2020-01-01T00:00:00Z", ms: 1, worktree: "", head: "" } as never);
    expect([of("pack"), of("build")]).toEqual(["undefined", "string"]);
  });

  test("no key, its own or that of a build: nothing can be said", () => {
    const pl = p.at(), u = p.unitOf(pl, "pack"), broken = Object.assign(p.at(), { plan: () => ({ units: [{ ...u, key: null }] }) }) as unknown as Planner;
    expect([inputsOf(pl, { ...u, key: null }, []), inputsOf(broken, { ...u, key: "k" }, p.on("free")), inputsOf(broken, { ...u, key: "k" }, p.on("pack"))]).toEqual([undefined, expect.any(String), undefined]);
  });

  const x = { tests: null, inputs: "x" };
  for (const [says, main, here, same] of [
    ["both without a name", x, x, true], ["others", x, { ...x, inputs: "y" }, false], ["unknown on both sides", { tests: null }, { tests: null }, false],
    ["both name the same test: the names say it", { ...x, tests: ["t"] }, { ...x, tests: ["t"] }, false], ["the ticket's names one", x, { ...x, tests: ["t"] }, false],
    ["no result of its own", { ...x, tests: [] }, { ...x, tests: [] }, false],
    ["red only beside others", { ...x, apart: true as const }, x, false], ["and the ticket's", x, { ...x, beside: [] }, false],
  ] as const)
    test(`2 reds on inputs that are ${same ? "the same" : "not enough"}: ${says}`, () => expect(sameInputs(main as never, here as never)).toBe(same));
});

describe("a red of an earlier commit of main, on a later one", () => {
  const p = project(), A = "test/a.test.txt", BAD = { "src/a": "bad\n" };
  /** Main was red on `was`; the ticket's tree is `tree`, and differs from main's in `changed`. */
  for (const [says, step, was, tree, changed, how] of [
    ["main and the ticket have changed nothing of it", "build", BAD, { ...BAD, "notes.md": "3\n", "pack/a": "3\n" }, ["notes.md"], "same"],
    ["main has changed it since, the ticket has not", "build", BAD, { "src/a": "worse\n", "notes.md": "3\n" }, ["notes.md"], "open"],
    ["the ticket changes it", "build", BAD, { "src/a": "worse\n" }, ["src/a"], "none"],
    ["main has mended it, and the ticket undoes that", "build", BAD, BAD, ["src/a"], "none"],
    ["the ticket has changed what the build below reads, and it is as it was then", "pack", {}, {}, ["gen/a"], "none"],
    ["the ticket has changed a lockfile", "build", BAD, BAD, ["sub/bun.lock"], "none"],
    ["the ticket deletes a file that a step does not read", "build", BAD, { ...BAD, "notes.md": null }, ["notes.md"], "same"],
    ["a test file: nothing of it has changed", A, BAD, { ...BAD, "notes.md": "3\n" }, ["notes.md"], "same"],
    ["a test file: what it reads is gone, as it was then", A, { "data/a/x": null }, { "data/a/x": null }, ["data/a/x"], "none"],
    ["a test file: a file is gone that an import may have found", A, BAD, { ...BAD, "notes.md": null }, ["notes.md"], "none"],
  ] as [string, string, Files, Files, string[], string][])
    test(`${says}: ${{ same: "it is red there too", open: "main can be asked", none: "nobody is excused" }[how]}`, () => {
      const [s, unit] = step === A ? ["unit", A] : [step, ""], red = { step: s, unit, tests: null, inputs: p.inputs(p.at(was), s, unit) }, got = onLater(p.at(tree), p.all, p.on, [red], changed);
      expect([typeof red.inputs, got.same.length, got.open.length]).toEqual(["string", Number(how === "same"), Number(how === "open")]);
    });

  test("a folder whose names a test was learned to list: a new file below it counts", async () => {
    const q = project();
    await updateLearned(q.c, () => [{ step: "unit", unit: A, path: "free", kind: "dir", from: "0", ticket: null, at: "", runs: 0, red: 0 }]);
    const red = { step: "unit", unit: A, tests: null, inputs: q.inputs(q.at(), "unit", A) }, got = (f: string) => onLater(q.at({ [f]: "1\n" }), q.all, q.on, [red], [f]);
    expect([got("notes2.md").same.length, got("free/new/x").same.length, got("free/new/x").open.length]).toEqual([1, 0, 0]);
  });

  test("a step, or a file, that is no more: nothing is said of it", () => {
    const red = (step: string, unit = "") => ({ step, unit, tests: null, inputs: "x" });
    expect(onLater(p.at(), p.all, p.on, [red("old"), red("unit", "test/old.test.txt")], [])).toEqual({ same: [], open: [] });
  });

  test("what is listed of a commit: as it was seen last, and nothing that a red step hides", () => {
    const red = (more: Partial<RedTest>): RedTest => ({ step: "unit", unit: A, tests: null, at: "", seen: "s", why: "new", ...more });
    const of = (...reds: RedTest[]) => redOn({ red: reds, judged: null } as never, "s").map((r) => r.inputs);
    expect([of(red({ below: "build" })), of(red({ inputs: "x", on: { sha: "s", tests: null, inputs: "y" } })), of(red({ inputs: "x", on: { sha: "t", tests: null, inputs: "y" } }))]).toEqual([[], ["y"], []]);
  });
});

test("what a ticket changes nothing of goes as on main: neither the unit nor a step that it builds on", () => {
  const p = project(), of = (...changed: string[]) => ["test/a.test.txt", "test/b.test.txt", "quiet"].filter((u) => untouched(p.at(Object.fromEntries(changed.map((f) => [f, f.endsWith("gone") ? null : "9\n"]))), p.unitOf(p.at(), u === "quiet" ? u : "unit", u === "quiet" ? "" : u), p.on(u === "quiet" ? u : "unit"), changed));
  expect([of("free/new"), of("pack/a"), of("notes.md"), of("test/a.test.txt"), of("other.gone")]).toEqual([["test/a.test.txt", "test/b.test.txt"], ["test/a.test.txt", "test/b.test.txt"], ["test/a.test.txt", "quiet"], ["test/b.test.txt", "quiet"], ["quiet"]]);
  expect([of("gen/a"), of("src/a"), of("sub/bun.lock")]).toEqual([[], [], []]);
});

test("a unit that is red after main's red step, and not listed itself: the message names that step", () => {
  const build: RedTest = { step: "build", unit: "", tests: null, at: "", seen: "0123456789abcdef", why: "new" }, a = { step: "unit", unit: "a", tests: null, below: "build" }, listed: RedTest = { ...build, step: "unit", unit: "a", below: "build" };
  const text = (hid: string) => `; main was red in step build at 0123456789, which hid ${hid}: hand over again when main is green, or mend it in this ticket`;
  expect([mainWas("main", [build], [a, { ...a, step: "quiet", unit: "" }]), mainWas("main", [build, listed], [a]), mainWas("main", [build], [{ ...a, below: undefined }])]).toEqual([text("a, step quiet"), text("a"), ""]);
});

describe("a run with a step that is red on main", () => {
  /** "bad" in src/a: exit 3; "killed": as if a signal had ended it. What builds on it needs its file. */
  const build = 'case $(cat src/a) in ok) : > built ;; killed) rm -f built; exit 137 ;; *) rm -f built; exit 3 ;; esac';
  const steps = [{ name: "build", run: build, inputs: ["src/**"] }, { name: "unit", run: "test -e built && ! grep -q bad {files}", files: "test/*.test.txt", inputs: [], deps: { "test/*": ["package.json"] }, after: "build" }, { name: "free", run: "! grep -q bad free/a", inputs: ["free/**"], after: [] }, { name: "later", run: "true", inputs: ["free/**"] }];
  const of = () => {
    const p = project(steps, { ...BASE, ".gitignore": "built\n", "src/a": "bad\n" });
    const run = async (files: Files, o: CachedTestsOptions = {}) => {
      p.at(files);
      const r = await runCachedTests(p.c, p.dir, { onLine: () => {}, heavy: false, uncovered: false, ...o });
      return { ...r, said: r.summary.join("\n"), units: r.units.map((u) => ({ ...u, name: u.unit ? u.unit.slice(5, 6) : u.step })) };
    };
    /** What is red on main there; nothing of it is recorded green, as in another worktree. */
    const main = async (files: Files = {}) => (await run(files, { noCache: true, knownRed: false, everyUnit: true, records: () => false })).units.filter((u) => !u.ok).map((u): RedTest => ({ step: u.step, unit: u.unit, tests: u.tests ?? null, below: u.below, inputs: u.inputs, at: "", seen: "0123456789abcdef", why: "new" }));
    return { ...p, run, main };
  };

  test("on the same inputs it stops nothing, and says why; on others it is red", async () => {
    const p = of(), mainRed = await p.main(), go = async (files: Files, o: CachedTestsOptions = {}) => {
      const r = await p.run(files, { mainRed, changed: () => Object.keys(files), ...o });
      return { ...r, how: [r.code, r.units.map((u) => `${u.name}${u.ok ? "" : u.known ? " main's" : " red"}`).join(", ")] };
    };
    expect(mainRed.map((r) => [r.step, r.tests, typeof r.inputs])).toEqual([["build", null, "string"]]); // what builds on it does not run
    // What builds on it is red without its file: main's as well when nothing of it was changed, all in 1 run, and the step after them runs.
    const same = await go({ "notes.md": "2\n" });
    expect(same.said).toContain("build: step build is red on main at 0123456789 on the same inputs, found just now: its verification has not looked for the commit yet — not by this ticket, so it stops nothing here");
    expect(same.said).toContain("unit: test/a.test.txt (+1 more) is red after step build, which is red on main at 0123456789, and nothing that it depends on was changed — not by this ticket, so it stops nothing here");
    expect([same.how, same.run.find((s) => s.step === "unit")!.parts, same.units.map((u) => u.inputs === undefined)]).toEqual([[0, "build main's, a main's, b main's, free, later"], [[["test/a.test.txt", "test/b.test.txt"]]], [false, true, true, true, true]]);
    expect(same.units.at(-1)).toMatchObject({ ok: true, unproven: true, below: "build" }); // green after it counts, and is not recorded: it may be of what an older build left
    // Changed, or nobody says what was: not main's.
    expect([(await go({ "test/a.test.txt": "bad\n" })).how, (await go({ "notes.md": "2\n" }, { changed: undefined })).how]).toEqual([[1, "build main's, a red, b main's"], [1, "build main's, a red, b red"]]);
    for (const files of [{ "src/a": "worse\n" }, { "sub/bun.lock": "2\n" }] as Files[]) expect((await go(files)).how).toEqual([3, "build red"]);
    // The verification takes a red for a red.
    expect((await go({}, { knownRed: false })).code).toBe(3);
  }, LIMIT);

  test("one that something else ended says nothing: it is not on main's inputs, nor is main's on its", async () => {
    const p = of(), killed = { "src/a": "killed\n" }, main = await p.main(killed);
    expect(main.map((r) => [r.tests, r.inputs])).toEqual([[[], undefined]]);
    expect((await p.run(killed, { mainRed: [{ ...main[0], tests: null, inputs: p.inputs(p.at(killed), "build") }] })).code).toBe(137);
  }, LIMIT);

  test("a step that was green on these inputs before is not excused: something else than they decides", async () => {
    const p = of(), [red] = await p.main(), pl = p.at();
    pl.store.put(p.unitOf(pl, "build").key!, { at: "2020-01-01T00:00:00Z", ms: 1, worktree: "", head: "" } as never);
    expect((await p.run({}, { mainRed: [red], noCache: true })).code).toBe(3);
  }, LIMIT);

  test("vixtab test goes by what the verification of main lists", async () => {
    const p = of(), [red] = await p.main(), free = { step: "free" };
    await updateVerify(p.c, (s) => void (s.red = [red]));
    const r = await p.run({ "notes.md": "2\n" }, free);
    expect([r.code, (await p.run({}, { step: "build" })).code, (await p.run({ "src/a": "worse\n" }, { step: "build" })).code]).toEqual([0, 0, 3]);
    await updateVerify(p.c, (s) => void (s.red = [{ ...red, on: { sha: "abcdef0123456789", tests: null, inputs: "others" } }])); // seen last on others
    expect((await p.run({}, { step: "build" })).code).toBe(3);
  }, LIMIT);
});
