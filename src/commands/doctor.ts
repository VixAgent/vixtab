// vixtab doctor — check everything VixTab relies on, with the fix for each problem.
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Options, has, parseArgs } from "../core/args.ts";
import { boardDir, isLegacy, legacyNotice, readBoardFile } from "../core/boardstore.ts";
import { EXTENSION_ID, LEGACY_EXTENSION_ID, WINDOWS, windows } from "../core/bridge.ts";
import { findClaudeBinary, folderTrusted, sessionsDir } from "../core/claude.ts";
import { currentScope, globalSkillsDir, projectSkillsDir, skillsStatus } from "../core/skills.ts";
import { importCheck } from "../core/transcript.ts";
import { type Config, loadConfig, mainRef } from "../core/config.ts";
import { configAway } from "../core/confignow.ts";
import { fetchMain } from "../core/maingit.ts";
import { measure } from "../core/resources.ts";
import { envFiles } from "../core/dotenv.ts";
import { gitSaid } from "../core/gitstart.ts";
import { passedBy } from "../core/program.ts";
import { brokenPrefs } from "../core/prefs.ts";
import { git, gitBash, run } from "../core/run.ts";
import { localTime, overLimit, overLine, readUsage, shortLine, usageLimit } from "../core/usage.ts";
import { native, samePath } from "../core/util.ts";
import { installedExtensionVersions } from "../core/versions.ts";
import { allReturned, pending, returnedLine } from "../core/handover.ts";
import { inTheWay, whereTests } from "../core/checkout.ts";
import { eachOnce, readVerify, redText } from "../core/verifystate.ts";
import { platform } from "../platform/index.ts";
import { VERSION } from "../version.ts";
import { binDir, cliVersion, installedCli, isThisProgram } from "../core/installed.ts";
import { cpuGroupsCheck } from "../core/cpugroups.ts";
import { type Check, adder, capCheck, checkLine, headlessChecks, isHeadless } from "../core/headless.ts";
import { packageCacheChecks, rustCheck } from "../core/pkgcache.ts";
import { flakyWarnings } from "../core/retry.ts";
import { Tree, uncoveredTestFiles } from "../core/testcache.ts";
import { stepsHint } from "../core/testdetect.ts";
import { depsWarnings, observeWarnings, splitHints } from "../core/teststats.ts";
import { gateWorktreeCheck, roomCheck, worktreeCheck } from "./worktree.ts";

export const OPTIONS: Options = {
  "": "--brief --json --headless",
};

