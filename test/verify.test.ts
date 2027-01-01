// The verification of main (src/core/verify.ts, vixtab verify): what merges skipped wrongly is found on main, traced to the
// commit and its ticket, reported, and learned as a dependency. End to end through the CLI (verifyrepo.ts). A test that no commit broke: verify-unexplained,
// a red step that tests build on: verify-build, the verification that a merge starts: verify-background, its parts on their own: verify-parts.
import { describe, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readUnits } from "../src/core/verifystate.ts";
import { cli, concurrent } from "./e2e.ts";
import { printed } from "./printed.ts";
import { verified, verifyRepo, wasVerified } from "./verifyrepo.ts";

const { sh, project } = verifyRepo("vixtab-verify-");

describe("a dependency no rule sees", () => {
  concurrent("2 tickets each break a test their merge skipped: the verification names each one's commit and learns the file", async () => {
    const p = await project("find"), first = await p.mainHead();
    expect((await verified(p)).out).toContain(`main ${first.slice(0, 10)} is verified`);
    expect(p.runs().sort()).toEqual(["a", "b", "c", "d"]);

    const one = await p.merged({ "notes.txt": "n1\n" }, "Raise the limit", { "data/limit.txt": "70\n" });
    const two = await p.merged({ "templates/page.txt": "Hi {name}\n" }, "New greeting");
    const last = await p.pushed({ "notes.txt": "n2\n" }, "More notes");
    for (const m of [one, two]) expect(m.r.out).toMatch(/tests: .*already green on identical inputs/);
    expect(p.runs()).toEqual([]);

    expect((await p.vt(p.P, "verify")).code).toBe(1);
    const s = p.state(), by = (unit: string) => s.red.find((r) => r.unit === unit)!;
    expect(s.verified?.sha).toBe(first);
    expect(s.red.map((r) => r.unit).sort()).toEqual(["test/a.test.ts", "test/c.test.ts"]);
    // The commit of the ticket's push, not only the push; what it changed and no rule connects to the test is learned.
    expect(by("test/a.test.ts")).toMatchObject({ step: "unit", why: "commit", ticket: one.id, title: "Raise the limit: data/limit.txt", sha: one.sha, seen: last, learned: ["data/limit.txt"] });
    expect(by("test/a.test.ts").tests!.join()).toContain("the limit fits");
    expect(by("test/c.test.ts")).toMatchObject({ why: "commit", ticket: two.id, sha: two.sha, learned: ["templates/page.txt"] });

    // Reported: events, wait, status, timeline, doctor; --wait: green for the commit before, red from the one that broke it on.
    expect(p.events("main-red").map((e) => [e.id, e.test, e.commit]).sort()).toEqual([
      [one.id, "test/a.test.ts", one.sha], [two.id, "test/c.test.ts", two.sha],
    ]);
    const [wait, status, timeline, doctor, wFirst, wOne, wBad] = await Promise.all([
      p.vt(p.P, "wait", "T-099", "--as", "S-orch"), p.vt(p.P, "status"), p.vt(p.P, "timeline", "--json", "--since", "all"), p.vt(p.P, "doctor"),
      p.vt(p.P, "verify", "--wait", first), p.vt(p.P, "verify", "--wait", one.sha), p.vt(p.P, "verify", "--wait", "nosuch"),
    ]);
    expect(wait.out).toContain(`main-red ${one.sha.slice(0, 10)} ${one.id} test/a.test.ts\n`);
    const said = status.out.split("\n").map((l) => l.trim().replace(/^verified +/, "")).filter((l) => /^(main|red):/.test(l));
    expect(said[0]).toBe(`main: verified up to ${first.slice(0, 10)}, 4 commits since, red, verification is off`);
    expect(said).toContain(`red: test/c.test.ts ("renders") is red on ${last.slice(0, 10)}, since ${two.sha.slice(0, 10)} (${two.id} New greeting: templates/page.txt)`);
    expect(printed(timeline).rows.find((r: any) => r.id === one.id).markers.at(-1)).toMatchObject({ type: "main-red" });
    expect(doctor.out).toContain("test/a.test.ts");
    expect([wFirst.code, wOne.code, wOne.out + wOne.err, wBad.code]).toEqual([0, 1, expect.stringContaining("test/a.test.ts"), 2]);
  });

  concurrent("red on main: other merges run it and pass, one that makes it worse does not; the fix takes it off the list; the next such change is caught before the merge", async () => {
    const p = await project("known");
    await wasVerified(p);
    const bad = await p.pushed({ "data/limit.txt": "70\n", "plugins/README.md": "plugins\n" }, "No ticket");
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    expect(p.state().red.map((r) => [r.unit, r.ticket, r.sha, r.learned]).sort()).toEqual([
      ["test/a.test.ts", null, bad, ["data/limit.txt", "plugins/README.md", "plugins/"]], ["test/b.test.ts", null, bad, ["data/limit.txt", "plugins/README.md", "plugins/"]],
    ]);
    p.runs();

    const other = await p.merged({ "notes.txt": "n3\n" }, "Notes");
    expect(p.runs().sort()).toEqual(["a", "b"]);
    expect(other.r.out).toContain(`test/a.test.ts fails as it does on main, since ${bad.slice(0, 10)} (No ticket) — not by this change`);
    expect(p.events("merged").at(-1)!.red_on_main).toHaveLength(2);
    const worse = await p.worked({ "src/a.ts": "export const double = (n: number) => 3 * n;\n" }, "Triple");
    expect((await p.vt(p.P, "ticket", "merge", worse.id)).err).toContain("Tests failed");
    expect(p.state().red).toHaveLength(2);

    const fix = await p.merged({ "data/limit.txt": "11\n", "plugins/README.md": null }, "Fix main");
    expect(p.state().red).toEqual([]);
    expect(p.events("main-green").map((e) => [e.test, e.commit]).sort()).toEqual(["a", "b"].map((x) => [`test/${x}.test.ts`, fix.sha]));
    p.runs();

    const again = await p.worked({ "data/limit.txt": "80\n", "plugins/notes.md": "x\n" }, "Raise it again"), from = `learned from ${bad.slice(0, 10)}`;
    const plan = (await p.vt(again.W, "test", "--explain")).out;
    for (const x of ["a", "b"]) expect(plan).toMatch(new RegExp(`test/${x}\\.test\\.ts.*${from}`));
    const caught = await p.vt(p.P, "ticket", "merge", again.id);
    expect([caught.code === 0, caught.err]).toEqual([false, expect.stringContaining("Tests failed")]);
    expect(p.runs().sort()).toEqual(["a", "a", "b", "b"]); // each once more on its own before the ticket comes back
    expect(p.learned().find((d) => d.unit === "test/a.test.ts" && d.path === "data/limit.txt")).toMatchObject({ kind: "file", ticket: null, from: bad });
    expect((await verified(p)).out).toContain(`main ${fix.sha.slice(0, 10)} is verified`);
    expect((await p.vt(p.P, "status")).out).toContain(`main ${fix.sha.slice(0, 10)}: verified`);
  });
});

