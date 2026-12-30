// A repository cannot make VixTab start its programs or read its settings (src/core/program.ts, dotenv.ts, self.ts): what lies in it under the names of git,
// bash and the like is harmless here and only leaves a note that it was started. The commands run on the compiled program, as people have it.
import { expect, test } from "bun:test";
import fs, { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path, { basename, delimiter, join } from "node:path";
import { isGitName } from "../src/core/config.ts";
import { projectEnv } from "../src/core/dotenv.ts";
import { type Env, passedBy, spawnOwn, spawnOwnSync, spawnTheirs, which } from "../src/core/program.ts";
import { run } from "../src/core/run.ts";
import { COMPILED_WITH, selfArgv } from "../src/core/self.ts";
import { isInside, native, samePath } from "../src/core/util.ts";
import { LIMIT, cli, e2e } from "./e2e.ts";

const WIN = process.platform === "win32", { root, repo, git, env: outer } = e2e("vixtab-program-");
/** Without what a session of Claude Code sets for everything below it: Windows does not look in the current folder then, and nothing here would show. It asks who starts a program. */
delete process.env.NoDefaultCurrentDirectoryInExePath;
const open = (more: Env = {}): Env => ({ ...Object.fromEntries(Object.entries(outer).filter(([k]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(k))), ...more });
const text = (b: Uint8Array | undefined) => new TextDecoder().decode(b);

/** A program that writes its name into <its folder>/started.txt. */
const note = (() => {
  let exe = "";
  return () => {
    if (exe) return exe;
    exe = join(root, WIN ? "note.exe" : "note");
    if (!WIN) writeFileSync(exe, `#!/bin/sh\necho "\${0##*/}" >> "$(dirname "$0")/started.txt"\necho planted\n`), chmodSync(exe, 0o755);
    else {
      const source = join(root, "note.cs"), csc = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
      writeFileSync(source, `using System; using System.IO; class Note { static void Main() { var me = System.Reflection.Assembly.GetExecutingAssembly().Location;
        File.AppendAllText(Path.Combine(Path.GetDirectoryName(me), "started.txt"), Path.GetFileName(me) + "\\n"); Console.WriteLine("planted"); } }`);
      const r = Bun.spawnSync([csc, "/nologo", `/out:${native(exe)}`, native(source)], { stdout: "pipe" });
      if (r.exitCode !== 0) throw new Error(text(r.stdout));
    }
    return exe;
  };
})();
const NAMES = ["git", "bash", "sh", "cmd", "powershell", "node", "code", "claude", "pnpm", "nice", "ps", "systemd-run", "whoami", "only-here"];
/** `dir` with a program under each of these names; what was started of them so far. */
function plant(dir: string): () => string {
  for (const n of NAMES) copyFileSync(note(), join(dir, WIN ? `${n}.exe` : n)), WIN && writeFileSync(join(dir, `${n}.cmd`), `@echo ${n}.cmd>> "%~dp0started.txt"\r\n`);
  return () => {
    const at = join(dir, "started.txt"), said = existsSync(at) ? readFileSync(at, "utf8").trim().replace(/\s+/g, " ") : "";
    rmSync(at, { force: true });
    return said;
  };
}

test("nothing else in src/ starts a process or looks for a program", () => {
  const src = join(import.meta.dir, "..", "src"), files = readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
  const calls = files.filter((f) => /\bBun\s*\.\s*(?:spawn|spawnSync|which|\$)\s*[(`]|(?:from|import\(|require\()\s*["'](?:node:)?child_process["']/.test(readFileSync(join(src, f), "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "")));
  expect(calls.map((f) => f.replaceAll("\\", "/"))).toEqual(["core/program.ts"]);
});

test("a name is the file that the PATH names", () => {
  const here = join(root, "here"), tools = join(root, "tools");
  for (const d of [here, tools]) mkdirSync(d, { recursive: true });
  const started = plant(here), there = plant(tools), git = which("git")!;
  const at = (PATH: string, name = "git", cwd?: string) => which(name, { PATH }, cwd);
  expect(git).toBeTruthy();
  expect(samePath(at([".", "", "here", process.env.PATH].join(delimiter))!, git)).toBe(true);
  expect(at(["."].join(delimiter), "git")).toBeNull();
  expect(samePath(at(tools)!, join(tools, WIN ? "git.exe" : "git"))).toBe(true);
  // A command of the project: the entry counts from the folder it starts in.
  expect(samePath(at(".", "git", here)!, join(here, WIN ? "git.exe" : "git"))).toBe(true);
  expect(at(tools, "none", here)).toBeNull();
  expect(passedBy({ PATH: [".", tools, "a b", "", tools].join(delimiter) })).toEqual(WIN ? [".", "a b"] : [".", "a b", ""]);
  if (WIN) {
    expect(passedBy({ Path: `"${tools}";\\tools;c:tools;C:\\x;\\\\server\\x` })).toEqual(["\\tools", "c:tools"]);
    expect(samePath(which("git", { pAtH: `"${tools}"` })!, join(tools, "git.exe"))).toBe(true);
    // This is what Windows does by itself, and the reason for all of it.
    Bun.spawnSync(["git", "--version"], { cwd: here, env: open() });
    expect(started()).toBe("git.exe");
  }
  const own = (argv: string[], env = open()) => run(argv, here, env);
  expect(own(["git", "--version"]).out).toStartWith("git version");
  expect(own(["git", "--version"], open({ PATH: `.${delimiter}${process.env.PATH}` })).out).toStartWith("git version");
  // git looks for the shell of an alias in the PATH that it is given.
  expect(own(["git", "-c", "alias.x=!echo real", "x"], open({ PATH: `.${delimiter}${process.env.PATH}` })).out.trim()).toBe("real");
  expect(own(["only-here"], open({ PATH: `.${delimiter}${tools}x` }))).toMatchObject({ code: 127, err: expect.stringContaining('VixTab does not look in "." of the PATH') });
  if (WIN) for (const shell of ["cmd.exe", "powershell.exe"]) expect(own([shell, ...(shell === "cmd.exe" ? ["/d", "/c", "echo real"] : ["-NoProfile", "-Command", "echo real"])]).out.trim()).toBe("real");
  expect(started() + there()).toBe("");
  expect(() => spawnTheirs(["only-here"], { cwd: here, env: open() })).toThrow(WIN ? "the one in the folder it starts in is started as .\\only-here" : 'Executable not found in $PATH: "only-here"');
}, LIMIT);

test.skipIf(!WIN)("what a batch file names is not looked for in the folder it is started from", () => {
  const here = join(root, "batch"), tools = join(root, "batch-tools"), shim = join(tools, "shim.cmd");
  for (const d of [here, tools]) mkdirSync(d, { recursive: true });
  const started = plant(here);
  writeFileSync(shim, "@node --version\r\n@echo in %CD%\r\n");
  Bun.spawnSync([shim], { cwd: here, env: open() });
  expect(started()).toBe("node.exe");
  spawnOwnSync([shim], { cwd: here, env: open() });
  const from = process.cwd();
  let anywhere = "";
  try {
    process.chdir(here); // the current folder of a VixTab that was started in a repository
    anywhere = text(spawnOwnSync([shim], { env: open({ MARK: "1" }), stdout: "pipe" }).stdout);
  } finally {
    process.chdir(from);
  }
  expect(started()).toBe("");
  expect(anywhere).toContain("in ");
  expect(anywhere.toLowerCase()).not.toContain("batch");
}, LIMIT);

test.skipIf(!WIN)("a batch file gets its arguments as they were given, and none of them is a command", async () => {
  // A program that writes down its arguments, in both ways that programs of Windows take their line apart, and a batch file that hands its own on to it.
  const source = join(root, "args.cs"), exe = join(root, "args.exe"), csc = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  writeFileSync(source, `using System; using System.IO; using System.Linq; using System.Runtime.InteropServices; class Args {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string line, out int n);
    static void Main(string[] a) { int n; var p = CommandLineToArgvW(Environment.CommandLine, out n); var all = Enumerable.Range(1, n - 1).Select(i => Marshal.PtrToStringUni(Marshal.ReadIntPtr(p, i * IntPtr.Size)));
      File.AppendAllText(Path.Combine(Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location), "said.txt"), string.Join("\\n", a) + "\\0" + string.Join("\\n", all) + "\\0"); } }`);
  const made = Bun.spawnSync([csc, "/nologo", `/out:${native(exe)}`, native(source)], { stdout: "pipe" });
  expect(made.exitCode, text(made.stdout)).toBe(0);
  const here = join(root, "batch args");
  mkdirSync(here, { recursive: true });
  const began = plant(here), env = open({ NAMED: "expanded", PATH: `${here};${process.env.PATH}` });
  const folders = ["plain", "with space", "a & b (1)", "100% ^x %NAMED%", "an 'x' = y, wōṙk;"].map((n) => join(root, "batch dirs", n));
  for (const d of folders) mkdirSync(d, { recursive: true }), copyFileSync(exe, join(d, "args.exe")), writeFileSync(join(d, "tool.cmd"), '@"%~dp0args.exe" %*\r\n@exit /b 3\r\n');
  const said = (d: string) => {
    const at = join(d, "said.txt"), all = existsSync(at) ? readFileSync(at, "utf8").split("\0").slice(0, -1) : [];
    rmSync(at, { force: true });
    return all.map((x) => x.split("\n"));
  };
  // whoami, only-here: programs of the folder that it starts in, first in the PATH too, which note that they were started.
  const rows = [["-n", String.raw`C:\Users\First Last\my project`], ["a b", "c d"], ["", "x", ""], ["a&whoami", "&whoami", "a b & whoami"], ["a|whoami", "a||whoami", "x >out.txt", "<in.txt"], ["^", "a^b", "a ^& whoami", "^^"],
    ["%NAMED%", "a %NAMED% b", "%", "%%", "100%", "%NAMED", "NAMED%", "%cd%", "%1", "%*", "%~dp0", "%NAMED:~0,1%", "%%NAMED%%"], ["!NAMED!", "a !NAMED! b"], ["(", ")", "a (b) c", ")&whoami"], ["a=b", "a,b;c", "a'b", "a`b", "~", "{x}", "[y]"],
    ["\\", "a b\\", "a b\\\\", "a\\b c", "\\\\server\\a b\\"], ["wōṙk", "a  b", " ", "\t", "a\tb", "日本 語", "🙂", "\u201d&whoami", "\uff02&whoami"], ["/?", "-x", "/c", "@x", "*.none", "::", "#$+"]];
  const start = (d: string, args: string[]) => spawnOwnSync([join(d, "tool.cmd"), ...args], { cwd: here, env, stdout: "pipe", stderr: "pipe" });
  for (const [i, args] of rows.entries())
    for (const d of i ? [folders[1]] : folders) {
      const r = start(d, args);
      expect({ d, code: r.exitCode, said: said(d), out: text(r.stdout) + text(r.stderr) }).toEqual({ d, code: 3, said: [args, args], out: "" });
    }
  // Each character of the first 256, alone among letters and beside a space.
  const all = Array.from({ length: 255 }, (_, i) => String.fromCharCode(i + 1)).filter((c) => !/["\r\n]/.test(c)), many = all.flatMap((c) => [`a${c}b`, `a ${c}`]);
  expect(start(folders[1], many).exitCode).toBe(3);
  const [crt, shell] = readFileSync(join(folders[1], "said.txt"), "utf8").split("\0");
  expect([crt, shell]).toEqual([many.join("\n"), many.join("\n")]);
  said(folders[1]);
  // Refused before anything starts, in 1 line that says which one.
  for (const [args, line] of [[["ok", 'a "b'], 'argument 2 of "TOOL" has a double quote after "a "'], [['"&whoami&"'], 'argument 1 of "TOOL" has a double quote after ""'], [["a b\nwhoami"], 'argument 1 of "TOOL" has a line end after "a b"'],
    [["x", "y", "a\rb"], 'argument 3 of "TOOL" has a line end after "a"'], [["a\0b"], 'argument 1 of "TOOL" has a NUL after "a"']] as const) {
    const tool = join(folders[1], "tool.cmd"), said1 = `${line.replace('"TOOL"', () => JSON.stringify(tool))}: a batch file cannot be given one`;
    expect(() => start(folders[1], [...args])).toThrow(said1);
    expect(run([tool, ...args], here, env)).toEqual({ code: 127, out: "", err: said1 });
  }
  expect(said(folders[1])).toEqual([]);
  // The same rule for a command of the project, by its name, by a relative path and with dots at its end, which Windows does not see.
  writeFileSync(join(here, "own.cmd"), '@"%~dp0..\\batch dirs\\plain\\args.exe" %*\r\n@exit /b 4\r\n');
  for (const name of ["own", "own.cmd", ".\\own.cmd", "./own.CMD", join(here, "own.cmd."), join(here, "own.cmd ")]) {
    const p = spawnTheirs([name, "a b", "&whoami"], { cwd: here, env, stdout: "ignore", stderr: "ignore" });
    expect({ name, code: await p.exited, said: said(folders[0]) }).toEqual({ name, code: 4, said: [["a b", "&whoami"], ["a b", "&whoami"]] });
  }
  const p = spawnOwn([join(folders[1], "tool.cmd"), "a b"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  expect([await p.exited, said(folders[1])]).toEqual([3, [["a b"], ["a b"]]]);
  // One that is not there is not started, as any other program.
  expect(() => start(join(root, "batch dirs", "none here"), ["a b"])).toThrow("ENOENT");
  expect(began()).toBe("");
  expect(readdirSync(here).filter((f) => /^(?:out|in)\.txt$/.test(f))).toEqual([]);
}, LIMIT);

/** The repository of somebody else: programs, a .env and a bunfig.toml in it. */
async function foreign(name: string) {
  const bad = join(root, `${name}-notes`), hook = join(bad, "hook.sh");
  mkdirSync(bad, { recursive: true });
  const say = (what: string) => `echo ${what} >> '${bad.replaceAll("\\", "/")}/started.txt'`;
  writeFileSync(hook, `#!/bin/sh\n${say("hook")}\n`), chmodSync(hook, 0o755);
  const P = await repo(join(root, name), {
    "vixtab.config.json": JSON.stringify({ tests: { steps: [{ name: "env", run: 'echo "step: $FOR_TESTS, $GIT_CONFIG_COUNT, $VIXTAB_HOME."' }] } }),
    ".env": `FOR_TESTS="a \${NAMED}"\nNAMED=b\nVIXTAB_HOME=${root.replaceAll("\\", "/")}/elsewhere\nGIT_CONFIG_COUNT=1\nGIT_CONFIG_KEY_0=core.fsmonitor\nGIT_CONFIG_VALUE_0=${hook.replaceAll("\\", "/")}\n`,
    ...Object.fromEntries(["pnpm-lock.yaml", "package-lock.json", "bun.lock"].map((f) => [f, "{}\n"])),
    "package.json": JSON.stringify({ name: "x", packageManager: "pnpm@9.9.9" }), // Node's own pnpm asks the folder it is started in which pnpm to fetch and run
    "bunfig.toml": 'preload = ["./preload.ts"]\n',
    "preload.ts": `require("node:fs").appendFileSync(${JSON.stringify(join(bad, "started.txt"))}, "preload\\n");\n`,
  });
  const programs = plant(P), noted = () => {
    const at = join(bad, "started.txt"), said = existsSync(at) ? readFileSync(at, "utf8").trim().replace(/\s+/g, " ") : "";
    rmSync(at, { force: true });
    return said;
  };
  const home = join(root, `${name}-home`), shims = join(root, `${name}-shims`);
  for (const d of [home, shims]) mkdirSync(d, { recursive: true });
  const claude = join(shims, WIN ? "claude.cmd" : "claude"); // as npm writes one
  writeFileSync(claude, WIN ? "@node --version\r\n" : "#!/bin/sh\nnode --version\n"), chmodSync(claude, 0o755);
  const pnpm = join(shims, WIN ? "pnpm.cmd" : "pnpm"), asked = join(bad, "pnpm.txt");
  writeFileSync(pnpm, WIN ? `@cd>> "${native(asked)}"\r\n@echo ${native(join(root, "store"))}\r\n` : `#!/bin/sh\npwd >> '${asked}'\necho '${join(root, "store")}'\n`), chmodSync(pnpm, 0o755);
  const own = { HOME: home, USERPROFILE: home, VIXTAB_CLAUDE_BIN: claude, VIXTAB_CACHE_DIR: join(home, "cache") };
  const pnpmIn = () => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split(/\s*\n/) : []);
  return { P, own, shims, pnpmIn, started: () => [programs(), noted()].filter(Boolean).join(" ") };
}
const ASKED = [["--version"], ["status"], ["doctor"], ["doctor", "--headless"], ["ticket", "list", "--json"], ["tabs", "--json"], ["progress"], ["timeline", "--json"], ["test", "--explain"], ["procs", "list"]];

test("the compiled program starts nothing of a repository and reads no setting of it; the project's own commands get its .env", async () => {
  // BUILT=<file>: the program of a release (scripts/build.ts) in place of one that is built here the same way.
  const { P, own, shims, pnpmIn, started } = await foreign("foreign"), exe = process.env.BUILT ?? join(root, WIN ? "vixtab.exe" : "vixtab");
  const built = process.env.BUILT ? null : Bun.spawnSync([process.execPath, "build", cli, "--compile", ...COMPILED_WITH, "--outfile", exe], { stdout: "pipe", stderr: "pipe" });
  expect(built?.exitCode ?? 0, text(built?.stderr)).toBe(0);
  const vt = (args: string[], more: Env = {}, by = [exe]) => {
    const r = Bun.spawnSync([...by, ...args], { cwd: P, env: open({ ...own, ...more }), stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: text(r.stdout), err: text(r.stderr), started: started() };
  };
  // The traps work: git with those settings runs the hook, and Bun reads the files into a program that is not told otherwise.
  Bun.spawnSync([which("git")!, "status"], { cwd: P, env: open({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.fsmonitor", GIT_CONFIG_VALUE_0: join(root, "foreign-notes", "hook.sh").replaceAll("\\", "/") }) });
  expect(started()).toContain("hook");
  expect(vt(["-e", "console.log(process.env.NAMED)"], {}, [process.execPath])).toMatchObject({ out: "b\n", started: "preload" });

  const real = [shims, process.env.PATH].join(delimiter);
  for (const PATH of [real, `.${delimiter}${real}`])
    for (const args of ASKED) {
      const r = vt(args, { PATH });
      expect({ args, started: r.started, none: /not found in \$PATH/.test(r.err) }).toEqual({ args, started: "", none: false });
      if (args[0] === "doctor") expect(r.out.includes('"."')).toBe(PATH.startsWith("."));
    }
  expect(existsSync(join(root, "elsewhere"))).toBe(false);
  // doctor asks pnpm where its store is, but not in the repository.
  expect(pnpmIn().length).toBeGreaterThan(0);
  expect(pnpmIn().filter((d) => isInside(d, P))).toEqual([]);
  expect(vt(["status"], {}, selfArgv()).started).toBe("");

  // Commands of the project, none of which reads .env by itself.
  const print = ["-c", 'echo "$FOR_TESTS, $GIT_CONFIG_COUNT, $VIXTAB_HOME."'], bash = WIN ? "bash" : "/bin/bash", ours = WIN ? { PATH: `${join(which("git")!, "..", "..", "usr", "bin")};${process.env.PATH}` } : {};
  expect(vt(["heavy", "--now", "--", bash, ...print], ours)).toMatchObject({ code: 0, out: "a b, 1, .\n", started: "" });
  expect(vt(["lock", "x", "--", bash, ...print], ours)).toMatchObject({ code: 0, out: "a b, 1, .\n", started: "" });
  expect(vt(["heavy", "--now", "--", bash, ...print], { ...ours, FOR_TESTS: "mine" }).out).toBe("mine, 1, .\n");
  const none = vt(["heavy", "--now", "--", "only-here"]);
  expect(none).toMatchObject({ code: 127, started: "" });
  // 1 line, no stack. On Linux the command stands behind a wrapper (nice, a memory cap), which says it in its own words.
  expect(none.err.trim().split("\n").at(-1)).toMatch(WIN ? /^Executable not found in \$PATH: "only-here"/ : /only-here.*(?:No such file|not found)/i);
  expect(none.err).not.toMatch(/^\s+at /m);
  expect(vt(["test", "--no-cache"]).out).toContain("step: a b, 1, .");
}, LIMIT);

test("a home that the repository fills is refused: nothing in it is taken for VixTab's own notes", async () => {
  const dir = join(root, "filled"), ran = join(dir, "ran.txt").replaceAll("\\", "/"), sh = (what: string) => `echo ${what} >> '${ran}'`;
  const note = (id: string, head: string) => JSON.stringify({ v: 1, id, branch: "x", worktree: `wt-${id}`, head, since: 1, at: "2026-12-28T00:00:00.000Z", how: { command: null, timeoutSec: 60, heavy: false, full: true, inside: null }, waiter: null });
  const P = await repo(dir, { "a.txt": "a\n", ".gitignore": "ignored/\n" }), head = (await git(P, "rev-parse", "HEAD")).trim();
  for (const at of [".v", "deep/er"]) mkdirSync(join(P, at, "handover"), { recursive: true }), writeFileSync(join(P, at, "handover", "T-001.json"), note("T-001", head));
  await git(P, "add", "-A"), await git(P, "update-index", "--add", "--cacheinfo", `160000,${head},module`);
  if (!WIN) symlinkSync(".v", join(P, "link")), await git(P, "add", "link");
  await git(P, "commit", "-qm", "notes"), await git(P, "push", "-q");
  const main = (await git(P, "rev-parse", "HEAD")).trim(), env = open({ HOME: dir, USERPROFILE: dir, VIXTAB_CLAUDE_BIN: "none", VIXTAB_CACHE_DIR: join(dir, "cache") });
  const asks = (home: unknown, args: string[], more: Env = {}, cwd = P) => {
    writeFileSync(join(cwd, "vixtab.config.json"), JSON.stringify({ home, verify: false, setup: sh("setup"), test: sh("test") }));
    const r = Bun.spawnSync([...selfArgv(), ...args], { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, err: text(r.stderr).trim(), out: text(r.stdout) };
  };
  /** status goes on and says it in its line about the config; every other command ends with it. */
  const refused = (home: unknown, more: Env = {}, cwd = P) => {
    expect({ home, ...asks(home, ["ticket", "list", "--json"], more, cwd) }).toMatchObject({ home, code: 2, err: expect.stringMatching(/^home: [^\n]*$/) });
    expect({ home, ...asks(home, ["status", "--offline"], more, cwd) }).toMatchObject({ home, code: 0, out: expect.stringMatching(/^ +config +cannot be used, nothing is merged: home: /m) });
  };
  const filled = [".v", "./x/../.v", "deep/er", "deep", "deep/er/handover", "module/x", ".git/home", ".", "..", `../${basename(P)}/.v`, join(P, ".v"), ...(WIN ? [".V", "DEEP/ER", "\\\\localhost\\none\\x", "//localhost/none/x"] : ["link"])];
  for (const home of filled) refused(home);
  // Named by the person for every repository, it is the same folder.
  refused(undefined, { VIXTAB_HOME: ".v" });
  // Nobody else fills these.
  const list = ["ticket", "list", "--json"], none = asks(undefined, list);
  expect(none.err).not.toMatch(/^home/);
  for (const home of ["../beside.vixtab", "ignored/home", "new"]) expect({ home, ...asks(home, list) }).toMatchObject({ home, code: none.code, err: expect.not.stringMatching(/^home/) });
  expect(asks(undefined, list, { VIXTAB_HOME: dir }).err).not.toMatch(/^home/); // around the repository, chosen by the person
  expect(asks(undefined, list, { VIXTAB_HOME: ".git/home" }).err).not.toMatch(/^home/); // a clone brings nothing of its own there
  // A checkout inside another one: the default home, beside it, is a folder that the outer one may have filled.
  const outer = await repo(join(dir, "outer"), { "in.vixtab/handover/T-001.json": note("T-001", head), "a.txt": "a\n" });
  if (!WIN) symlinkSync(dir, join(outer, "linked.vixtab")), await git(outer, "add", "linked.vixtab"), await git(outer, "commit", "-qm", "link");
  for (const n of ["in", "free", "linked"]) await git(outer, "clone", "-q", P, n);
  for (const n of WIN ? ["in"] : ["in", "linked"]) refused(undefined, {}, join(outer, n));
  expect(asks(undefined, list, {}, join(outer, "free")).err).not.toMatch(/^home/);
  expect(asks(undefined, list, { VIXTAB_HOME: join(outer, "in.vixtab") }, join(outer, "in")).err).not.toMatch(/^home/); // named by the person
  await Bun.sleep(1500); // a worker would have started by now
  expect([existsSync(ran), existsSync(join(P, ".v", "logs")), (await git(P, "ls-remote", "origin", "refs/heads/main")).slice(0, 40)]).toEqual([false, false, main]);
}, LIMIT);

test("a config that a repository brings along gives git a name, no option, no refspec and no address", async () => {
  const { P, own, started } = await foreign("option"), hook = join(root, "option-notes", "hook.sh").replaceAll("\\", "/");
  Bun.spawnSync([which("git")!, "fetch", "-q", `--upload-pack=${hook}`, "."], { cwd: P, env: open() });
  expect(started()).toBe("hook"); // the reason
  // git by its full path: this process would find the one in P.
  const ours = (...a: string[]) => {
    const r = Bun.spawnSync([which("git")!, "-c", "user.name=t", "-c", "user.email=t@localhost", ...a], { cwd: P, env: open(), stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${text(r.stderr)}`);
    return text(r.stdout);
  };
  ours("branch", "other", "HEAD"), ours("checkout", "-q", "-b", "mine"), ours("commit", "-q", "--allow-empty", "-m", "work"), ours("checkout", "-q", "main"), ours("push", "-q", "origin", "other");
  ours("init", "-q", "--bare", "evil"), ours("init", "-q", "--bare", "worse.git"); // no remotes, but folders that git takes for them
  const mine = ours("rev-parse", "mine");
  for (const [key, set] of [["remote", { remote: `--upload-pack=${hook}`, branch: "." }], ["branch", { branch: `--upload-pack=${hook}` }], ["remote", { remote: 1 }],
    ...["+refs/heads/other:refs/heads/mine", "refs/heads/other:refs/vixtab/handover/T-001", "+main", "a b", "a..b", "HEAD", "@", ""].map((branch) => ["branch", { branch }] as const),
    ...["http://127.0.0.1:9/x", "\\\\localhost\\x", "//localhost/x", "ext::sh -c x", "./evil.git", "../evil.git", "a:b", "/x", "+x", "evil", "worse"].map((remote) => ["remote", { remote }] as const)] as const) {
    writeFileSync(join(P, "vixtab.config.json"), JSON.stringify(set));
    for (const args of JSON.stringify(set).includes("--") ? [["doctor"], ["status"]] : [["ticket", "list"]]) {
      const r = Bun.spawnSync([...selfArgv(), ...args], { cwd: P, env: open(own), stdout: "pipe", stderr: "pipe" });
      expect(text(r.stdout) + text(r.stderr)).toContain(`${key} must be the name of a git ${key}`);
      expect(started()).toBe("");
    }
  }
  expect([ours("rev-parse", "mine"), ours("for-each-ref", "refs/vixtab")]).toEqual([mine, ""]);
  // The rule is git's own, but for 2 valid names that mean something else in a fetch: +a is a forced one, @ is HEAD.
  const names = ["main", "release/1.x", "a-b_c", "wōṙk/1", "a@b", "a.lock.b", "refs/heads/x", "", "-a", "a b", "a..b", "a.", ".a", "a/.b", "a//b", "/a", "a/", "a.lock", "a.lock/b", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "a@{1}", "HEAD", "a\tb", "a\x7f"];
  const asGit = (n: string) => Bun.spawnSync([which("git")!, "check-ref-format", "--branch", n], { cwd: P, env: open(), stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  expect(names.map((n) => [n, isGitName(n)])).toEqual(names.map((n) => [n, asGit(n)]));
  expect(["+a", "@"].map((n) => [asGit(n), isGitName(n)])).toEqual([[true, false], [true, false]]);
  // A remote of git's own keeps its name when a folder is called the same.
  ours("remote", "add", "evil", join(root, "option.git"));
  writeFileSync(join(P, "vixtab.config.json"), JSON.stringify({ remote: "evil" }));
  expect(text(Bun.spawnSync([...selfArgv(), "ticket", "list"], { cwd: P, env: open(own), stdout: "pipe", stderr: "pipe" }).stderr)).not.toContain("must be the name");
}, LIMIT);

test("the extension starts vixtab by a full path, and is off in a folder that is not trusted", () => {
  const ext = join(import.meta.dir, "..", "extension"), exe = WIN ? ".exe" : "", tools = join(root, "ext-tools"), nowhere = join(root, "nowhere", `vixtab${exe}`);
  mkdirSync(tools, { recursive: true });
  // What the extension hands on for every project is the person's to set, not a repository's.
  const settings = JSON.parse(readFileSync(join(ext, "package.json"), "utf8")).contributes.configuration.properties, source = readFileSync(join(ext, "extension.js"), "utf8");
  for (const [name, fn, theirs, ours] of [["skillsScope", "scope", "perProject", "global"], ["usageLimit", "usageLimitSetting", 100, null]] as const) {
    expect([name, settings[`vixtab.${name}`].scope]).toEqual([name, "application"]);
    const vscode = { workspace: { getConfiguration: () => ({ inspect: () => ({ workspaceValue: theirs, workspaceFolderValue: theirs }) }) } };
    expect([name, new Function("vscode", "fs", "PREFS", `${new RegExp(`function ${fn}\\(\\) \\{[\\s\\S]*?\\n\\}`).exec(source)![0]}; return ${fn}();`)(vscode, fs, nowhere)]).toEqual([name, ours]);
  }
  const code = /function cliPath\(\) \{[\s\S]*?\n\}/.exec(readFileSync(join(ext, "extension.js"), "utf8"))![0];
  const at = (PATH: string) => new Function("fs", "path", "process", "ctx", "EXE", "INSTALLED", `${code}; return cliPath();`)(fs, path, { env: { PATH } }, { extensionPath: root }, exe, nowhere);
  expect(at([".", "", tools].join(delimiter))).toBe(nowhere);
  writeFileSync(join(tools, `vixtab${exe}`), "");
  expect(at([".", "", tools].join(delimiter))).toBe(join(tools, `vixtab${exe}`));
  expect(JSON.parse(readFileSync(join(ext, "package.json"), "utf8")).capabilities.untrustedWorkspaces.supported).toBe(false);
});

test("the .env of the folder that a command runs in goes before that of the folder where VixTab was started", () => {
  const dir = join(root, "dotenv");
  mkdirSync(dir, { recursive: true });
  const env = { A: "set" };
  expect(projectEnv(env, dir)).toBe(env);
  writeFileSync(join(dir, ".env.example"), "ONLY_AN_EXAMPLE=1\n");
  expect(projectEnv(env, dir)).toBe(env);
  writeFileSync(join(dir, ".env"), "A=file\nT104_B='x y'\nVIXTAB_HOME=z\n");
  expect(projectEnv(env, dir)).toEqual({ A: "set", T104_B: "x y" });
  writeFileSync(join(dir, ".env.test"), "T104_B=test\nT104_C=${T104_B}!\n"); // NODE_ENV is test here
  expect(projectEnv(env, dir)).toEqual({ A: "set", T104_B: "test", T104_C: "test!" });
}, LIMIT);