export async function doctor(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  const out: Check[] = [], { add, check } = adder(out);

  add("OK", "vixtab", `${VERSION} on ${platform.id} (${process.arch}), Bun ${Bun.version}`);
  await check("git", () => {
    const g = run(["git", "--version"]);
    g.code === 0 ? add("OK", "git", [g.out.trim(), gitSaid(gitBash())].filter(Boolean).join(", ")) : add("FAIL", "git", "not found", "install git and put it on PATH");
  });
  await check("PATH", () => {
    const passed = passedBy().map((d) => (d ? JSON.stringify(d) : "an empty entry"));
    if (passed.length) add("WARN", "PATH", `${passed.join(", ")}: another folder wherever it is read. VixTab does not look there for git, bash and what else it starts for itself, nor do those`, "take it out of the PATH");
  });
  const files = envFiles();
  if (files.length) add("OK", "env", `${files.join(", ")}: for the project's own commands (test steps, setup, what stands after --), not for VixTab, its git and its Claude sessions`);

  const broken = brokenPrefs();
  if (broken) add("WARN", "settings", `${broken.what}: the defaults count, and no setting is saved`, broken.mend);

  const repoLine = (c: Config) => {
    const away = configAway(c), r = git(c.repo, "rev-parse", "--git-dir"); // one of another user is refused by git, and by nobody before it
    if (r.code !== 0) add("FAIL", "repo", `${native(c.repo)}: ${r.err.trim().split("\n")[0]}`, /^\s*(git config .+)$/m.exec(r.err)?.[1] ?? "see what git status says there");
    else if (away) add("FAIL", "repo", `${native(c.repo)}: ${away}`, "put it back: nothing is merged without it");
    else add("OK", "repo", `${native(c.repo)}${c.configFile ? `, config ${native(c.configFile)}` : " (no vixtab.config.json: defaults)"}`);
  };
  if (isHeadless(a)) {
    // A runner without VS Code: no extension, tab, trust or skills checks; the CLI, its login, the folders, the remote.
    add("OK", "mode", `headless (${has(a, "headless") ? "--headless" : "no VS Code installed"}): no VS Code checks`);
    let hc: Config | null = null;
    try {
      hc = loadConfig();
      repoLine(hc);
    } catch {}
    out.push(...(await headlessChecks(hc)));
    if (hc) out.push(...lightChecks(hc, !has(a, "brief")));
    return report(a, out, true);
  }

  let c: Config | null = null;
  try {
    c = loadConfig();
    repoLine(c);
  } catch (e) {
    add("WARN", "repo", String((e as Error).message).split("\n")[0], "run vixtab inside your project");
  }
  if (c) {
    await check("remote", () => {
      if (fetchMain(c).code !== 0) add("FAIL", "remote", `cannot fetch ${mainRef(c)}`, `check \`git fetch ${c.remote} ${c.branch}\` (credentials, network, branch name in vixtab.config.json)`);
    });
    await check("board", () => {
      if (isLegacy(c, true)) add("WARN", "board", `${c.board}/README.md on ${mainRef(c)}: ${legacyNotice(c)}`, "vixtab board migrate");
      else if (readBoardFile(c, "README.md") === null) add("FAIL", "board", `no board (${native(boardDir(c))})`, "vixtab init");
      else add("OK", "board", `${native(boardDir(c))} (private)`);
    });
    // Check without creating anything: the home is created by vixtab init or the first claim.
    const probe = existsSync(c.home) ? c.home : dirname(c.home);
    try {
      accessSync(probe, constants.W_OK);
      add("OK", "home", `${native(c.home)}${existsSync(c.home) ? "" : " (created by vixtab init)"} — board, worktrees, locks`);
    } catch {
      add("FAIL", "home", `${native(probe)} is not writable`, "set \"home\" in vixtab.config.json or VIXTAB_HOME");
    }
    out.push(...lightChecks(c, !has(a, "brief")));
    // Sessions are created only for folders open in a VS Code window running VixTab (VS Code trusts them): no CLI trust prompt.
    await check("trust", () => {
      const inWindow = windows().some((w) => w.folders.some((f) => samePath(f, c.repo)));
      const t = folderTrusted(c.repo);
      if (inWindow) add("OK", "trust", "open in a VS Code window running VixTab: no trust prompt needed");
      else if (t) add("OK", "trust", "Claude Code trusts this folder");
      else add("WARN", "trust", `no VS Code window running VixTab has ${native(c.repo)} open`, "open it in VS Code (code -n <folder>); otherwise session open stops at the CLI's trust prompt unless run with --trust");
    });
  }

  let bin: string | null = null;
  await check("claude", () => {
    bin = findClaudeBinary();
    if (!bin) add("FAIL", "claude", "Claude Code CLI not found", "install the Claude Code extension in VS Code (or set VIXTAB_CLAUDE_BIN)");
    else {
      const v = run([bin, "--version"]);
      add(v.code === 0 ? "OK" : "WARN", "claude", `${native(bin)} ${v.out.trim().split("\n")[0] ?? ""}`);
    }
  });
  existsSync(sessionsDir()) ? add("OK", "sessions", native(sessionsDir())) : add("WARN", "sessions", `${native(sessionsDir())} missing`, "start Claude Code once");
  // remote open resumes a job's session from its transcript: is the format still the one VixTab writes? (once per version)
  await check("import", async () => bin && out.push(await importCheck(bin)));

  await check("extension", () => {
    const ws = windows();
    if (!ws.length) add("FAIL", "extension", `no VS Code window has registered in ${native(WINDOWS)}`, "install the VixTab extension (it registers on startup), then reload the window");
    else {
      const pids = new Set(ws.map((w) => w.pid));
      const inside = process.env.VIXTAB_EXT_HOST_PID ?? platform.ancestorPids(process.pid).find((p) => pids.has(p));
      add(inside ? "OK" : "WARN", "extension", `${ws.length} window(s): ${ws.map((w) => `${w.pid} v${w.version}`).join(", ")}${inside ? `; this process runs in window ${inside}` : ""}`, inside ? undefined : "run inside a Claude Code session or terminal of VS Code, or set VIXTAB_EXT_HOST_PID");
    }
  });
  await check("extension", () => {
    const legacy = installedExtensionVersions(LEGACY_EXTENSION_ID);
    if (legacy.length) add("WARN", "extension", `${LEGACY_EXTENSION_ID} v${legacy[0]} (VixTab's ID up to 0.6.0) is still installed; the extension is now ${EXTENSION_ID}`, `code --uninstall-extension ${LEGACY_EXTENSION_ID}`);
  });

  // Skills follow the scope: every project (~/.claude/skills) or only the orchestrated repositories (<repo>/.claude/skills).
  const cli = installedCli();
  await check("skills", () => {
    const scope = currentScope();
    // "outdated" compares with this program's skills: meaningless when another CLI is installed, whose version counts instead.
    const other = cli !== null && !isThisProgram(cli);
    const notOk = (dir: string) => skillsStatus(dir).filter((s) => s.state === "missing" || (!other && s.state === "outdated"));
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
    if (cli) {
      const version = cliVersion(cli);
      const dirs = [[globalSkillsDir(), " --global"], ...(c ? [[projectSkillsDir(c.repo), ""]] : [])];
      for (const [dir, flag] of dirs) {
        const off = skillsStatus(dir).filter((s) => s.state !== "missing" && s.state !== "edited" && s.version !== version);
        if (off.length)
          add("WARN", "skills", `${off.map((s) => `${s.name} ${s.version ?? "(unstamped)"}`).join(", ")} in ${native(dir)}, but the installed CLI they call is ${version}`, `${native(cli)} skills install${flag}`);
      }
    }
  });
  cli ? add("OK", "cli", native(cli)) : add("FAIL", "cli", `${native(join(binDir(), `vixtab${platform.exeSuffix}`))} missing (the skills call it)`, "vixtab setup --bin");

  await check("heavy cap", () => out.push(capCheck(c)));
  if (c) {
    try {
      const unc = uncoveredTestFiles(c, new Tree(c.repo));
      if (unc.length) add("WARN", "tests", `${unc.length} test file${unc.length > 1 ? "s" : ""} in no step: ${unc.slice(0, 10).join(", ")}${unc.length > 10 ? `, … and ${unc.length - 10} more` : ""}`, 'add them to a step\'s files, or a catch-all step; tests.testFiles: [] turns the check off');
    } catch {} // a warning only
    // No steps: what vixtab init would write for this project.
    try {
      const h = stepsHint(c);
      if (h) add("WARN", "tests", h.detail, h.fix);
    } catch {}
    await check("tests", () => observeWarnings(c).forEach((w) => add("WARN", "tests", w, "see Observed dependencies in the README")));
    for (const l of c.ignored) add("WARN", "config", l);
    await check("main", () => eachOnce(readVerify(c).red).forEach((r) => add("WARN", "main", redText(r), "fix it, or revert the commit that broke it; merges run it until it is green")));
    // Slow tests: a step that would run faster split, a deps target few test files read (vixtab test prints them once a day).
    try {
      for (const h of splitHints(c, c.repo)) add("WARN", "tests", h, "parts run at the same time: only for test files that share no ports or temporary folders");
    } catch {}
    try {
      for (const w of depsWarnings(c, c.repo)) add("WARN", "tests", w, "vixtab test --suggest-deps prints a narrower deps object to paste");
    } catch {}
  }
  if (c) {
    await check("gate", async () => {
      const gate = await measure({ minFreeMB: c.sessions.minFreeRamMB, maxRam: c.sessions.maxRam, maxSwapMB: c.sessions.maxSwapMB, maxCommit: c.sessions.maxCommit, maxCpu: c.sessions.maxCpu });
      add(gate.missing.length ? "WARN" : "OK", "gate", `${gate.line}${gate.missing.length ? " — closed: " + gate.missing.join("; ") : " — new sessions can open"}`);
    });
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

/** Tickets that came back from the merge worker, and whether tickets are tested together (else what is in the way). */
function mergeChecks(c: Config): Check[] {
  const own = inTheWay(c, pending(c).map((h) => h.how.command)), all = own.some((v) => !v.of), name = "merges";
  return [
    ...allReturned(c).map((o): Check => ({ status: "WARN", name, detail: returnedLine(o), fix: `its session corrects it and hands it over again (vixtab ticket show ${o.id})` })),
    ...own.map((v): Check => ({ status: v.fix ? "WARN" : "OK", name, detail: `${v.of && `${v.of}: `}${v.state === "own" ? "one ticket at a time, each tested in its own worktree: " : ""}${v.why}`, ...(v.fix ? { fix: v.fix } : {}) })),
    ...(all ? [] : [{ status: "OK" as const, name, detail: whereTests(c).state === "gate" ? "what is handed over is tested together, in the gate worktree" : "tested together from the first time that 2 tickets wait: no run has passed in a clean checkout yet" }]),
  ];
}

/**
 * Light worktrees: packages hardlinked from a cache on the worktrees' volume, Rust builds shared between worktrees, no
 * leftover worktrees piling up, room on the drives, merges (returned tickets, batches), the gate worktree, tests that keep needing a retry on timeouts (flaky.jsonl: 3 retries
 * in 7 days). Cheap (no size scans): --brief runs them before every batch; only `sizes` (not --brief) measures the
 * worktrees. Never fails doctor itself.
 */
export function lightChecks(c: Config, sizes: boolean): Check[] {
  const out: Check[] = [];
  const guard = (name: string, f: () => Check[]) => {
    try {
      out.push(...f());
    } catch (e) {
      out.push({ status: "WARN", name, detail: `check failed: ${String((e as Error)?.message ?? e).split("\n")[0]}` });
    }
  };
  guard("cpu groups", () => [cpuGroupsCheck()].filter((x): x is Check => !!x));
  guard("pkg cache", () => packageCacheChecks(c));
  guard("rust", () => [rustCheck(c)].filter((x): x is Check => !!x));
  guard("worktrees", () => [worktreeCheck(c)]);
  guard("room", () => [roomCheck(c, sizes)]);
  guard("merges", () => mergeChecks(c));
  guard("gate worktree", () => [gateWorktreeCheck(c, sizes)].filter((x): x is Check => !!x));
  guard("flaky", () => flakyWarnings(c.home).map((detail): Check => ({ status: "WARN", name: "flaky", detail, fix: "vixtab flaky lists every retried test" })));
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
