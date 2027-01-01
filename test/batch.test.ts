// The merge worker (src/core/batch.ts) end to end through the CLI, in throwaway repositories (handrepo.ts): tickets handed over (ticket
// hand-over) or waited for (ticket merge) are put on main together, tested once and pushed; the one that breaks a test comes
// back; a worker that is killed loses nothing and pushes nothing untested. More: batch-push.test.ts, batch-red.test.ts.
import { describe, expect, mock } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSlotLines } from "../src/core/phaselog.ts";
import { readProgress } from "../src/core/progress.ts";
import { TestStore } from "../src/core/testcache.ts";
import { readVerify } from "../src/core/verifystate.ts";
import { concurrent } from "./e2e.ts";
import { AREAS, FILES, STEPS, area, handRepo, logs, unitsOf, verified } from "./handrepo.ts";

mock.module("vscode", () => ({ workspace: {}, window: {}, commands: {}, StatusBarAlignment: {}, ViewColumn: {} }));
const ext = require("../extension/extension.js").progress;
const { git, project } = handRepo("vixtab-batch-");

describe("batches", () => {
  concurrent("what is handed over while a run is on is the next batch: 5 tickets, 2 runs; each has its own merged event, is done and gone", async () => {
    const p = await project("two-runs");
    await verified(p);
    const ts: { id: string; W: string }[] = [];
    for (const x of AREAS) ts.push(await p.worked({ [`src/${x}.ts`]: "export const v = 2;\n" }));
    p.hold();
    const first = await p.ok("ticket", "hand-over", ts[0].id);
    expect(first.out).toContain(`${ts[0].id} is handed over`);
    expect(first.out).toContain("NOT on main yet");
    await p.running("a");
    expect((await p.vt(p.P, "ticket", "done", ts[0].id)).code).toBe(2);
    await Promise.all(ts.slice(1).map((t) => p.ok("ticket", "hand-over", t.id)));
    expect(await p.status()).toEqual(Object.fromEntries(ts.map((t) => [t.id, "⏳ HANDED OVER"])));
    p.go();
    await p.idle();

    const rs = p.runs();
    expect(unitsOf(rs)).toEqual(AREAS); // each test file ran once, in 2 runs
    expect(rs.find((r) => r.unit === "a")!.train).toEqual([]);
    const second = rs.filter((r) => r.unit !== "a");
    expect(second.map((r) => r.train.slice().sort())).toEqual(second.map(() => ts.slice(1).map((t) => t.id)));
    expect((await p.subjects()).sort()).toEqual(ts.map((t, i) => `${t.id}: src/${AREAS[i]}.ts`));
    const merged = p.events("merged");
    expect(merged.map((e) => [e.id, e.commits.length]).sort()).toEqual(ts.map((t) => [t.id, 1]));
    for (const e of merged) expect(await git(p.origin, "log", "-1", "--format=%s", e.commits[0].sha)).toContain(e.id);
    expect(p.events("done").map((e) => e.id).sort()).toEqual(ts.map((t) => t.id));
    expect(ts.filter((t) => existsSync(t.W))).toEqual([]);
    expect(Object.values(await p.status())).toEqual(ts.map(() => "✅ DONE"));
  });

  concurrent("whoever waits sees where it is: ticket merge, vixtab progress, ticket show and the status bar say what the worker does, the ticket's place, how long is left", async () => {
    const p = await project("progress", {}, FILES, { VIXTAB_PROGRESS_SEC: "1" });
    await verified(p);
    const ts: { id: string; W: string }[] = [];
    for (const x of ["a", "b", "c"]) ts.push(await p.worked({ [`src/${x}.ts`]: "export const v = 2;\n" }));
    // Each file took 10 minutes the last time.
    const store = join(p.H, "test-cache");
    for (const f of readdirSync(store).filter((x) => /^[0-9a-f]{64}\.json$/.test(x))) writeFileSync(join(store, f), readFileSync(join(store, f), "utf8").replace(/"ms":\s*\d+/, '"ms":600000'));
    const [a, b, d] = ts.map((t) => t.id), records = () => readProgress(p.H);
    p.hold();
    const first = p.vt(p.P, "ticket", "merge", a);
    await p.running("a");
    const second = p.watched("ticket", "merge", b);
    await p.until(`${b} is handed over`, () => !!p.handed(b));
    await p.ok("ticket", "hand-over", d);
    await p.until("both wait with an estimate", () => records().filter((r) => r.phase === "wait-batch" && r.place?.waiting === 1 && r.expectedMs && r.detail).length === 2);
    const all = (await p.ok("progress")).out;
    expect(all).toMatch(new RegExp(`^\\[merge ${a}\\] tests-pre \\S+ \\d+% \\d+s of ~\\S+, eta \\d+m`, "m"));
    expect(all).toMatch(new RegExp(`^\\[merge ${b}\\] wait-batch \\d+s of ~\\S+ \\(\\d+%\\), eta \\d+m\\S* · 1st of 1 in line \\(with ${d}\\)$`, "m"));
    expect(all).toMatch(new RegExp(`^\\[merge ${d}\\] wait-batch .* · 1st of 1 in line \\(with ${b}\\)$`, "m"));
    expect((await p.ok("ticket", "show", d)).out).toMatch(new RegExp(`^merge: waiting for the merge worker, 1st of 1 in line, \\d+s elapsed, ~\\d+m\\S* left \\(with ${b}\\)$`, "m"));
    // The status bar of that ticket's tab: the extension's text of the same records.
    const bar = ext.orderByActive(records(), `VE-${d}`, () => "VE");
    expect(ext.progressStatusText(bar.runs, Date.now(), { active: bar.active })).toMatch(new RegExp(`^▸${d} wait-batch 1st \\d+m\\S* · ${a} [●○]{5} \\d+% \\d+m\\S* · ${b} wait-batch 1st \\d+m\\S*$`));
    await p.until("the merge that waits has said it again", () => second.err().split(`[merge ${b}] wait-batch `).length > 2);
    const held = second.err().split(`[merge ${b}] wait-batch `).length - 1; // so often while ${a}'s runs: between the 2 batches nothing does
    // The next batch is held too: however fast it is, its merge has time to say that it runs.
    p.hold("b");
    p.go();
    const inBatch = `[merge ${b}, 1st of 2 in the batch ${b}, ${d}] `;
    await p.until("the merge says that its batch runs", () => second.err().includes(inBatch));
    p.go("b");
    const [one, two] = [await first, await second.end];
    await p.idle();
    expect([one.code, two.code]).toEqual([0, 0]);
    expect(one.err).toMatch(new RegExp(`^\\[merge ${a}\\] tests-pre .*eta`, "m"));
    const lines = two.err.split("\n"), waits = lines.flatMap((l, i) => (l.startsWith(`[merge ${b}] wait-batch `) ? [i] : []));
    expect(held).toBeGreaterThan(1);
    for (const i of waits.slice(0, held)) expect(lines[i + 1]).toStartWith(`  now: [merge ${a}] `);
    expect(records()).toEqual([]);
  });

  concurrent("one red among them: the 4 others are merged, that one comes back with its test and log; fixed, it goes through", async () => {
    const p = await project("one-red");
    await verified(p);
    const ts: { id: string; W: string }[] = [];
    for (const x of AREAS) ts.push(await p.worked({ [`src/${x}.ts`]: `export const v = ${x === "c" ? -1 : 2};\n` }));
    p.hold();
    await p.ok("ticket", "hand-over", ts[0].id);
    await p.running("a");
    for (const t of ts.slice(1)) await p.ok("ticket", "hand-over", t.id);
    p.go();
    await p.idle();
    const bad = ts[2], good = ts.filter((t) => t !== bad);
    expect(p.events("merged").map((e) => e.id).sort()).toEqual(good.map((t) => t.id));
    expect(p.returned(bad.id)).toMatchObject({ reason: "tests-failed", code: 1, files: ["test/c.test.ts"], message: expect.stringContaining('test/c.test.ts ("c is positive")') });
    expect(readFileSync(p.returned(bad.id)!.log!, "utf8")).toContain("c is positive");
    expect(p.events("failed").map((e) => [e.id, e.reason, e.returned])).toEqual([[bad.id, "tests-failed", true]]);
    expect((await p.status())[bad.id]).toBe("⏳ RETURNED");
    // A slot whose tests were red is not said to be green, though the others are on main without another run.
    expect(readSlotLines(join(p.dir, "machine-locks")).filter((l) => l.what?.startsWith("merge")).map((l) => [l.what, l.files, l.of, l.ok])).toEqual([["merge unit x1", 1, 5, true], ["merge unit x1", 4, 5, false]]);
    // Only the red file ran more than once.
    expect(unitsOf(p.runs()).filter((u) => u !== "c")).toEqual(["a", "b", "d", "e"]);
    const wait = await p.ok("wait", bad.id, "--as", "S-orch", "--no-rebase");
    expect(wait.out).toMatch(new RegExp(`^returned ${bad.id} tests-failed .*${bad.id}\\.log$`, "m"));

    await p.change(bad.W, { "src/c.ts": "export const v = 3;\n" }, `${bad.id} fixed`);
    await p.ok("ticket", "hand-over", bad.id);
    await p.idle();
    expect(p.returned(bad.id)).toBeNull();
    expect((await p.status())[bad.id]).toBe("✅ DONE");
    expect((await p.subjects()).at(-1)).toBe(`${bad.id} fixed: src/c.ts`);
  });

  concurrent("a worker killed in the middle of a run: nothing is pushed, nothing lost; the next command that looks starts another", async () => {
    const p = await project("killed");
    await verified(p);
    const one = await p.worked({ "src/a.ts": "export const v = 2;\n" }), two = await p.worked({ "src/b.ts": "export const v = 2;\n" }), before = await p.mainHead();
    p.hold();
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    await p.ok("ticket", "hand-over", two.id);
    process.kill(p.worker(), "SIGKILL");
    await p.until("the worker is gone", () => !p.worker());
    expect(await p.mainHead()).toBe(before);
    expect([p.handed(one.id)?.id, p.handed(two.id)?.id]).toEqual([one.id, two.id]);
    p.go();
    p.runs();
    await p.ok("ticket", "list");
    await p.idle();
    expect(p.events("merged").map((e) => e.id).sort()).toEqual([one.id, two.id]);
    expect(unitsOf(p.runs())).toEqual(["a", "b"]); // one batch, tested from the start
  });
});

