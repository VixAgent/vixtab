// Preloaded into a program under test (bun --preload): what a drive or another program can do to it, by the environment.
// FULL_AT: the drive has no room for a text with this in it. Half of the text lands (FULL_PART: another share of it) and the write fails. Of node:fs it
// catches writeFileSync, appendFileSync and writeSync (FULL_BY: only this one), by which VixTab writes texts; not copyFileSync, Bun.write or a stream.
// BUSY_AT: the first BUSY_N readFileSync of a file whose path ends in this are refused, as Windows does while another program has it open.
const fs = require("node:fs") as typeof import("node:fs");
const { FULL_AT: mark, FULL_PART: part = "0.5", FULL_BY: by, BUSY_AT: busy, BUSY_N: times } = process.env;
const failed = (code: string, text: string) => Object.assign(new Error(`${code}: ${text}`), { code });
for (const name of ["writeFileSync", "appendFileSync", "writeSync"] as const) {
  const real = fs[name] as (file: any, data: any, ...o: any[]) => any;
  (fs as any)[name] = (file: any, data: any, ...o: any[]) => {
    const all = Buffer.from(data), some = all.subarray(0, Math.floor(all.length * Number(part)));
    if (!mark || (by && by !== name) || !all.includes(mark)) return real(file, data, ...o);
    name === "writeSync" ? real(file, some, 0, some.length, o[2] ?? null) : real(file, some, ...o);
    throw failed("ENOSPC", "no space left on device, write");
  };
}
if (busy) {
  const real = fs.readFileSync;
  let left = Number(times);
  (fs as any).readFileSync = (file: any, ...o: any[]) => {
    if (String(file).replaceAll("\\", "/").endsWith(busy) && left-- > 0) throw failed("EBUSY", "resource busy or locked, open");
    return (real as any)(file, ...o);
  };
}
