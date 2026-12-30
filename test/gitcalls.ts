// Which git processes something starts, those of the merge worker and of git itself included: git writes down its own starts (GIT_TRACE2_EVENT, 1 file
// for each process in a folder), and whatever inherits the variable is counted; nothing is put in front of git. In a test: gitCalls. For whole test
// files: an empty folder D (absolute), `GIT_TRACE2_EVENT=D bun test <files>`, then `bun test/gitcalls.ts D`. The trace itself takes time on Windows:
// compare the numbers of calls, and times only with others that were traced.
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

/** ms, code: null while it runs, or when it was stopped. by: what gitCalls was told. inner: started by another git. */
export type GitCall = { args: string[]; at: string; ms: number | null; code: number | null; by: string; inner: boolean };

/** `env(by)`: what to add to the environment of a command whose calls are wanted, named `by`; `read`: all calls so far, in the order of their starts. */
export const gitCalls = (dir: string) => ({
  env: (by: string) => ({ GIT_TRACE2_EVENT: dir, GIT_TRACE2_PARENT_SID: by.replaceAll("/", " ") }),
  read: (): GitCall[] => readdirSync(dir).flatMap((f) => callIn(readFileSync(join(dir, f), "utf8"))).sort((a, b) => (a.at < b.at ? -1 : 1)),
});

function callIn(text: string): GitCall[] {
  let call: GitCall | null = null;
  for (const l of text.split("\n")) {
    if (!/^\{"event":"(start|exit)"/.test(l)) continue;
    const e = JSON.parse(l) as { event: string; sid: string; time: string; t_abs: number; argv: string[]; code: number };
    if (e.event === "exit") call && ((call.ms = Math.round(e.t_abs * 1000)), (call.code = e.code));
    else {
      const up = e.sid.split("/").slice(0, -1), named = up.length > 0 && !/^\d{8}T\d{6}\./.test(up[0]);
      const alone = /(?:^|[\\/])git-([\w-]+?)(?:\.exe)?$/.exec(e.argv[0])?.[1]; // git-upload-pack <path>
      call = { args: [...(alone ? [alone] : []), ...e.argv.slice(1)], at: e.time, ms: null, code: null, by: named ? up[0] : "", inner: up.length > (named ? 1 : 0) };
    }
  }
  return call ? [call] : [];
}

/** The subcommand: the first argument after git's own options. */
export const subcommand = ({ args }: GitCall) => args[args.findIndex((a, i) => !a.startsWith("-") && !/^(-c|-C|--git-dir|--work-tree|--namespace)$/.test(args[i - 1] ?? ""))] ?? args.join(" ");

if (import.meta.main) {
  const dir = process.argv[2], calls = gitCalls(dir).read(), by = Map.groupBy(calls, (c) => `${subcommand(c)}${c.inner ? " (by git)" : ""}`);
  const sum = (cs: GitCall[]) => cs.reduce((s, c) => s + (c.ms ?? 0), 0);
  console.log(`${calls.length} git processes, ${(sum(calls.filter((c) => !c.inner)) / 1000).toFixed(1)} s in ${basename(dir)}`);
  for (const [name, cs] of [...by].sort((a, b) => b[1].length - a[1].length)) console.log(`${String(cs.length).padStart(6)}  ${(sum(cs) / 1000).toFixed(1).padStart(7)} s  ${name}`);
}
