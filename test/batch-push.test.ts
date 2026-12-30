// The merge worker's way to main when something is in its way: it is killed around the push, tickets that conflict with each other,
// a remote that is away, a machine without a free slot, a ticket taken back, a project that is not tested in batches yet.
import { describe, expect } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Locks } from "../src/core/locks.ts";
import { readSlotLines } from "../src/core/phaselog.ts";
import { NETWORK_EXIT } from "../src/core/run.ts";
import { concurrent } from "./e2e.ts";
import { AREAS, type Project, handRepo, unitsOf, verified } from "./handrepo.ts";

const { git, project } = handRepo("vixtab-batchpush-");
const two = "export const v = 2;\n";

/** A hook of the remote that stops there: `at()` once a push is in it, `go()` lets it (and those after it) through. */
function stopIn(p: Project, hook: "pre-receive" | "post-receive") {
  const f = join(p.origin, "hooks", hook), at = join(p.dir, "push.at"), hold = join(p.dir, "push.hold"), sh = (x: string) => `'${x.replace(/\\/g, "/")}'`;
  writeFileSync(hold, "");
  writeFileSync(f, `#!/bin/sh\necho x >> ${sh(at)}\nwhile [ -e ${sh(hold)} ]; do sleep 0.1; done\n`);
  chmodSync(f, 0o755);
  return { at: () => p.until(`a push in ${hook}`, () => existsSync(at)), go: () => rmSync(hold) };
}
const killWorker = async (p: Project) => {
  process.kill(p.worker(), "SIGKILL");
  await p.until("the worker is gone", () => !p.worker());
};
/** Both tickets are on main once, each with one merged event, and done. */
const bothOnce = async (p: Project, ids: string[]) => {
  expect((await p.subjects()).sort()).toEqual([`${ids[0]}: src/a.ts`, `${ids[1]}: src/b.ts`]);
  expect(p.events("merged").map((e) => e.id).sort()).toEqual(ids);
  expect(await p.status()).toEqual(Object.fromEntries(ids.map((id) => [id, "✅ DONE"])));
};

describe("a worker killed around its push", () => {
  concurrent("main has the batch, nothing after the push was done: the next worker does that, and tests and pushes nothing again", async () => {
    const p = await project("arrived");
    await verified(p);
    const ids = [(await p.worked({ "src/a.ts": two })).id, (await p.worked({ "src/b.ts": two })).id], push = stopIn(p, "post-receive");
    p.hold();
    await p.ok("ticket", "hand-over", ids[0]);
    await p.running("a");
    await p.ok("ticket", "hand-over", ids[1]);
    p.go();
    await push.at();
    await killWorker(p);
    push.go();
    const main = await p.mainHead();
    p.runs();
    await p.ok("ticket", "list");
    await p.idle();
    await bothOnce(p, ids);
    expect(p.log()).toContain("arrived");
    const [first] = p.events("merged");
    expect(first.commits.map((x: any) => x.title)).toEqual([`${first.id}: src/a.ts`]);
    expect((await git(p.origin, "log", "--format=%H", "main")).split("\n")).toContain(main);
  });

  concurrent("the push arrives only after the next worker has begun: main has every commit once", async () => {
    const p = await project("late");
    await verified(p);
    const ids = [(await p.worked({ "src/a.ts": two })).id, (await p.worked({ "src/b.ts": two })).id], push = stopIn(p, "pre-receive");
    p.hold();
    await p.ok("ticket", "hand-over", ids[0]);
    await p.ok("ticket", "hand-over", ids[1]);
    p.go();
    await push.at();
    await killWorker(p);
    await p.ok("ticket", "list");
    await p.until("the next worker", () => !!p.worker());
    await Bun.sleep(1000);
    push.go();
    await p.idle();
    await bothOnce(p, ids);
  });
});

