# Remote job protocol

A **job source** is a web app that runs jobs for a developer on another machine: a Claude Code session working on a ticket of
one of their repositories, from a prompt to a merged commit, a pull request or a pushed branch. `vixtab remote` follows those
jobs from the developer's machine and opens a job's result there: a worktree on the job's branch and a Claude Code tab. A job
source can also **offer a job to run on the developer's own machine**, with their own Claude account: `vixtab remote accept`
opens it there as a normal VixTab tab and reports how the tab goes. The developer's machine only makes outgoing HTTPS calls, so
it never opens a port.

This page is the contract a job source implements. VixTab contains no server code.

## Conventions

- **Base URL** `<url>`: what the developer passes to `vixtab remote connect <url>`. Every path below is relative to it.
  `https://` is required; `http://` is accepted only for `localhost`, `127.0.0.1` and `[::1]` (tests, a local server).
- **Authentication:** every request carries `Authorization: Bearer <token>`. The token identifies one user. The client never
  sends it anywhere else and does not follow redirects.
- **JSON** in both directions (`Content-Type: application/json`), UTF-8. Times are ISO 8601 UTC strings
  (`2026-11-26T09:30:00Z`).
- **Unknown fields are ignored** by the client, so a server can add fields without breaking older clients.
- **Errors:** any status other than 2xx carries `{ "code": "<short-machine-code>", "message": "<one line for people>" }`.
  `401` or `403`: the token is missing, unknown or revoked. `404`: no such job **for this token**; a job that belongs to another
  user is a `404` too, never a `403`, so a token cannot probe for the jobs of others.
- **No prompt text from the client.** The client only reads jobs and reports tab events; it never sends prompt text,
  transcripts or code. The most it sends is branch names, commit SHAs and titles, and token counts.
- **Job ids** become ticket ids on the developer's machine (`vixtab ticket new --id`): a capital letter, then capitals or
  digits, `-`, a number (`JOB-12`), at most 16 characters (the tab label `<prefix>-<id>` has at most 25).

## Job states and results

`state` is one of:

| State | Meaning |
|---|---|
| `waiting-approval` | created, waits for someone to approve it |
| `approved` | approved, waits for a runner |
| `running` | a runner works on it |
| `done` | finished; `result` says how |
| `failed` | stopped by an error; `result` and `reason` say which |
| `cancelled` | cancelled or rejected before or while it ran |

`result` (optional, `null` while there is none):

| Result | Meaning |
|---|---|
| `merged` | the work is on the target branch (`commits` lists it as it is there) |
| `pr-opened` | a pull request was opened (`pr`) |
| `branch-pushed` | the job's branch was pushed, nothing else |
| `needs-answer` | the session asked a question and waits for the developer |
| `no-change` | the session finished without changing anything |
| `tests-failed` | the tests failed after the rebase: nothing was merged |
| `conflict` | the rebase on the target branch conflicted |
| `usage-limit` | the Claude account reached its usage limit |
| `timeout` | the job ran out of time |
| `login` | the runner's Claude CLI was not logged in |
| `runner-error` | the runner failed for another reason |
| `rejected` | someone rejected the job (`reason`: why) |
| `cancelled` | someone cancelled the job |

`reason` (optional): the rejection or error text, one line.

## `GET <url>/updates?after=<cursor>&wait=<s>`

Every change of the token owner's jobs after `cursor`, as a long poll.

- `after` (optional): the `cursor` of the previous answer, sent back exactly as received. Without it, the server returns the
  changes it still keeps from the start (at least the last 14 days).
- `wait` (optional, 0 to 55, default 55): the longest time in seconds the server holds the request while there is no change.
  `vixtab remote connect` checks the token with `wait=0`; `vixtab remote watch` uses `wait=55`.
- The server answers as soon as there is at least 1 change after `cursor`, or with empty `items` when `wait` has passed.

```json
200 {
  "cursor": "1842",
  "items": [
    { "id": "JOB-12", "title": "Fix the login redirect", "state": "done", "result": "merged", "reason": null,
      "branch": "job/fix-login-12", "url": "https://jobs.example.com/jobs/JOB-12", "at": "2026-11-26T09:30:00Z" }
  ]
}
```

- `cursor` is opaque to the client (a string, or a number that it turns into a string) and **only grows**. The server returns
  every change after it, so a client that was offline for a while catches up with one or more calls. An empty answer returns
  the same cursor.
