// ticket merge and ticket done when the remote cannot be reached, through the CLI in throwaway repositories. The remote is a
// local bare repository behind git's ext:: transport: a small script that fails like an intermittent DNS failure while a
// counter file (one per service: upload-pack = fetch, receive-pack = push) is above 0, and otherwise runs git's own service.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { NETWORK_EXIT, unreachable } from "../src/core/run.ts";

import { cleanUp } from "./e2e.ts";
import { gitWith } from "./git.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-netfail-"));
afterAll(() => cleanUp(root), 60_000);
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MERGE_HEAVY: "0", // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
  VIXTAB_NET_RETRY_MS: "0",
};
for (const k of ["VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE"]) delete env[k];

const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = gitWith({ env });
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);

const flaky = join(root, "flaky.ts");
writeFileSync(
  flaky,
  `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const [prefix, service, repo] = process.argv.slice(2);
const file = \`\${prefix}.\${service}\`;
const n = existsSync(file) ? Number(readFileSync(file, "utf8")) || 0 : 0;
if (n > 0) {
  writeFileSync(file, String(n - 1));
  process.stderr.write("fatal: unable to access 'https://example.invalid/demo.git/': Could not resolve host: example.invalid\\n");
  process.exit(128);
}
const r = Bun.spawnSync(["git", service, repo], { stdio: ["inherit", "inherit", "inherit"] });
process.exit(r.exitCode ?? 1);
`,
);
/** A path in an ext:: URL: forward slashes, spaces escaped as "% ". */
const extPath = (p: string) => p.replaceAll("\\", "/").replaceAll(" ", "% ");

/** <dir>/origin.git (bare, behind the flaky script) + <dir>/project with one commit on main, initialized with a private board. */
function project(name: string): { P: string; failNext: (service: "upload-pack" | "receive-pack", n: number) => void } {
  const dir = join(root, name), P = join(dir, "project");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  writeFileSync(join(P, "README.md"), "# Demo\n");
  git(P, "add", "-A");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  expect(vt(P, "init").code).toBe(0);
  git(P, "config", "protocol.ext.allow", "always");
  git(P, "remote", "set-url", "origin", `ext::${extPath(process.execPath)} ${extPath(flaky)} ${extPath(join(dir, "fail"))} %s ${extPath(join(dir, "origin.git"))}`);
  return { P, failNext: (service, n) => writeFileSync(join(dir, `fail.${service}`), String(n)) };
}

test("unreachable: name resolution, refused, reset and timed-out connections; not a refusal by the remote", () => {
  const failed = (err: string) => ({ code: 128, out: "", err });
  for (const err of [
    "fatal: unable to access 'https://example.com/a.git/': Could not resolve host: example.com",
    "ssh: Could not resolve hostname example.com: Temporary failure in name resolution",
    "fatal: unable to access 'https://example.com/a.git/': Failed to connect to example.com port 443 after 21045 ms: Couldn't connect to server",
    "fatal: unable to access 'https://example.com/a.git/': Recv failure: Connection was reset",
    "ssh: connect to host example.com port 22: Connection timed out",
    "error: RPC failed; curl 56 OpenSSL SSL_read: Connection reset by peer\nfatal: early EOF",
    "fatal: unable to access 'https://example.com/a.git/': The requested URL returned error: 503",
  ])
    expect([err, unreachable(failed(err))]).toEqual([err, true]);
  for (const err of [
    "fatal: Authentication failed for 'https://example.com/a.git/'",
    "git@example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
    " ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs",
    "fatal: couldn't find remote ref main",
    "fatal: unable to access 'https://example.com/a.git/': The requested URL returned error: 403",
  ])
    expect([err, unreachable(failed(err))]).toEqual([err, false]);
  expect(unreachable({ code: 0, out: "", err: "Could not resolve host: example.com" })).toBe(false);
});

