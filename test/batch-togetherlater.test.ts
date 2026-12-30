// Main was red on an earlier commit in a file only together with others. On a later one that counts while all that its run ran on is the same (runInputs: redkey); once it is not,
// main is asked before it excuses anybody, or stops anybody (holds, openRuns, wasTogether in batch.ts). End to end.
import { expect } from "bun:test";
import { join } from "node:path";
import { doesNotWork } from "../src/core/checkout.ts";
import { loadConfig } from "../src/core/config.ts";
import { Locks } from "../src/core/locks.ts";
import { updateVerify } from "../src/core/verifystate.ts";
import { concurrent } from "./e2e.ts";
import { type Project, handRepo, verified } from "./handrepo.ts";
import { NAMED, behind, cfg, commands, files, leaves, merge, says, saysOwn, src, stateOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-togetherlater-", { VIXTAB_VERIFY: "1" });
const heavy = { slots: 2, mem: "512M" };
/** From now on no verification runs, until this is given back. */
const unverified = async (p: Project) => {
  const L = new Locks(join(p.H, "locks"));
  let free: (() => void) | null = null;
  await p.until("no verification runs", () => !!(free ??= L.tryTake("verify", "no verification runs before this is given back")));
  return free!;
};
/** The verification has listed x on commit `sha`: red only together, in the run of these files. */
const listed = (p: Project, sha: string, of = ["m", "n", "x", "y", "z"]) => {
  const beside = [{ step: "unit", parts: [[of.map((u) => `test/${u}.test.ts`)]] }], red = { step: "unit", unit: "test/x.test.ts", tests: ["x is alone"], beside, apart: true as const, at: new Date().toISOString(), seen: sha, why: "no-base" as const };
  return updateVerify(loadConfig(p.P), (s) => void (s.rounds++, (s.judged = sha), s.red.push(red)));
};
/** A ticket on the newest main that changes what x reads, and m, which leaves something for x as before; no 2 of them alike. */
const both = (p: Project, k: number, x = src(10 + k)) => p.worked({ "src/x.ts": x, "src/m.ts": `${leaves("x")}${"\n".repeat(k)}` });

concurrent("the merge worker has seen it on main, and no verification since", async () => {
  const p = await project("seen", { ...cfg(NAMED), heavy }, files);
  await verified(p);
  const free = await unverified(p);
  await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]);
  expect(await merge(p, (await both(p, 1)).id)).toBe("in");
  // Nothing of the run has changed since, but that ticket: it was red with it as well. No merge makes the run again.
  await p.past([{ "notes.txt": "1\n" }, "a note"]);
  p.runs();
  expect(await merge(p, (await both(p, 3)).id)).toBe("in");
  expect(behind(p.runs(), "wt-merge", "m", "x")).toBe(0);
  // That ticket has changed what the run reads, and main is asked: it is red there still, and the ticket keeps its place.
  expect(await merge(p, (await both(p, 4)).id)).toBe("in");
  expect(behind(p.runs(), "wt-merge", "m", "x")).toBe(2);
  // Mended by a push, and broken again: also when the session's own test run, in which x ran alone, has left nothing to run.
  await p.past([{ "src/x.ts": src(5, "robust") }, "mends x"]);
  const guilty = await both(p, 6);
  expect((await p.vt(guilty.W, "test")).code).toBe(0);
  expect(await merge(p, guilty.id)).toMatch(says(guilty.id, "x"));
  // One that leaves it mended gets in.
  expect(await merge(p, (await both(p, 7, src(17, "robust"))).id)).toBe("in");
  // Main has it once more, and m and x are what is due with a ticket that touches neither: it is not to blame, and that main had it is not forgotten for that.
  await p.past([{ "src/m.ts": `${leaves("x")}${"\n".repeat(8)}`, "src/x.ts": src(18) }, "m leaves x again"]);
  expect(await merge(p, (await p.worked({ "notes.txt": "2\n" })).id)).toBe("in");
  await p.past([{ "src/m.ts": src(9) }, "m leaves nothing"]);
  // Only m is due with this one, and it is green alone.
  const again = await p.worked({ "src/m.ts": `${leaves("x")}${"\n".repeat(10)}` });
  expect(await merge(p, again.id)).toMatch(says(again.id, "x"));
  expect(p.events("failed").map((e) => e.id)).toEqual([guilty.id, again.id]);
  free();
});

