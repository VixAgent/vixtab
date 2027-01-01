// What the merge worker never does, whatever happens around it: push what was not tested, stop for good, lose what a session did after
// it had handed its ticket over.
import { describe, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PushNote } from "../src/core/handover.ts";
import { concurrent } from "./e2e.ts";
import { FILES, type Project, STEPS, handRepo, verified } from "./handrepo.ts";
import { printed } from "./printed.ts";

/** The worker is killed in the middle of the run of `unit`, whose test process then ends. */
const killed = async (p: Project) => {
  process.kill(p.worker(), "SIGKILL");
  await p.until("the worker is gone", () => !p.worker());
  p.go();
};
const { git, project } = handRepo("vixtab-batchsafe-");
const two = "export const v = 2;\n", bad = "export const v = -1;\n", gate = { merge: { gateWorktree: true } };
/** Somebody else's commit on main, past the worker. */
const pushed = async (p: Project, file: string, text: string) => {
  writeFileSync(join(p.P, file), text);
  await git(p.P, "add", file);
  await git(p.P, "commit", "-q", "-m", `else: ${file}`);
  await git(p.P, "push", "-q", "origin", "HEAD:main");
};

describe("nothing untested is pushed", () => {
  concurrent("a git hook that changes a file while the batch is built: the tests see what is pushed", async () => {
    const p = await project("hook", gate), t = await p.worked({ "src/b.ts": two }), hook = join(p.P, ".git", "hooks", "post-rewrite");
    await pushed(p, "notes.txt", "moved\n"); // so that the ticket's commit is made anew
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho 'export const v = -1;' > src/a.ts\necho ran >> ../hooked\n`);
    chmodSync(hook, 0o755);
    await p.ok("ticket", "merge", t.id);
    expect([existsSync(join(p.H, "hooked")), await p.subjects()]).toEqual([true, ["else: notes.txt", `${t.id}: src/b.ts`]]);
  });

  concurrent("a test that main has red stops its step: the step after it still runs before the push, and its red counts", async () => {
    const late = 'while read -r l; do case $l in *bad*) exit 5 ;; esac; done < notes.txt\n';
    const p = await project("steps", { ...gate, tests: { steps: [...STEPS.steps, { name: "late", run: ". ./late.sh" }] } }, { ...FILES, "late.sh": late });
    const one = await p.worked({ "notes.txt": "bad\n" }), other = await p.worked({ "notes.txt": "good\n" });
    await pushed(p, "src/a.ts", bad);
    const r = await p.vt(p.P, "ticket", "merge", one.id);
    expect([r.code, r.err]).toEqual([5, expect.stringMatching(/late.* — NOT pushed to main/s)]);
    expect(p.log()).toMatch(/test\/a\.test\.ts \("a is positive"\): red on main [0-9a-f]{10} without any of these tickets/);
    await p.ok("ticket", "merge", other.id);
    expect(await p.subjects()).toEqual(["else: src/a.ts", `${other.id}: notes.txt`]);
  });

  concurrent("a docs check that needs a file git ignores: in the ticket's own worktree, as nothing has shown it green in a clean checkout", async () => {
    const check = "[ -e local.txt ] || exit 6\n";
    const p = await project("docs", { merge: { select: { ignore: ["docs/**"], docs: ". ./check.sh" } } }, { ...FILES, ".gitignore": "local.txt\n", "check.sh": check });
    await verified(p);
    const docs = await p.worked({ "docs/a.md": "a\n" }), code = await p.worked({ "src/b.ts": two });
    writeFileSync(join(docs.W, "local.txt"), "x\n");
    await Promise.all([docs, code].map((t) => p.ok("ticket", "hand-over", t.id)));
    await p.idle();
    expect(p.events("merged").map((e) => [e.id, e.batch]).sort()).toEqual([docs, code].map((t) => [t.id, [t.id]]));
    expect(p.runs().map((r) => [r.unit, r.in])).toEqual([["b", "wt-merge"]]);
  });
});

describe("a worker killed after its push, while it removed the tickets' worktrees", () => {
  concurrent("one half deleted, one gone with its branch: the next worker marks both done, and goes on", async () => {
    const p = await project("half", gate), a = await p.worked({ "src/a.ts": two }), b = await p.worked({ "src/b.ts": two }), c = await p.worked({ "src/c.ts": two });
    const push = join(p.H, "handover", "push.json");
    // What it leaves: the push note and the hand-overs, their commits on main.
    p.hold();
    await p.ok("ticket", "hand-over", a.id);
    await p.ok("ticket", "hand-over", b.id);
    const from = await p.mainHead(), tickets: PushNote["tickets"] = [];
    process.kill(p.worker(), "SIGKILL");
    await p.until("the worker is gone", () => !p.worker());
    p.go();
    await git(p.P, "fetch", "-q", "origin");
    let start = from;
    for (const t of [a, b]) {
      const head = p.handed(t.id)!.head;
      await git(p.P, "cherry-pick", head);
      const end = (await git(p.P, "rev-parse", "HEAD")).trim();
      tickets.push({ id: t.id, head, start, end });
      start = end;
    }
    await git(p.P, "push", "-q", "origin", "HEAD:main");
    writeFileSync(push, JSON.stringify({ v: 1, at: "", from, to: start, tickets } satisfies PushNote));
    rmSync(join(a.W, ".git"));
    rmSync(b.W, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    await git(p.P, "worktree", "prune");
    await git(p.P, "branch", "-D", `vixtab/${b.id}`);
    p.runs();
    await p.ok("ticket", "hand-over", c.id);
    await p.idle();
    expect([a, b, c].map((t) => p.returned(t.id)?.message)).toEqual([undefined, undefined, undefined]);
    expect([await p.status(), existsSync(push)]).toEqual([{ [a.id]: "✅ DONE", [b.id]: "✅ DONE", [c.id]: "✅ DONE" }, false]);
    expect([p.events("merged"), p.events("done")].map((es) => es.map((e) => e.id).sort())).toEqual([[a.id, b.id, c.id], [a.id, b.id, c.id]]);
    expect([a, b, c].filter((t) => existsSync(t.W) && readdirSync(t.W).length)).toEqual([]);
  });
});

describe("a worker killed around its push, and the remote is away", () => {
  concurrent("the ticket is merged again: it says that it waits for the remote, once, and is merged when that answers", async () => {
    const p = await project("unsettled"), one = await p.worked({ "src/a.ts": two }), url = (u: string) => git(p.P, "remote", "set-url", "origin", u);
    p.hold();
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    await killed(p);
    const from = await p.mainHead(), head = p.handed(one.id)!.head;
    writeFileSync(join(p.H, "handover", "push.json"), JSON.stringify({ v: 1, at: "", from, to: head, tickets: [{ id: one.id, head, start: from, end: head }] } satisfies PushNote));
    await url("http://127.0.0.1:1/away.git"); // connection refused
    const m = p.watched("ticket", "merge", one.id), says = `${one.id}: waits until the remote answers, as the merge worker has pushed it and does not know yet whether that arrived — waiting for the remote`;
    await p.until("it says why it waits", () => m.err().includes(says));
    await url(p.origin);
    expect([(await m.end).code, m.err().split(says).length - 1, p.events("merged").map((e) => e.id)]).toEqual([0, 1, [one.id]]);
  });
});

describe("a project whose home folder is reached through a link", () => {
  /** <project>.vixtab moved to another place, a link to it where it was. */
  const linked = (p: Project) => {
    renameSync(p.H, join(p.dir, "elsewhere"));
    symlinkSync(join(p.dir, "elsewhere"), p.H, "junction");
  };
  concurrent("batches: the gate worktree stays, a file not committed is kept, a worktree is no leftover", async () => {
    const p = await project("link", gate);
    linked(p);
    const one = await p.worked({ "src/a.ts": two }), other = await p.worked({ "src/b.ts": two }), loose = await p.worked({ "src/c.ts": two });
    await p.ok("ticket", "merge", other.id);
    p.hold();
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    writeFileSync(join(one.W, "draft.txt"), "draft\n");
    p.go();
    await p.idle();
    expect([p.returned(one.id)?.message, readFileSync(join(one.W, "draft.txt"), "utf8")]).toEqual([expect.stringMatching(/draft\.txt.* is kept: commit them/s), "draft\n"]);
    expect(p.log()).not.toContain("is not a worktree git knows");
    await p.ok("ticket", "release", loose.id);
    expect((await p.ok("worktree", "prune", "--dry-run")).out).toContain("No leftover worktrees");
    expect(printed(await p.ok("worktree", "list", "--json")).worktrees.map((w: any) => [w.id, w.leftover]).sort()).toEqual([[null, false], [one.id, false], [other.id, false], [loose.id, false]].sort());
  });

  concurrent("a ticket tested in its own worktree and red: the worktree is back on its branch", async () => {
    const p = await project("link-own");
    linked(p);
    const one = await p.worked({ "src/a.ts": bad });
    expect((await p.vt(p.P, "ticket", "merge", one.id)).code).toBe(1);
    await p.idle();
    expect((await git(one.W, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(`vixtab/${one.id}`);
  });
});

describe("after the ticket is on main", () => {
  concurrent("what is noted about the verification cannot be written: the merge still ends with 0", async () => {
    const p = await project("notice", gate, FILES, { VIXTAB_VERIFY: "1" }), one = await p.worked({ "src/a.ts": two });
    writeFileSync(join(p.H, "verify"), "not a folder\n");
    await p.ok("ticket", "merge", one.id);
    expect(await p.subjects()).toEqual([`${one.id}: src/a.ts`]);
  });
});

describe("what a session does after it handed its ticket over", () => {
  concurrent("files not committed: the ticket is merged as handed over and comes back, worktree and files kept; handed over again with them it is done", async () => {
    const p = await project("dirty", gate), one = await p.worked({ "src/a.ts": two });
    p.hold();
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    writeFileSync(join(one.W, "draft.txt"), "draft\n");
    writeFileSync(join(one.W, "src", "b.ts"), two);
    p.go();
    await p.idle();
    const back = p.returned(one.id)!;
    expect(back.message).toMatch(/^it is on main as handed over .*(draft\.txt|src\/b\.ts).* is kept: commit them and hand it over again, or drop them and run vixtab ticket done/s);
    expect([await p.subjects(), await p.status()]).toEqual([[`${one.id}: src/a.ts`], { [one.id]: "⏳ RETURNED" }]);
    expect([readFileSync(join(one.W, "draft.txt"), "utf8"), readFileSync(join(one.W, "src", "b.ts"), "utf8")]).toEqual(["draft\n", two]);
    await git(one.W, "add", "draft.txt", "src/b.ts");
    await git(one.W, "commit", "-q", "-m", "the rest");
    await p.ok("ticket", "hand-over", one.id);
    await p.idle();
    expect([await p.subjects(), await p.status(), existsSync(one.W)]).toEqual([[`${one.id}: src/a.ts`, "the rest"], { [one.id]: "✅ DONE" }, false]);
  });

  concurrent("a commit in its own worktree while it is tested there, and the tests are red: the ticket comes back with where that commit is", async () => {
    const p = await project("commit"), one = await p.worked({ "src/a.ts": bad });
    p.hold();
    await p.ok("ticket", "hand-over", one.id);
    await p.running("a");
    await p.change(one.W, { "src/b.ts": two }, "meanwhile");
    p.go();
    await p.idle();
    const back = p.returned(one.id)!, range = /git cherry-pick ([0-9a-f]+\.\.[0-9a-f]+)/.exec(back.message)?.[1];
    expect([back.reason, back.message]).toEqual(["tests-failed", expect.stringMatching(/Committed in it while it was tested, and on no branch now: git cherry-pick /)]);
    await git(one.W, "cherry-pick", range!);
    expect((await git(one.W, "log", "--format=%s", "-2")).trim().split("\n")).toEqual(["meanwhile: src/b.ts", `${one.id}: src/a.ts`]);
  });

  concurrent("HEAD on commits that are not its work — its own ones as a killed worker had rebased them, main, another ticket's branch: merged and done", async () => {
    const own = await project("rebased"), one = await own.worked({ "src/a.ts": two });
    await pushed(own, "notes.txt", "else\n");
    own.hold();
    await own.ok("ticket", "hand-over", one.id);
    await own.running("a");
    await killed(own);
    rmSync(join(own.H, "handover", `${one.id}.tested`)); // killed before it had noted what it put there
    expect((await git(one.W, "log", "--format=%s", "-2")).trim().split("\n")).toEqual([`${one.id}: src/a.ts`, "else: notes.txt"]);

    const look = await project("looks", gate), a = await look.worked({ "src/a.ts": two }), b = await look.worked({ "src/b.ts": two }), c = await look.worked({ "src/c.ts": two });
    await pushed(look, "notes.txt", "else\n");
    look.hold();
    for (const t of [a, b]) await look.ok("ticket", "hand-over", t.id);
    await look.running("a");
    await git(a.W, "fetch", "-q", "origin");
    await git(a.W, "checkout", "-q", "--detach", "origin/main");
    await git(b.W, "checkout", "-q", "--detach", `vixtab/${c.id}`);
    look.go();
    await own.ok("ticket", "list"); // starts a worker
    await Promise.all([own.idle(), look.idle()]);
    expect([own.returned(one.id), look.returned(a.id), look.returned(b.id)].map((o) => o?.message)).toEqual([undefined, undefined, undefined]);
    expect([await own.status(), await look.status()]).toEqual([{ [one.id]: "✅ DONE" }, { [a.id]: "✅ DONE", [b.id]: "✅ DONE", [c.id]: "⏳ DOING" }]);
  });

  concurrent("done while the worker still works on the rest of its batch: not refused", async () => {
    const p = await project("rest", gate), one = await p.worked({ "src/a.ts": two });
    await p.ok("ticket", "merge", one.id);
    await p.idle();
    const main = await p.mainHead(), head = (await git(one.W, "rev-parse", "HEAD")).trim();
    writeFileSync(join(p.H, "handover", "push.json"), JSON.stringify({ v: 1, at: "", from: head, to: main, tickets: [{ id: one.id, head, start: main, end: main }] } satisfies PushNote));
    await p.ok("ticket", "done", one.id);
    expect([await p.status(), existsSync(one.W)]).toEqual([{ [one.id]: "✅ DONE" }, false]);
    await p.idle(); // the listing has started a worker for the note
  });
});