describe("the verification of main after a batch", () => {
  concurrent("runs only what the batch did not run on the pushed commit; a file the batch found green in the cache runs; nothing left: verified without a run", async () => {
    const p = await project("credit");
    await verified(p);
    await p.ok("ticket", "hand-over", (await p.worked({ "src/a.ts": "export const v = 2;\n" })).id);
    await p.idle();
    expect(unitsOf(p.runs())).toEqual(["a"]);
    const v = await p.ok("verify");
    expect(v.out).toContain("1 of 5 files ran on it in its batch, 4 to run");
    expect(unitsOf(p.runs())).toEqual(["b", "c", "d", "e"]);
    expect(readSlotLines(join(p.dir, "machine-locks")).filter((l) => l.files).slice(-2).map((l) => [l.what, l.files, l.of, l.ok])).toEqual([["merge unit x1", 1, 5, true], ["verify unit x1", 4, 5, true]]);

    await p.ok("ticket", "hand-over", (await p.worked(Object.fromEntries(AREAS.map((x) => [`src/${x}.ts`, "export const v = 3;\n"])))).id);
    await p.idle();
    expect(unitsOf(p.runs())).toEqual(AREAS);
    expect((await p.ok("verify")).out).toContain("5 of 5 files ran on it in its batch, 0 to run");
    expect(p.runs()).toEqual([]);
    expect(readVerify({ home: p.H }).verified?.sha).toBe(await p.mainHead());
    expect((await p.ok("verify", "status")).out).toMatch(/^main [0-9a-f]{10}: verified \(5 of 5 files ran on it in its batch, 0 to run\)$/m);
  });

  concurrent("a run in the ticket's own worktree counts for nothing: everything runs", async () => {
    const p = await project("no-credit"); // never verified: no batches yet
    await p.ok("ticket", "merge", (await p.worked({ "src/a.ts": "export const v = 2;\n" })).id);
    expect(unitsOf(p.runs())).toEqual(AREAS);
    expect((await p.ok("verify")).out).not.toContain("ran on it in its batch");
    expect(unitsOf(p.runs())).toEqual(AREAS);
  });
});

