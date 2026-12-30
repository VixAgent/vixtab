// What is green in the gate worktree is green in a fresh clone of main: the setup there is of the commit that is tested, the files that git holds are
// that commit's, and what a step without files makes was made there (src/core/gatewt.ts; neededHere in testcache.ts). End to end, on checkrepo.ts.
import { describe, expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { back, check, config, files, fresh, merged, none, said, src, tickets, together, two, where } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { type Project, STEPS, area, handRepo } from "./handrepo.ts";

const { project } = handRepo("vixtab-batchfresh-");

describe("the setup", () => {
  concurrent("it makes a kept folder from a file that is no lockfile: tests see what it makes of the batch, red or green", async () => {
    const setup = "mkdir -p gen && cp schema.txt gen/schema", test = check("check", "gen");
    const p = await project("schema", { tests: undefined, test, setup, merge: { gateKeep: ["gen"] } }, { ...files, "schema.txt": "v1\n" });
    /** A ticket whose session has run the setup: gen/schema says `v`. */
    const ticket = async (change: Record<string, string>, v = "v1") => {
      const t = await p.worked(change);
      mkdirSync(join(t.W, "gen"));
      writeFileSync(join(t.W, "gen", "schema"), `${v}\n`);
      return t;
    };
    const ts = [await ticket({ "src/a.ts": two }), await ticket({ "src/b.ts": two }), await ticket({ "schema.txt": "bad\n" }, "bad"), await ticket({ "src/c.ts": two })], [a, b, x, c] = ts.map((t) => t.id);
    await together(p, ts.slice(0, 2));
    expect(where(p, "check")).toEqual([`wt-merge ${a} ${b}`]);
    await together(p, ts.slice(2));
    expect([merged(p), p.returned(x)?.code, await fresh(p, test, setup)]).toEqual([[a, b, c], 9, 0]);
    // The other way round: only what it makes of the new file is green.
    p.runs();
    const us = [await ticket({ "schema.txt": "v2\n", "src/d.ts": `// needs v2\n${two}` }, "v2"), await ticket({ "src/e.ts": two })], [d, e] = us.map((t) => t.id);
    await together(p, us);
    expect([where(p, "check"), merged(p), await said(p), await fresh(p, test, setup)]).toEqual([[`wt-merge ${d} ${e}`], [a, b, c, d, e], [], 0]);
  });

  concurrent("it rewrites a file that git holds: the tests see the commit's", async () => {
    const setup = "echo ok > version.txt", test = check("check", "version");
    const p = await project("rewrites", { tests: undefined, test, setup }, { ...files, "version.txt": "ok\n" }), ts = await tickets(p, ["version.txt", "wrong\n"], src("b")), [x, b] = ts.map((t) => t.id);
    await together(p, ts);
    expect([merged(p), p.returned(x)?.code, await fresh(p, test, setup)]).toEqual([[b], 9, 0]);
    expect(p.log()).toContain("the setup changed files that git holds: version.txt — put back");
  });
});

describe("a step without files", () => {
  const tests = (after = {}) => ({ steps: [{ name: "gen", run: check("gen", "edits"), inputs: ["check.sh"] }, { name: "use", run: check("use", "edited"), inputs: ["src/**", "notes.txt"], ...after }] });
  concurrent("it rewrites a file that git holds, a later step needs that: green as in a fresh clone, and said; it runs again for the next batch, where it is green already, unless that step says that it needs none", async () => {
    const p = await project("edits", { tests: tests() }, files), ts = await tickets(p, src("a"), src("b"), src("c"), src("d")), [a, b, c, d] = ts.map((t) => t.id);
    await together(p, ts.slice(0, 2));
    expect([merged(p), p.log().includes("they changed files that git holds (notes.txt)"), await fresh(p, `${check("gen", "edits")} && ${check("use", "edited")}`)]).toEqual([[a, b], true, 0]);
    p.runs();
    config(p, { tests: tests({ after: [] }) });
    await together(p, ts.slice(2));
    expect([where(p, "gen"), merged(p), ts.slice(2).map((t) => p.returned(t.id)?.code)]).toEqual([[], [a, b], [9, 9]]);
    config(p, { tests: tests() });
    await together(p, ts.slice(2));
    expect([where(p, "gen"), merged(p)]).toEqual([[`wt-merge ${c} ${d}`], [a, b, c, d]]);
  });

  const needsBuild = (x: string) => area(x).replace(/^const v = (.*);$/m, 'const v = existsSync("dist.txt") ? $1 : -1;');
  const build = { name: "build", run: check("build", "builds"), inputs: ["check.sh"] };
  concurrent("test files come after a build that is green already: it runs again where they run, also while a red one's ticket is looked for and in a session's worktree", async () => {
    const p = await project("build", { tests: { steps: [build, { ...STEPS.steps[0], after: "build" }] } }, { ...files, ...Object.fromEntries(["a", "b", "c", "d", "e"].map((x) => [`test/${x}.test.ts`, needsBuild(x)])) });
    const ts = await tickets(p, src("a"), src("b"), src("c"), src("d", "export const v = 0;\n"), src("e")), [a, b, c, d, e] = ts.map((t) => t.id);
    await together(p, ts.slice(0, 2));
    expect([where(p, "build"), merged(p)]).toEqual([[`wt-merge ${a} ${b}`], [a, b]]);
    expect((await p.vt(ts[4].W, "test", "--explain")).out).toContain("build: would run — green already, but not run in this worktree since; runs again: unit needs what it makes");
    expect([(await p.vt(ts[4].W, "test")).code, where(p, "build")]).toEqual([0, [`wt-${e}`]]);
    await together(p, ts.slice(2), { alone: true });
    expect([merged(p), p.returned(d)?.message]).toEqual([[a, b, c, e], expect.stringMatching(/test\/d\.test\.ts .* — red with T-004, green without it, on main/)]);
    expect([new Set(where(p, "build").map((x) => x.split(" ")[0])), p.log().includes("red on main")]).toEqual([new Set(["wt-merge", `wt-${d}`]), false]); // there it is asked whether only the checkout makes it red
  });

  const final = check("final", "built"), merge = (after?: string[]) => ({ merge: { final: after ? { run: final, after } : final } });
  const finals = (p: Project) => {
    const rs = p.runs();
    return ["build", "final"].map((u) => rs.filter((r) => r.unit === u).map((r) => [r.in, ...r.train].join(" ")));
  };
  concurrent("merge.final names the build it needs, or says nothing: that runs again for it; it says that it needs none: the message names the build", async () => {
    const p = await project("final", { tests: { steps: [build] }, ...merge(["build"]) }, files), ts = await tickets(p, ...["a", "b", "c"].map((x) => src(x))), [a, b, c] = ts.map((t) => t.id);
    await together(p, ts.slice(0, 2));
    expect(finals(p)).toEqual([[`wt-merge ${a} ${b}`], [`wt-merge ${a} ${b}`]]);
    expect([merged(p), back(p, ts), await said(p), await fresh(p, `${check("build", "builds")} && ${final}`)]).toEqual([[a, b], none(ts), [], 0]);
    config(p, merge([]));
    const m = await p.vt(p.P, "ticket", "merge", c);
    expect([m.code, m.out + m.err]).toEqual([9, expect.stringContaining('merge.final, exit 9); green before, so not run again here: build — name in its "after" what it needs of them ("final": { "run": "…", "after": ["build"] })')]);
    expect(finals(p).map((x) => x.length)).toEqual([0, 1]);
    config(p, merge());
    await p.ok("ticket", "merge", c);
    expect([finals(p).map((x) => x.length), merged(p)]).toEqual([[1, 1], [a, b, c]]);
  });

  concurrent("merge.final is red right after the build that it needs has run: the message does not say that the build did not run", async () => {
    const p = await project("finalred", { tests: { steps: [build] }, merge: { final: { run: check("final", "gen"), after: ["build"] } } }, files), [a] = await tickets(p, src("a"));
    const m = await p.vt(p.P, "ticket", "merge", a.id), text = m.out + m.err;
    expect([m.code, where(p, "build").length, /merge\.final, exit 9\)/.test(text), /not run again here.*/.exec(text)?.[0]]).toEqual([9, 1, true, undefined]);
  });
});
