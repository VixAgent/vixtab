// Batches in every project, without a setting: a green run in the clean checkout is pushed, after a red one that names no test each ticket is
// tested in its own worktree (src/core/checkout.ts, batch.ts). When that is worth it, and when what did not work is tried again: checkout.test.ts. Tests that name their files: batch-files. End to end through the CLI, in throwaway repositories (checkrepo.ts).
import { describe, expect } from "bun:test";
import type { Config } from "../src/core/config.ts";
import { gateStateOf } from "../src/core/gatewt.ts";
import { HOUR, back, bad, behind, cheap, check, config, files, flaky, merged, next, none, said, slow, src, tickets, together, where } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { type Project, handRepo, verified } from "./handrepo.ts";
import { printed } from "./printed.ts";

const { project } = handRepo("vixtab-batchcheckout-");

describe("nothing but a test command", () => {
  concurrent("3 tickets, 2 runs, all on main; a single ticket is tested in wt-merge too once that is known to be cheaper", async () => {
    const p = await project("plain", { tests: undefined, test: check() }, files), ts = await tickets(p, src("a"), src("b"), src("c"), src("d"), src("e"));
    await behind(p, ts.slice(0, 3), "check");
    expect(where(p, "check")).toEqual([`wt-${ts[0].id}`, `wt-merge ${ts[1].id} ${ts[2].id}`]);
    const m = await p.ok("ticket", "merge", ts[3].id);
    expect(m.out).not.toContain("one ticket at a time");
    expect(where(p, "check")).toEqual([`wt-${ts[3].id}`]);
    cheap(p);
    await p.ok("ticket", "merge", ts[4].id);
    expect(where(p, "check")).toEqual(["wt-merge"]);
    expect(merged(p)).toEqual(ts.map((t) => t.id));
  });

  /** What is known of the cost. */
  const tookIn = (p: Project) => gateStateOf({ home: p.H } as Config).shown!.tests.took;
  concurrent("how long a run takes is measured in wt-merge, once that is there, and in a ticket's own worktree", async () => {
    const p = await project("measured", { tests: undefined, test: check("check", "slow") }, files), ts = await tickets(p, ...["a", "b", "c", "d", "e"].map((x) => src(x))), [a, b, c, d, e] = ts.map((t) => t.id), took = () => tookIn(p);
    await together(p, ts.slice(0, 2));
    expect([where(p, "check"), took()]).toEqual([[`wt-merge ${a} ${b}`], undefined]); // it had to be made
    await p.ok("ticket", "merge", c);
    slow(p);
    await together(p, ts.slice(3, 5));
    expect([where(p, "check"), took()!.gate!.ms > 4000, took()!.own! > 0]).toEqual([[`wt-${c}`, `wt-merge ${d} ${e}`], true, true]);
  });

  concurrent("a red ticket in a project that never batched: that one comes back from its own worktree, the others are merged, and nothing keeps the next ones from being a batch", async () => {
    const p = await project("one-bad", { tests: undefined, test: check() }, files), ts = await tickets(p, src("a"), src("b"), src("c", bad), src("d")), [a, b, c, d] = ts.map((t) => t.id);
    await behind(p, ts, "check");
    expect(where(p, "check")).toEqual([`wt-${a}`, `wt-merge ${b} ${c} ${d}`, `wt-${b}`, `wt-${c}`, `wt-${d}`]);
    expect(p.returned(c)).toMatchObject({ reason: "tests-failed", code: 5, message: expect.stringMatching(/^Tests failed \(exit 5\) — NOT pushed/) });
    expect([await said(p), merged(p)]).toEqual([[], [a, b, d]]);
  });

  concurrent("they need a file git ignores: nobody comes back, each is merged from its own worktree, one line says why; tried again at once when the setup makes it", async () => {
    // minCpu 0: every red run is one under load, and VixTab adds a line of its own to the output.
    const p = await project("needs", { tests: undefined, test: check("check", "local"), merge: { retry: { minCpu: 0 } } }, files), ts = await tickets(p, ...["a", "b", "c", "d", "e"].map((x) => src(x)), ["notes.txt", "more\n"]);
    const [a, b, c, d, e, f] = ts.map((t) => t.id);
    await behind(p, ts.slice(0, 3), "check");
    expect([where(p, "check"), back(p, ts)]).toEqual([[`wt-${a}`, `wt-merge ${b} ${c}`, `wt-${b}`, `wt-${c}`], none(ts)]);
    next(p, HOUR);
    expect(await said(p)).toEqual([expect.stringMatching(/one at a time, each tested in its own worktree: Tests failed \(exit 6\) in a clean checkout, green in the own worktree of T-002, T-003; since \d{4}-.*; the checkout lacks local\.txt; it ended: there is no local\.txt; tried again after \d{4}-.* — commit what they need or let "setup" create it/)]);
    expect(printed(await p.vt(p.P, "doctor", "--json")).filter((x: any) => x.name === "merges")).toEqual([expect.objectContaining({ status: "WARN", fix: expect.stringContaining('let "setup" create it') })]);

    expect((await p.ok("ticket", "merge", d)).out).toMatch(/one ticket at a time.*there is no local\.txt/);
    next(p, 0);
    expect(await said(p)).toEqual([expect.stringMatching(/there is no local\.txt; tried again with the next batch/)]);
    expect(where(p, "check")).toEqual([`wt-${d}`]);

    next(p, HOUR);
    config(p, { setup: "echo x > local.txt" });
    await together(p, ts.slice(4));
    expect(where(p, "check")).toEqual([`wt-merge ${e} ${f}`]);
    expect([merged(p), back(p, ts), await said(p)]).toEqual([[a, b, c, d, e, f], none(ts), []]);
  });

  concurrent("red once in wt-merge, green in their own worktrees: a pause as short as that run, and it is forgotten with the next green one", async () => {
    const p = await project("once", { tests: undefined, test: check("check", "once") }, files), ts = await tickets(p, src("a"), src("b"), src("c"), src("d")), [a, b, c, d] = ts.map((t) => t.id);
    flaky(p);
    await together(p, ts.slice(0, 2));
    expect([where(p, "check"), back(p, ts)]).toEqual([[`wt-merge ${a} ${b}`, `wt-${a}`, `wt-${b}`], none(ts)]);
    const { at, next: again } = gateStateOf({ home: p.H } as Config).shown!.tests.fails!, pause = Date.parse(again) - Date.parse(at);
    expect([pause > 0, pause < 60_000]).toEqual([true, true]);
    next(p, 0);
    await together(p, ts.slice(2));
    expect([where(p, "check"), merged(p), await said(p)]).toEqual([[`wt-merge ${c} ${d}`], [a, b, c, d], []]);
  });
});

describe("a step without files", () => {
  const steps = { steps: [{ name: "types", run: check("types") }] };
  concurrent("says no more than any other command while main has not been verified: their own worktrees decide; then its ticket is looked for in wt-merge", async () => {
    const p = await project("types", { tests: steps }, files), ts = await tickets(p, src("a"), src("b", bad), src("c"), src("d", bad)), [a, b, c, d] = ts.map((t) => t.id);
    await together(p, ts.slice(0, 2));
    expect([where(p, "types"), merged(p), !!p.returned(b)]).toEqual([[`wt-merge ${a} ${b}`, `wt-${a}`, `wt-${b}`, `wt-${b}`], [a], true]);
    await verified(p);
    await p.ok("ticket", "merge", c);
    const m = await p.vt(p.P, "ticket", "merge", d);
    expect([m.code, m.out + m.err]).toEqual([5, expect.stringMatching(/step types — red with T-004, green without it/)]);
    expect([[...new Set(where(p, "types"))], merged(p)]).toEqual([["wt-merge"], [a, c]]);
  });
});
