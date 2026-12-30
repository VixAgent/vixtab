// The programs of background.test.ts, by their first argument:
//  parent <dir>        : wait for <dir>/go, start the background process <dir>/start.json describes with platform.startBackground,
//                        write the pid it got to <dir>/started, then stay
//  background <dir> …  : write what it was started with to <dir>/facts.json, start git, bash and cmd, and a child that starts
//                        them too, all as a project's tests would (nothing hidden); they and it end once <dir>/release is there
//  child <dir>         : that child
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitBash } from "../src/core/run.ts";
import { IS_WIN, sleep, writeAtomic } from "../src/core/util.ts";
import { platform } from "../src/platform/index.ts";
import { waitWhile } from "./temp.ts";

export const fixture = import.meta.path;

/** Programs that wait for the end of their stdin, then write a line to stdout or stderr. */
function programs(who: string): string[][] {
  const bash = IS_WIN ? gitBash()! : "bash";
  return [
    ["git", "hash-object", "--stdin"],
    [bash, "-c", `read -r x; echo "bash of the ${who}" >&2`],
    ...(IS_WIN ? [["cmd.exe", "/d", "/c", `set /p x= & echo cmd of the ${who}`]] : []),
  ];
}

if (import.meta.main) {
  const [role, dir, ...args] = process.argv.slice(2), here = (f: string) => join(dir, f);
  const until = (f: string) => waitWhile(() => !existsSync(here(f)));
  if (role === "parent") {
    if (IS_WIN) {
      // Its stdout as an inheritable handle, as a caller's may be (Bun makes its own not inheritable).
      const { dlopen, FFIType } = await import("bun:ffi");
      const k = dlopen("kernel32.dll", {
        GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
        SetHandleInformation: { args: [FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.bool },
      }).symbols;
      if (!k.SetHandleInformation(k.GetStdHandle(-11), 1, 1)) throw new Error("SetHandleInformation failed"); // STD_OUTPUT_HANDLE, HANDLE_FLAG_INHERIT
    }
    await until("go");
    const { cmd, ...how } = JSON.parse(readFileSync(here("start.json"), "utf8"));
    writeAtomic(here("started"), String(platform.startBackground(cmd, { ...how, env: { ...process.env, ...how.env } })));
    await sleep(60_000);
  } else {
    if (role === "background") writeAtomic(here("facts.json"), JSON.stringify({ pid: process.pid, args, env: process.env, cwd: process.cwd() }));
    const cmds = programs(role);
    if (role === "background") cmds.push([process.execPath, fixture, "child", dir]);
    const kids = cmds.map((c) => Bun.spawn(c, { stdin: "pipe", stdout: "inherit", stderr: "inherit" }));
    writeFileSync(here(`${role}.up`), "");
    await until("release");
    await Promise.all(kids.map((k) => (k.stdin.end(), k.exited)));
    console.log(`the ${role} is done`);
    console.error(`the ${role} is done (stderr)`);
  }
}