- `items` are in the order of the changes; the same job can appear more than once, the last one is its current state.
- `url`: the job's page on the job source. `at`: the time of the change.

## `GET <url>/jobs/<id>`

One job in detail.

```json
200 {
  "id": "JOB-12", "title": "Fix the login redirect", "state": "done", "result": "merged", "reason": null,
  "url": "https://jobs.example.com/jobs/JOB-12",
  "repo": { "url": "https://github.com/example/app.git" },
  "base": "main", "branch": "job/fix-login-12", "target": "main",
  "commits": [ { "sha": "5f1c0e…", "title": "Keep the return URL after login", "files": ["src/login.ts"], "added": 12, "deleted": 3 } ],
  "pr": { "url": "https://github.com/example/app/pull/41", "number": 41 },
  "tokens": { "input": 182000, "output": 9100, "cacheCreation": 24000, "cacheRead": 1630000, "turns": 37 },
  "startedAt": "2026-11-26T09:02:11Z", "finishedAt": "2026-11-26T09:30:00Z",
  "summary": "The login page now returns to the page that sent the user there.",
  "sessions": [ { "id": "s1", "role": "work", "sessionId": "3f6c…", "model": "claude-sonnet-5-5", "transcript": true } ],
  "decisions": [ { "at": "2026-11-26T09:10:00Z", "text": "Kept the cookie name: the mobile app reads it." } ]
}
```

