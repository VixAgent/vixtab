// Minimal argument parsing: positionals, --flag, --key value, --key=value, and everything after `--` kept verbatim.
// Each command declares its options once (its OPTIONS, per subcommand). The parser learns from them which options take a value,
// and cli.ts refuses (optionError), before the command runs, every other one, one without its value and one without the option it
// belongs to: an option that cannot mean anything must not be ignored.

export type Args = { _: string[]; flags: Record<string, string | true>; rest: string[] };

/**
 * The options of a command, per subcommand ("" = the command without one), written as its HELP writes them:
 *   --json                    a flag
 *   --step <name>             takes a value: --step unit or --step=unit; one that looks like an option only as --step=-x
 *   --explain[=<id>]          a flag that may have a value, only after "="
 *   --follow [--every <s>]    the options in brackets mean something only with the one before the brackets; one that is in the
 *                             brackets of several (--stats [--json] --suggest-deps [--json]) goes with any of them
 *   (--push)                  accepted and ignored: an older extension, skill or script may still pass it
 *   <command…>                without "--", the first word that is no option starts a command whose own options are not checked
 */
export type Options = Record<string, string>;

/** value: as declared (" <name>", "[=<id>]", "" for a flag); goesWith: the options it needs one of, null when it stands alone. */
type Option = { value: string; goesWith: string[] | null; ignored: boolean };
type Spec = { options: Map<string, Option>; command: boolean };
function readSpec(spec: string): Spec {
  const options: Spec["options"] = new Map();
  let last = "", owner: string | null = null;
  for (const m of spec.matchAll(/(\()?--([a-z][\w-]*)( <(?!command…>)[^>]*>|\[=[^\]]*\])?|[[\]]/g)) {
    if (m[0] === "[") owner = last;
    else if (m[0] === "]") owner = null;
    else {
      last = m[2];
      const before = options.get(last)?.goesWith;
      options.set(last, { value: m[3] ?? "", goesWith: owner === null || before === null ? null : [...(before ?? []), owner], ignored: !!m[1] });
    }
  }
  return { options, command: spec.endsWith("<command…>") };
}

/**
 * A word that is meant as an option, or "--": "--json", also "-explain" or "---json", though none is written so. Not "-" (stdin),
 * a number, or a text such as "- a list" or "-x is slow", which has spaces.
 */
const isOption = (word: string) => word === "--" || /^--[a-z][\w-]*=|^-+[a-z]\S*$/i.test(word);

/** An option without its value; next: the word after it, which looks like an option and so is not taken as the value. */
type Empty = { name: string; next?: string };
/** The arguments; the options among them that the spec does not have (as typed, without a value); those without their value. */
function scan(argv: string[], spec: Spec): { args: Args; unknown: string[]; empty: Empty[] } {
  const args: Args = { _: [], flags: {}, rest: [] }, unknown: string[] = [], empty: Empty[] = [];
  const dashes = argv.includes("--");
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      args.rest = argv.slice(i + 1);
      break;
    }
    const m = /^--([a-z][\w-]*)(?:=(.*))?$/is.exec(a);
    if (m) {
      const [, name, given] = m, declared = spec.options.get(name)?.value, next = argv[i + 1];
      if (declared === undefined) unknown.push(`--${name}`);
      if (given !== undefined) {
        args.flags[name] = given;
        if (declared && !given) empty.push({ name });
      } else if (!declared?.startsWith(" ")) args.flags[name] = true;
      else if (next && !isOption(next)) args.flags[name] = argv[++i];
      else {
        args.flags[name] = true;
        empty.push({ name, next });
        if (next === "") i++;
      }
    } else if (spec.command && !dashes && !a.startsWith("-")) {
      args.rest = argv.slice(i);
      break;
    } else {
      if (isOption(a)) unknown.push(a);
      args._.push(a);
    }
  }
  return { args, unknown, empty };
}
export const parseArgs = (argv: string[], spec = ""): Args => scan(argv, readSpec(spec)).args;

/** The subcommand that argv names: its first word, when the command declares it. */
function subOf(argv: string[], options: Options): string {
  const end = argv.indexOf("--");
  const word = (end < 0 ? argv : argv.slice(0, end)).find((x) => !x.startsWith("-"));
  return word !== undefined && Object.hasOwn(options, word) ? word : "";
}
/** What argv's subcommand declares, for parseArgs. */
export const specOf = (argv: string[], options: Options): string => options[subOf(argv, options)] ?? "";

/** Edits between two names: a letter added, dropped or changed, or two neighbours swapped. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}
/** The known name nearest to what was typed, when at most half of it is wrong. */
function nearest(typed: string, names: string[]): string | null {
  const t = typed.toLowerCase();
  const best = names.map((n) => ({ n, d: distance(t, n) })).sort((x, y) => x.d - y.d)[0];
  return best && best.d <= Math.ceil(t.length / 2) ? best.n : null;
}

/**
 * Why argv is refused: options that `vixtab <cmd>` (or its subcommand) does not declare, that have no value, or that miss the
 * option they go with. Null: every option can mean something.
 */
export function optionError(cmd: string, argv: string[], options: Options): string | null {
  const sub = subOf(argv, options), spec = readSpec(options[sub] ?? ""), full = `vixtab ${cmd}${sub ? ` ${sub}` : ""}`;
  const { args, unknown, empty } = scan(sub ? argv.toSpliced(argv.indexOf(sub), 1) : argv, spec);
  const goesWith = (name: string) => spec.options.get(name)?.goesWith ?? [];
  const alone = Object.keys(args.flags).filter((n) => goesWith(n).length && !goesWith(n).some((x) => has(args, x)));
  if (!unknown.length && !empty.length && !alone.length) return null;
  const see = `Nothing was run. See vixtab ${cmd} --help`;
  if (!Object.hasOwn(options, sub)) {
    const word = argv[0].startsWith("-") ? null : argv[0];
    return `${word ? `unknown subcommand ${word}` : `no subcommand before ${unknown[0]}`} for vixtab ${cmd}. ${see}`;
  }
  const names = [...spec.options].filter(([, o]) => !o.ignored).map(([n]) => n);
  const said = [...new Set(unknown)].map((u) => {
    const near = nearest(u.replace(/^-+/, "").replace(/=.*$/s, ""), names);
    return `unknown option ${u} for ${full}${near ? ` (did you mean --${near}?)` : ""}`;
  });
  /** How to write the option: after the one it goes with (the one given, else the first), with its value. */
  const example = (name: string) => {
    const others = goesWith(name), other = others.find((x) => has(args, x)) ?? others[0];
    return [full, ...[other, name].filter((n) => n !== undefined).map((n) => `--${n}${spec.options.get(n)!.value}`)].join(" ");
  };
  for (const { name, next } of empty) {
    // The word after it looks like an option that the command does not have: perhaps the value.
    const value = next && next !== "--" && !spec.options.has(next.replace(/^-+/, "").replace(/=.*$/s, ""));
    said.push(`--${name} needs a value: ${example(name)}${value ? ` (one that looks like an option: --${name}=${next})` : ""}`);
  }
  // Not beside an unknown option: that may be the missing one, misspelled.
  if (!unknown.length)
    for (const n of alone) if (!empty.some((e) => e.name === n)) said.push(`--${n} goes with ${goesWith(n).map((x) => `--${x}`).join(" or ")}: ${example(n)}`);
  return `${[...new Set(said)].join("\n")}\n${see}`;
}

export const str = (a: Args, k: string) => (typeof a.flags[k] === "string" ? (a.flags[k] as string) : undefined);
export const has = (a: Args, k: string) => a.flags[k] !== undefined;
