// Projects for the tests of the verification of main (verify*.test.ts): real `bun test` files that use a file in ways no rule of VixTab sees, and
// commits brought to main by a ticket or past VixTab (on handrepo.ts). A merge starts no verification by itself here (VIXTAB_VERIFY=0).
import { expect } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readLearned, readVerify } from "../src/core/verifystate.ts";
import { LIMIT, type Out, cli } from "./e2e.ts";
import { handRepo } from "./handrepo.ts";

/** Appends the test file's name to the project's log each time it runs; its tests have the limit of ours, not the 5 s of bun: one starts a program. */
export const ran = (name: string) =>
  `import { appendFileSync } from "node:fs";\nimport { setDefaultTimeout } from "bun:test";\nsetDefaultTimeout(${LIMIT});\nappendFileSync(process.env.RUNS_LOG!, "${name}\\n");\n`;
export const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "demo", private: true }),
  "src/a.ts": "export const double = (n: number) => 2 * n;\n",
  "src/d.ts": "export const d = 1;\n",
  "data/limit.txt": "10\n",
  "plugins/one.plugin": "1\n",
  "tools/render.sh": 'd=templates; read -r t < "$d/page.txt"; printf "%s\\n" "${t%%"{name}"*}x${t#*"{name}"}"\n',
  "templates/page.txt": "Hello {name}\n",
  "notes.txt": "notes\n",
  // Reads a file by a path relative to the current folder.
  "test/a.test.ts": `${ran("a")}import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { double } from "../src/a.ts";
test("the limit fits", () => expect(double(Number(readFileSync("data/limit.txt", "utf8")))).toBeLessThan(100));
test("doubles", () => expect(double(2)).toBe(4));
`,
  // Depends on which files a folder holds.
  "test/b.test.ts": `${ran("b")}import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
test("only plugins", () => expect(readdirSync("plugins").filter((f) => !f.endsWith(".plugin"))).toEqual([]));
`,
  // Starts a program, narrowed by hand to that program (deps below), which reads another file.
  "test/c.test.ts": `${ran("c")}import { expect, test } from "bun:test";
test("renders", () => expect(Bun.spawnSync(["sh", "tools/render.sh"]).stdout.toString()).toBe("Hello x\\n"));
`,
  "test/d.test.ts": `${ran("d")}import { expect, test } from "bun:test";
import { d } from "../src/d.ts";
test("d", () => expect(d).toBeGreaterThan(0));
`,
};
export const STEPS = { steps: [{ name: "unit", run: "bun test --reporter=junit --reporter-outfile={report} {files}", files: "test/*.test.ts", deps: { "test/**": ["src/**", "tools/**"] } }] };

/** A test file's projects under one temporary root. */
export function verifyRepo(prefix: string) {
  const { env, sh, git, project: prepared } = handRepo(prefix, { VIXTAB_MERGE_HEAVY: "0" });
  /** A throwaway project of its own: heavy slots, locks, log. `more`: added to its configuration. What comes before the verification is prepared (handrepo.ts). */
  async function project(name: string, files: Record<string, string> = FILES, more: Record<string, unknown> = {}) {
    const p = await prepared(name, { tests: STEPS, ...more }, files), { dir, P, H, mainHead, events } = p;
    const own = { ...p.own, OUTSIDE: join(dir, "outside.txt") }, log = own.RUNS_LOG;
    const vt = (cwd: string, ...a: string[]): Promise<Out> => sh([process.execPath, cli, ...a], cwd, own);
    /** A new ticket, claimed, with `changes` committed, and each of `more` in a commit of its own (null: the file removed), and its Answer written. */
    const worked = async (changes: Record<string, string | null>, title = "Work", ...more: Record<string, string | null>[]) => {
      const { id, W } = await p.claim();
      for (const c of [changes, ...more]) await p.change(W, c, title);
      p.answer(id);
      return { id, W };
    };
    const merged = async (...what: Parameters<typeof worked>) => {
      const { id } = await worked(...what), r = await vt(P, "ticket", "merge", id);
      expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
      return { id, r, sha: await mainHead() };
    };
    /** A commit pushed to main without a ticket. */
    const pushed = async (changes: Record<string, string>, title: string) => (await p.past([changes, title]))[0];
    /** The test files that ran since the last call. */
    const runs = () => {
      const out = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
      rmSync(log, { force: true });
      return out;
    };
    return { dir, P, H, own, vt, once: p.once, worked, merged, pushed, past: p.past, mainHead, runs, events, state: () => readVerify({ home: H }), learned: () => readLearned({ home: H }) };
  }
  return { env, sh, git, project };
}
export type Project = Awaited<ReturnType<ReturnType<typeof verifyRepo>["project"]>>;
export const verified = async (p: Project) => {
  const r = await p.vt(p.P, "verify");
  expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
  return r;
};
/** What a test starts from: main is verified. Copied when another test has made just that (handrepo.ts). */
export const wasVerified = async (p: Project) => {
  await p.once("verify", () => verified(p));
  p.runs();
};