for (const gate of [true, false])
  concurrent(`it is listed, and m and x run in another run now: main is asked about that one, ${gate ? "in the gate worktree" : "by its verification"}`, async () => {
    const p = await project(`another${gate}`, { ...cfg(NAMED, { gateWorktree: gate }), heavy }, files);
    await verified(p);
    await listed(p, (await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]))[0]);
    // Both have changed on main, so they are what is due with a ticket that touches neither, and x is red behind m: main has that too.
    await p.past([{ "src/m.ts": `${leaves("x")}\n`, "src/x.ts": src(3) }, "m and x are changed, and m still leaves x"]);
    expect(await merge(p, (await p.worked({ "notes.txt": "1\n" })).id)).toBe("in");
    await p.idle();
    // m leaves nothing any more, and another file does, with the ticket: main has not that, and x was not kept apart from it.
    const free = await unverified(p);
    await p.past([{ "src/m.ts": src(4), "src/x.ts": src(4) }, "m leaves nothing"]);
    const guilty = await p.worked({ "src/n.ts": leaves("x"), "src/x.ts": src(5) }), end = merge(p, guilty.id);
    if (!gate) await p.until("it waits for main", () => !!stateOf(p).ask?.some((a: { apart?: true }) => !a.apart));
    free();
    expect(await end).toMatch(gate ? says(guilty.id, "x") : saysOwn("x"));
    expect(p.events("failed").map((e) => e.id)).toEqual([guilty.id]);
  });

concurrent("an observed step whose files share a process: a red together is known by what its files used on that main, not by what they used last", async () => {
  const bare = Object.fromEntries(["m", "n", "x", "y", "z"].map((u) => [`test/${u}.test.ts`, files[`test/${u}.test.ts` as keyof typeof files].replace(`// vixtab-test-deps: src/${u}.ts\n`, "")]));
  const p = await project("observed", { ...cfg({ ...NAMED, observe: true }), heavy }, { ...files, ...bare });
  Object.assign(p.own, { VIXTAB_OBSERVE_ISOLATE: "0" });
  await verified(p);
  let free = await unverified(p);
  await listed(p, (await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]))[0]);
  await p.past([{ "notes.txt": "1\n" }, "a note"]);
  free();
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  // The run was red there, and its files have been green since: what they used is known, so that run is not made again with a ticket that changes one of them.
  expect(stateOf(p).red.map((r: any) => [r.unit, r.apart, typeof r.on.inputs])).toEqual([["test/x.test.ts", true, "string"]]);
  p.runs();
  expect(await merge(p, (await p.worked({ "src/x.ts": src(3) })).id)).toBe("in");
  expect(commands(p.runs(), "wt-merge")).toEqual(["x"]);
  await p.idle();
  // Mended, and all are green on that. Then a ticket runs an m that reads nothing, in its own worktree: that says nothing of main's m, which a ticket has leave the same again.
  free = await unverified(p);
  await p.past([{ "src/m.ts": src(4) }, "m leaves nothing"]);
  expect(await merge(p, (await p.worked({ "src/y.ts": src(5), "src/m.ts": src(5) })).id)).toBe("in");
  expect((await p.vt((await p.worked({ "test/m.test.ts": 'import { test } from "bun:test";\ntest("m is there", () => {});\n' })).W, "test")).code).toBe(0);
  const guilty = await p.worked({ "src/m.ts": `${leaves("x")}\n` });
  expect(await merge(p, guilty.id)).toMatch(says(guilty.id, "x"));
  free();
});