describe("a merge of VixTab 1.0 that still runs after the update", () => {
  concurrent("holds the merge lock and tests in wt-gate, another one waits in line: the worker comes after both, on their main, and leaves wt-gate alone", async () => {
    const p = await project("older", { merge: { gateWorktree: true } }), H = `${p.P}.vixtab`, G = join(H, "wt-gate"), L = new Locks(join(H, "locks"));
    const one = await p.worked({ "src/a.ts": two });
    const holds = await L.take("merge-main", 0, "merge wt-T-008", { queue: true }), waits = L.take("merge-main", Infinity, "merge wt-T-009", { queue: true });
    await git(p.P, "worktree", "add", "-q", "--detach", G, "main");
    writeFileSync(join(G, "built.txt"), "x");
    appendFileSync(join(p.P, ".git", "info", "exclude"), "node_modules/\n");
    mkdirSync(join(G, "node_modules"));
    writeFileSync(join(G, "node_modules", "x.js"), "x");
    await p.ok("ticket", "hand-over", one.id);
    await p.until("the batch is tested and waits for the lock", () => p.log().includes("wait-lock"));
    expect(p.events("merged")).toEqual([]);
    expect((await p.vt(p.P, "worktree", "list")).out).toMatch(/wt-gate .*keep: the gate worktree of VixTab 1\.0, whose merges may still use it/);
    await p.ok("worktree", "prune", "--build");
    expect(existsSync(join(G, "node_modules", "x.js"))).toBe(true);
    // The first one pushes and leaves; the one in line has its turn before the worker.
    writeFileSync(join(p.P, "src", "b.ts"), two);
    await git(p.P, "commit", "-q", "-am", "T-008");
    await git(p.P, "push", "-q", "origin", "HEAD:main");
    holds();
    const second = await waits;
    expect([p.events("merged").length, existsSync(join(G, "built.txt"))]).toEqual([0, true]);
    second();
    await p.idle();
    expect(await p.subjects()).toEqual(["T-008", `${one.id}: src/a.ts`]);
    expect(unitsOf(p.runs())).toEqual(["a", "b", "b", "c", "d", "e"]); // what the other one changed ran again, on its main
    expect(existsSync(join(G, "built.txt"))).toBe(true);
    // Such a merge that starts now waits until it is gone.
    const pruned = p.ok("worktree", "prune"), held = new Set<string>();
    for (let on = true; on; await Bun.sleep(5)) {
      held.add(L.owner("merge-main")?.note ?? "");
      on = existsSync(G);
    }
    expect((await pruned).out).toContain("the gate worktree of VixTab 1.0");
    expect([...held]).toContain("vixtab worktree prune");
    expect([existsSync(G), existsSync(join(H, "wt-merge"))]).toEqual([false, true]);
  });
});

