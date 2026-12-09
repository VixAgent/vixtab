// vixtab doctor — check everything VixTab relies on, with the fix for each problem.
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { has, parseArgs } from "../core/args.ts";
import { boardDir, isLegacy, legacyNotice, readBoardFile } from "../core/boardstore.ts";
import { EXTENSION_ID, LEGACY_EXTENSION_ID, WINDOWS, windows } from "../core/bridge.ts";
import { findClaudeBinary, folderTrusted, sessionsDir } from "../core/claude.ts";
import { currentScope, globalSkillsDir, projectSkillsDir, skillsStatus } from "../core/skills.ts";
import { importCheck } from "../core/transcript.ts";
import { type Config, loadConfig, mainRef } from "../core/config.ts";
import { fetchMain } from "../core/mainline.ts";
import { ancestors } from "../core/proc.ts";
import { measure } from "../core/resources.ts";
import { run } from "../core/run.ts";
import { localTime, overLimit, overLine, readUsage, shortLine, usageLimit } from "../core/usage.ts";
import { native, samePath } from "../core/util.ts";
import { platform } from "../platform/index.ts";
import { VERSION } from "../version.ts";
import { BIN_DIR } from "./setup.ts";
import { installedExtensionVersions } from "./status.ts";
import { type Check, capCheck, checkLine, headlessChecks, isHeadless } from "../core/headless.ts";
import { packageCacheChecks, rustCheck } from "../core/pkgcache.ts";
import { worktreeCheck } from "./worktree.ts";

