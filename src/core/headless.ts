// Headless mode: a runner without VS Code. `vixtab doctor --headless` and `vixtab status --headless` (chosen automatically
// when no VS Code is installed) skip the extension and tab checks and check what a runner needs instead: the `claude` CLI
// (or the VIXTAB_CLAUDE_BIN wrapper, and the user it runs claude as), its login, the board and worktree folders, the remote,
// and the cap of `vixtab heavy`.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { type Args, has } from "./args.ts";
import { boardDir, isLegacy, legacyNotice } from "./boardstore.ts";
import { cleanEnv, findClaudeBinary } from "./claude.ts";
import { type Config, mainRef } from "./config.ts";
import { fetchMain } from "./maingit.ts";
import { errorLine } from "./progress.ts";
import { which } from "./program.ts";
import { run } from "./run.ts";
import { readUsage, shortLine } from "./usage.ts";
import { fmtMB, native } from "./util.ts";
import { platform } from "../platform/index.ts";

/** INFO: nothing to fix, worth a line also with --brief. */
export type Check = { status: "OK" | "INFO" | "WARN" | "FAIL"; name: string; detail: string; fix?: string };

/** VS Code (or its server, for Remote SSH) is installed for this user: an extension folder exists or `code` is on PATH. */
export const vscodeInstalled = () =>
  platform.vscodeExtensionRoots().some((r) => existsSync(r)) || !!which("code") || !!which("code-insiders");

/** `--headless` given, or no VS Code on this machine. */
export const isHeadless = (a: Args) => has(a, "headless") || !vscodeInstalled();

/**
 * The user a VIXTAB_CLAUDE_BIN wrapper runs claude as, read from the wrapper script (`sudo -u <user>`, `sudo --user=<user>`,
 * `runuser -u <user>`, `doas -u <user>`, `su <user> -c` / `su - <user> -c`). null: not a script, or it does not switch user.
 */
