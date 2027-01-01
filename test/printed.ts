// What a command of VixTab printed with --json, for the tests that read it.

/** The JSON on its stdout. When that is none, the error says what the command printed instead, and how it ended: else nobody can tell why. */
export function printed({ code, out, err }: { code: number | null; out: string; err: string }): any {
  try {
    return JSON.parse(out);
  } catch (e) {
    throw new Error(`the command printed no JSON (${(e as Error).message}): exit ${code}\n--- stdout\n${out}\n--- stderr\n${err}`);
  }
}