describe("in the way of a batch", () => {
  concurrent("2 tickets that conflict with each other: the first is merged, the second comes back naming it", async () => {
    const p = await project("conflict");
    await verified(p);
    const hold = await p.worked({ "src/c.ts": two }), one = await p.worked({ "src/a.ts": two }), other = await p.worked({ "src/a.ts": "export const v = 3;\n" });
    p.hold();
    await p.ok("ticket", "hand-over", hold.id);
    await p.running("c");
    await p.ok("ticket", "hand-over", one.id);
    await p.ok("ticket", "hand-over", other.id);
    p.go();
    await p.idle();
    expect(p.events("merged").map((e) => e.id)).toEqual([hold.id, one.id]);
    const back = p.returned(other.id)!;
    expect(back).toMatchObject({ reason: "conflict", code: 4, files: ["src/a.ts"], with: [{ ticket: one.id }] });
    expect(back.message).toContain(one.id);
    expect(p.log()).toContain(`${other.id} waits for the next batch: it conflicts with ${one.id} (src/a.ts)`);
    expect((await git(other.W, "status", "--porcelain")).trim()).toBe(""); // its worktree is as its session left it
  });

  concurrent("the remote is away: a hand-over is refused, what was handed over stays and is merged once the remote is back", async () => {
    const p = await project("away");
    await verified(p);
    const one = await p.worked({ "src/a.ts": two }), other = await p.worked({ "src/b.ts": two }), url = (u: string) => git(p.P, "remote", "set-url", "origin", u);
    p.hold();
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    await url("http://127.0.0.1:1/away.git"); // connection refused
    p.go();
    expect((await p.vt(p.P, "ticket", "hand-over", other.id)).code).toBe(NETWORK_EXIT);
    expect(p.handed(other.id)).toBeNull();
    await Bun.sleep(2000);
    expect([p.handed(one.id)?.id, p.events("merged").length, p.events("failed").filter((e) => e.id === one.id).length]).toEqual([one.id, 0, 0]);
    await url(p.origin);
    await p.ok("ticket", "list");
    await p.idle();
    expect(p.events("merged").map((e) => e.id)).toEqual([one.id]);
  });

  concurrent("no free slot: what is handed over while the batch waits for one rides along, tested once together", async () => {
    const p = await project("slot");
    await verified(p);
    const one = await p.worked({ "src/a.ts": two }), other = await p.worked({ "src/b.ts": two }), busy = join(p.dir, "busy");
    writeFileSync(busy, "");
    const full = p.vt(p.P, "heavy", "--", process.execPath, "-e", `const f = require("node:fs"); f.writeFileSync(${JSON.stringify(`${busy}.on`)}, ""); while (f.existsSync(${JSON.stringify(busy)})) Bun.sleepSync(50);`);
    await p.until("the slot is taken", () => existsSync(`${busy}.on`));
    await p.ok("ticket", "hand-over", one.id);
    await p.until("the batch waits", () => p.log().includes("== Waiting for a heavy slot of this machine (no lock held)"));
    await p.ok("ticket", "hand-over", other.id);
    rmSync(busy);
    expect((await full).code).toBe(0);
    await p.idle();
    const rs = p.runs();
    expect(unitsOf(rs)).toEqual(["a", "b"]);
    expect(rs.map((r) => r.train)).toEqual([[one.id, other.id], [one.id, other.id]]);
    expect(p.events("merged").map((e) => e.batch)).toEqual([[one.id, other.id], [one.id, other.id]]);
    // The slot was asked for with 1 file to run.
    expect(readSlotLines(join(p.dir, "machine-locks")).filter((l) => l.what?.startsWith("merge")).map((l) => [l.what, l.files, l.of, l.ok])).toEqual([["merge unit x1", 2, 5, true]]);
  });

  concurrent("main moves while the batch is tested: what runs again in the same slot has a line of its own, and the first run keeps its own", async () => {
    const p = await project("moved");
    await verified(p);
    const one = await p.worked(Object.fromEntries(["a", "b", "c"].map((x) => [`src/${x}.ts`, two])));
    p.hold("a");
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    writeFileSync(join(p.P, "src/d.ts"), two);
    await git(p.P, "commit", "-q", "-am", "someone else: src/d.ts");
    await git(p.P, "push", "-q", "origin", "HEAD:main");
    p.go("a");
    await p.idle();
    expect(unitsOf(p.runs())).toEqual(["a", "b", "c", "d"]);
    expect(readSlotLines(join(p.dir, "machine-locks")).filter((l) => l.what?.startsWith("merge")).map((l) => [l.what, l.files, l.of, l.ok])).toEqual([["merge unit x1", 3, 5, true], ["merge unit x1", 1, 5, true]]);
  });

  concurrent("taken back while it is tested (claim --takeover): its run stops, it is not merged; the next one is", async () => {
    const p = await project("taken");
    await verified(p);
    const one = await p.worked({ "src/a.ts": two }), other = await p.worked({ "src/b.ts": two });
    p.hold();
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    await p.ok("ticket", "hand-over", other.id);
    await p.ok("ticket", "claim", one.id, "--takeover", "--as", "S-new");
    await p.running("b"); // while the first run would still wait
    p.go();
    await p.idle();
    expect(p.events("merged").map((e) => e.id)).toEqual([other.id]);
    expect(await p.status()).toEqual({ [one.id]: "⏳ DOING", [other.id]: "✅ DONE" });
    expect(existsSync(one.W)).toBe(true);
  });

  concurrent("nothing known of a clean checkout yet, and never 2 waiting: each ticket is tested in its own worktree, and nothing is in the way of batches", async () => {
    const p = await project("single");
    const one = await p.worked({ "src/a.ts": two }), other = await p.worked({ "src/b.ts": two });
    p.hold();
    const h = await p.ok("ticket", "hand-over", one.id);
    expect(h.out).not.toContain("one ticket at a time");
    await p.running("a");
    await p.ok("ticket", "hand-over", other.id);
    p.go();
    await p.idle();
    const rs = p.runs(), of = (t: { id: string }) => rs.filter((r) => r.in === `wt-${t.id}`);
    expect([unitsOf(of(one)), unitsOf(of(other))]).toEqual([AREAS, ["b"]]); // nothing was green before the first one
    expect(rs.filter((r) => r.train.length)).toEqual([]);
    expect(p.events("merged").map((e) => [e.id, e.batch])).toEqual([[one.id, [one.id]], [other.id, [other.id]]]);
    expect([one, other].filter((t) => existsSync(t.W))).toEqual([]);
  });
});