describe("quick tests before a hand-over", () => {
  concurrent("they judge nothing, so they stop at a red step and name its test; one that hangs is named too", async () => {
    const test = (u: string, does: string) => `import { appendFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\nimport { v } from "../src/q.ts";\nappendFileSync(process.env.RUNS_LOG!, JSON.stringify({ unit: "${u}" }) + "\\n");\n${does}\n`;
    const p = await project("quick-stops", { tests: { steps: ["q", "r"].map((name) => ({ ...STEPS.steps[0], name, files: `test/${name}.test.ts` })), testFiles: [] }, merge: { testTimeout: "15s" } }, {
      "package.json": "{}", "src/q.ts": "export const v = 1;\n", "test/q.test.ts": test("q", 'test("q", () => expect(v).not.toBe(2));'), "test/r.test.ts": test("r", 'if (v > 1) await Bun.sleep(60_000);\ntest("r", () => {});'),
    }), t = await p.worked({ "src/q.ts": "export const v = 2;\n" });
    const said = async () => (await p.vt(p.P, "ticket", "hand-over", t.id)).err.split("\n").filter((l) => l.includes("was not handed over")).join("\n");
    expect([await said(), unitsOf(p.runs())]).toEqual([expect.stringContaining(`Tests failed (exit 1): test/q.test.ts — ${t.id} was not handed over`), ["q"]]);
    await p.change(t.W, { "src/q.ts": "export const v = 3;\n" }, "hangs");
    expect([await said(), unitsOf(p.runs())]).toEqual([expect.stringContaining(`Tests timed out after 15s; test/r.test.ts did not end — ${t.id} was not handed over`), ["q", "r"]]);
  });

  concurrent("only what its own changes reach by imports runs, with a step that takes no longer; red: not handed over, green: the batch runs the rest", async () => {
    const steps = [...["fast", "slow"].map((s) => ({ name: s, run: logs(s), inputs: ["src/**"] })), STEPS.steps[0]].map((s) => ({ ...s, after: [] })); // none builds on another
    const p = await project("quick", { tests: { steps } }, {
      ...FILES, "src/q.ts": "export const q = 1;\n",
      "test/q.test.ts": area("a").replace("// vixtab-test-deps: src/a.ts", 'import { q } from "../src/q.ts";').replace(/^const v = .*$/m, "const v = q;").replaceAll("a is", "q is").replace('unit: "a"', 'unit: "q"'),
    });
    await verified(p);
    // How long each took is said here, not measured: a step without files joins the quick ones by its times, and on a busy machine any of them may take the longest.
    const store = new TestStore(join(p.H, "test-cache"));
    for (const [step, unit, minutes] of [["slow", "", 60], ["unit", "test/q.test.ts", 30]] as const) {
      const last = store.getLast(step, unit)!, ms = minutes * 60_000;
      store.put(last.key, { ...store.peek(last.key)!, ms });
      store.putLast(step, unit, { ...last, recent: [ms] });
    }
    const t = await p.worked({ "src/q.ts": "export const q = -1;\n", "src/b.ts": "export const v = 2;\n" });
    const red = await p.vt(p.P, "ticket", "hand-over", t.id);
    expect([red.code, red.err]).toEqual([1, expect.stringContaining(`Tests failed (exit 1): test/q.test.ts — ${t.id} was not handed over`)]);
    expect([p.handed(t.id), (await p.status())[t.id], p.worker()]).toEqual([null, "⏳ DOING", 0]);
    expect(unitsOf(p.runs())).toEqual(["fast", "q"]);

    await p.change(t.W, { "src/q.ts": "export const q = 2;\n" }, "fixed");
    const ok = await p.ok("ticket", "hand-over", t.id);
    expect(ok.out).toContain("== Quick tests: 2 tied to its own changes by imports or learned dependencies; the merge worker runs what else is due (2 now)");
    expect(ok.out).toContain('   left to the merge worker, as it may take longer in this worktree than those tests: 1 step without "files" (slow)\n');
    await p.idle();
    expect(unitsOf(p.runs())).toEqual(["b", "fast", "q", "slow"]);
    expect((await p.status())[t.id]).toBe("✅ DONE");
  });
});