| Field | Meaning |
|---|---|
| `repo.url` | the repository's git URL; the client matches it to a local clone by the clone's remote URLs (https and ssh alike, with or without `.git`) |
| `base` · `branch` · `target` | the branch the job started from · the job's own branch · the branch it merges into |
| `commits` | the job's commits, oldest first. With `result: "merged"`, the SHAs as they are on `target`: the client starts its worktree from the last one, because the job branch may be deleted after the merge |
| `pr` | the pull request, or `null` |
| `tokens` | the Claude token totals of every session of the job |
| `startedAt` · `finishedAt` | `null` while not started · not finished |
| `summary` | what the session reported at the end, markdown |
| `sessions` | each Claude session of the job: `id` (the job source's own name for it, used in the transcript paths below), `role` `work` (the main one) or `fix-conflict` (a rebase fix); `sessionId` is the Claude Code session id; `transcript: true` when the runner still keeps that session's transcript: `vixtab remote open` then resumes it locally |
| `decisions` | choices the session or a reviewer recorded, oldest first |

## `GET <url>/jobs/<id>/log?after=<n>`

The job's log lines after line `n` (0 or absent: from the start), at most 500 per answer.

```json
200 { "next": 500, "lines": [ { "n": 1, "at": "2026-11-26T09:02:11Z", "kind": "text", "text": "Reading src/login.ts" } ] }
```

`n` counts from 1 and grows by 1; `next` is the `n` of the last line returned (the `after` of the next call), or `after` when
there is none. `kind` is free text such as `text`, `tool`, `error`, `system`. The client calls again while it gets lines.

## `POST <url>/jobs/<id>/sessions/<s>/transcript`

Asks the runner for the transcript of session `<s>` (a `sessions[].id` of the job detail), so that the developer can resume
that session in a Claude Code tab on their own machine and account. No body. The server answers `202` (with or without a
body) and passes the request on to the runner, which uploads the transcript; `404` when the job is not the token owner's or
the runner no longer keeps that transcript. Asking again while a request is pending is not an error.

## `GET <url>/jobs/<id>/sessions/<s>/transcript`

The transcript once the runner has uploaded it.

| Status | Meaning |
|---|---|
| `200` | `Content-Type: application/gzip`: the session's Claude Code transcript (`<session id>.jsonl` as the runner wrote it), gzip-compressed, with the header `X-Content-SHA256: <hex SHA-256 of the body as sent>` |
| `202` | not uploaded yet; `Retry-After: <seconds>` (optional) says when to ask again |
| `404` | the runner no longer keeps it, the request expired, or the job is not the token owner's |

The body is the only answer of this protocol that is not JSON. The client asks every 5 s (or after `Retry-After`, 1 to 30 s)
for at most 3 min, accepts at most 256 MB, and imports the transcript only when its SHA-256 matches the header.

## `GET <url>/jobs/next?after=<id>&wait=<s>`

The next job offered to run **on the token owner's machine**, as a long poll. Only jobs meant for that machine; a job that runs
on a runner of the job source is never returned here.

- `after` (optional): the `id` of the last job this call returned, sent back exactly as received. The server returns the first
  offered job after that one, in the order it offered them, that is neither accepted (`opened`) nor declined (`declined`) yet.
  Without it: the oldest such job. So the same job is not returned twice in a row, and a client that was offline gets every
  offer it missed.
- `wait` (optional, 0 to 55, default 55): the longest time in seconds the server holds the request while there is no such
  job. `vixtab remote watch --jobs` uses `wait=55`.

```json
200 {
  "job": {
    "id": "JOB-14", "title": "Add a dark theme", "url": "https://jobs.example.com/jobs/JOB-14",
    "repo": { "url": "https://github.com/example/app.git" }, "base": "main", "branch": "job/dark-theme-14",
    "prompt": "Add a dark theme that follows the system setting…", "label": "ui", "finish": "merge"
  }
}
```

`200 { "job": null }` when `wait` has passed without one.

| Field | Meaning |
|---|---|
| `id` · `title` · `url` | as in `jobs/<id>` |
| `repo.url` | the repository; matched to an allowed clone as in `jobs/<id>` |
| `base` | the branch the work starts from (`null`: the clone's main branch) |
| `branch` | the job's own branch (`null`: `vixtab/<id>`); when the remote already has it, the work continues from it |
| `prompt` | what the developer's Claude Code session is asked to do, markdown; pre-filled in the tab, never sent by the client |
| `label` | a short tag the job source shows with the job (such as `ui`), or `null` |
| `finish` | how the session ends the job: `merge` (`vixtab ticket merge`: rebase, tests, merge into the main branch), `pr` (push the branch and open a pull request into `base`) or `push-branch` (push the branch only). Absent: `merge` |

`GET jobs/<id>` of an offered job carries the same fields, so `vixtab remote accept <id>` works for a job this machine did not
list. A job with a `finish` the client does not know is skipped with a warning.

## `POST <url>/jobs/<id>/events`

What the developer's machine did with the job: with its result (`remote open`) or with a job offered to it (`remote accept`,
`remote decline`).

```json
{ "type": "merged", "at": "2026-11-26T10:40:00Z", "branch": "job/dark-theme-14", "commits": [ { "sha": "9c2e41…", "title": "Dark theme" } ] }
```

| `type` | Sent when | Other fields |
|---|---|---|
| `opened` | a tab with the job opened on the developer's machine: its result (`remote open`), or the job accepted to run there (`remote accept`) | |
| `busy` · `idle` | the accepted job's tab started or stopped working (Claude Code's own busy/idle state), each change once | |
| `merged` | the accepted job's ticket was merged (`vixtab ticket merge`) | `branch`, `commits` (`sha`, `title`; oldest first, at most 50: as they are on the main branch) |
| `pushed` | the accepted job's branch was pushed from the developer's clone | `branch` |
| `usage` | after `merged`, `pushed` or `vixtab ticket done`, and before `closed`, when the totals changed | `tokens`: `input`, `output`, `cacheCreation`, `cacheRead`, `turns`, the totals of the tab's Claude session and its sub-agents so far |
| `declined` | the developer will not run the offered job (`remote decline`), once | `reason` (optional, one line) |
| `closed` | the tab closed (its Claude process has been gone for 30 s) | |

The server answers `204` with no body; a job that is not the token owner's is `404`. Events of an accepted job come in the
order they happened; `busy`, `idle` and `usage` can repeat, the last one is the current state.

## What the client does

- `vixtab remote connect <url>` reads the token from stdin (not shown when typed), calls `updates` once with `wait=0`, and
  stores the url and token in `remote.json` next to VixTab's user prefs (`~/.vixtab/`), readable by the current user only
  (mode 600; on Windows an ACL with the current user only). It never prints or logs the token.
- `vixtab remote watch` keeps the long poll open, one process per machine (a second one exits 5 and names the first one's
  PID). It stores the cursor after each answer, so a restart gets every change it missed, and backs off from 5 s to 5 min
  while calls fail. It keeps the jobs of the last 14 days in `~/.cache/vixtab/remote/jobs.json`:
  `{ "url", "cursor", "lastCall", "lastError", "jobs": [<update items, newest first>] }`, which other programs (the VS Code
  extension) read instead of calling the server.
