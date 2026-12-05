/**
 * A bot's own files gathered as one document: its two always-loaded memory files, its topic
 * notes and its own skill packages. The API hands it out and takes it back
 * (web/api/backup.ts); the nightly GitHub backup writes it to a repository (githubBackup.ts).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SkillError, SkillFolder } from "../web/skillFiles.ts";
import { type Bot, botRoot, MEMORY_FILES } from "./bots.ts";
import type { FolderMirror } from "./folders.ts";
import { NoteShelf } from "./notes.ts";

export const BACKUP_KIND = "bott-bot-backup";
export const BACKUP_VERSION = 1;

export interface BotBackup {
  kind: typeof BACKUP_KIND;
  version: typeof BACKUP_VERSION;
  /** When it was taken, as an ISO time. */
  made: string;
  bot: { name: string };
  memory: Record<string, string>;
  notes: Record<string, string>;
  skills: Record<string, Record<string, string>>;
}

export const memoryDirOf = (stateDir: string, bot: Pick<Bot, "id">) =>
  join(botRoot(stateDir, bot), "memory");
export const skillsOf = (stateDir: string, bot: Pick<Bot, "id">) =>
  new SkillFolder(join(botRoot(stateDir, bot), "skills"));

/**
 * The bot's files as they are now. On a hosted server the stored copy is laid out first, so
 * what the database holds is what is taken.
 */
export async function takeBackup(
  where: { stateDir: string; folders?: FolderMirror | undefined },
  bot: Bot,
  now: number,
): Promise<BotBackup> {
  await where.folders?.fill(bot);
  const dir = memoryDirOf(where.stateDir, bot);
  const memory: Record<string, string> = {};
  for (const file of MEMORY_FILES) {
    const path = join(dir, file);
    memory[file] = existsSync(path) ? readFileSync(path, "utf8") : "";
  }
  const shelf = new NoteShelf(dir);
  const notes: Record<string, string> = {};
  for (const name of shelf.names()) notes[name] = shelf.read(name) ?? "";
  const folder = skillsOf(where.stateDir, bot);
  const skills: Record<string, Record<string, string>> = {};
  if (existsSync(folder.root)) {
    for (const entry of readdirSync(folder.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      try {
        skills[entry.name] = folder.read(entry.name);
      } catch (error) {
        // A package that would not load for the bot either is left out rather than half-copied.
        if (!(error instanceof SkillError)) throw error;
      }
    }
  }
  return {
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    made: new Date(now * 1000).toISOString(),
    bot: { name: bot.name },
    memory,
    notes,
    skills,
  };
}
