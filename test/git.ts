// git for the tests that start it themselves: 1 helper, whose error says how git ended and after how long. One that was stopped from outside has no
// stderr, and looked like a crash of its own.

/** `code`: null when a signal ended it. */
export type Ended = { code: number | null; signal?: string | number | null; ms: number; err: string };
export const gitError = (args: string[], { code, signal, ms, err }: Ended) =>
  new Error(`git ${args.join(" ")}: ${signal ? `stopped by ${signal}` : `exit ${code}`} after ${ms} ms: ${err.trim() || "(nothing on stderr)"}`);

type Env = Record<string, string | undefined>;
/** Somebody to commit as, and files as they are written. */
export const TESTER = ["user.name=t", "user.email=t@example.com", "core.autocrlf=false"];
/** git with the settings `set` and the environment `env` (default: this process's), run to its end in `cwd`: its stdout, or an error. */
export const gitWith = (o: { set?: string[]; env?: Env | (() => Env) } = {}) => (cwd: string, ...args: string[]): string => {
  const env = (typeof o.env === "function" ? o.env() : o.env) ?? { ...process.env }, from = Date.now();
  const r = Bun.spawnSync(["git", ...(o.set ?? []).flatMap((s) => ["-c", s]), ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw gitError(args, { code: r.exitCode, signal: r.signalCode, ms: Date.now() - from, err: r.stderr.toString() });
  return r.stdout.toString();
};
