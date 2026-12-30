// Batches in a clean checkout: merge.final, a command after --, and a setup that fails there (src/core/batch.ts).
import { describe, expect } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import { gateStateOf } from "../src/core/gatewt.ts";
import { HOUR, back, behind, cheap, check, config, files, fresh, merged, next, none, said, src, tickets, together, where } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { handRepo } from "./handrepo.ts";

const { project } = handRepo("vixtab-batchsetup-");

describe("what else a merge runs", () => {
  concurrent("merge.final needs a file git ignores: nobody comes back", async () => {
    const p = await project("final", { tests: undefined, test: check(), merge: { final: check("final", "local") } }, files), ts = await tickets(p, src("a"), src("b"));
    await together(p, ts);
    expect([merged(p), back(p, ts)]).toEqual([ts.map((t) => t.id), none(ts)]);
    expect(where(p, "final")).toEqual([`wt-merge ${ts[0].id} ${ts[1].id}`, `wt-${ts[0].id}`, `wt-${ts[1].id}`]);
  });

  concurrent("merge.final needs what the tests build: in its own worktree they run again, also when they were green in wt-merge on the same files", async () => {
    const tests = { steps: [{ name: "build", run: check("build", "builds") }] }, p = await project("builds", { tests, merge: { final: check("final", "built", "local") } }, files), ts = await tickets(p, src("a"), src("b"));
    await together(p, ts);
    const all = [`wt-merge ${ts[0].id} ${ts[1].id}`, `wt-${ts[0].id}`, `wt-${ts[1].id}`], runs = p.runs();
    expect([merged(p), back(p, ts)]).toEqual([ts.map((t) => t.id), none(ts)]);
    expect(["build", "final"].map((u) => runs.filter((r) => r.unit === u).map((r) => [r.in, ...r.train].join(" ")))).toEqual([all, all]);
  });

  concurrent("a command after --: tickets with the same one share a run, one that needs a file git ignores is tested in their own worktrees", async () => {
    const p = await project("own", { tests: undefined, test: check() }, files), ts = await tickets(p, src("a"), src("b")), us = await tickets(p, src("c"), src("d")), [e] = await tickets(p, src("e"));
    await together(p, ts, "--", check("mine"));
    expect(where(p, "mine")).toEqual([`wt-merge ${ts[0].id} ${ts[1].id}`]);
    await together(p, us, "--", check("other", "local"));
    expect(where(p, "other")).toEqual([`wt-merge ${us[0].id} ${us[1].id}`, `wt-${us[0].id}`, `wt-${us[1].id}`]);
    expect([merged(p), back(p, us)]).toEqual([[...ts, ...us].map((t) => t.id), none(us)]);
    // Said of that command, and only while a ticket with it is handed over.
    expect(await said(p)).toEqual([]);
    next(p, HOUR, Object.keys(gateStateOf({ home: p.H } as Config).shown!).find((k) => k.includes(" other "))!);
    p.hold("other");
    await p.ok("ticket", "hand-over", e.id, "--", check("other", "local"));
    await p.running("other");
    expect(await said(p)).toEqual([expect.stringMatching(/tickets with -- \. \.\/check\.sh other local: merged one at a time, each tested in its own worktree/)]);
    p.go("other");
    await p.idle();
  });

  concurrent("a setup that fails there, on main too: each ticket in its own worktree; one that works is used", async () => {
    const p = await project("setup", { tests: undefined, test: check(), setup: "echo no registry; exit 3" }, files), ts = await tickets(p, src("a"), src("b"), src("c"), src("d"));
    await together(p, ts.slice(0, 2));
    expect([where(p, "check"), back(p, ts)]).toEqual([ts.slice(0, 2).map((t) => `wt-${t.id}`), none(ts)]);
    next(p, HOUR, "setup");
    expect(await said(p)).toEqual([expect.stringMatching(/one at a time, each tested in its own worktree: the project's setup failed \(exit 3\) in a clean checkout; since .*; it ended: no registry; tried again after/)]);
    config(p, { setup: "echo fine" });
    await together(p, ts.slice(2));
    expect(where(p, "check")).toEqual([`wt-merge ${ts[2].id} ${ts[3].id}`]);
    expect([merged(p), await said(p)]).toEqual([ts.map((t) => t.id), []]);
  });

  // Takes a folder that is there for a whole one, by a stamp: red with a lockfile that says "broken", after it has changed what is in there.
  const install = "mkdir -p deps; cmp -s bun.lock deps/stamp && exit 0; cp bun.lock deps/x; if grep -q broken bun.lock; then echo no such version; exit 3; fi; cp bun.lock deps/stamp";

  concurrent("a ticket in the middle of a batch breaks the setup: that one comes back, the others are a batch, tested against main's packages", async () => {
    const p = await project("lockfile", { tests: undefined, test: check("check", "deps"), setup: install, merge: { gateKeep: ["deps"] } }, { ...files, "bun.lock": "fine\n" });
    const ts = await tickets(p, src("a"), src("b"), ["bun.lock", "broken\n"], src("c"), src("d"), src("e")), [a, b, x, c, d, e] = ts.map((t) => t.id);
    await together(p, [ts[0], ts[1]]);
    expect(where(p, "check")).toEqual([`wt-merge ${a} ${b}`]);
    cheap(p);
    await behind(p, [ts[3], ts[4], ts[2], ts[5]], "check");
    expect([where(p, "check"), merged(p), await said(p)]).toEqual([["wt-merge", `wt-merge ${d} ${e}`], [a, b, c, d, e], []]);
    expect([p.returned(x)?.code, p.returned(x)?.message]).toEqual([3, expect.stringMatching(/Setup in the gate worktree failed \(exit 3\) with T-003, and is green on main [0-9a-f]{10} with T-005; it ended: no such version/)]);
  });

  concurrent("a ticket that changes a file which the setup runs is asked with it: green on main, red with the ticket", async () => {
    const p = await project("script", { tests: undefined, test: check(), setup: "test -f made.txt || sh setup.sh" }, { ...files, ".gitignore": "local.txt\nmade.txt\n", "setup.sh": "echo x > made.txt\n" });
    const ts = await tickets(p, ["setup.sh", "echo cannot; exit 4\n"], src("b")), [a, b] = ts.map((t) => t.id);
    await together(p, ts);
    expect([p.returned(a)?.code, p.returned(a)?.message, merged(p), await said(p)]).toEqual([4, expect.stringMatching(/Setup in the gate worktree failed \(exit 4\) with T-001, and is green on main/), [b], []]);
  });

  concurrent("a setup that cannot do its work twice in a kept folder: the next batch has it from nothing, nobody comes back", async () => {
    const setup = "mkdir -p node_modules && mkdir node_modules/gen", p = await project("twice", { tests: undefined, test: check(), setup }, files), ts = await tickets(p, src("a"), src("b"), src("c"), src("d"), src("e"), src("f")), ids = ts.map((t) => t.id);
    for (const i of [0, 2, 4]) {
      await together(p, ts.slice(i, i + 2));
      expect([where(p, "check"), back(p, ts)]).toEqual([[`wt-merge ${ids[i]} ${ids[i + 1]}`], none(ts)]);
      expect([/failed \(exit 1\) on what the last one had made: once more, from nothing/.test(p.log()), p.log().includes("from nothing: on what an earlier one had made it was red")]).toEqual([i === 2, i === 4]);
    }
    expect([merged(p), await said(p), await fresh(p, check(), setup)]).toEqual([ids, [], 0]);
  });

  concurrent("what the setup needs was away for a moment: the batch goes on, nobody comes back", async () => {
    const p = await project("moment", { tests: undefined, test: check() }, files), away = join(p.dir, "away"), ts = await tickets(p, src("a"), src("b"));
    writeFileSync(away, "");
    config(p, { setup: `if rm '${away.replace(/\\/g, "/")}' 2>/dev/null; then echo no registry; exit 4; fi` });
    await together(p, ts);
    expect([where(p, "check"), merged(p), back(p, ts), await said(p)]).toEqual([[`wt-merge ${ts[0].id} ${ts[1].id}`], ts.map((t) => t.id), none(ts), []]);
  });

  concurrent("what the setup needs is away for long: no setup there until it is tried again, and that is said", async () => {
    const p = await project("outside", { tests: undefined, test: check() }, { ...files, "bun.lock": "1\n" }), away = join(p.dir, "away"), ts = await tickets(p, src("a"), src("b"), ["bun.lock", "2\n"], src("c"), src("d"));
    const why = /the project's setup failed \(exit 4\) in a clean checkout; since .*; it ended: no registry; tried again/;
    config(p, { setup: `if test -e '${away.replace(/\\/g, "/")}'; then echo no registry; exit 4; fi` });
    await together(p, ts.slice(0, 2));
    writeFileSync(away, "");
    cheap(p);
    expect((await p.ok("ticket", "merge", ts[2].id)).out).toContain("the project's setup failed (exit 4)");
    expect(p.log()).toMatch(/the project's setup failed \(exit 4\) in the gate worktree, on main [0-9a-f]{10} too; it ended: no registry/);
    expect(await said(p)).toEqual([expect.stringMatching(why)]);
    cheap(p);
    await p.ok("ticket", "merge", ts[3].id); // at once: main has another lockfile now
    expect(p.log()).toContain("Setup in the gate worktree");
    next(p, HOUR, "setup");
    expect(await said(p)).toEqual([expect.stringMatching(/one at a time, each tested in its own worktree: the project's setup failed/)]);
    next(p, 0, "setup");
    rmSync(away);
    await p.ok("ticket", "merge", ts[4].id);
    const [a, b, c, d] = ts.map((t) => t.id);
    expect(where(p, "check")).toEqual([`wt-merge ${a} ${b}`, `wt-${c}`, `wt-${d}`, "wt-merge"]);
    expect([merged(p), await said(p)]).toEqual([ts.map((t) => t.id), []]);
  });
});
