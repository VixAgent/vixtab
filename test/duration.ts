// A duration in a line the CLI prints, as fmtSec and fmtDur write it: 16s, 2m01s, 2m, 1h05m, 1h02m03s. A test that matched
// "\d+s" assumed the phase took under a minute, which a loaded machine does not keep.
export const DUR = String.raw`\d+(?:h\d{2}m(?:\d{2}s)?|m(?:\d{2}s)?|s)`;
/** A regular expression written as a regex literal's source, with ${DUR} where a duration goes. */
export const re = (s: TemplateStringsArray, ...v: string[]): RegExp => new RegExp(String.raw(s, ...v));
