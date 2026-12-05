/**
 * A kept bot's own files taken out as one JSON document, and put back into the same bot or
 * another one: its two always-loaded memory files, its topic notes and its own skill packages.
 * Chats, runs and app connections stay in the database and are not part of it.
 *
 * Backup: { kind: "bott-bot-backup", version: 1, made: ISO time, bot: { name },
 *           memory: { "PREFERENCES.md": text, "KNOWLEDGE.md": text },
 *           notes: { [name]: text }, skills: { [name]: { [path]: text } } }
 *
 * - GET  /api/bots/:bot/backup          -> Backup
 * - POST /api/bots/:bot/backup  Backup  -> { restored: { memory, notes, skills } }
 *   Adds to what the bot has: files in the backup replace those of the same name, and
 *   anything else the bot has stays. The whole backup is checked before anything is written;
 *   409 while the bot is working.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../../accounts/http.ts";
import { type Bot, botRoot, MEMORY_FILES } from "../../bots/bots.ts";
import { MAX_NOTES, NOTE_BYTES, NOTE_NAME, NoteShelf } from "../../bots/notes.ts";
import type { ApiRouter, Ctx } from "../context.ts";
import { fresh, readObject } from "../router.ts";
import { checkPackage, FILE_LIMIT, SkillError, SkillFolder } from "../skillFiles.ts";

const KIND = "bott-bot-backup";
const VERSION = 1;
/** The most skill packages one backup may carry. */
const MAX_SKILLS = 100;

interface Backup {
  memory: Record<string, string>;
  notes: Record<string, string>;
  skills: Record<string, Record<string, string>>;
}

async function kept(ctx: Ctx, params: Record<string, string>): Promise<Bot> {
  const bot = await ctx.gateway.store.bot(params.bot as string);
  if (!bot || bot.temporary) throw new HttpError(404, "No such bot");
  return bot;
}

const memoryDir = (ctx: Ctx, bot: Bot) =>
  join(botRoot(ctx.gateway.runtime.stateDir, bot), "memory");
const skillsOf = (ctx: Ctx, bot: Bot) =>
  new SkillFolder(join(botRoot(ctx.gateway.runtime.stateDir, bot), "skills"));

/** The bot's files as they are now, after a hosted server's stored copy is laid out. */
async function take(ctx: Ctx, bot: Bot) {
  await ctx.gateway.folders.fill(bot);
  const dir = memoryDir(ctx, bot);
  const memory: Record<string, string> = {};
  for (const file of MEMORY_FILES) {
    const path = join(dir, file);
    memory[file] = existsSync(path) ? readFileSync(path, "utf8") : "";
  }
  const shelf = new NoteShelf(dir);
  const notes: Record<string, string> = {};
  for (const name of shelf.names()) notes[name] = shelf.read(name) ?? "";
  const folder = skillsOf(ctx, bot);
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
    kind: KIND,
    version: VERSION,
    made: new Date(ctx.gateway.store.ctx.clock() * 1000).toISOString(),
    bot: { name: bot.name },
    memory,
    notes,
    skills,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const plainText = (value: unknown, limit: number): value is string =>
  typeof value === "string" && !value.includes("\0") && Buffer.byteLength(value, "utf8") <= limit;

/** Checks every part of the backup in `body`; a 400 says what is wrong. */
function check(body: Record<string, unknown>): asserts body is Record<string, unknown> & Backup {
  const refuse = (why: string): never => {
    throw new HttpError(400, why);
  };
  if (body.kind !== KIND) refuse("This is not a bott bot backup");
  if (body.version !== VERSION) refuse(`Only backups of version ${VERSION} can be read`);
  const memory = body.memory ?? {};
  const notes = body.notes ?? {};
  const skills = body.skills ?? {};
  if (!isRecord(memory) || !isRecord(notes) || !isRecord(skills)) {
    refuse("memory, notes and skills must each be an object");
  }
  for (const [file, text] of Object.entries(memory as Record<string, unknown>)) {
    if (!(MEMORY_FILES as readonly string[]).includes(file)) {
      refuse(`Memory holds only ${MEMORY_FILES.join(" and ")}`);
    }
    if (!plainText(text, FILE_LIMIT)) refuse(`${file} must be text of at most 256 KB`);
  }
  const noteList = Object.entries(notes as Record<string, unknown>);
  if (noteList.length > MAX_NOTES) refuse(`A bot keeps at most ${MAX_NOTES} notes`);
  for (const [name, text] of noteList) {
    if (!NOTE_NAME.test(name)) refuse(`"${name.slice(0, 64)}" is not a note name`);
    if (!plainText(text, NOTE_BYTES)) refuse(`Note ${name} must be text of at most 64 KB`);
  }
  const skillList = Object.entries(skills as Record<string, unknown>);
  if (skillList.length > MAX_SKILLS) refuse(`A backup carries at most ${MAX_SKILLS} skills`);
  for (const [name, files] of skillList) {
    try {
      checkPackage(name, files);
    } catch (error) {
      if (error instanceof SkillError) refuse(`Skill ${name.slice(0, 64)}: ${error.message}`);
      throw error;
    }
  }
}

export function backupRoutes(router: ApiRouter): void {
  router
    .add("GET", "/api/bots/:bot/backup", async (ctx, _request, params) => {
      return fresh(await take(ctx, await kept(ctx, params)));
    })
    .add("POST", "/api/bots/:bot/backup", async (ctx, request, params) => {
      const bot = await kept(ctx, params);
      const body = await readObject(request, "Send a backup taken from GET /api/bots/:bot/backup");
      check(body);
      const memory = body.memory ?? {};
      const notes = body.notes ?? {};
      const skills = body.skills ?? {};
      const { sessions, folders } = ctx.gateway;
      if (sessions.isBusy(bot.id)) {
        throw new HttpError(409, `${bot.name} is working; try again when it has finished`);
      }
      await folders.fill(bot);
      const dir = memoryDir(ctx, bot);
      mkdirSync(dir, { recursive: true });
      for (const [file, text] of Object.entries(memory))
        writeFileSync(join(dir, file), text, "utf8");
      const shelf = new NoteShelf(dir);
      if (Object.keys(notes).length > 0) mkdirSync(shelf.dir, { recursive: true });
      for (const [name, text] of Object.entries(notes)) {
        writeFileSync(join(shelf.dir, `${name}.md`), text, "utf8");
      }
      const folder = skillsOf(ctx, bot);
      for (const [name, files] of Object.entries(skills)) folder.write(name, files);
      await folders.keep(bot);
      sessions.restartIdle(bot.id);
      return fresh({
        restored: {
          memory: Object.keys(memory).length,
          notes: Object.keys(notes).length,
          skills: Object.keys(skills).length,
        },
      });
    });
}
