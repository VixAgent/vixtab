// The options of every command: declared once (OPTIONS in src/commands), the same as in its HELP, and nothing else accepted.
// An unknown option, one without its value or one without the option it goes with stops the command with exit 2 before it does
// anything.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Options, optionError, parseArgs } from "../src/core/args.ts";
import { VERSION } from "../src/version.ts";
import { LIMIT } from "./wait.ts";

const top = join(import.meta.dir, ".."), cli = join(top, "src", "cli.ts");
const read = (...p: string[]) => readFileSync(join(top, ...p), "utf8");

/** Every command that cli.ts can run, with what its module declares. */
const COMMANDS: Record<string, Options> = {};
for (const m of read("src", "cli.ts").matchAll(/^ {2}(\w+): \(\) => import\("\.\/commands\/(\w+)\.ts"\)/gm)) COMMANDS[m[1]] = (await import(`../src/commands/${m[2]}.ts`)).OPTIONS;
const subcommands = Object.entries(COMMANDS).flatMap(([cmd, o]) => Object.keys(o).map((sub) => ({ cmd, sub, spec: o[sub] })));
const names = (spec: string) => [...spec.matchAll(/--([a-z][\w-]*)/g)].map((m) => m[1]);
/** Without the options that are accepted and ignored: "(--push)". */
const used = (spec: string) => names(spec.replace(/\(--[^)]*\)/g, ""));
/** The options that take a value. */
const valued = (spec: string) => [...spec.matchAll(/--([a-z][\w-]*) <(?!command…>)/g)].map((m) => m[1]);
/** Each option that is declared only in the brackets of others, with those: "--follow [--every <s>]" is every: follow. */
function groups(spec: string): Map<string, string[]> {
  const out = new Map<string, string[]>(), group = /--([a-z][\w-]*)(?: <[^>]*>|\[=[^\]]*\])? \[(--[^\]]*)\]/g;
  for (const m of spec.matchAll(group)) for (const n of names(m[2])) out.set(n, [...(out.get(n) ?? []), m[1]]);
  for (const n of names(spec.replace(group, "--$1"))) out.delete(n);
  return out;
}
/** The words of a command line written in a text: brackets, quotes and punctuation removed. */
const words = (line: string) => line.split(/\s+/).map((w) => w.replace(/^[[("'…]+|[\])"',.:…]+$/g, "")).filter(Boolean);

describe("parsing", () => {
  test("a declaration says which options take a value", () => {
    const spec = "--step <name> --json --explain[=<id>] (--push) (--board <folder>)";
    expect(parseArgs(["--step", "unit", "--explain", "T-1", "--json", "x", "--board", "b", "--push"], spec)).toEqual({
      _: ["T-1", "x"], flags: { step: "unit", explain: true, json: true, board: "b", push: true }, rest: [],
    });
    expect(parseArgs(["--explain=T-1", "--step=a=b", "--json"], spec).flags).toEqual({ explain: "T-1", step: "a=b", json: true });
    expect(parseArgs(["--step=two\nlines"], spec).flags.step).toBe("two\nlines");
  });
  test("unknown options are named, with the nearest known one", () => {
    const o = { "": "--explain --no-cache --step <name> --json" };
    const first = (...argv: string[]) => optionError("test", argv, o)?.split("\n")[0] ?? null;
    expect(first("--stats")).toBe("unknown option --stats for vixtab test (did you mean --step?)");
    expect(first("--explian")).toBe("unknown option --explian for vixtab test (did you mean --explain?)");
    expect(first("--nocache=1")).toBe("unknown option --nocache for vixtab test (did you mean --no-cache?)");
    expect(first("--JSON")).toBe("unknown option --JSON for vixtab test (did you mean --json?)");
    expect(first("-explain")).toBe("unknown option -explain for vixtab test (did you mean --explain?)");
    expect(first("--something-else")).toBe("unknown option --something-else for vixtab test");
    expect(optionError("test", ["--aa", "--bb"], o)).toContain("--aa for vixtab test\nunknown option --bb");
    expect(optionError("test", ["--aa"], o)).toEndWith("Nothing was run. See vixtab test --help");
  });
  test("an option without its value", () => {
    const o = { "": "--explain[=<id>] --step <name> --json", write: "--file <file> --note <text>" };
    const first = (...argv: string[]) => optionError("test", argv, o)?.split("\n")[0] ?? null;
    const step = "--step needs a value: vixtab test --step <name>";
    expect(optionError("test", ["--step"], o)).toBe(`${step}\nNothing was run. See vixtab test --help`);
    for (const argv of [["--step", "--json"], ["--step="], ["--step", ""], ["--step", "--", "x"], ["--step", "unit", "--step"]]) expect(first(...argv)).toBe(step);
    expect(first("--step", "unit", "--explain")).toBeNull();
    expect(first("--explain=")).toBe("--explain needs a value: vixtab test --explain[=<id>]");
    // A text, a number or "-" is a value; a word that looks like an option only after "=".
    for (const value of ["- a list", "-x is slow", "--dry-run or not?", "-", "-5", "—", "a -- b"]) {
      expect(first("write", "--file", value, "--note", "x")).toBeNull();
      expect(parseArgs(["--file", value, "--note", "x"], o.write).flags).toEqual({ file: value, note: "x" });
    }
    expect(first("write", "--file=-x", "--note=--json")).toBeNull();
    expect(optionError("test", ["write", "--file", "-x"], o)).toBe("unknown option -x for vixtab test write\n--file needs a value: vixtab test write --file <file> (one that looks like an option: --file=-x)\nNothing was run. See vixtab test --help");
    expect(first("write", "--file", "--note=two words")).toBe("--file needs a value: vixtab test write --file <file>");
    expect(optionError("test", ["--step", "--jsn"], o)).toStartWith("unknown option --jsn for vixtab test (did you mean --json?)\n--step needs a value: ");
  });
  test("an option without the one it goes with", () => {
    const o = { "": "--stats [--json] --suggest-deps [--json] --step <name>", log: "--follow [--every <s> --tail] --wait[=<id>,…] [--since <seq>]", list: "--all [--json] --json" };
    const first = (...argv: string[]) => optionError("test", argv, o)?.split("\n")[0] ?? null;
    expect(optionError("test", ["--json"], o)).toBe("--json goes with --stats or --suggest-deps: vixtab test --stats --json\nNothing was run. See vixtab test --help");
    expect(first("--json", "--step", "unit")).toStartWith("--json goes with ");
    for (const argv of [["--stats", "--json"], ["--json", "--suggest-deps"], ["log", "--tail", "--follow", "--every", "5"], ["log", "--wait=T-1", "--since", "3"], ["list", "--json"]]) expect(first(...argv)).toBeNull();
    expect(first("log", "--every", "5")).toBe("--every goes with --follow: vixtab test log --follow --every <s>");
    expect(first("log", "--since", "3")).toBe("--since goes with --wait: vixtab test log --wait[=<id>,…] --since <seq>");
    // One message for each option; beside an unknown option, which may be the missing one, none about it.
    expect(optionError("test", ["log", "--every"], o)).toBe("--every needs a value: vixtab test log --follow --every <s>\nNothing was run. See vixtab test --help");
    expect(optionError("test", ["log", "--folow", "--every", "5"], o)).toBe("unknown option --folow for vixtab test log (did you mean --follow?)\nNothing was run. See vixtab test --help");
  });
  test("what is no option passes: after --, texts, numbers, a lone dash", () => {
    const o = { ask: "", write: "--file <file>", merge: "--full" };
    expect(optionError("x", ["merge", "T-1", "--", "bun", "test", "--bail", "-t", "a"], o)).toBeNull();
    expect(optionError("x", ["ask", "T-1", "--dry-run or not?", "-5", "-", "- a list"], o)).toBeNull();
    expect(optionError("x", ["write", "a.md", "--file", "-"], o)).toBeNull();
  });
  test("the options of the subcommand count, not those of another", () => {
    const o = { list: "--json", close: "" };
    expect(optionError("x", ["--json", "list"], o)).toBeNull();
    expect(optionError("x", ["close", "--json"], o)).toStartWith("unknown option --json for vixtab x close\n");
    expect(optionError("x", ["lst", "--json"], o)).toStartWith("unknown subcommand lst for vixtab x.");
    expect(optionError("x", ["--json"], o)).toStartWith("no subcommand before --json for vixtab x.");
    expect(optionError("x", ["constructor", "--json"], o)).toStartWith("unknown subcommand constructor");
    expect(optionError("x", ["lst"], o)).toBeNull(); // the command itself answers
  });
  test("a command without -- keeps its own options (cache run)", () => {
    const e = (...argv: string[]) => optionError("cache", ["run", ...argv], COMMANDS.cache);
    expect(e("--name", "lint", "bun", "run", "lint", "--fix")).toBeNull();
    expect(e("--name", "lint", "--inputs", "src/**", "test/**", "--", "lint", "--fix")).toBeNull();
    expect(e("--name", "lint", "--input", "src/**", "bun", "run", "lint")).toContain("(did you mean --inputs?)");
  });
});

describe("the declarations", () => {
  test("every command has one", () => {
    expect(Object.keys(COMMANDS).length).toBeGreaterThan(25);
    for (const [cmd, o] of Object.entries(COMMANDS)) expect(`${cmd}: ${Object.keys(o ?? {}).length > 0}`).toBe(`${cmd}: true`);
  });

  test("the usage lines of each HELP are accepted, a value where they show one; every declared option is in the HELP", async () => {
    let seen = 0;
    const wrong: string[] = [];
    await Promise.all(Object.entries(COMMANDS).map(async ([cmd, o]) => {
      const help = await new Response(Bun.spawn([process.execPath, cli, "help", cmd], { stdout: "pipe" }).stdout).text();
      let spec: string | null = null;
      for (const line of help.split("\n")) {
        // "  ticket claim <id> [--as <session>]   what it does", then lines that go on with "[--from <ref>]"
        const head = new RegExp(`^(?:vixtab |  )${cmd}(?: (.*))?$`).exec(line);
        if (head) {
          const first = (head[1] ?? "").split(" ")[0];
          spec = first.startsWith("—") ? null : (o[Object.hasOwn(o, first) ? first : ""] ?? null);
        } else if (!/^ +\[--/.test(line)) spec = null;
        if (spec === null) continue;
        for (const m of (head ? (head[1] ?? "") : line.trim()).split(/ {2,}/)[0].matchAll(/--([a-z][\w-]*)( [^\s\][|-])?/g)) {
          seen++;
          const got = parseArgs([`--${m[1]}`, "v"], spec).flags[m[1]];
          if (!names(spec).includes(m[1]) || got !== (m[2] ? "v" : true)) wrong.push(`${cmd}: ${m[0]} in: ${line.trim()}`);
        }
      }
      for (const n of new Set(Object.values(o).flatMap(used))) if (!new RegExp(`--${n}(?![\\w-])`).test(help)) wrong.push(`${cmd}: --${n} is not in its HELP`);
    }));
    expect(wrong).toEqual([]);
    expect(seen).toBeGreaterThan(100);
  }, LIMIT);

  test("every option that a command reads is declared", () => {
    const wrong: string[] = [];
    for (const f of readdirSync(join(top, "src", "commands"))) {
      const cmd = f.replace(".ts", "").replace(/^(ticket\w+|mergeworker)$/, "ticket"), declared = Object.values(COMMANDS[cmd]).flatMap(names);
      for (const m of read("src", "commands", f).matchAll(/\b(?:has|str|positive|cpuArg)\(a, "([\w-]+)"|\ba\.flags(?:\.(\w+)|\["([\w-]+)"\])/g)) {
        const n = m[1] ?? m[2] ?? m[3];
        if (!declared.includes(n)) wrong.push(`${f}: ${m[0]}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("the command lines of the extension, the skills, the docs and VixTab itself are accepted", () => {
    const all = Object.keys(COMMANDS).join("|"), lines: string[][] = [];
    for (const f of ["extension/extension.js", "src/commands/playground.ts", "src/core/headless-runs.ts"])
      // ["remote", "log", id, ...(follow ? ["--follow"] : [])]: the strings up to the end of the array, a word for each variable
      for (const m of read(f).matchAll(new RegExp(`\\[(?:\\.\\.\\.\\w+(?:\\(\\))?, )?(?="(?:${all})")`, "g"))) {
        const from = m.index! + 1, text = read(f);
        let depth = 1, to = from;
        while (depth > 0 && to < text.length) depth += { "[": 1, "]": -1 }[text[to++]] ?? 0;
        lines.push([...text.slice(from, to).matchAll(/"([^"\n]*)"|`([^`]*)`|(?<=, )[\w.]+(?:\([\w.]*\))?(?=[,\]])/g)].map((x) => x[1] ?? x[2] ?? "value"));
      }
    const docs = ["README.md", "README.vi.md", "extension/README.md", "docs/troubleshooting.md", "docs/remote-protocol.md", "templates/board-readme.md", "skills/vixtab-ticket/SKILL.md", "skills/vixtab-orchestrate/SKILL.md", "install.sh", "install.ps1"];
    // "…" stands for a value; so does the end of a text that only names the option (`vixtab heavy --mem`).
    for (const f of docs) for (const m of read(f).matchAll(/(?:\bvixtab"?|\bvt|\$exe) ([a-z]+(?: [^`\n·⇒;|]*)?)/g)) lines.push([...words(m[1].replace(/ ["“]?…["”]?(?=[ \])]|$)/g, " value")), "value"]);
    const checked = lines.filter(([cmd]) => Object.hasOwn(COMMANDS, cmd));
    expect(checked.length).toBeGreaterThan(150);
    expect(checked.flatMap(([cmd, ...argv]) => optionError(cmd, argv, COMMANDS[cmd]) ?? [])).toEqual([]);
  });

  test("what released extensions, skills and installers pass stays accepted", () => {
    // Collected from the versions 0.1.0 to 1.0.1. Never remove a line; an option no longer used: "(--push)" in its declaration.
    const released = `board write --file f
      doctor --brief
      init --push
      orchestrator run --headless
      procs orphans --kill
      remote accept JOB-1 --trust --no-gate
      remote decline JOB-1 --reason=r
      remote log JOB-1 --follow
      remote open JOB-1 --trust --no-gate
      remote show JOB-1 --json
      remote status --json
      remote watch --json --jobs --parent 1
      session close T-1 1 --cwd d
      session open T-1 T-2 --cwd d --here --focus --no-gate --prompt p --trust --headless --wait-gate
      setup --extension f
      setup --scope global
      skills install --global
      status --json
      tabs --json --load
      test --explain
      test --stats
      test --suggest-deps
      ticket claim T-1 --as s --takeover
      ticket list --json
      ticket new t --after T-1 --area a --body-file f --model m
      ticket show T-1 --questions
      timeline --json --since 6h
      usage --json --max-age 0
      wait --as T-1 T-2
      worktree prune --dry-run`;
    for (const [cmd, ...argv] of released.split("\n").map(words)) expect(optionError(cmd, argv, COMMANDS[cmd])).toBeNull();
  });
});

// ── Through the CLI: nothing is run ────────────────────────────────────────────────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), "vixtab-options-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
const P = join(root, "project"), H = `${P}.vixtab`, user = join(root, "user");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  // a user folder of its own: whatever a command would write is seen below, and never reaches the real one
  HOME: user, USERPROFILE: user, VIXTAB_CACHE_DIR: join(root, "cache"), VIXTAB_PREFS: join(root, "prefs", "config.json"), CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_LOCKS: "", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", VIXTAB_MERGE_HEAVY: "0",
};
for (const k of ["VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE", "VIXTAB_EXT_HOST_PID"]) delete env[k];
async function sh(cmd: string[], cwd = P) {
  const p = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 25_000 });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
const vt = (...a: string[]) => sh([process.execPath, cli, ...a]);
async function ok(r: Promise<{ code: number; out: string; err: string }>): Promise<string> {
  const { code, out, err } = await r;
  if (code !== 0) throw new Error(`exit ${code}\n${out}\n${err}`);
  return out;
}
const git = (cwd: string, ...a: string[]) => ok(sh(["git", ...a], cwd));
/** Every file and folder under root, with its size and time: what a command would have changed. Not .bun, bun's own cache. */
const everything = () =>
  readdirSync(root, { recursive: true }).map(String).filter((f) => !/[\\/]\.bun([\\/]|$)/.test(f)).sort().map((f) => {
    const s = statSync(join(root, f));
    return `${f} ${s.isDirectory() ? "folder" : `${s.size} ${s.mtimeMs}`}`;
  });

describe("through the CLI", () => {
  beforeAll(async () => {
    for (const d of [P, user]) mkdirSync(d, { recursive: true });
    writeFileSync(join(root, "empty.gitconfig"), "");
    await git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
    await git(P, "init", "-q", "-b", "main");
    await git(P, "config", "user.name", "Test");
    await git(P, "config", "user.email", "test@example.invalid");
    await git(P, "remote", "add", "origin", join(root, "origin.git"));
    writeFileSync(join(P, "README.md"), "# Demo\n");
    await git(P, "add", "README.md");
    await git(P, "commit", "-q", "-m", "initial");
    await git(P, "push", "-q", "-u", "origin", "main");
    await ok(vt("init", "--test", "git --version"));
    await ok(vt("ticket", "new", "One"));
    await ok(vt("ticket", "claim", "T-001", "--as", "S-1"));
    const W = join(H, "wt-T-001");
    writeFileSync(join(W, "one.txt"), "one\n");
    await git(W, "add", "one.txt");
    await git(W, "commit", "-q", "-m", "one");
    mkdirSync(join(H, "wt-T-009", "dist"), { recursive: true }); // a leftover that prune --build would empty
    writeFileSync(join(H, "wt-T-009", "dist", "x.js"), "x\n");
  }, LIMIT);

  test("a made-up option of every subcommand: exit 2, its name, no effect", async () => {
    const before = everything(), todo = [...subcommands], wrong: string[] = [];
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let x = todo.pop(); x; x = todo.pop()) {
        // setup: only --bin, so that a broken check could not touch the user's PATH
        const argv = [x.cmd, ...(x.sub ? [x.sub] : []), ...(x.cmd === "setup" ? ["--bin"] : []), "--made-up", "--", "git", "--version"];
        const r = await vt(...argv);
        const said = `unknown option --made-up for vixtab ${x.cmd}${x.sub ? ` ${x.sub}` : ""}`;
        if (r.code !== 2 || r.out !== "" || !r.err.startsWith(said)) wrong.push(`${argv.join(" ")}: exit ${r.code} ${r.out}${r.err}`);
      }
    }));
    expect(wrong).toEqual([]);
    expect(everything()).toEqual(before);
  }, LIMIT);

  test("every option without its value, or without the one it goes with: exit 2, how to write it, no effect", async () => {
    const before = everything(), wrong: string[] = [];
    const todo = subcommands.flatMap(({ cmd, sub, spec }) => {
      const head = [cmd, ...(sub ? [sub] : []), ...(cmd === "setup" ? ["--bin"] : [])], alone = groups(spec), full = `vixtab ${cmd}${sub ? ` ${sub}` : ""}`;
      const value = (n: string) => (valued(spec).includes(n) ? ["1"] : []);
      for (const [n, others] of alone) for (const x of others) expect(optionError(cmd, [...head.slice(1), `--${x}`, ...value(x), `--${n}`, ...value(n)], COMMANDS[cmd])).toBeNull();
      const needs = (n: string) => `--${n} needs a value: ${full} `;
      for (const n of valued(spec)) for (const x of [[`--${n}=`], [`--${n}`], [`--${n}`, ""]]) expect(optionError(cmd, [...head.slice(1), ...x], COMMANDS[cmd])).toStartWith(needs(n));
      return [
        ...valued(spec).map((n) => ({ argv: [...head, `--${n}`, "--", "git", "--version"], said: needs(n) })),
        ...[...alone].map(([n, others]) => ({ argv: [...head, `--${n}`, ...value(n)], said: `--${n} goes with ${others.map((x) => `--${x}`).join(" or ")}: ${full} --${others[0]}` })),
      ];
    });
    expect(todo.filter((x) => x.said.includes(" needs a value")).length).toBeGreaterThan(40);
    expect(todo.filter((x) => x.said.includes(" goes with ")).length).toBeGreaterThan(9);
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let x = todo.pop(); x; x = todo.pop()) {
        const r = await vt(...x.argv);
        if (r.code !== 2 || r.out !== "" || !r.err.startsWith(x.said)) wrong.push(`${x.argv.join(" ")}: exit ${r.code} ${r.out}${r.err}`);
      }
    }));
    expect(wrong).toEqual([]);
    expect(everything()).toEqual(before);
  }, LIMIT);

  test("a typo in ticket merge and worktree prune changes nothing; written right they work", async () => {
    const main = () => git(root, "--git-dir=origin.git", "rev-parse", "main"), sha = await main(), before = everything();
    for (const argv of [["ticket", "merge", "T-001", "--dry-rnu"], ["ticket", "merge", "T-001", "--nopre"], ["worktree", "prune", "--dryrun"], ["worktree", "prune", "-dry-run", "--build"]])
      expect(`${argv.join(" ")}: ${(await vt(...argv)).code}`).toBe(`${argv.join(" ")}: 2`);
    expect(everything()).toEqual(before);
    expect(await main()).toBe(sha);
    await ok(vt("ticket", "merge", "T-001", "--no-pre"));
    expect(await main()).not.toBe(sha);
    expect(await ok(vt("worktree", "prune", "--dry-run"))).toContain("T-009");
    expect(existsSync(join(H, "wt-T-009", "dist", "x.js"))).toBe(true);
  }, LIMIT);

  test("--help works with any option before it; after -- it belongs to the command", async () => {
    expect(await ok(vt("ticket", "merge", "--made-up", "--help"))).toStartWith("vixtab ticket — ");
    expect(await ok(vt("worktree", "prune", "-h"))).toStartWith("vixtab worktree — ");
    expect(await ok(vt("lock", "x", "--", process.execPath, "--help"))).not.toContain("vixtab lock <name>");
  }, LIMIT);

  test("skills newer than the CLI: the option may need a newer VixTab", async () => {
    expect((await vt("test", "--stat")).err).not.toContain("newer VixTab");
    const dir = join(root, "claude", "skills", "vixtab-ticket"), file = join(dir, "SKILL.md"), had = existsSync(file) ? readFileSync(file, "utf8") : null;
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "<!-- vixtab-managed v99.1.0: installed by VixTab -->\n");
    const r = await vt("test", "--stat");
    had === null ? rmSync(file) : writeFileSync(file, had);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`This vixtab is ${VERSION}, older than the skills (99.1.0): the option may need a newer VixTab.`);
  }, LIMIT);
});
