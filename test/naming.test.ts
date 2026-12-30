// Session labels carry the project's prefix (VE-T-001), and the RAM gate is a share of RAM in use: both from the config.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { addRow, parseRows, setRowStatus } from "../src/core/board.ts";
import { type Config, compareIds, folderPrefix, isId, isOwnId, labelName, loadConfig, sessionLabel, ticketNumber } from "../src/core/config.ts";
import { VixError } from "../src/core/util.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-naming-"));
/** What would win over the config of these projects; the test files after this one in the same process have it back. */
const saved = ["VIXTAB_REPO", "VIXTAB_HOME", "VIXTAB_MAX_RAM", "VIXTAB_MIN_FREE_RAM_MB", "VIXTAB_SESSION_PREFIX"].map((k) => [k, process.env[k]] as const);
for (const [k] of saved) delete process.env[k];
afterAll(() => {
  for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

/** A git repository in <root>/<name> with an optional vixtab.config.json. */
function repo(name: string, config?: object): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const r = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  if (config) writeFileSync(join(dir, "vixtab.config.json"), JSON.stringify(config));
  return dir;
}
const conf = (sessionPrefix: string) => ({ sessionPrefix, prefix: "T-", digits: 3 }) as Config;

describe("session prefix", () => {
  test("initials of the folder name's words, or the first 3 letters of one word; accents dropped", () => {
    expect(folderPrefix("Vixtab-extension")).toBe("VE");
    expect(folderPrefix("my-web-app")).toBe("MWA");
    expect(folderPrefix("data-lake-tools")).toBe("DLT");
    expect(folderPrefix("recipes")).toBe("REC");
    expect(folderPrefix("API")).toBe("API");
    expect(folderPrefix("Café-Crème")).toBe("CC");
    expect(folderPrefix("\u0111ata_lake")).toBe("DL");
    expect(folderPrefix("a-b-c-d-e-f")).toBe("ABCD");
    expect(folderPrefix("--")).toBe("VT");
  });
  test("labels: <prefix>-<name>; a label passed back keeps one prefix; the name comes back out", () => {
    const c = conf("VE");
    expect(sessionLabel(c, "T-001")).toBe("VE-T-001");
    expect(sessionLabel(c, "VE-T-001")).toBe("VE-T-001");
    expect(sessionLabel(c, "Orchestrator 2")).toBe("VE-Orchestrator 2");
    expect(labelName(c, "VE-T-001")).toBe("T-001");
    expect(labelName(c, "T-001")).toBe("T-001"); // a tab opened by 0.9.0 or older
    expect(labelName(c, "REC-T-001")).toBe("REC-T-001"); // another project's
  });
  test("outside ids (JOB-12) are ticket ids: labels, board rows and After lists, order, numbers", () => {
    const c = conf("VE");
    for (const s of ["JOB-12", "T-001", "A1-7", "T-12"]) expect(isId(c, s)).toBe(true);
    for (const s of ["job-12", "JOB-", "JOB12", "1A-2", "JOB-1a", "VE-JOB-12"]) expect(isId(c, s)).toBe(false);
    expect([isOwnId(c, "T-012"), isOwnId(c, "JOB-12"), isOwnId(c, "T-12")]).toEqual([true, false, false]);
    expect(sessionLabel(c, "JOB-12")).toBe("VE-JOB-12");
    expect(sessionLabel(c, "VE-JOB-12")).toBe("VE-JOB-12");
    expect(labelName(c, "VE-JOB-12")).toBe("JOB-12");
    const readme = addRow(addRow("", { id: "T-001", file: "T-001-a.md", title: "A", after: [] }), { id: "JOB-12", file: "JOB-12-b.md", title: "B", after: ["T-001", "XY-3"] });
    expect(parseRows(c, readme).map((r) => [r.id, r.file, r.after])).toEqual([["T-001", "T-001-a.md", []], ["JOB-12", "JOB-12-b.md", ["T-001", "XY-3"]]]);
    expect(setRowStatus(c, readme, "JOB-12", "⏳ DOING (x)")).toContain("| [JOB-12](JOB-12-b.md) | B | T-001, XY-3 | ⏳ DOING (x) |");
    expect(["JOB-10", "T-002", "JOB-2", "T-010", "ABC-1"].sort((x, y) => compareIds(c, x, y))).toEqual(["T-002", "T-010", "ABC-1", "JOB-2", "JOB-10"]);
    expect(ticketNumber(c, "T-012")).toBe(12);
    const n = ticketNumber(c, "JOB-12");
    expect(n).toBeGreaterThanOrEqual(1000);
    expect(n).toBeLessThan(10000);
    expect(ticketNumber(c, "JOB-12")).toBe(n);
    expect(ticketNumber(c, "JOB-13")).not.toBe(n);
  });
  test("a prefix equal to the ticket letter still prefixes ticket ids", () => {
    const c = conf("T");
    expect(sessionLabel(c, "T-001")).toBe("T-T-001");
    expect(labelName(c, "T-T-001")).toBe("T-001");
  });
  test("from the folder by default, sessionPrefix in vixtab.config.json, VIXTAB_SESSION_PREFIX; letters and digits only", () => {
    expect(loadConfig(repo("Video-Editor")).sessionPrefix).toBe("VE");
    expect(loadConfig(repo("own-prefix", { sessionPrefix: "VTX" })).sessionPrefix).toBe("VTX");
    process.env.VIXTAB_SESSION_PREFIX = "ENV1";
    try {
      expect(loadConfig(repo("from-env")).sessionPrefix).toBe("ENV1");
    } finally {
      delete process.env.VIXTAB_SESSION_PREFIX;
    }
    let code = 0;
    try {
      loadConfig(repo("bad-prefix", { sessionPrefix: "V-E" }));
    } catch (e) {
      code = e instanceof VixError ? e.code : -1;
    }
    expect(code).toBe(2);
  }, LIMIT);
});

describe("RAM gate", () => {
  const totalMB = Math.round(totalmem() / 1048576);
  test("new sessions while RAM in use ≤ 92 % by default: free RAM ≥ 8 %", () => {
    const s = loadConfig(repo("ram-default")).sessions;
    expect(s.maxRam).toBe(0.92);
    expect(s.minFreeRamMB).toBe(Math.round(totalMB * 0.08));
  }, LIMIT);
  test("maxRam as a share or a percent; an explicit minFreeRamMB replaces it", () => {
    expect(loadConfig(repo("ram-share", { sessions: { maxRam: 0.9 } })).sessions.minFreeRamMB).toBe(Math.round(totalMB * 0.1));
    expect(loadConfig(repo("ram-percent", { sessions: { maxRam: 90 } })).sessions.maxRam).toBe(0.9);
    const s = loadConfig(repo("ram-fixed", { sessions: { minFreeRamMB: 8192 } })).sessions;
    expect(s).toMatchObject({ minFreeRamMB: 8192, maxRam: null });
  }, LIMIT);
});
