// Main has been asked about a run, and its answer is not final yet: on a newer commit the merge worker makes that run, whatever its files were alone. End to end.
import { expect } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { doesNotWork } from "../src/core/checkout.ts";
import { loadConfig } from "../src/core/config.ts";
import { concurrent } from "./e2e.ts";
import { handRepo, verified } from "./handrepo.ts";
import { PLAIN, cfg, files, heldThere, leaves, mark, merge, src, stateOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-made-", { VIXTAB_VERIFY: "1" });

for (const paused of [false, true])
  concurrent(`a merge moves main before the end of the older round: the next ticket with the same red is not called guilty of it, ${paused ? "and waits for main, as the gate worktree has a pause" : "as main is asked in the gate worktree"}`, async () => {
    // m and x both read what each ticket changes, so its run has the 2 of them; no report names a test.
    const all: Record<string, string> = { ...files, ...heldThere("z") };
    for (const u of ["m", "x"]) all[`test/${u}.test.ts`] = all[`test/${u}.test.ts`].replace(`src/${u}.ts`, `src/${u}.ts src/1.ts src/2.ts`);
    const p = await project(`run-${paused}`, { ...cfg(PLAIN, { gateWorktree: null }), heavy: { slots: 2, mem: "512M" } }, all);
    await verified(p);
    const ts = [await p.worked({ "src/1.ts": src(1) }), await p.worked({ "src/2.ts": src(2) })];
    rmSync(join(p.dir, "runs.log.waits"), { force: true });
    mark(p, "hold-v-z"); // the round of the older commit is not over until this goes
    const [older] = await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]);
    expect(await merge(p, ts[0].id)).toBe("in");
    if (paused) doesNotWork(loadConfig(p.P), { command: null }, { text: "test/y.test.ts is red", last: "", passed: "T-001", lacks: [], ms: 3_600_000 });
    const end = merge(p, ts[1].id);
    // What the older commit has shown says what to ask. Where nobody can but the verification, the ticket waits for that.
    if (!paused) expect([await end, p.log().includes(`${ts[1].id} waits in its place`)]).toEqual(["in", false]);
    else await p.until("the 2nd one waits", () => p.log().includes(`${ts[1].id} waits in its place`) || p.events("failed").length > 0);
    expect([p.events("failed").map((e) => e.message), stateOf(p).judged === older, stateOf(p).red]).toEqual([[], false, []]);
    rmSync(join(p.dir, "runs.log.hold-v-z"));
    expect(await end).toBe("in");
  });
