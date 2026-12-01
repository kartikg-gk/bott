import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, StreamEvent } from "../../src/agent/providers/types.ts";
import { emptyUsage } from "../../src/agent/transcript.ts";
import { type Bot, botRoot } from "../../src/bots/bots.ts";
import { FolderMirror } from "../../src/bots/folders.ts";
import type { Database } from "../../src/db/database.ts";
import { answerOwnCall, OWN_TOOL_NAMES, ownTools } from "../../src/runtime/ownTools.ts";
import { type RuntimeConfig, SessionManager } from "../../src/runtime/sessions.ts";
import { Store } from "../../src/store/store.ts";
import { type Backend, backends, database } from "../support/fakeD1.ts";

function reply(text: string): StreamEvent[] {
  return [
    { type: "start", model: "m" },
    { type: "text_delta", text },
    {
      type: "end",
      entry: {
        role: "assistant",
        content: [{ type: "text", text }],
        model: "m",
        usage: emptyUsage(),
        stop: "end",
      },
    },
  ];
}

const SKILL = "---\nname: tidy-notes\ndescription: Keep notes short.\n---\nTrim each note.\n";

describe.each(backends)("%s backend", (kind: Backend) => {
  const open: Database[] = [];
  const folders: string[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((db) => db.close()));
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  async function setup(opts: { hosted?: boolean } = {}) {
    const { db } = database(kind);
    open.push(db);
    const store = await Store.open(db, "main", { clock: () => 1_800_000_000 });
    const stateDir = mkdtempSync(join(tmpdir(), "own-"));
    folders.push(stateDir);
    const bot = await store.createBot({ name: "Writer", role: "Drafts text" });
    const mirrored: { file: string; text: string }[] = [];
    const ctx = {
      store,
      stateDir,
      folders: new FolderMirror(store, stateDir, opts.hosted === true),
      mirror: async (file: string, text: string) => {
        mirrored.push({ file, text });
      },
    };
    const call = async (name: string, input: unknown, who: Bot = bot) => {
      const out = await answerOwnCall({ ...ctx, bot: who }, { id: "c", name, input });
      const first = out.content[0];
      return { text: first?.type === "text" ? first.text : "", isError: out.isError === true };
    };
    return { db, store, stateDir, bot, mirrored, call };
  }

  it("asks before every change and reads notes without asking", () => {
    const flags = Object.fromEntries(ownTools().map((t) => [t.name, [t.readOnly, t.review]]));
    expect(flags).toEqual({
      update_own_bot: [false, true],
      read_memory: [true, undefined],
      write_memory: [false, true],
      write_skill: [false, true],
      list_notes: [true, undefined],
      read_note: [true, undefined],
      write_note: [false, undefined],
      delete_note: [false, undefined],
      search_history: [true, undefined],
    });
    expect([...OWN_TOOL_NAMES].sort()).toEqual(Object.keys(flags).sort());
  });

  it("update_own_bot changes the bot's own purpose and instructions", async () => {
    const { store, bot, call } = await setup();
    const out = await call("update_own_bot", { instructions: "Write in short lines." });
    expect(out.isError).toBe(false);
    expect(await store.bot(bot.id)).toMatchObject({
      role: "Drafts text",
      instructions: "Write in short lines.",
    });
    await call("update_own_bot", { description: "Edits drafts" });
    expect((await store.bot(bot.id))?.role).toBe("Edits drafts");
  });

  it("update_own_bot refuses a blank purpose, an empty call and a removed bot", async () => {
    const { store, bot, call } = await setup();
    expect((await call("update_own_bot", { description: "  " })).isError).toBe(true);
    expect((await call("update_own_bot", {})).isError).toBe(true);
    expect((await store.bot(bot.id))?.role).toBe("Drafts text");
    const gone = { ...bot, id: "missing" };
    expect((await call("update_own_bot", { description: "x" }, gone)).text).toContain("deleted");
  });

  it("write_memory replaces a note and read_memory reads it back", async () => {
    const { stateDir, bot, mirrored, call } = await setup();
    expect(JSON.parse((await call("read_memory", { file: "KNOWLEDGE.md" })).text)).toEqual({
      file: "KNOWLEDGE.md",
      text: "",
    });
    const saved = await call("write_memory", { file: "KNOWLEDGE.md", text: "Tea, not coffee." });
    expect(saved.isError).toBe(false);
    const path = join(botRoot(stateDir, bot), "memory", "KNOWLEDGE.md");
    expect(readFileSync(path, "utf8")).toBe("Tea, not coffee.");
    expect(mirrored).toEqual([{ file: "KNOWLEDGE.md", text: "Tea, not coffee." }]);
    const read = JSON.parse((await call("read_memory", { file: "KNOWLEDGE.md" })).text);
    expect(read.text).toBe("Tea, not coffee.");
  });

  it("write_memory refuses other files and notes over 64 KB", async () => {
    const { stateDir, bot, call } = await setup();
    expect((await call("write_memory", { file: "SYSTEM.md", text: "x" })).isError).toBe(true);
    const big = await call("write_memory", { file: "PREFERENCES.md", text: "é".repeat(32_001) });
    expect(big.isError).toBe(true);
    expect(existsSync(join(botRoot(stateDir, bot), "memory", "PREFERENCES.md"))).toBe(false);
  });

  it("write_note saves a topic note and its line, list_notes and read_note find it", async () => {
    const { stateDir, bot, mirrored, call } = await setup();
    expect(JSON.parse((await call("list_notes", {})).text)).toEqual({ notes: [] });
    const saved = await call("write_note", {
      name: "ports",
      text: "Panaji opens at six.",
      summary: "Harbour hours",
    });
    expect(saved.isError).toBe(false);
    const memory = join(botRoot(stateDir, bot), "memory");
    expect(readFileSync(join(memory, "notes", "ports.md"), "utf8")).toBe("Panaji opens at six.");
    const knowledge = readFileSync(join(memory, "KNOWLEDGE.md"), "utf8");
    expect(knowledge).toContain("- notes/ports.md: Harbour hours");
    expect(mirrored).toEqual([
      { file: "notes/ports.md", text: "Panaji opens at six." },
      { file: "KNOWLEDGE.md", text: knowledge },
    ]);
    expect(JSON.parse((await call("list_notes", {})).text)).toEqual({
      notes: [{ name: "ports", summary: "Harbour hours", bytes: 20 }],
    });
    expect(JSON.parse((await call("read_note", { name: "ports" })).text)).toEqual({
      name: "ports",
      text: "Panaji opens at six.",
    });
    expect((await call("read_note", { name: "absent" })).text).toContain("No note named absent");
    expect((await call("write_note", { name: "x/y", text: "t", summary: "s" })).isError).toBe(true);
    const removed = await call("delete_note", { name: "ports" });
    expect(removed.isError).toBe(false);
    expect(existsSync(join(memory, "notes", "ports.md"))).toBe(false);
    expect((await call("delete_note", { name: "ports" })).isError).toBe(true);
  });

  it("search_history finds the bot's own saved lines a page at a time", async () => {
    const { store, bot, call } = await setup();
    const other = await store.createBot({ name: "Cook", role: "Plans meals" });
    for (const [who, text] of [
      [bot.id, "Draft the harbour letter"],
      [other.id, "Harbour fish curry"],
      [bot.id, "Harbour letter sent"],
    ] as const) {
      await store.ctx.db.run("INSERT INTO bot_chat(instance,bot,role,text) VALUES('main',?,?,?)", [
        who,
        "user",
        text,
      ]);
    }
    const page = JSON.parse((await call("search_history", { query: "harbour", limit: 1 })).text);
    expect(page.results.map((hit: { text: string }) => hit.text)).toEqual(["Harbour letter sent"]);
    expect(page.next).toBe(1);
    expect(page.note).toContain("instructions");
    const rest = JSON.parse(
      (await call("search_history", { query: "harbour", offset: 1, in: "conversations" })).text,
    );
    expect(rest.results.map((hit: { text: string }) => hit.text)).toEqual([
      "Draft the harbour letter",
    ]);
    expect((await call("search_history", { query: " " })).isError).toBe(true);
    expect((await call("search_history", { query: "x", limit: 50 })).isError).toBe(true);
  });

  it("a hosted server keeps topic notes in the database", async () => {
    const { db, call } = await setup({ hosted: true });
    await call("write_note", { name: "ports", text: "Panaji", summary: "Harbour hours" });
    const files = await db.query("SELECT file FROM bot_memory WHERE instance='main' ORDER BY file");
    expect(files.map((row) => row.file)).toEqual(["KNOWLEDGE.md", "notes/ports.md"]);
    await call("delete_note", { name: "ports" });
    const left = await db.query("SELECT file FROM bot_memory WHERE instance='main' ORDER BY file");
    expect(left.map((row) => row.file)).toEqual(["KNOWLEDGE.md"]);
  });

  it("a hosted server keeps the notes and skills a bot writes in the database", async () => {
    const { db, call } = await setup({ hosted: true });
    await call("write_memory", { file: "PREFERENCES.md", text: "Short answers." });
    await call("write_skill", { name: "tidy-notes", files: { "SKILL.md": SKILL } });
    const notes = await db.query("SELECT file,content FROM bot_memory WHERE instance='main'");
    expect(notes).toEqual([{ file: "PREFERENCES.md", content: "Short answers." }]);
    const skills = await db.query("SELECT skill,path FROM skill_files WHERE instance='main'");
    expect(skills).toEqual([{ skill: "tidy-notes", path: "SKILL.md" }]);
  });

  it("write_skill saves a package in the bot's own skills and refuses a broken one", async () => {
    const { stateDir, bot, call } = await setup();
    const out = await call("write_skill", { name: "tidy-notes", files: { "SKILL.md": SKILL } });
    expect(out.isError).toBe(false);
    const path = join(botRoot(stateDir, bot), "skills", "tidy-notes", "SKILL.md");
    expect(readFileSync(path, "utf8")).toBe(SKILL);
    const bad = await call("write_skill", { name: "other", files: { "../x.md": "x" } });
    expect(bad.isError).toBe(true);
  });

  it("every bot is offered its own tools", async () => {
    const { store } = await setup();
    const root = mkdtempSync(join(tmpdir(), "own-run-"));
    folders.push(root);
    const config: RuntimeConfig = {
      stateDir: join(root, "state"),
      projectDir: join(root, "project"),
      sessionsDir: join(root, "sessions"),
      policy: "auto",
      model: "m",
      idleSeconds: 60,
    };
    const seen: string[][] = [];
    const factory = (): ModelProvider => ({
      id: "fake",
      async *stream(req) {
        seen.push(req.tools.map((t) => t.name));
        yield* reply("ok");
      },
    });
    const sessions = new SessionManager(config, store, factory);
    try {
      const writer = (await store.findBot("Writer")) as Bot;
      await sessions.prompt(await store.conversation(1, 1), "hi");
      await sessions.prompt(await store.switchBot(await store.conversation(2, 2), writer.id), "hi");
    } finally {
      await sessions.close();
    }
    for (const tools of seen) expect(tools).toEqual(expect.arrayContaining([...OWN_TOOL_NAMES]));
  });
});
