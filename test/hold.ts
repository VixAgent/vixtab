// Windows: a file that another program has open and that nobody may delete or replace meanwhile, as a scanner or an editor holds it.
/** Holds `file` open; what it returns lets it go. */
export async function hold(file: string): Promise<() => Promise<void>> {
  const script = "$f = [System.IO.File]::Open($env:HOLD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine()";
  const p = Bun.spawn(["powershell", "-NoProfile", "-Command", script], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, HOLD_FILE: file } }), out = p.stdout.getReader();
  if ((await out.read()).done) throw new Error(`${file} could not be held open`);
  return async () => {
    p.stdin.end(); // it reads the end, and closes the file as it ends
    await p.exited;
  };
}
