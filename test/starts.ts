// Every process that a VixTab command starts, git, bash and any other, and which function asks for it: the CLI is run with this file loaded first
// (BUN_OPTIONS), which writes each start down before it is made. What those processes start in turn is not seen (for git: gitcalls.ts). In a test:
// startsOf. By hand: `BUN_OPTIONS="--preload=<this file>" VIXTAB_COUNT_STARTS=<file> bun src/cli.ts …`, then `bun test/starts.ts <file>`.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";

/** by: the arguments of the VixTab that starts it. asks: the functions of src that led there, the nearest first. */
export type Start = { by: string; cmd: string[]; cwd: string; asks: string[] };

const VAR = "VIXTAB_COUNT_STARTS", file = process.env[VAR];
/** Only VixTab itself: the runs of tests that it starts get the same environment. */
if (file && /[\\/]src[\\/]cli\.ts$/.test(process.argv[1] ?? "")) {
  const by = process.argv.slice(2).join(" ");
  for (const name of ["spawn", "spawnSync"] as const) {
    const real = Bun[name] as (...a: any[]) => any;
    (Bun as any)[name] = (...a: any[]) => {
      const o = Array.isArray(a[0]) ? (a[1] ?? {}) : a[0], cmd = Array.isArray(a[0]) ? a[0] : a[0].cmd;
      const asks = new Error().stack!.split("\n").flatMap((l) => (/[\\/]src[\\/]/.test(l) ? [`${/at (?:async )?(?:new )?([\w.<>#]+) \(/.exec(l)?.[1] ?? "?"} ${/([\w-]+\.ts:\d+)/.exec(l)?.[1]}`] : []));
      appendFileSync(file, `${JSON.stringify({ by, cmd, cwd: String(o.cwd ?? process.cwd()), asks } satisfies Start)}\n`);
      return real.apply(Bun, a);
    };
  }
}

/** `env`: what to add to the environment of a command; `read`: what it started so far, in order. */
export const startsOf = (log: string) => ({
  env: { [VAR]: log, BUN_OPTIONS: `--preload=${import.meta.path.replaceAll("\\", "/")}` },
  read: (): Start[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
});

/** What is started, short: "git rev-parse", "bash", "bun". */
export function program({ cmd }: Pick<Start, "cmd">): string {
  const name = basename(cmd[0].replaceAll("\\", "/")).replace(/\.exe$/i, "");
  return name === "git" ? `git ${cmd.slice(1).find((a, i, all) => !a.startsWith("-") && all[i - 1] !== "-c" && all[i - 1] !== "-C")}` : cmd[1] === "--version" ? `${name} --version` : name;
}

if (import.meta.main && process.argv[2]) {
  for (const s of startsOf(process.argv[2]).read()) console.log(`${s.by.padEnd(24).slice(0, 24)}  ${basename(s.cwd).padEnd(12)} ${program(s) === "bash" ? `bash ${s.cmd.at(-1)?.slice(0, 80)}` : s.cmd.join(" ").slice(0, 110)}\n${" ".repeat(28)}${s.asks.filter((a) => !/^(run|git|gitOk|gitRemote|gitRemoteOk) run\.ts/.test(a)).slice(0, 6).join(" < ")}`);
}