- `vixtab remote open <id>` reads the job, picks the allowed clone whose remote is `repo.url`, fetches, creates the ticket
  `<id>` on that clone's board and claims it on `branch` (from the last commit when `result` is `merged`, else from
  `<remote>/<branch>`), writes `.vixtab-result.md` in the worktree, opens a Claude Code tab labeled `<prefix>-<id>` with a
  prompt pre-filled (not sent) and posts `opened`. `vixtab remote watch` posts `closed` once the tab's Claude process has been
  gone for 30 s. When the last `work` session of the job has `transcript: true`, it first asks for that transcript (`POST`,
  then `GET` as above), checks its SHA-256 and imports it as a session of the clone (`vixtab session import`, see below);
  the tab then opens on that session, with its history, and the pre-filled prompt says that the paths in the history are
  those of the runner and names the worktree to work in. When any of these steps fails, the tab opens on
  `.vixtab-result.md` as above and the output says why (`transcript: not used — …`).
- `vixtab remote watch --jobs` also keeps a long poll on `jobs/next` and lists each new job once (`--json`: one
  `{"type":"job", …}` line per job), stored in `~/.cache/vixtab/remote/offers.json` with the `after` it sends back. It
  starts nothing: a job runs only when the developer accepts it.
- `vixtab remote accept <id>` picks the allowed clone whose remote is `repo.url`, fetches, creates the ticket `<id>` with the
  prompt as its request, claims it on `branch` from `<remote>/<base>`, opens a tab labeled `<prefix>-<id>` with the prompt
  pre-filled (not sent), followed by where to work and how to finish, and posts `opened`. While the tab lives, `remote watch`
  posts `busy` and `idle` from Claude Code's session state, `merged` from the clone's `events.jsonl` (`vixtab events`),
  `pushed` when the job branch's remote-tracking ref moves, `usage` from the session's transcripts, then `closed`.
- `vixtab remote decline <id> [--reason "…"]` posts `declined` once and drops the offer.

## Resuming a job's session on another machine and account

`vixtab session import <file.jsonl[.gz]> --cwd <folder> --label <label> [--id <uuid>]` turns a transcript written on the runner
into a session of `<folder>` on the developer's machine: `<Claude config>/projects/<folder with every character other than a
letter or digit replaced by "-">/<new id>.jsonl`. Claude Code's transcript format is not a public API; VixTab keeps everything
that depends on it in one module, checked with Claude Code 2.1.332, and `vixtab doctor` checks after every Claude Code update
that the CLI still resumes an imported sample (it starts `claude --resume` on it in a pseudo-terminal; no prompt is sent).

- **Changed:** a new session id (`sessionId`, `session_id`) on every line; `cwd` set to `<folder>` on every line; every line's
  `uuid` replaced, with the references between lines (`parentUuid`, summaries, the last prompt…) following, so importing
  the same transcript twice gives 2 independent sessions. An `entrypoint` of `sdk-cli`, `sdk-ts` or `sdk-py` (what a
  runner's `claude -p` writes) becomes `cli`, and `sessionKind` is removed: the Claude Code panel in VS Code does not list
  such sessions, and a tab opens only a listed one (it opens an empty conversation instead). A `custom-title` and an
  `agent-name` line carry `<label>` (the tab label).
- **Kept as they are, in their order:** every conversation line (user, assistant, system, attachment), thinking blocks
  included, and the summaries and last prompt of this conversation. Paths inside the messages are those of the runner.
- **Left out:** lines that do not parse; summaries of other sessions (other projects'); the runner session's own metadata:
  its title, its account (`session-owner`, `hybrid-organization`, `bridge-session`, `history-suppression`), the API requests
  it sent (`api-request*`), its file backups (`file-history-*`, not on this machine), costs, modes and queue state. Claude
  Code writes its own when the session resumes.

What was checked with Claude Code 2.1.332 on Windows:

- A real `claude -p` transcript (claude-haiku-5-5, written by Claude Code 2.1.314 in another folder) imported with a new id
  opens in a VS Code tab of the developer's folder, which shows its history; a follow-up question was answered from that
  history, on the account logged in here.
- A transcript whose `session-owner` names another account and organization loads and sends the next prompt under the
  account logged in here; VixTab leaves that line out anyway, as it describes the runner's account.
- Thinking blocks of earlier turns are signed by the API. A thinking block whose signature was altered on purpose was
  accepted in the history of the next request (claude-opus-5-5), so blocks signed for the runner's session are not refused
  for another account: they are kept. Should a later API refuse them, the import is the place to strip them.
- The folder the tab opens in must be trusted by Claude Code, as for any tab: otherwise the tab waits for the developer to
  trust it.
- Not checked: a runner on another operating system (the paths in the messages then use its separators; only `cwd` is
  rewritten).