describe("ticket merge waits for the worker", () => {
  concurrent("exit 0 is on main, its worktree at the pushed commit; red is the tests' exit code with their output; a conflict leaves the rebase to resolve", async () => {
    const p = await project("waiting");
    const one = await p.worked({ "src/a.ts": "export const v = 2;\n" }), clash = await p.worked({ "src/a.ts": "export const v = 7;\n" }), red = await p.worked({ "src/b.ts": "export const v = -1;\n" });
    const m = await p.ok("ticket", "merge", one.id);
    expect(m.out).toContain("Pushed to main:");
    expect(m.out).toContain("merge timings:");
    expect((await git(one.W, "rev-parse", "HEAD")).trim()).toBe(await p.mainHead());
    expect((await git(one.W, "symbolic-ref", "--short", "HEAD")).trim()).toBe("vixtab/T-001");
    expect((await p.status())[one.id]).toBe("⏳ DOING");
    await p.ok("ticket", "done", one.id);

    const c = await p.vt(p.P, "ticket", "merge", clash.id);
    expect([c.code, c.err]).toEqual([4, expect.stringContaining("Rebase conflict in src/a.ts")]);
    expect(await git(clash.W, "status")).toContain("rebase in progress");

    const r = await p.vt(p.P, "ticket", "merge", red.id);
    expect([r.code, r.err]).toEqual([1, expect.stringContaining("Tests failed (exit 1): test/b.test.ts")]);
    expect(r.out + r.err).toContain("b is positive");
    expect((await git(red.W, "symbolic-ref", "--short", "HEAD")).trim()).toBe(`vixtab/${red.id}`);
    expect((await p.subjects()).length).toBe(1);
  });
});