describe("within one second", () => {
  // Every time written is the same: which result is newer must not hang on them.
  concurrent("a red answer is this call's own, and the merge that fixes it counts", async () => {
    const p = await project("one-second"), now = new Date().toISOString(), clock = join(p.dir, "clock.ts");
    writeFileSync(clock, `Date.prototype.toISOString = () => "${now}";\n`);
    const vt = (...a: string[]) => sh([process.execPath, "--preload", clock, cli, ...a], p.P, p.own);
    expect((await vt("verify")).code).toBe(0);
    await p.pushed({ "data/limit.txt": "70\n" }, "Too high");
    for (const _ of ["found", "asked again"]) {
      p.runs();
      const r = await vt("verify");
      expect([r.code, r.out]).toEqual([1, expect.stringMatching(/^red: test\/a\.test\.ts/m)]);
      expect(p.runs()).toContain("a");
    }
    expect(p.state().red).toEqual([expect.objectContaining({ unit: "test/a.test.ts", at: now.replace(/\.\d+Z$/, "Z") })]);
    const fix = await p.worked({ "data/limit.txt": "11\n" }, "Lower");
    expect((await p.vt(fix.W, "test")).code).toBe(0);
    p.runs();
    const r = await vt("ticket", "merge", fix.id), main = await p.mainHead();
    expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
    // Green in the ticket's worktree before, not run again for the merge: that says nothing of a clean checkout of main.
    expect([p.runs(), Object.entries(readUnits({ home: `${p.P}.vixtab` })).filter(([, sha]) => sha === main)]).toEqual([[], []]);
    expect([p.state().red, p.events("main-green").map((e) => e.test)]).toEqual([[], ["test/a.test.ts"]]);
  });
});