export function wrapperUser(bin: string): string | null {
  let text: string;
  try {
    if (statSync(bin).size > 64 * 1024) return null;
    text = readFileSync(bin, "utf8");
  } catch {
    return null;
  }
  if (text.includes("\0")) return null; // a binary
  const strip = (u: string) => u.replace(/^["']|["']$/g, "");
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|rem\b|::)/i.test(line)) continue;
    const m =
      /\b(?:sudo|runuser|doas)\b[^\n]*?\s(?:-u\s*|--user[=\s]\s*)(["']?[\w.@-]+["']?)/.exec(line) ??
      /\bsu\s+(?:-\s+|-l\s+|--login\s+)?(["']?[a-z_][\w.-]*["']?)\s+(?:-s\s+\S+\s+)?-c\b/i.exec(line);
    if (m) return strip(m[1]);
  }
  return null;
}

/** Write and remove a probe file: the folder (or, when it does not exist yet, the folder that will hold it) is writable. */
function writable(dir: string): { ok: boolean; probed: string; error?: string } {
  let probed = dir;
  while (!existsSync(probed) && dirname(probed) !== probed) probed = dirname(probed);
  const f = join(probed, `.vixtab-probe-${process.pid}`);
  try {
    mkdirSync(probed, { recursive: true });
    writeFileSync(f, "");
    rmSync(f, { force: true });
    return { ok: true, probed };
  } catch (e) {
    return { ok: false, probed, error: (e as Error).message.split("\n")[0] };
  }
}

/** The checks of headless mode, in order. `fetch: false` skips the remote (status --offline). */
export async function headlessChecks(c: Config | null, o: { fetch?: boolean } = {}): Promise<Check[]> {
  const out: Check[] = [], { add, check } = adder(out, "FAIL"); // a runner goes by the exit code: what could not be looked at is not fine

  // The claude CLI, or the wrapper VIXTAB_CLAUDE_BIN names, runs with the environment VixTab gives it.
  await check("claude", () => {
    const bin = findClaudeBinary();
    const wrapper = process.env.VIXTAB_CLAUDE_BIN;
    if (!bin) add("FAIL", "claude", "Claude Code CLI not found", "install it (https://docs.claude.com/en/docs/claude-code) or set VIXTAB_CLAUDE_BIN");
    else {
      const v = run([bin, "--version"], undefined, cleanEnv());
      const version = /\d+\.\d+\.\d+/.test(v.out) ? v.out.trim().split("\n")[0] : null;
      if (v.code === 0 && version) add("OK", "claude", `${native(bin)} ${version}`);
      else add("FAIL", "claude", `${native(bin)} --version ${v.code === 0 ? `printed no version` : `failed (exit ${v.code})`}${v.err.trim() ? `: ${v.err.trim().split("\n")[0]}` : ""}`, wrapper ? "run the wrapper by hand: it must pass its arguments on to claude" : "reinstall the Claude Code CLI");
      if (wrapper) {
        const as = wrapperUser(bin);
        const me = (() => {
          try {
            return userInfo().username;
          } catch {
            return "?";
          }
        })();
        add(v.code === 0 && version ? "OK" : "FAIL", "wrapper", `VIXTAB_CLAUDE_BIN runs claude as ${as ? `${as} (switched by the wrapper)` : `${me} (the user running vixtab)`}`);
      }
    }
  });

  // Logged in: the usage reading works (the usage guard needs it).
  try {
    const u = await readUsage();
    add("OK", "usage", `logged in: ${u.account} ${u.plan}: ${shortLine(u)}${u.stale ? ` (newer reading failed: ${u.stale})` : ""}`);
  } catch (e) {
    const msg = (e as Error).message;
    /^no claude\.ai login/.test(msg)
      ? add("FAIL", "usage", `not logged in: ${msg}`, "log in as the runner's user: run `claude`, then /login (CLAUDE_CONFIG_DIR must name that user's Claude config)")
      : add("FAIL", "usage", `cannot read the usage: ${msg}`, "check the network to api.anthropic.com, or log in again with /login");
  }

  if (!c) {
    add("FAIL", "repo", "not inside a git repository", "run vixtab inside your project");
  } else {
    await check("board", () => {
      if (isLegacy(c, true)) add("WARN", "board", `${c.board}/README.md on ${mainRef(c)}: ${legacyNotice(c)}`, "vixtab board migrate");
      else if (!existsSync(join(boardDir(c), "README.md"))) add("FAIL", "board", `no board (${native(boardDir(c))})`, "vixtab init");
      else {
        const w = writable(boardDir(c));
        w.ok ? add("OK", "board", `${native(boardDir(c))} writable`) : add("FAIL", "board", `${native(boardDir(c))} is not writable: ${w.error}`, "give the runner's user write access to it");
      }
    });
    const w = writable(c.home);
    w.ok
      ? add("OK", "worktrees", `${native(c.home)} writable${existsSync(c.home) ? "" : " (created by vixtab init)"}`)
      : add("FAIL", "worktrees", `${native(w.probed)} is not writable: ${w.error}`, "set \"home\" in vixtab.config.json or VIXTAB_HOME to a writable folder");
    await check("remote", () => {
      if (o.fetch !== false) {
        const f = fetchMain(c);
        f.code === 0
          ? add("OK", "remote", `git fetch ${c.remote} ${c.branch} works`)
          : add("FAIL", "remote", `cannot fetch ${mainRef(c)}${f.err.trim() ? `: ${f.err.trim().split("\n")[0]}` : ""}`, `check \`git fetch ${c.remote} ${c.branch}\` (credentials, network, branch name in vixtab.config.json)`);
      }
    });
  }

  out.push(capCheck(c));
  return out;
}

/**
 * The "heavy cap" line of doctor: which mechanism caps `vixtab heavy` (and headless runs, with headless.mem) here. A cap on
 * the run as a whole is OK; prlimit (per process) and none are warnings, unless heavy.cap turned the cap off on purpose.
 */
export function capCheck(c: Config | null): Check {
  const mode = c?.heavy.cap ?? "auto";
  const cap = platform.memoryCapKind(mode);
  const detail = cap + (c?.headless.memMB ? `; headless runs capped at ${fmtMB(c.headless.memMB)}` : "");
  if (mode === "none" || !/^(none|prlimit)\b/.test(cap)) return { status: "OK", name: "heavy cap", detail };
  const fix = `to cap each run as a whole: run vixtab in a systemd user session (loginctl enable-linger <user>) or as a service with Delegate=yes${cap.startsWith("none") ? ", or install prlimit (util-linux) for a weaker cap" : ""}`;
  return { status: "WARN", name: "heavy cap", detail, fix };
}

/**
 * How doctor's lines come into `out`. add: one line. check: what `f` adds; when it throws, a line says that this check failed (as `status`), and
 * whoever calls it goes on with the others: on a machine in trouble they are needed most.
 */
export function adder(out: Check[], status: "WARN" | "FAIL" = "WARN") {
  return {
    add: (status: Check["status"], name: string, detail: string, fix?: string) => void out.push({ status, name, detail, fix }),
    check: async (name: string, f: () => unknown): Promise<void> => {
      try {
        await f();
      } catch (e) {
        out.push({ status, name, detail: `check failed: ${errorLine(e)}` });
      }
    },
  };
}

/** Doctor's line format. */
export const checkLine = (x: Check) => `${x.status.padEnd(4)} ${x.name.padEnd(10)} ${x.detail}${x.fix ? `\n           → ${x.fix}` : ""}`;