describe("ticket merge and done with a remote that cannot be reached", () => {
  const { P, failNext } = project("net");
  const H = `${P}.vixtab`, origin = join(root, "net", "origin.git");
  const onMain = (file: string) => sh(["git", "cat-file", "-e", `main:${file}`], origin).code === 0;
  const remoteHead = () => sh(["git", "rev-parse", "main"], origin).out.trim();
  const lockFree = () => !existsSync(join(H, "locks", "merge-main.lock"));
  const ticketText = (id: string) => {
    const f = readdirSync(join(H, "board")).find((x) => x.startsWith(`${id}-`))!;
    return { file: join(H, "board", f), text: readFileSync(join(H, "board", f), "utf8") };
  };
  /** A ticket claimed by a session that committed `file` and wrote its Answer. */
  const worked = (id: string, file: string) => {
    expect(vt(P, "ticket", "new", `Add ${file}`).code).toBe(0);
    expect(vt(P, "ticket", "claim", id, "--as", `S-${id}`).code).toBe(0);
    const W = join(H, `wt-${id}`);
    writeFileSync(join(W, file), `${id}\n`);
    git(W, "add", file);
    git(W, "commit", "-q", "-m", `add ${file}`);
    const t = ticketText(id);
    writeFileSync(t.file, t.text.replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
    return W;
  };
  const lastFailed = () => readEvents(H).filter((e) => e.type === "failed").at(-1);
  beforeEach(() => {
    failNext("upload-pack", 0);
    failNext("receive-pack", 0);
  });

  test("a fetch that fails once and a push that fails twice are tried again: the merge completes, done closes the ticket", () => {
    worked("T-001", "one.txt");
    failNext("upload-pack", 1);
    failNext("receive-pack", 2);
    const r = vt(P, "ticket", "merge", "T-001");
    const log = readFileSync(join(H, "logs", "merge.log"), "utf8"); // the merge worker's
    expect([r.code, log]).toEqual([0, expect.stringContaining("Could not resolve host: example.invalid")]);
    expect(log.match(/the remote could not be reached .* trying again in 0 s/g)?.length).toBe(3);
    expect(onMain("one.txt")).toBe(true);
    expect(lockFree()).toBe(true);
    expect(vt(P, "ticket", "done", "T-001").code).toBe(0);
    expect(ticketText("T-001").text).toMatch(/✅ DONE \(S-T-001\) — session \*\*S-T-001\*\* \(/);
  }, LIMIT);

  test("a fetch that keeps failing: exit 75 with the command and git's message, nothing pushed, the lock released", () => {
    const W = worked("T-002", "two.txt");
    const before = remoteHead();
    failNext("upload-pack", 10);
    const r = vt(P, "ticket", "merge", "T-002");
    expect(r.code).toBe(NETWORK_EXIT);
    expect(r.err).toContain("git fetch -q origin main");
    expect(r.err).toContain("the remote could not be reached (tried 4 times)");
    expect(r.err).toContain("Could not resolve host: example.invalid");
    expect(r.err).toContain("NOT pushed to main");
    expect([remoteHead(), lockFree(), existsSync(W)]).toEqual([before, true, true]);
    const e = lastFailed();
    expect(e).toMatchObject({ id: "T-002", step: "merge", reason: "network", code: NETWORK_EXIT });
    expect(e?.message).toMatch(/^git fetch -q origin main failed — the remote could not be reached \(tried 4 times\): .*Could not resolve host: example\.invalid$/);
  }, LIMIT);

  test("a push that keeps failing: exit 75, nothing pushed, the lock released", () => {
    const before = remoteHead();
    failNext("receive-pack", 10);
    const r = vt(P, "ticket", "merge", "T-002");
    expect(r.code).toBe(NETWORK_EXIT);
    expect(r.err).toMatch(/git push -q origin [0-9a-f]{40}:refs\/heads\/main/);
    expect([remoteHead(), lockFree(), onMain("two.txt")]).toEqual([before, true, false]);
  }, LIMIT);

  test("done refuses a branch that is not on main (exit 2), and refuses when main cannot be fetched (exit 75)", () => {
    const W = join(H, "wt-T-002");
    const r = vt(P, "ticket", "done", "T-002");
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/T-002 is not merged: branch vixtab\/T-002 has 1 commit\(s\) that are not on origin\/main \([0-9a-f]+ add two\.txt\)\. Run vixtab ticket merge T-002 first/);
    failNext("upload-pack", 10);
    const n = vt(P, "ticket", "done", "T-002");
    failNext("upload-pack", 0);
    expect(n.code).toBe(NETWORK_EXIT);
    expect(n.err).toContain("T-002 is NOT done");
    expect(lastFailed()).toMatchObject({ id: "T-002", step: "done", reason: "network" });
    expect([existsSync(W), ticketText("T-002").text.includes("✅ DONE")]).toEqual([true, false]);
    // Once merged, done closes it.
    expect(vt(P, "ticket", "merge", "T-002").code).toBe(0);
    expect(vt(P, "ticket", "done", "T-002").code).toBe(0);
    expect([onMain("two.txt"), existsSync(W)]).toEqual([true, false]);
  }, LIMIT);

  test("done --force: ✅ DONE without a push, the worktree removed, the branch kept", () => {
    const W = worked("T-003", "three.txt");
    const before = remoteHead();
    const r = vt(P, "ticket", "done", "T-003", "--force");
    expect(r.code).toBe(0);
    expect(r.out).toContain("branch vixtab/T-003 is kept");
    expect([remoteHead(), onMain("three.txt"), existsSync(W)]).toEqual([before, false, false]);
    expect(ticketText("T-003").text).toMatch(/✅ DONE \(S-T-003\) — session \*\*S-T-003\*\*, done --force: branch `vixtab\/T-003` not on origin\/main, kept/);
    expect(sh(["git", "rev-parse", "-q", "--verify", "refs/heads/vixtab/T-003"], P).code).toBe(0);
  }, LIMIT);

  test("a git failure that is not the network is not tried again: exit 1, the lock released", () => {
    const W = worked("T-004", "four.txt");
    git(P, "remote", "set-url", "origin", join(root, "net", "nowhere.git"));
    const r = vt(P, "ticket", "merge", "T-004");
    expect(r.code).toBe(1);
    expect(r.err).toContain("git fetch -q origin main");
    expect(r.err).not.toContain("trying again");
    expect([lockFree(), existsSync(W)]).toEqual([true, true]);
    expect(lastFailed()).toMatchObject({ id: "T-004", step: "merge", reason: "error", code: 1 });
  }, LIMIT);
});
