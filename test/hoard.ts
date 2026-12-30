// For the tests of what is said when a run uses up its memory cap: they take real memory, so always under a small cap of their own.
import { readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { platform } from "../src/platform/index.ts";

// For what these tests start. On Windows bun's allocator (mimalloc) sleeps and asks again when it is refused memory, and a bun that crashes for want of
// memory is refused many times: it took some 8 s to end, once 31 s, which is past the limit of a test. Without that 0.2 s, 3.3 s at most (1900 runs).
process.env.MIMALLOC_RETRY_ON_OOM = "0";

/** The caps of these tests: enough for `bun test` itself and VixTab's CLI, and far from what a machine has. */
export const CAP_MB = 500, CAP = `${CAP_MB}M`;
/** TypeScript that takes memory until no more is given, but 2 GB at most, should the cap not hold. */
export const HOARD = `for (const held: Uint8Array[] = []; held.length < 400; ) held.push(new Uint8Array(5 << 20).fill(1));`;
/** TypeScript that asks for more than the cap at once, is refused and goes on: so it is on Windows (GOES_ON), where Linux kills the run. */
export const ASK = `try { new Uint8Array(600 << 20).fill(1); } catch {}`;
/** A run can come up against its cap here, and is told of it: not under prlimit or no cap; and not where a Linux cap lets it have swap first. */
export const CAPS = platform.capsWhole() && totalmem() > 8 * 1024 ** 3 && (process.platform === "win32" || /^SwapTotal:\s+0 kB/m.test(readFileSync("/proc/meminfo", "utf8")));
export const GOES_ON = CAPS && process.platform === "win32";
/** What is said of it: the cap, its peak and what raises the cap. */
export const usedUp = (setting: string) => new RegExp(`came up against its memory cap of ${CAP} \\(peak \\d+M\\): ${setting.replaceAll(".", "\\.")} raises it`);