concurrent("the merge worker has seen it on main, and a ticket asks about that very run while the gate worktree has a pause: that main had it stays known", async () => {
  const p = await project("paused", { ...cfg(NAMED, { gateWorktree: null, heavy: false }), heavy }, files);
  await verified(p);
  const free = await unverified(p), asked = () => stateOf(p).ask.map((a: any) => a.run[0].parts.flat(2).length);
  await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]);
  expect(await merge(p, (await both(p, 1)).id)).toBe("in");
  expect(stateOf(p).ask).toEqual([expect.objectContaining({ apart: true })]);
  doesNotWork(loadConfig(p.P), { command: null }, { text: "test/y.test.ts is red", last: "", passed: "T-001", lacks: [], ms: 3_600_000 });
  // Main has it still, on other inputs, and nobody waits here for what main says: the ticket is back, and its question is open.
  await p.past([{ "src/m.ts": `${leaves("x")}${"\n".repeat(2)}` }, "m is changed, and still leaves x"]);
  expect(await merge(p, (await p.worked({ "src/m.ts": `${leaves("x")}${"\n".repeat(3)}` })).id)).toMatch(/nobody has looked on [0-9a-f]{10} yet/);
  expect(asked()).toEqual([2]);
  // Mended, and all are green on that: only m is due with a ticket that has it leave x again.
  await p.past([{ "src/m.ts": src(4) }, "m leaves nothing"]);
  expect(await merge(p, (await p.worked({ "notes.txt": "1\n" })).id)).toBe("in");
  const guilty = await p.worked({ "src/m.ts": `${leaves("x")}${"\n".repeat(5)}` });
  expect(await merge(p, guilty.id)).toMatch(saysOwn("x"));
  // Main has answered, green: what it had is over with the question.
  free();
  expect((await p.vt(p.P, "verify")).code).toBe(0);
  expect(stateOf(p).ask).toEqual([]);
  expect(await merge(p, guilty.id)).toMatch(saysOwn("x"));
});

for (const no of ["heavy slot", "verification"])
  concurrent(`nobody waits for main without a ${no}: a ticket that changes nothing of the run gets in, another one comes back until main is verified`, async () => {
    const p = await project(`no-${no[0]}`, { ...cfg(NAMED, { gateWorktree: false, ...(no === "heavy slot" ? { heavy: false } : {}) }), heavy }, files);
    await verified(p);
    const free = await unverified(p), change = (k: number) => p.past([{ "src/m.ts": `${leaves("x")}${"\n".repeat(k)}`, "src/x.ts": src(2 + k) }, `m leaves x, ${k}`]);
    await listed(p, (await change(0))[0], ["m", "n", "x"]);
    await change(1);
    if (no === "verification") Object.assign(p.own, { VIXTAB_VERIFY: "0" });
    // m, x and z are what is due with it, a run that nobody has made on main, and z may be what leaves something for x.
    const other = await p.worked({ "src/z.ts": src(4) }), got = await merge(p, other.id);
    expect(got).toMatch(saysOwn("x"));
    expect(got).toMatch(/nobody has looked on [0-9a-f]{10} yet: hand over again once main is verified \(/);
    expect(got).toContain(no === "heavy slot" ? "(vixtab verify)" : "(the verification is off, so run vixtab verify)");
    // m and x are due, both as they are on main.
    await change(2);
    p.runs();
    expect(await merge(p, (await p.worked({ "notes.txt": "1\n" })).id)).toBe("in");
    if (no === "heavy slot") expect(stateOf(p).ask.map((a: any) => [a.run[0].parts.flat(2).length, a.apart])).toContainEqual([2, undefined]);
    free();
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    expect(await merge(p, other.id)).toBe("in");
  });

concurrent("it is listed, and the tickets are tested in their own worktrees: they wait for what main says", async () => {
  const p = await project("listed", { ...cfg(NAMED, { gateWorktree: false }), heavy }, files);
  await verified(p);
  await listed(p, (await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]))[0]);
  await p.past([{ "src/m.ts": `${leaves("x")}\n` }, "m is changed, and still leaves x"]);
  expect(await merge(p, (await p.worked({ "src/x.ts": src(3) })).id)).toBe("in");
  expect(p.events("failed")).toEqual([]);
  await p.idle();
  const free = await unverified(p);
  await p.past([{ "src/x.ts": src(4, "robust") }, "mends x"]);
  const guilty = await p.worked({ "src/x.ts": src(5) }), end = merge(p, guilty.id);
  await p.until("it waits for main", () => stateOf(p).ask?.length === 1);
  free();
  expect(await end).toMatch(saysOwn("x"));
});
