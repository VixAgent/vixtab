// The conversations that went by one label, and which of them was used last: what `session restore` brings back. A tab only shows a conversation, and a
// ticket can have had several of them: VS Code opens every tab as a fork when it restarts, a change of the Claude account goes on in a copy with another
// session id (the tab history does not hear of either), and a ticket that was paused is opened anew. Everything here only reads.
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { reusedPid } from "./bridge.ts";
import { MESSAGE_LINES, SYNTHETIC, type SessionEntry, projectDir, transcriptPath } from "./claude.ts";
import { type Config, sessionLabel } from "./config.ts";
import { alive } from "./proc.ts";
import { type TabEvent, latestOpens, readTabLog } from "./tabs.ts";
import { isInside, sameLabel, samePath } from "./util.ts";

/**
 * born: when its file was made, which is when it began (a copy holds older messages); used: the time of its last message; model: that of its last answer,
 * on which Claude Code resumes it; talks: it holds a message, without which Claude Code would show an empty tab instead (see `resumable`).
 */
export type Conversation = { id: string; title: string; born: number; used: number; model: string | null; talks: boolean };

/** The pieces of a file from its end to its start, each with the first `more` bytes of the one after it. */
function* fromEnd(file: string, more: number, size = 1 << 18): Generator<{ bytes: Buffer; at: number }> {
  const fd = openSync(file, "r");
  try {
    const all = fstatSync(fd).size;
    for (let end = all; end > 0; end -= size) {
      const at = Math.max(0, end - size), bytes = Buffer.alloc(Math.min(all, end + more) - at);
      yield { bytes: bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, at)), at };
    }
  } finally {
    closeSync(fd);
  }
}

/** The lines of a file, the last one first. */
function* linesFromEnd(file: string): Generator<string> {
  let rest = Buffer.alloc(0);
  for (const { bytes, at } of fromEnd(file, 0)) {
    const all = Buffer.concat([bytes, rest]), first = at > 0 ? all.indexOf(10) : -1;
    if (at > 0 && first < 0) {
      rest = all; // 1 line longer than a piece
      continue;
    }
    rest = all.subarray(0, Math.max(0, first));
    yield* all.subarray(first + 1).toString("utf8").split("\n").reverse();
  }
}
const parsed = (line: string): any => {
  try {
    return JSON.parse(line);
  } catch {
    return null; // still being written
  }
};

const TITLE = '{"type":"custom-title"';
/** The title that a session was given last (/rename, a label), or null. Claude Code writes it again after every turn: it stands near the end. */
export function titleOf(transcript: string): string | null {
  try {
    for (const { bytes } of fromEnd(transcript, 4096))
      for (let i = bytes.lastIndexOf(TITLE); i >= 0; i = i > 0 ? bytes.lastIndexOf(TITLE, i - 1) : -1) {
        const end = bytes.indexOf(10, i), title = parsed(bytes.subarray(i, end < 0 ? undefined : end).toString("utf8"))?.customTitle;
        if (typeof title === "string") return title;
      }
  } catch {} // no such file
  return null;
}

const MESSAGES = ["user", "assistant", "system", "attachment"];
/** The end of a transcript: its last message, and the model of its last answer (an error that Claude Code wrote itself is none). */
function lastWords(transcript: string): Pick<Conversation, "used" | "model" | "talks"> {
  const r = { used: 0, model: null as string | null, talks: false };
  for (const line of linesFromEnd(transcript)) {
    if (!MESSAGE_LINES.some((m) => line.includes(m))) continue;
    r.talks = true;
    const l = parsed(line);
    if (!MESSAGES.includes(l?.type)) continue;
    r.used ||= Date.parse(l.timestamp) || 0;
    if (l.type === "assistant" && typeof l.message?.model === "string" && l.message.model !== SYNTHETIC) r.model = l.message.model;
    if (r.used && r.model) break;
  }
  return r;
}

/**
 * The conversations in `cwd` whose title is `label` (or that with " (fork)" behind it). `opened`: the tab that VixTab opened last under it; what was not
 * written to since then is older than that tab's conversation, and is not read.
 */
export function conversationsOf(label: string, cwd: string, opened: { at: number; sessionId: string } | null): Conversation[] {
  const dir = projectDir(cwd);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    if (!f.endsWith(".jsonl")) return [];
    const file = join(dir, f), id = basename(f, ".jsonl");
    try {
      const st = statSync(file);
      if (opened && st.mtimeMs < opened.at && id !== opened.sessionId) return [];
      const title = titleOf(file);
      return title !== null && sameLabel(title, label) ? [{ id, title, born: st.birthtimeMs, ...lastWords(file) }] : [];
    } catch {
      return []; // deleted meanwhile
    }
  });
}

/**
 * Did the conversation x take the place of y? Its messages went on after those of y, and y was not used any more once x had begun; or x is a copy in which
 * nothing was said yet, made after the last message of y. Such a copy is known by when its file was made: only where that is told of y too (a folder that
 * was copied as a whole has files younger than all their messages). Neither of two that were used side by side takes the other's place.
 */
const replaces = (x: Conversation, y: Conversation) =>
  x.used === y.used ? x.born > y.born : x.used > y.used ? x.born >= y.used : x.born >= y.used && y.born <= y.used;
/** The conversation that was used last; several when the files do not tell which. Those that Claude Code would not resume do not count. */
export function usedLast(all: Conversation[]): Conversation[] {
  const real = all.filter((x) => x.talks);
  return real.filter((y) => !real.some((x) => x !== y && replaces(x, y)));
}

/** The tab that VixTab opened last under this label in the project (or in `cwd`), closed since or not. */
export function lastOpened(c: Config, label: string, events: TabEvent[], cwd = c.repo) {
  const ours = [...latestOpens(events).values()].filter((o) => sameLabel(o.label, label) && (isInside(o.cwd, c.repo) || isInside(o.cwd, c.home) || samePath(o.cwd, cwd)));
  return ours.sort((a, b) => b.at - a.at)[0] ?? null;
}

/** Does the process of this registry entry still run that session? Entries of a machine that went down stay, and their numbers go to other programs. */
export const running = (s: SessionEntry): boolean => alive(s.pid) && !(s.startedAt && reusedPid({ pid: s.pid, at: new Date(s.startedAt).toISOString() }));

/**
 * The sessions that run under this label in the project, wherever they do: by the name in the registry, by their id, or by the title in the transcript (older
 * versions of Claude Code register a name of their own).
 */
export function runningAs(c: Config, label: string, entries: SessionEntry[], ids: string[] = [], cwd = c.repo): SessionEntry[] {
  const here = (s: SessionEntry) => typeof s.cwd === "string" && (isInside(s.cwd, c.repo) || isInside(s.cwd, c.home) || samePath(s.cwd, cwd));
  return entries.filter((s) => (ids.includes(s.sessionId) || (here(s) && (sameLabel(s.name, label) || sameLabel(titleOf(transcriptPath(s.cwd, s.sessionId)), label)))) && running(s));
}

/** The conversations of a ticket (or of another tab of the project), and the tab that VixTab opened last for it. */
export function conversationsFor(c: Config, name: string, events = readTabLog(), cwd?: string) {
  const label = sessionLabel(c, name), opened = lastOpened(c, label, events, cwd);
  const folder = cwd ?? opened?.cwd ?? c.repo;
  return { label, opened, cwd: folder, all: conversationsOf(label, folder, opened) };
}
