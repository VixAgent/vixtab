// Windows: git and Git Bash are started directly, without the launchers of Git for Windows (src/core/gitstart.ts), and everything they start finds what it
// found before. "Before" is measured here: the same command is started through the launcher, as Bun starts it.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { asking, bashStart, gitSaid, gitStart, given, know, known } from "../src/core/gitstart.ts";
import type { Env } from "../src/core/program.ts";
import { commandLine, gitBash, gitEnv, run, runBounded, runInherit, shellCommand } from "../src/core/run.ts";
import { Toolchain } from "../src/core/toolchain.ts";
import { LIMIT } from "./wait.ts";

const WIN = process.platform === "win32", root = mkdtempSync(join(tmpdir(), "vixtab-gitstart-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("elsewhere than on Windows, and for any other program, a start stays as it is", () => {
  const env = { PATH: "p" }, start = bashStart(["make", "x"], env);
  expect(start).toEqual({ argv: ["make", "x"], env });
  expect(start.env).toBe(env);
  if (!WIN) {
    expect(gitStart(["status"], process.env)).toEqual({ argv: ["git", "status"], env: process.env });
    expect(bashStart(["/bin/bash", "-c", ":"], env).env).toBe(env);
  }
});

const bash = WIN ? gitBash() : null, top = bash ? dirname(dirname(bash)) : "", launcher = join(top, "cmd", "git.exe");
/** An environment that is built, as a red test prints it: what Windows itself needs, and the git of the PATH behind its launcher. Nothing that a launcher sets or Git Bash puts in. */
function plain(more: Env = {}): Env {
  const env: Env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|HOMEDRIVE|HOMEPATH|USERPROFILE|VIXTAB_LAUNCHERS)$/i.test(k)));
  const path = (process.env.PATH ?? "").split(";").filter((p) => p && !p.toLowerCase().startsWith(top.toLowerCase()));
  return { ...env, PATH: [dirname(launcher), ...path].join(";"), GIT_CONFIG_GLOBAL: join(root, "none"), LC_CTYPE: "C.UTF-8", ...more };
}
const out = (r: { exitCode: number | null; stdout: Buffer; stderr: Buffer }) => {
  if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${r.stderr}${r.stdout}`);
  return r.stdout.toString();
};

describe.if(WIN && existsSync(launcher))("Git for Windows", () => {
  test("its git and its bash are started directly", () => {
    const env = plain(), git = gitStart(["fetch", "a b"], env), sh = bashStart(shellCommand("x"), env);
    const own = join(top, git.env.MSYSTEM!.toLowerCase(), "bin");
    expect(git.argv).toEqual([join(own, "git.exe"), "fetch", "a b"]);
    expect(sh.argv).toEqual([join(top, "usr", "bin", "bash.exe"), ...shellCommand("x").slice(1)]);
    // The command itself, which keys, records and people see, still names what it named.
    expect(shellCommand("x")[0]).toBe(bash!);
    expect(commandLine(shellCommand("x"))).toBe("x");
    // The options that the launcher of bash takes itself.
    for (const o of ["--cd=C:\\", "--no-cd", "--login"]) expect(bashStart([bash!, o, "-c", ":"], env)).toEqual({ argv: [bash!, o, "-c", ":"], env });
    expect(run([bash!, "--cd=" + root, "-c", "pwd -W"], undefined, env).out.trim().toLowerCase()).toBe(root.replaceAll("\\", "/").toLowerCase());
    // The git behind the launcher is one that nothing has to be known of.
    expect(gitStart(["fetch"], { ...env, PATH: own }).argv).toEqual(["git", "fetch"]);
  }, LIMIT);

  /** An installation whose programs only print their environment, behind the real launchers. */
  const fake = (name: string, config?: string) => {
    const at = join(root, name), system = gitStart([], plain()).env.MSYSTEM!, print = `${process.env.SystemRoot}\\System32\\cmd.exe`;
    for (const d of ["cmd", "bin", "usr/bin", `${system.toLowerCase()}/bin`, "etc"]) mkdirSync(join(at, d), { recursive: true });
    copyFileSync(launcher, join(at, "cmd", "git.exe")), copyFileSync(bash!, join(at, "bin", "bash.exe"));
    copyFileSync(print, join(at, system.toLowerCase(), "bin", "git.exe")), copyFileSync(print, join(at, "usr", "bin", "bash.exe"));
    if (config !== undefined) writeFileSync(join(at, "etc", "git-bash.config"), config);
    return [
      { is: "git", launcher: join(at, "cmd", "git.exe"), exe: join(at, system.toLowerCase(), "bin", "git.exe"), b: { msystem: system, exepath: false } },
      { is: "bash", launcher: join(at, "bin", "bash.exe"), exe: join(at, "usr", "bin", "bash.exe"), b: { msystem: system, exepath: true } },
    ];
  };
  test("the program gets what the launcher would give it, whatever is set before", () => {
    const home = join(root, "home"), drive = home.slice(0, 2), path = home.slice(2), system = `${process.env.SystemRoot}\\system32`;
    mkdirSync(home);
    const base = plain({ HOMEDRIVE: undefined, HOMEPATH: undefined });
    const noPath: Env = { ...base, PATH: undefined };
    const cases: Record<string, Env> = {
      "nothing": base,
      "a home of its own": { ...base, HOME: home },
      "an empty home": { ...base, HOME: "" },
      "a home that is a drive": { ...base, HOME: "C:\\" },
      "a home as Git Bash writes it": { ...base, HOME: "/c/Users/x" },
      "a home by drive and path": { ...base, HOMEDRIVE: drive, HOMEPATH: path },
      "one that is not there": { ...base, HOMEDRIVE: drive, HOMEPATH: `${path}-gone` },
      "one of a service": { ...base, HOMEDRIVE: system.slice(0, 2), HOMEPATH: system.slice(2).toUpperCase() },
      "a profile that is not said": { ...base, USERPROFILE: undefined },
      "plink set": { ...base, PLINK_PROTOCOL: "raw" },
      "started from Git Bash": { ...base, MSYSTEM: "MINGW32", EXEPATH: "C:\\x", HOME: home, MSYS: "winsymlinks:lnk" },
      "Path": { ...noPath, Path: base.PATH },
      "no PATH": noPath,
      "an odd PATH": { ...base, PATH: `;"C:\\a b";;${base.PATH};relative;C:\\é;` },
    };
    const set = (cmd: string[], env: Env) => out(Bun.spawnSync([...cmd, "/d", "/c", "set"], { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" })).split("\r\n").sort();
    for (const p of [...fake("a"), ...fake("b", "x=1\r\nMSYS=winsymlinks:nativestrict\r\nMSYS=enable_pcon\r\n")])
      for (const [name, env] of Object.entries(cases)) {
        const direct = given(env, p.launcher, p.b);
        expect({ is: p.is, name, set: set([p.exe], direct!) }).toEqual({ is: p.is, name, set: set([p.launcher], env) });
      }
  }, LIMIT);
  test("where the source leaves it open, the launcher is started", () => {
    const b = { msystem: "UCRT64", exepath: false };
    expect(given({ Path: "a", PATH: "b" }, launcher, b)).toBeNull();
    const twice = { ...plain(), Path: "C:\\x" };
    expect(gitStart(["fetch"], twice)).toEqual({ argv: ["git", "fetch"], env: twice });
  }, LIMIT);

  describe("what is asked", () => {
    const real = asking.sync, saved = process.env.VIXTAB_LAUNCHERS;
    let asked: string[] = [], n = 0;
    /** As in the first command of a user. */
    const forget = () => (known.clear(), (process.env.VIXTAB_LAUNCHERS = join(root, `memory-${++n}`, "launchers.json")));
    beforeEach(() => {
      asked = [];
      asking.sync = (cmd, cwd, env) => (asked.push(cmd[0]), real(cmd, cwd, env));
      forget();
    });
    afterAll(() => {
      asking.sync = real;
      process.env.VIXTAB_LAUNCHERS = saved, known.clear();
    });
    test("once per file: it and its program; the next command reads it", () => {
      const env = plain(), start = gitStart(["x"], env), file = process.env.VIXTAB_LAUNCHERS!;
      expect(asked).toEqual([launcher, start.argv[0]]);
      gitStart(["x"], env);
      expect(asked.length).toBe(2);
      known.clear(); // another command
      expect(gitStart(["x"], env)).toEqual(start);
      expect(asked.length).toBe(2);
      // Another rule, or another file at one of the 2 places since: asked again.
      const all = JSON.parse(readFileSync(file, "utf8")), path = Object.keys(all)[0];
      for (const [i, change] of [{ rule: 0 }, { exeFile: "1 1" }, { file: "1 1" }].entries()) {
        known.clear();
        writeFileSync(file, JSON.stringify({ [path]: { ...all[path], ...change }, [join(root, "gone.exe")]: all[path] }));
        expect(gitStart(["x"], env)).toEqual(start);
        expect(asked.length).toBe(4 + 2 * i);
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(all); // without the one that is gone
      }
    }, LIMIT);
    test("one that sets something else, or gives no answer, is started as it is", () => {
      for (const [name, change] of Object.entries({
        "one variable more": (r: any) => ({ ...r, stdout: Buffer.from(`${r.stdout}NEW=1\r\n`) }),
        "another PATH": (r: any) => ({ ...r, stdout: Buffer.from(r.stdout.toString().replace(/^PATH=/im, "PATH=C:\\first;")) }),
        "an exit code": (r: any) => ({ ...r, exitCode: 1 }),
        "nothing": (r: any) => ({ ...r, stdout: Buffer.from("") }),
      })) {
        const env = plain();
        forget();
        asking.sync = (cmd, cwd, e) => (asked.push(cmd[0]), asked.length === 1 ? change(real(cmd, cwd, e)) : real(cmd, cwd, e));
        asked = [];
        expect({ name, start: gitStart(["x"], env) }).toEqual({ name, start: { argv: ["git", "x"], env } });
        const n = asked.length;
        gitStart(["x"], env);
        expect(asked.length).toBe(n);
      }
    }, LIMIT);
    test("vixtab doctor asks one again that did not answer, and says what is started", () => {
      const cmd = [bash!, "-c", ":"], path = process.env.PATH;
      asking.sync = (c, cwd, e) => (asked.push(c[0]), { ...real(c, cwd, e), exitCode: 1 }) as any;
      know(cmd);
      expect(gitSaid(bash)).toContain("bash.exe is started through its launcher: it did not answer");
      asking.sync = (c, cwd, e) => (asked.push(c[0]), real(c, cwd, e));
      asked = [];
      know(cmd);
      expect(asked).toEqual([]); // no other command does
      process.env.PATH = plain().PATH;
      try {
        expect(gitSaid(bash)).toBe(`${gitStart([], plain()).argv[0]} (behind ${launcher})`);
      } finally {
        process.env.PATH = path;
      }
      expect(asked.length).toBe(4);
      expect(bashStart(cmd, plain()).argv[0]).not.toBe(bash!);
      gitSaid(bash);
      expect(asked.length).toBe(4);
    }, LIMIT);
    test("nothing, when the answer cannot be kept, or where nothing else may be started", () => {
      const env = plain(), cmd = [bash!, "-c", ":"];
      writeFileSync(join(root, "a file"), "");
      process.env.VIXTAB_LAUNCHERS = join(root, "a file", "launchers.json");
      expect(gitStart(["x"], env).argv[0]).toBe("git");
      forget();
      expect(bashStart(cmd, env, false)).toEqual({ argv: cmd, env });
      expect(asked).toEqual([]);
      expect(know(cmd)).toBe(cmd);
      expect(asked.length).toBe(2);
      expect(bashStart(cmd, env, false).argv).toEqual([join(top, "usr", "bin", "bash.exe"), "-c", ":"]);
    }, LIMIT);
    test("the kept file names a program of the same installation, or is not believed", () => {
      const env = plain(), start = gitStart(["x"], env), file = process.env.VIXTAB_LAUNCHERS!, all = JSON.parse(readFileSync(file, "utf8")), path = Object.keys(all)[0];
      const planted = join(root, "planted.exe");
      copyFileSync(process.execPath, planted);
      const id = (f: string) => `${statSync(f).size} ${Math.round(statSync(f).mtimeMs)}`, script = join(top, "etc", "profile");
      for (const change of [{ exe: planted, exeFile: id(planted) }, { exe: script, exeFile: id(script) }, { msystem: undefined }, { msystem: 5 }, { msystem: "..\\x" }, { exe: 5 }, { exe: null }, { exe: "" }]) {
        known.clear(), (asked = []);
        writeFileSync(file, JSON.stringify({ [path]: { ...all[path], ...change } }));
        expect({ change, start: gitStart(["x"], env) }).toEqual({ change, start });
        expect(asked.length).toBe(2);
      }
      for (const text of ["", "null", "5", "[1]", '"text"', JSON.stringify({ [path]: null })]) {
        known.clear();
        writeFileSync(file, text);
        expect({ text, start: gitStart(["x"], env) }).toEqual({ text, start });
      }
    }, LIMIT);
    test("a file that is read-only costs 1 look, not a wait for each launcher", () => {
      const env = plain(), start = gitStart(["x"], env), file = process.env.VIXTAB_LAUNCHERS!, all = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries<any>(all).map(([k, v]) => [k, { ...v, rule: 0 }]))));
      chmodSync(file, 0o444);
      try {
        known.clear(), (asked = []);
        const from = performance.now();
        expect(start.argv[0]).not.toBe("git");
        expect(gitStart(["x"], env).argv[0]).toBe("git");
        expect(bashStart([bash!, "-c", ":"], env).argv[0]).toBe(bash!);
        expect(asked).toEqual([]);
        expect(performance.now() - from).toBeLessThan(1000); // writeAtomic tries for 2 s
        expect(gitSaid(bash)).toContain("the answer cannot be kept in ");
      } finally {
        chmodSync(file, 0o666);
      }
    }, LIMIT);
    test("a git that is no launcher is started as it is, and never to be asked", () => {
      const dir = (name: string) => (mkdirSync(join(root, name)), join(root, name));
      const script = dir("script"), copy = dir("copy"), other = dir("other");
      writeFileSync(join(script, "git.cmd"), "@echo a script\r\n");
      copyFileSync(process.execPath, join(other, "git.exe"));
      for (const at of [script, other]) {
        const env = plain({ PATH: `${at};${plain().PATH}` });
        expect(gitStart(["x"], env)).toEqual({ argv: ["git", "x"], env });
      }
      expect(asked).toEqual([]);
      // The launcher alone, somewhere else: it finds no git, and says so.
      copyFileSync(launcher, join(copy, "git.exe"));
      expect(gitStart(["x"], plain({ PATH: copy })).argv).toEqual(["git", "x"]);
      // An update writes the same path again.
      utimesSync(join(other, "git.exe"), new Date(1.7e12), new Date(1.7e12));
      expect(gitStart(["x"], plain({ PATH: other })).argv).toEqual(["git", "x"]);
    }, LIMIT);
  });

  test("a hook, an alias, an editor, a pager and a fetch do and find the same", async () => {
    /** What `git` does in a repository of its own, and what the programs that it starts see of their environment. */
    const story = (dir: string, git: (cwd: string, more: Env, ...a: string[]) => string, port: number) => {
      const see = `sed -n 1p "$0" | sed 's/^#!//'; echo "$MSYSTEM|$PLINK_PROTOCOL|$HOME|$LC_CTYPE|$EXEPATH"; echo "$PATH"; command -v sed ssh perl git; ${JSON.stringify(process.execPath.replaceAll("\\", "/"))} -e 'console.log(process.env.PATH)'`;
      const write = (name: string, text: string) => (writeFileSync(join(dir, name), text), chmodSync(join(dir, name), 0o755), join(dir, name).replaceAll("\\", "/"));
      mkdirSync(dir), git(dir, {}, "init", "-q", "-b", "main", "a"), git(dir, {}, "init", "-q", "--bare", "b.git");
      const A = join(dir, "a"), log = (name: string) => `"$(dirname "$GIT_LOG")/${name}"`, seen: Record<string, string> = {}, env = { GIT_LOG: join(dir, "log").replaceAll("\\", "/") };
      const read = (name: string) => (seen[name] = readFileSync(join(dir, name), "utf8").replaceAll(basename(dir), "<dir>"));
      const hook = write("a/.git/hooks/pre-commit", `#!/bin/sh\n{ ${see}; } > ${log("hook.txt")} 2>&1\n`);
      expect(existsSync(hook)).toBe(true);
      writeFileSync(join(A, "f.txt"), "1\n"), git(A, {}, "add", "f.txt");
      const editor = write("editor", `#!/bin/sh\n{ ${see}; } > ${log("editor.txt")} 2>&1\necho "from the editor" > "$1"\n`);
      git(A, { ...env, GIT_EDITOR: editor }, "commit", "-q");
      read("hook.txt"), read("editor.txt");
      seen.message = git(A, {}, "log", "-1", "--format=%s");
      seen.alias = git(A, {}, "-c", `alias.see=!f() { sed -n 1p f.txt; echo "$MSYSTEM|$HOME"; echo "$PATH"; }; f`, "see");
      seen.pager = git(A, {}, "grep", "--open-files-in-pager=sed 's/^/> /'", "1"); // the 1 that needs no terminal
      git(A, {}, "push", "-q", join(dir, "b.git"), "main");
      seen.fetch = git(A, {}, "-c", "protocol.file.allow=always", "fetch", "--porcelain", join(dir, "b.git"), "main:refs/heads/copy").replace(/[0-9a-f]{40}/g, "#");
      // Over http, from a server that wants a password, which a script knows.
      git(join(dir, "b.git"), {}, "update-server-info");
      const helper = write("helper", `#!/bin/sh\n[ "$1" = get ] || exit 0\n{ ${see}; } > ${log("helper.txt")} 2>&1\nprintf 'username=%s\\npassword=%s\\n' "$(echo xme | sed 's/^x//')" secret\n`);
      seen.http = git(A, env, "-c", `credential.helper=${helper}`, "fetch", "--porcelain", `http://127.0.0.1:${port}/${basename(dir)}/b.git`, "main:refs/heads/over").replace(/[0-9a-f]{40}/g, "#");
      read("helper.txt");
      return seen;
    };
    const serve = `const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(q) {
      if (q.headers.get("authorization") !== "Basic " + btoa("me:secret")) return new Response("", { status: 401, headers: { "www-authenticate": 'Basic realm="x"' } });
      const f = Bun.file(${JSON.stringify(root)} + new URL(q.url).pathname); return (await f.exists()) ? new Response(f) : new Response("", { status: 404 }); } }); console.log(s.port);`;
    const server = Bun.spawn([process.execPath, "-e", serve], { stdout: "pipe" });
    try {
      const port = Number(new TextDecoder().decode((await server.stdout.getReader().read()).value)), who = { GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.invalid", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
      const before = story(join(root, "before"), (cwd, more, ...a) => out(Bun.spawnSync([launcher, ...a], { cwd, env: plain({ ...who, ...more }), stdout: "pipe", stderr: "pipe", stdin: "ignore" })), port);
      const now = story(join(root, "now"), (cwd, more, ...a) => {
        const env = plain({ ...who, ...more }), r = run(["git", ...a], cwd, env);
        expect(gitStart(a, gitEnv(env)).argv[0]).not.toBe("git");
        if (r.code) throw new Error(`git ${a.join(" ")}: exit ${r.code}: ${r.err}`);
        return r.out;
      }, port);
      expect(now).toEqual(before);
      expect(now.message).toBe("from the editor\n");
      expect(now.pager).toBe("> 1\n");
      expect(now["hook.txt"]).toContain("/usr/bin/sed\n");
      expect(now["helper.txt"]).toContain("/bin/sh\n");
      expect(now.http).toContain("refs/heads/over");
    } finally {
      server.kill();
      await server.exited;
    }
  }, LIMIT);

  test("a project's command gets the environment that it had, and its programs are the ones that they were", async () => {
    const dir = join(root, "command"), print = join(dir, "print.ts").replaceAll("\\", "/"), bun = process.execPath.replaceAll("\\", "/");
    mkdirSync(dir), writeFileSync(print, `await Bun.write(process.argv[2], JSON.stringify(process.env));`);
    const cmd = (to: string) => shellCommand(`echo "$PATH" > ${to}.txt; "$X_BUN" "$X_PRINT" ${to}.json && true`);
    for (const env of [plain({ X_BUN: bun, X_PRINT: print }), plain({ X_BUN: bun, X_PRINT: print, MSYSTEM: "MINGW64", HOME: root, MSYS: "winsymlinks:lnk", PLINK_PROTOCOL: "raw", PATH: [join(top, "usr", "bin"), plain().PATH].join(";") })]) {
      expect(await Bun.spawn(cmd("before"), { cwd: dir, env, stdio: ["ignore", "inherit", "inherit"] }).exited).toBe(0);
      expect((await runBounded(cmd("bounded"), dir, env, false, 60_000)).code).toBe(0);
      expect(await runInherit(cmd("inherit"), dir, env)).toBe(0);
      expect(run(cmd("run"), dir, env).code).toBe(0);
      expect(bashStart(cmd("x"), env).argv[0]).not.toBe(bash!);
      const read = (n: string) => ({ shell: readFileSync(join(dir, `${n}.txt`), "utf8"), env: JSON.parse(readFileSync(join(dir, `${n}.json`), "utf8")) as Env });
      const before = read("before");
      expect(before.env.MSYSTEM).toBeTruthy();
      for (const n of ["bounded", "inherit", "run"]) expect({ n, ...read(n) }).toEqual({ n, ...before });
    }
    // The program that a cache key names is found where the command itself finds it.
    const names = ["sed", "git", "bun"], found = out(Bun.spawnSync(shellCommand(`for x in ${names.join(" ")}; do cygpath -m "$(command -v $x)"; done`), { cwd: dir, env: process.env, stdout: "pipe", stderr: "pipe" })).trim().split("\n");
    const file = (f: string) => f.replaceAll("\\", "/").toLowerCase().replace(/(\.exe)? \d+ \d+$/, "");
    expect(new Toolchain(dir).of(names.join(" && ")).map((p) => file(p.file))).toEqual(found.map((f) => file(`${f} 1 1`)));
  }, LIMIT);
});