export async function doctor(argv: string[]): Promise<void> {
  const a = parseArgs(argv);
  const out: Check[] = [];
  const add = (status: Check["status"], name: string, detail: string, fix?: string) => out.push({ status, name, detail, fix });

  add("OK", "vixtab", `${VERSION} on ${platform.id} (${process.arch}), Bun ${Bun.version}`);
  const g = run(["git", "--version"]);
  g.code === 0 ? add("OK", "git", g.out.trim()) : add("FAIL", "git", "not found", "install git and put it on PATH");

  if (isHeadless(a)) {
    // A runner without VS Code: no extension, tab, trust or skills checks; the CLI, its login, the folders, the remote.
    add("OK", "mode", `headless (${has(a, "headless") ? "--headless" : "no VS Code installed"}): no VS Code checks`);
    let hc: Config | null = null;
    try {
      hc = loadConfig();
      add("OK", "repo", `${native(hc.repo)}${hc.configFile ? `, config ${native(hc.configFile)}` : " (no vixtab.config.json: defaults)"}`);
    } catch {}
    out.push(...(await headlessChecks(hc)));
    if (hc) out.push(...lightChecks(hc));
    return report(a, out, true);
  }

  let c: Config | null = null;
  try {
    c = loadConfig();
    add("OK", "repo", `${native(c.repo)}${c.configFile ? `, config ${native(c.configFile)}` : " (no vixtab.config.json: defaults)"}`);
  } catch (e) {
    add("WARN", "repo", String((e as Error).message).split("\n")[0], "run vixtab inside your project");
  }
  if (c) {
    if (fetchMain(c).code !== 0) add("FAIL", "remote", `cannot fetch ${mainRef(c)}`, `check \`git fetch ${c.remote} ${c.branch}\` (credentials, network, branch name in vixtab.config.json)`);
    if (isLegacy(c, true)) add("WARN", "board", `${c.board}/README.md on ${mainRef(c)}: ${legacyNotice(c)}`, "vixtab board migrate");
    else if (readBoardFile(c, "README.md") === null) add("FAIL", "board", `no board (${native(boardDir(c))})`, "vixtab init");
    else add("OK", "board", `${native(boardDir(c))} (private)`);
    // Check without creating anything: the home is created by vixtab init or the first claim.
    const probe = existsSync(c.home) ? c.home : dirname(c.home);
    try {
      accessSync(probe, constants.W_OK);
      add("OK", "home", `${native(c.home)}${existsSync(c.home) ? "" : " (created by vixtab init)"} — board, worktrees, locks`);
    } catch {
      add("FAIL", "home", `${native(probe)} is not writable`, "set \"home\" in vixtab.config.json or VIXTAB_HOME");
    }
    out.push(...lightChecks(c));
    // Sessions are created only for folders open in a VS Code window running VixTab (VS Code trusts them): no CLI trust prompt.
    const inWindow = windows().some((w) => w.folders.some((f) => samePath(f, c!.repo)));
    const t = folderTrusted(c.repo);
    if (inWindow) add("OK", "trust", "open in a VS Code window running VixTab: no trust prompt needed");
    else if (t) add("OK", "trust", "Claude Code trusts this folder");
    else add("WARN", "trust", `no VS Code window running VixTab has ${native(c.repo)} open`, "open it in VS Code (code -n <folder>); otherwise session open stops at the CLI's trust prompt unless run with --trust");
  }

  const bin = findClaudeBinary();
  if (!bin) add("FAIL", "claude", "Claude Code CLI not found", "install the Claude Code extension in VS Code (or set VIXTAB_CLAUDE_BIN)");
  else {
    const v = run([bin, "--version"]);
    add(v.code === 0 ? "OK" : "WARN", "claude", `${native(bin)} ${v.out.trim().split("\n")[0] ?? ""}`);
  }
  existsSync(sessionsDir()) ? add("OK", "sessions", native(sessionsDir())) : add("WARN", "sessions", `${native(sessionsDir())} missing`, "start Claude Code once");
  // remote open resumes a job's session from its transcript: is the format still the one VixTab writes? (once per version)
  if (bin) out.push(await importCheck(bin));

  const ws = windows();
  if (!ws.length) add("FAIL", "extension", `no VS Code window has registered in ${native(WINDOWS)}`, "install the VixTab extension (it registers on startup), then reload the window");
  else {
    const pids = new Set(ws.map((w) => w.pid));
    const inside = process.env.VIXTAB_EXT_HOST_PID ?? ancestors(process.pid, platform.processes()).find((p) => pids.has(p));
    add(inside ? "OK" : "WARN", "extension", `${ws.length} window(s): ${ws.map((w) => `${w.pid} v${w.version}`).join(", ")}${inside ? `; this process runs in window ${inside}` : ""}`, inside ? undefined : "run inside a Claude Code session or terminal of VS Code, or set VIXTAB_EXT_HOST_PID");
  }
  const legacy = installedExtensionVersions(LEGACY_EXTENSION_ID);
  if (legacy.length) add("WARN", "extension", `${LEGACY_EXTENSION_ID} v${legacy[0]} (VixTab's ID up to 0.6.0) is still installed; the extension is now ${EXTENSION_ID}`, `code --uninstall-extension ${LEGACY_EXTENSION_ID}`);

  // Skills follow the scope: every project (~/.claude/skills) or only the orchestrated repositories (<repo>/.claude/skills).
  const scope = currentScope();
  const notOk = (dir: string) => skillsStatus(dir).filter((s) => s.state === "missing" || s.state === "outdated");
  if (scope === "global") {
    const b = notOk(globalSkillsDir());
    b.length
      ? add("FAIL", "skills", `scope every project, but ${b.map((s) => `${s.name} ${s.state}`).join(", ")} in ${native(globalSkillsDir())}`, "vixtab setup (or vixtab skills install --global)")
      : add("OK", "skills", `scope every project: ${native(globalSkillsDir())}`);
  } else {
    if (c) {
      const b = notOk(projectSkillsDir(c.repo));
      b.length
        ? add("FAIL", "skills", `scope project, but ${b.map((s) => `${s.name} ${s.state}`).join(", ")} in ${native(projectSkillsDir(c.repo))}`, "vixtab skills install (or click VixTab in the status bar)")
        : add("OK", "skills", `scope project: ${native(projectSkillsDir(c.repo))}`);
    }
    const global = skillsStatus(globalSkillsDir()).filter((s) => s.state !== "missing");
    if (global.length)
      add("WARN", "skills", `scope project, but ${global.map((s) => s.name).join(", ")} still in ${native(globalSkillsDir())}: every project sees them`, "vixtab skills remove --global");
  }
  const shim = join(BIN_DIR, `vixtab${platform.exeSuffix}`);
  existsSync(shim) || existsSync(join(BIN_DIR, "vixtab")) ? add("OK", "cli", native(shim)) : add("FAIL", "cli", `${native(shim)} missing (the skills call it)`, "vixtab setup --bin");

  out.push(capCheck(c));
  if (c) {
    const gate = await measure({ minFreeMB: c.sessions.minFreeRamMB, maxRam: c.sessions.maxRam, maxSwapMB: c.sessions.maxSwapMB, maxCommit: c.sessions.maxCommit, maxCpu: c.sessions.maxCpu });
    add(gate.missing.length ? "WARN" : "OK", "gate", `${gate.line}${gate.missing.length ? " — closed: " + gate.missing.join("; ") : " — new sessions can open"}`);
  }
  // The usage guard reads the account's usage itself; unknown = it cannot pause the tickets before the limit.
  const limit = usageLimit();
  try {
    const u = await readUsage();
    const over = overLimit(u, limit);
    add(
      over.length ? "WARN" : "OK",
      "usage",
      `${u.account} ${u.plan}: ${shortLine(u)} (limit ${limit} %)${u.stale ? ` read ${localTime(u.at)}, newer reading failed: ${u.stale}` : ""}${over.length ? " — at the limit: " + over.map((l) => overLine(l, limit)).join("; ") : ""}`,
      over.length ? "new tabs wait until it resets (vixtab usage wait)" : undefined,
    );
  } catch (e) {
    add("WARN", "usage", `unknown: ${(e as Error).message}`, "the usage guard cannot see the limit; Claude Code logged in with a claude.ai plan is needed");
  }

  report(a, out);
}

/**
 * Light worktrees: packages hardlinked from a cache on the worktrees' volume, Rust builds shared between worktrees, no
 * leftover worktrees piling up. Cheap (no size scans): --brief runs them before every batch. Never fails doctor itself.
 */
function lightChecks(c: Config): Check[] {
  const out: Check[] = [];
  const guard = (name: string, f: () => Check[]) => {
    try {
      out.push(...f());
    } catch (e) {
      out.push({ status: "WARN", name, detail: `check failed: ${String((e as Error)?.message ?? e).split("\n")[0]}` });
    }
  };
  guard("pkg cache", () => packageCacheChecks(c));
  guard("rust", () => [rustCheck(c)].filter((x): x is Check => !!x));
  guard("worktrees", () => [worktreeCheck(c)]);
  return out;
}

// Headless: exit code 1 on any FAIL, also with --json (a runner checks it). Otherwise --json exits 0, as before.
function report(a: ReturnType<typeof parseArgs>, out: Check[], headless = false): void {
  const bad = out.filter((x) => x.status === "FAIL").length;
  if (headless || !has(a, "json")) process.exitCode = bad ? 1 : 0;
  if (has(a, "json")) return void console.log(JSON.stringify(out, null, 1));
  for (const x of out) {
    if (has(a, "brief") && x.status === "OK") continue;
    console.log(checkLine(x));
  }
  if (has(a, "brief")) console.log(bad ? `${bad} problem(s) to fix.` : "doctor: all good.");
}
