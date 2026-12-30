# Contributing

Thanks for helping! VixTab is a small Bun + TypeScript code base.

```bash
bun install
bun run typecheck
bun test test/                  # unit tests + `vixtab playground demo board` end to end
bun run vixtab <command>        # run the CLI from source
bun run diagrams                # re-draw docs/images after editing docs/diagrams/figures.ts
bun run build                   # dist/: standalone CLIs, one .vsix per platform, archives
```

- **Layout.** `src/core/` is shared; everything that differs between Linux and Windows goes behind the `Platform` interface in
  `src/platform/`. `extension/` is plain JavaScript (no build step). `skills/` are the Claude Code skills, embedded into the CLI
  and installed by `vixtab setup` / `vixtab skills`, for every project or per repository (the skills scope).
- **Never break the board format** without a migration: `tickets/README.md` rows and the `- **Status:**` line are parsed.
- **Claude Code internals** (`claude-vscode.editor.open`, the session registry, transcripts) change between versions. When you
  touch that code, write down the Claude Code version you tested with.
- Test on both operating systems when you change processes, paths, locks or the shell used for tests.
- **Tests** (`test/`, end to end through the CLI in throwaway repositories):
  - `test/setup.ts` runs before every `bun test` (`bunfig.toml`): a temporary folder for this run, removed at the end, and what
    a killed run has left; and open gates (memory, CPU, a line of its own), so that no test waits until the machine is less
    busy: a config in a test needs no limits for that. Give what a test starts `env: { ...process.env }`: without `env` Bun
    passes on the environment that it was started with itself.
  - Wait for what happens, not for a time: `until` of `test/wait.ts` fails when nobody is left who could do it, or nothing moves.
    A test that starts the CLI, a merge or a verification has the limit `LIMIT` (`concurrent` of `test/e2e.ts` gives it).
  - A program that waits for its test asks `waitWhile` (`test/temp.ts`), so that it ends when the test is gone.
  - A project that is made in the same way by many tests is made once and copied (`handRepo` in `test/handrepo.ts`, `step` of
    `test/ready.ts`).
  - What such a project runs as its check or build is a shell script that the shell of the command reads itself, `. ./check.sh`
    (`files` in `test/checkrepo.ts`): that starts no process, while a start of bun takes about half a second of CPU time on Windows.
  - `test/gitcalls.ts` counts the git processes that a command or a test file starts.
- Keep commits focused; describe the user-visible effect in the message.
