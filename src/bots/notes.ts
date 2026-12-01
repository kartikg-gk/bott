/**
 * A bot's topic notes: files under `memory/notes/` that are not put into every prompt. The
 * always-loaded KNOWLEDGE.md carries one line per note, under a "## Notes" heading, so the bot
 * knows each note exists and can read it when the topic comes up. On a hosted server the folder
 * is a copy of `bot_memory` rows named `notes/<name>.md` (see FolderMirror).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** The folder inside the memory folder that holds the notes. */
export const NOTES_DIR = "notes";
/** A note's name: lower-case words joined by hyphens. */
export const NOTE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The stored file name of a note, as `bot_memory` keeps it. */
export const NOTE_ROW = /^notes\/([a-z0-9][a-z0-9-]{0,63})\.md$/;
/** The most one note may hold, in bytes. */
export const NOTE_BYTES = 64_000;
/** How long the line pointing at a note may be, in characters. */
export const SUMMARY_LIMIT = 100;
/** How many notes one bot may keep, so the index in KNOWLEDGE.md stays small. */
export const MAX_NOTES = 50;

const KNOWLEDGE = "KNOWLEDGE.md";
const HEADING = "## Notes";
const POINTER = /^- notes\/([a-z0-9][a-z0-9-]{0,63})\.md(?::\s*(.*))?$/;

/** A note request the bot or person should read in plain words. */
export class NoteError extends Error {}

export interface NoteEntry {
  name: string;
  /** The text of its line in KNOWLEDGE.md, or "" when that line is missing. */
  summary: string;
  bytes: number;
}

export const noteFile = (name: string) => `${NOTES_DIR}/${name}.md`;

function checkName(name: string): void {
  if (!NOTE_NAME.test(name)) {
    throw new NoteError(
      "Name a note with lower-case letters, digits and hyphens, up to 64 of them",
    );
  }
}

/** One line of plain text, cut to the summary limit. */
function oneLine(summary: string): string {
  return summary.replace(/\s+/g, " ").trim().slice(0, SUMMARY_LIMIT);
}

/** The note lines KNOWLEDGE.md holds, as name to summary, in their order. */
export function pointers(knowledge: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of knowledge.split("\n")) {
    const match = POINTER.exec(line.trimEnd());
    if (match) found.set(match[1] as string, (match[2] ?? "").trim());
  }
  return found;
}

/**
 * KNOWLEDGE.md with the line for `name` set to `summary`, or taken out when `summary` is null.
 * A new line goes after the last line of the Notes section, which is added at the end when
 * the file has none.
 */
export function pointAt(knowledge: string, name: string, summary: string | null): string {
  const lines = knowledge.split("\n");
  const at = lines.findIndex((line) => POINTER.exec(line.trimEnd())?.[1] === name);
  if (summary === null) {
    if (at >= 0) lines.splice(at, 1);
    return lines.join("\n");
  }
  const line = `- ${noteFile(name)}: ${oneLine(summary)}`;
  if (at >= 0) {
    lines[at] = line;
    return lines.join("\n");
  }
  const heading = lines.findIndex((text) => text.trim() === HEADING);
  if (heading >= 0) {
    let end = heading + 1;
    while (end < lines.length && POINTER.test((lines[end] as string).trimEnd())) end++;
    lines.splice(end, 0, line);
    return lines.join("\n");
  }
  const body = knowledge.replace(/\n+$/, "");
  return `${body}${body ? "\n\n" : ""}${HEADING}\n${line}\n`;
}

/** The notes kept in one bot's memory folder. */
export class NoteShelf {
  constructor(readonly memoryDir: string) {}

  get dir(): string {
    return join(this.memoryDir, NOTES_DIR);
  }

  private path(name: string): string {
    checkName(name);
    return join(this.dir, `${name}.md`);
  }

  private knowledge(): string {
    const path = join(this.memoryDir, KNOWLEDGE);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }

  private saveKnowledge(text: string): void {
    mkdirSync(this.memoryDir, { recursive: true });
    writeFileSync(join(this.memoryDir, KNOWLEDGE), text, "utf8");
  }

  /** The names of the notes on disk, sorted. */
  names(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name.slice(0, -3))
      .filter((name) => NOTE_NAME.test(name))
      .sort();
  }

  list(): NoteEntry[] {
    const lines = pointers(this.knowledge());
    return this.names().map((name) => ({
      name,
      summary: lines.get(name) ?? "",
      bytes: statSync(this.path(name)).size,
    }));
  }

  /** The note's text, or null when there is no such note. */
  read(name: string): string | null {
    const path = this.path(name);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }

  /** Saves the note and points KNOWLEDGE.md at it. Returns the new KNOWLEDGE.md text. */
  write(name: string, text: string, summary: string): string {
    const path = this.path(name);
    if (!oneLine(summary)) throw new NoteError("Give the note a one-line summary for KNOWLEDGE.md");
    if (Buffer.byteLength(text, "utf8") > NOTE_BYTES || text.includes("\0")) {
      throw new NoteError("A note holds at most 64 KB of text");
    }
    if (!existsSync(path) && this.names().length >= MAX_NOTES) {
      throw new NoteError(`A bot keeps at most ${MAX_NOTES} notes; merge some first`);
    }
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(path, text, "utf8");
    const knowledge = pointAt(this.knowledge(), name, summary);
    this.saveKnowledge(knowledge);
    return knowledge;
  }

  /** Removes the note and its line. Returns the new KNOWLEDGE.md text, or null when absent. */
  remove(name: string): string | null {
    const path = this.path(name);
    if (!existsSync(path)) return null;
    unlinkSync(path);
    const knowledge = pointAt(this.knowledge(), name, null);
    this.saveKnowledge(knowledge);
    return knowledge;
  }
}
