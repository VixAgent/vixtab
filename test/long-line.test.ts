// A command line of the config on its way to bash (shellCommand in src/core/run.ts): bash gets it as it stands, short or longer than
// Git Bash takes as one argument, or the start fails; people see the line itself, a stop ends all of it, and a test step never
// records a file green that did not run.
import { afterAll, afterEach, beforeAll, describe, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { alive } from "../src/core/proc.ts";
import { commandText, shellCommand } from "../src/core/run.ts";
import { TestStore, cacheRun, runCachedTests, unitKey } from "../src/core/testcache.ts";
import { platform } from "../src/platform/index.ts";
import { descendants, endRun, started } from "../src/platform/winjob.ts";
import { test } from "./quiet.ts";
import { LIMIT, until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-long-line-"));
const ENV: Record<string, string | undefined> = {
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined, VIXTAB_TEST_BATCH_CHARS: undefined,
};
const setEnv = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
beforeAll(() => setEnv(ENV));
afterAll(() => {
  setEnv(saved);
  rmSync(root, { recursive: true, force: true });
});

const sh = async (line: string) => {
  const p = Bun.spawn(shellCommand(line), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
};
const quote = (s: string) => `'${s.split("'").join(`'\\''`)}'`;

/** Lines of ordinary shell, always the same ones: every quoting, joining and nesting, words that Git Bash changes in an argument, some without a space. */
function shellLines(n: number): string[] {
  let seed = 88;
  const r = (k: number) => (seed = (seed * 48271) % 2147483647) % k, of = <T>(a: T[]) => a[r(a.length)];
  const words = ["a b", "it's", 'say "x"', "C:\\dir\\x.ts", "\\\\host\\share", "a\\\\b", "\\", "\\\\", '\\"', '\\\\"x', "$HOME", "*", "?", "~", "{a,b}", "[r]un", "@x", "%PATH%", "^&|<>", "é ẇ 😀", "x\ny", "\t", "#no", "", "!x"];
  const word = () => of([() => quote(of(words)), () => quote(of(words)), () => `"${of(words).replace(/["$`]/g, "\\$&")}"`, () => of(["x", "{a,b}", "\\*", "a\\\\b", "\\\\", "\"$v\"", "$((1+2))", "$(echo c d)", "\\'"])])();
  const cmd = (): string => of([
    () => `printf '<%s>' ${Array.from({ length: 1 + r(4) }, word).join(" ")}`, () => `v=${word()}; echo "$v"`, () => `echo ${word()} | cat`, () => `(exit ${r(5)})`, () => "false", () => "true",
    () => `for i in ${word()} ${word()}; do echo "$i"; done`, () => `{ ${of(["echo a", "false"])}; }`, () => `cat <<'E'\n${of(words)}\nE\n:`, () => `[[ ${word()} == ${word()} ]]`, () => `printf<<<x'\\n'${of(["{a,b}", "'\n'", "~"])}`,
  ])();
  const bare = ["true\nfalse", "echo\n(exit\t3)", "echo<<<x\nfalse", "printf<<<x\\\\n'a'", "true&&false", "x='a'\nfalse", "{\nfalse\n}", "echo&&!\ttrue"];
  return Array.from({ length: n }, (_, i) => bare[i] ?? Array.from({ length: 1 + r(3) }, cmd).reduce((a, b) => a + of(["; ", " && ", " || ", "\n"]) + b) + of(["", "", "; exit 4", " # end"]));
}

describe("a command line", () => {
  test("bash gets it as a script file has it: 100 lines of ordinary shell", async () => {
    const lines = shellLines(100), bash = shellCommand("")[0];
    const both = async (line: string, i: number) => {
      const file = join(root, `line-${i}.sh`);
      writeFileSync(file, line);
      const p = Bun.spawn([bash, "-o", "pipefail", file.replace(/\\/g, "/")], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      const got = await sh(line), said = (x: string) => x.replace(/^\S*(?:bash|line-\d+\.sh): /gm, "").replace(/^(?:-c|eval): /gm, ""); // who says it: the file, or bash itself
      return { line, want: { code, out, err: said(err) }, got: { ...got, err: said(got.err) } };
    };
    const done: Awaited<ReturnType<typeof both>>[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => { for (let i = next++; i < lines.length; i = next++) done[i] = await both(lines[i], i); }));
    for (const { line, want, got } of done) expect({ line, ...got }).toEqual({ line, ...want });
    expect(new Set(done.map((d) => d.want.code)).size).toBeGreaterThan(3);
  }, LIMIT);

  test("a program that a signal ends, alone on its line, is red", async () => {
    expect((await Promise.all(["SEGV", "TERM"].map((s) => sh(`bash -c 'kill -${s} $$'`)))).map((r) => r.code)).toEqual([139, 143]);
  }, LIMIT);

  test.skipIf(process.platform !== "win32")("a program that crashes is red, alone on its line and after another command: access violation, no memory, Ctrl+C", async () => {
    const lines = [0xc0000005, 0xc0000017, 0xc000013a].flatMap((code) => ["", "true && "].map((first) => `${first}cmd //d //c 'exit ${code | 0}'`));
    expect((await Promise.all(lines.map(sh))).map((r) => r.code)).toEqual([139, 139, 138, 138, 130, 130]);
  }, LIMIT);

  test("people see the line: in what vixtab prints, in the list of processes, in what bash says of a syntax error", async () => {
    for (const line of [...shellLines(100), `echo ${"\\\\ \\\" é😀 ".repeat(2_000)}`, ""]) expect(commandText(shellCommand(line))).toBe(line);
    expect([commandText(["bun", "test", "a b"]), commandText(["git", "-c", "x"])]).toEqual(["bun test a b", "git -c x"]);
    expect((await sh("if;")).err).toMatch(/: `if;'\n$/);
    const line = `read x; : "a\\\\b" '{c,d}' \\\\ "${"y ".repeat(3_000)}"`, p = Bun.spawn(shellCommand(line), { stdin: "pipe", stdout: "ignore" });
    try {
      const shown = platform.processes().find((x) => x.pid === p.pid)!.cmdline;
      expect(shown.slice(shown.indexOf("-o pipefail"))).toBe(`-o pipefail -c ${line}`);
    } finally {
      p.stdin.end();
      await p.exited;
    }
  }, LIMIT);
});

describe("the programs of a run", () => {
  // It says that it is there (its pid, in a file) and that it goes on (a file made again and again), until its first file is gone.
  const STAYS = 'cat /proc/$$/winpid > "$1.new" 2>/dev/null || echo $$ > "$1.new"\nmv "$1.new" "$1"\nwhile [ -e "$1" ]; do : > "$1.on"; sleep 0.5; done\n';
  // A vixtab with runs in it, for which nothing else holds what they start (its orders: a JSON file, Orders; it waits for no file
  // once that one is gone). It stops the first one.
  const VIXTAB = `import { runBounded, shellCommand } from ${JSON.stringify(join(import.meta.dir, "../src/core/run.ts"))};
import { platform } from ${JSON.stringify(join(import.meta.dir, "../src/platform/index.ts"))};
const { meter, lines, then, stopAt } = await Bun.file(process.argv[2]).json(), stop = new AbortController();
const is = (f) => Bun.file(f).exists();
const there = async (f, yes = true) => { while ((await is(f)) !== yes && (await is(process.argv[2]))) await Bun.sleep(50); };
const run = (line, signal) => runBounded(shellCommand(line), process.cwd(), process.env, false, 0, {}, undefined, { signal, ...(meter ? { meter: (p) => platform.cpuMeter(p) } : {}) });
const runs = [run(lines[0], stop.signal)];
if (then) await there(then);
runs.push(...lines.slice(1).map((l) => run(l)));
if (stopAt) {
  await there(stopAt);
  stop.abort();
  await runs[0];
  await Bun.write(stopAt + ".over", "");
  await there(stopAt, false);
}
await Promise.all(runs);
`;
  /** then: the file at which the second run starts; stopAt: the one at which the first is stopped: ".over" says that it is, and vixtab goes on until stopAt is gone. */
  type Orders = { lines: string[]; meter?: boolean; then?: string; stopAt?: string };
  let count = 0;
  const vixtabs: { p: Bun.Subprocess; orders: string }[] = [];
  afterEach(async () => { for (const { p, orders } of vixtabs.splice(0)) rmSync(orders, { force: true }), await p.exited; });
  /** onConsole (Windows): its stdin, and so that of its runs, is a console of its own, with a hidden window: without one Git Bash sees no terminal. */
  const vixtab = (o: Orders, onConsole = false) => {
    const orders = join(root, `orders-${++count}.json`), args = [file("vixtab.ts"), orders];
    writeFileSync(orders, JSON.stringify(o));
    const console = `exit (Start-Process -WindowStyle Hidden -Wait -PassThru -FilePath '${process.execPath}' -ArgumentList ${args.map((a) => `'"${a}"'`).join(",")}).ExitCode`;
    const p = Bun.spawn(onConsole ? ["powershell.exe", "-NoProfile", "-Command", console] : [process.execPath, ...args], { cwd: root, stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
    vixtabs.push({ p, orders });
    return p;
  };
  const stays = (at: string) => `bash "${file("stays.sh")}" "${at}"`;
  const file = (name: string) => join(root, name).replace(/\\/g, "/");
  /** Wait for the program that writes `at`, give its pid to `then`, and let it end. */
  const program = async (at: string, then: (pid: number) => Promise<void>) => {
    let pid = 0;
    try {
      await until(`${at}: the program runs`, () => existsSync(at), { dir: root });
      pid = Number(readFileSync(at, "utf8"));
      expect(alive(pid)).toBe(true);
      await then(pid);
    } finally {
      rmSync(at, { force: true });
      if (pid) await until(`${at}: the program ends without its file`, () => !alive(pid), { pids: () => [pid] });
    }
  };
  const goesOn = async (at: string, pid: number) => {
    rmSync(`${at}.on`, { force: true });
    await until(`${at}: the program goes on`, () => existsSync(`${at}.on`), { pids: () => [pid] });
  };
  const ends = (at: string, pid: number) => until(`${at}: the program ended`, () => !alive(pid), { pids: () => [pid] });
  /** Have the first run of a vixtab stopped; `then` when that is over. */
  const stopped = async (stopAt: string, p: Bun.Subprocess, then: () => Promise<void>) => {
    writeFileSync(stopAt, "");
    try {
      await until("the stop is over", () => existsSync(`${stopAt}.over`), { pids: () => [p.pid] });
      await then();
    } finally {
      rmSync(stopAt, { force: true });
    }
  };
  beforeAll(() => (writeFileSync(file("stays.sh"), STAYS), writeFileSync(file("vixtab.ts"), VIXTAB)));

  test("a stop ends all of them, also one alone on its line, one whose shell is gone, and without a meter", async () => {
    const lines = ["S", "(S) | cat; echo end", "(nohup S > /dev/null 2>&1 &); while sleep 1; do :; done"];
    for (const [i, [line, meter]] of lines.flatMap((l) => [[l, false], [l, true]] as [string, boolean][]).entries()) {
      const at = file(`stop-${i}`), stopAt = `${at}.stop`, p = vixtab({ meter, stopAt, lines: [line.replace("S", stays(at))] });
      await program(at, (pid) => stopped(stopAt, p, () => ends(at, pid)));
      expect(await p.exited).toBe(0);
    }
  }, LIMIT);

  test.skipIf(process.platform !== "win32")("on a terminal, where all programs of Git Bash are in 1 group, a stop ends those of its run and no others", async () => {
    const [a, b, stopAt] = ["tty-a", "tty-b", "tty-stop"].map(file), p = vixtab({ stopAt, then: a, lines: [a, b].map((at) => `${stays(at)}; echo end`) }, true);
    await program(a, async (own) => {
      await program(b, async (other) => {
        const ps = await listed(own, other), of = (pid: number) => rowOf(ps, pid)!;
        expect([of(own)[1], of(own)[3]]).toEqual([of(other)[1], of(other)[3]]); // 1 group, 1 terminal
        expect(of(own)[3]).not.toBe("?");
        await stopped(stopAt, p, async () => (await ends(a, own), await goesOn(b, other)));
      });
    });
    expect(await p.exited).toBe(0);
  }, LIMIT);

  // Not with a meter on Windows: its job object makes bun end with vixtab what the run started, but for what had started before the job held the run.
  for (const meter of process.platform === "win32" ? [false] : [false, true])
    test(`what a run left behind, or was doing when vixtab was killed, goes on ${meter ? "with" : "without"} a meter`, async () => {
      const left = file(`left-${meter}`), p = vixtab({ meter, lines: [`nohup ${stays(left)} > /dev/null 2>&1 & until [ -e "${left}" ]; do sleep 0.1; done`] });
      await program(left, async (pid) => {
        expect(await p.exited).toBe(0);
        await goesOn(left, pid);
      });
      const busy = file(`busy-${meter}`), q = vixtab({ meter, lines: [`${stays(busy)}; echo end`] });
      await program(busy, async (pid) => {
        q.kill("SIGKILL");
        await q.exited;
        await goesOn(busy, pid);
      });
    }, LIMIT);

  /** Git Bash's list of its processes. */
  const list = () => Bun.spawnSync([join(dirname(dirname(shellCommand("")[0])), "usr", "bin", "ps.exe"), "-e"]).stdout.toString();
  /** Its line of a program: [, group, pid of Windows, terminal]. */
  const rowOf = (ps: string, pid: number) => [...ps.matchAll(/^[ A-Z]\s*\d+\s+\d+\s+(\d+)\s+(\d+)\s+(\S+)/gm)].find((m) => Number(m[2]) === pid);
  /** The list with all of `pids` in it: one that runs already may be missing there for a moment. */
  const listed = async (...pids: number[]) => {
    let ps = "";
    await until(`Git Bash lists ${pids.join(", ")}`, () => ((ps = list()), pids.every((p) => rowOf(ps, p))), { pids: () => pids, say: () => ps });
    return ps;
  };
  test.skipIf(process.platform !== "win32")("a stop finds what descends from the run, and nothing else", async () => {
    const other = file("other"), mine = file("mine"), start = (at: string) => Bun.spawn(shellCommand(`(${stays(at)}) | cat`), { cwd: root, stdio: ["ignore", "ignore", "ignore"] });
    const [a, b] = [start(other), start(mine)];
    await program(other, async (pid) => {
      await program(mine, async (own) => {
        const found = descendants([started(b.pid)!], await listed(own, pid)).map((p) => p.pid);
        expect([b.pid, own].every((x) => found.includes(x))).toBe(true);
        expect([a.pid, pid, process.pid].filter((x) => found.includes(x))).toEqual([]);
        await endRun(started(b.pid)!, async () => list(), LIMIT);
        await ends(mine, own);
      });
      await goesOn(other, pid);
    });
    await Promise.all([a.exited, b.exited]);
  }, LIMIT);

  test.skipIf(process.platform !== "win32")("a stop leaves a process alone that has a pid of the run by now: one younger than the look, and one in place of the run itself", async () => {
    const bystander = () => Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] }), at = file("reused");
    const run = Bun.spawn(shellCommand(`(${stays(at)}) | cat`), { cwd: root, stdio: ["ignore", "ignore", "ignore"] }), other = bystander();
    let young: ReturnType<typeof bystander> | undefined;
    try {
      await program(at, async (own) => {
        const me = started(other.pid)!;
        await endRun({ ...me, born: me.born - 1n }, async () => list(), LIMIT);
        // The first list names a process of the run's group that has ended meanwhile: its pid is that of a program started since.
        await endRun(started(run.pid)!, async () => {
          if (young) return list();
          const ps = await listed(own);
          young = bystander();
          const [, id, group] = [...ps.matchAll(/^[ A-Z]\s*(\d+)\s+\d+\s+(\d+)\s+(\d+)\s/gm)].map((m) => [m[3], m[1], m[2]]).find(([pid]) => Number(pid) === own)!;
          return `${ps}  ${Number(id) + 1} ${id} ${group} ${young.pid} ? 1 10:00:00 /usr/bin/x\n`;
        }, LIMIT);
        await ends(at, own);
      });
      await run.exited;
      expect([alive(other.pid), alive(young!.pid)]).toEqual([true, true]);
    } finally {
      for (const p of [other, young]) p?.kill(), await p?.exited;
    }
  }, LIMIT);

  test.skipIf(process.platform !== "win32")("a list of Git Bash that never comes: what Windows shows of the run ends when the time is over, and vixtab goes on meanwhile", async () => {
    const at = file("slow"), run = Bun.spawn(shellCommand(`${stays(at)}; echo end`), { cwd: root, stdio: ["ignore", "ignore", "ignore"] });
    await program(at, async () => {
      let ticks = 0, over = false;
      const timer = setInterval(() => ticks++, 10);
      endRun(started(run.pid)!, () => new Promise(() => {}), 300).then(() => (over = true));
      await until("the stop is over", () => over);
      clearInterval(timer);
      expect(ticks).toBeGreaterThan(1);
      expect(await run.exited).toBe(1);
    });
  }, LIMIT);

  test("a run that starts programs all the time is stopped", async () => {
    const at = file("all-the-time"), stopAt = `${at}.stop`, loop = `while [ -e "${at}" ]; do sleep 0.05; done`;
    writeFileSync(at, "");
    const p = vixtab({ stopAt, lines: [`${`${loop} & `.repeat(10)}${loop}`] });
    try {
      await Bun.sleep(1000); // all loops run
      await stopped(stopAt, p, async () => {});
      expect(await p.exited).toBe(0);
    } finally {
      rmSync(at, { force: true });
    }
  }, LIMIT);
});

describe("a long command line", () => {
  for (const length of [9_000, 30_000])
    test(`${length} characters: every argument in order, what follows runs, its exit code`, async () => {
      const odd = ["a b", "it's", 'say "x"', "C:\\dir\\x.ts", "$1 $HOME `x`", "a|b;c&d", "*", "~", "{a,b}", "[r]un?", "é ẇ 😀", " lead", "trail ", "x\ny", "#no", "\\", ""];
      const args: string[] = [];
      for (let i = 0, n = 0; n < length - 200; i++) args.push(i % 3 ? `./test/file-${i}.test.ts` : `${odd[(i / 3) % odd.length]}`), (n += quote(args.at(-1)!).length + 1);
      const line = `printf '<%s>\\n' ${args.map(quote).join(" ")} END; echo AFTER; false | true || exit 3 # a comment`;
      expect(line.length).toBeGreaterThan(length - 200);
      const r = await sh(line);
      expect(r).toEqual({ code: 3, out: `${[...args, "END"].map((a) => `<${a}>\n`).join("")}AFTER\n`, err: "" });
    }, LIMIT);

  test("any character may stand where the line is divided", async () => {
    const odd = `a' b"q" \\x \\"y\\" $1 $(z) \`w\`\n{a,b}~/*?[c]\n\n  é😀ẇ😀😀!%^&|;<>#\t(=)`; // a length that moves through the text
    const at = Array.from({ length: Math.ceil(odd.length / 7) }, (_, i) => "-".repeat(i) + odd.repeat(Math.ceil(28_000 / odd.length)));
    const got = await Promise.all(at.map((text) => sh(`cat <<'END'\n${text}\nEND\nexit 3`)));
    for (const [i, r] of got.entries()) expect(r.code === 3 && r.err === "" && r.out === `${at[i]}\n`).toBe(true);
  }, LIMIT);

  test("does what the same line does when it is short", async () => {
    const scripts = [
      `echo "$0|$#|$@|$*|$-"; printf %q "$IFS"; old=$IFS; IFS=,; IFS=$old; x="a b"; set -- $x; echo $#`, "compgen -v | grep -v _; env | grep -c .", "set -e; false; echo no", "set -u; echo $nope; echo no",
      "echo $LINENO; nosuchcommand\necho $LINENO", "trap 'echo bye' EXIT; exit 6", "exec bash -c 'exit 9'", "(exit 8) & wait $!", "true && (exit 7)", "false | true", "cat <<E\n$((1 + 1))\nE", "echo ~ {a,b} | wc -w # end", "echo a\nif;\necho b",
    ];
    const run = (s: string, pad: number) => sh(`: '${"x ".repeat(pad)}'; ${s}`);
    const [short, long] = await Promise.all([1, 5_000].map((pad) => Promise.all(scripts.map((s) => run(s, pad)))));
    const said = (r: { code: number; out: string; err: string }) => ({ ...r, err: r.err.replace(/: (?:-c|eval): /g, ": ") }); // a syntax error names what it read
    for (const [i, s] of scripts.entries()) expect({ s, ...said(long[i]) }).toEqual({ s, ...said(short[i]) });
    expect(long.map((r) => r.code).slice(2)).toEqual([1, process.platform === "win32" ? 127 : short[3].code, 0, 6, 9, 8, 7, 1, 0, 0, 2]);
  }, LIMIT);

  test("one that the system cannot start fails to start", () => {
    expect(() => Bun.spawnSync(shellCommand(`echo ${"a ".repeat(process.platform === "win32" ? 20_000 : 1_500_000)}`))).toThrow();
  });
});

describe("a test step with a long list of files and no {report}", () => {
  // As many runners do: the arguments select among the files that exist, and one that names none is not an error.
  const RUNNER = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const files = process.argv.slice(2).filter((f) => existsSync(f));
appendFileSync(process.env.LOG, files.length + "\\n");
process.exit(files.some((f) => readFileSync(f, "utf8").includes("FAIL")) ? 1 : 0);
`;
  const names = Array.from({ length: 160 }, (_, i) => `test/a-name-long-enough-to-fill-the-command-line-${String(i).padStart(3, "0")}.test.js`);
  const repo = (name: string, files: Record<string, string>, config: object) => {
    const dir = join(root, name), git = (...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir }).exitCode).toBe(0);
    const put = (at: string, text: string) => (mkdirSync(dirname(at), { recursive: true }), writeFileSync(at, text));
    for (const [p, text] of Object.entries(files)) put(join(dir, p), text);
    put(join(root, `${name}.vixtab`, "vixtab.config.json"), JSON.stringify(config));
    git("init", "-q", "-b", "main"), git("add", "-A"), git("commit", "-q", "-m", "init");
    return dir;
  };

  test("the last file red: the step is red and nothing is recorded; green: every file ran", async () => {
    expect(names.join(" ").length).toBeGreaterThan(9_000);
    const dir = repo("files", { "runner.mjs": RUNNER, ...Object.fromEntries(names.map((n, i) => [n, `// ${i}\n`])), [names.at(-1)!]: "// FAIL\n" }, { tests: { steps: [{ name: "unit", run: "bun runner.mjs {files}", files: "test/**", inputs: ["runner.mjs"] }] } });
    const c = loadConfig(dir), log = join(root, "ran.log"), recorded = () => new TestStore(join(c.home, "test-cache")).list().length;
    const run = () => runCachedTests(c, dir, { onLine: () => {}, heavy: false, env: { LOG: log } });
    expect([(await run()).code, recorded()]).toEqual([1, 0]);
    writeFileSync(join(dir, names.at(-1)!), "// fixed\n");
    expect([(await run()).code, recorded()]).toEqual([0, 160]);
    expect(readFileSync(log, "utf8")).toBe("160\n160\n");
  }, LIMIT);

  test("records of before count no more where the end of the line may have been missing: on Windows, a list without a {report}, a command that long", () => {
    const k = { step: "unit", tools: "t", unit: "a", inputs: "i", deps: "d" }, long = `x ${"y ".repeat(5_000)}`;
    const before = (run: string, platform: string) => new Bun.CryptoHasher("sha256").update(JSON.stringify({ v: 2, step: k.step, run, tools: k.tools, platform, unit: k.unit, cwd: "", inputs: k.inputs, deps: k.deps })).digest("hex");
    const counts = (run: string, platform: string) => unitKey({ ...k, run, platform }) === before(run, platform);
    expect([counts("x {files}", "win32-x64"), counts(long, "win32-x64")]).toEqual([false, false]);
    expect([counts("x --report {report} {files}", "win32-x64"), counts("x", "win32-x64"), counts("x {files}", "linux-x64"), counts(long, "linux-x64")]).toEqual([true, true, true, true]);
    // ... and where the line that ran was not the one in the config: \\, and in a line without a space what Git Bash changed.
    const changed = ["grep a\\\\b x", "echo '\\\\' a", "make\nmake\ttest".replace("\t", ""), "x='a'", "ls>{a,b}", "~/x", "@x", "ls>*", "a\\(b"], same = ["grep 'a\\b' x", 'grep "\\\\" x', "x \\\\", "echo {a,b} '*' ~", "make&&make", "a\nb c"];
    expect(changed.map((l) => counts(l, "win32-x64"))).toEqual(changed.map(() => false));
    expect([...same.map((l) => counts(l, "win32-x64")), ...changed.map((l) => counts(l, "linux-x64"))]).toEqual([...same, ...changed].map(() => true));
  });

  test("vixtab cache run: the programs of a long line are part of its key", async () => {
    const dir = repo("programs", { "a.txt": "a\n" }, {}), prog = join(root, "prog").replace(/\\/g, "/"), log = join(root, "prog.log").replace(/\\/g, "/");
    const program = (text: string) => (writeFileSync(prog, `#!/usr/bin/env bash\necho ${text} >> "${log}"\n`), chmodSync(prog, 0o755));
    const line = `"${prog}" ${"x ".repeat(5_000)}`, c = loadConfig(dir);
    const run = () => cacheRun(c, { name: "gen", inputs: ["a.txt"], cmd: shellCommand(line), label: line, cwd: dir });
    program("one");
    expect([await run(), await run()]).toEqual([0, 0]);
    program("two");
    expect(await run()).toBe(0);
    expect(readFileSync(log, "utf8")).toBe("one\ntwo\n");
  }, LIMIT);
});
