import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ModelProvider,
  ProviderRequest,
  StreamEvent,
} from "../../src/agent/providers/types.ts";
import { emptyUsage, type ModelEntry } from "../../src/agent/transcript.ts";
import { type Bot, botRoot } from "../../src/bots/bots.ts";
import { FolderMirror } from "../../src/bots/folders.ts";
import { recordChat } from "../../src/bots/profiles.ts";
import type { Database } from "../../src/db/database.ts";
import { type RuntimeConfig, SessionManager } from "../../src/runtime/sessions.ts";
import {
  NightlyTidy,
  nightStart,
  OVERFLOW_NOTE,
  setTidy,
  TIDY_TOOL_NAMES,
  tidyView,
} from "../../src/runtime/tidy.ts";
import { Store } from "../../src/store/store.ts";
import { type Backend, backends, database } from "../support/fakeD1.ts";

const DAY = 86_400;
/** 2027-01-15 00:00 UTC. */
const MIDNIGHT = 1_799_971_200;

function reply(blocks: ModelEntry["content"]): StreamEvent[] {
  return [
    { type: "start", model: "m" },
    {
      type: "end",
      entry: { role: "assistant", content: blocks, model: "m", usage: emptyUsage(), stop: "end" },
    },
  ];
}
const say = (text: string) => reply([{ type: "text", text }]);
const use = (id: string, name: string, input: unknown) =>
  reply([{ type: "call", id, name, input }]);

describe("night start", () => {
  it("is the latest tidy hour, in UTC, at or before the time", () => {
    expect(nightStart(MIDNIGHT + 3 * 3600, 3)).toBe(MIDNIGHT + 3 * 3600);
    expect(nightStart(MIDNIGHT + 2 * 3600, 3)).toBe(MIDNIGHT + 3 * 3600 - DAY);
    expect(nightStart(MIDNIGHT + 23 * 3600, 3)).toBe(MIDNIGHT + 3 * 3600);
  });
});

describe.each(backends)("%s backend", (kind: Backend) => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function setup(opts: { hosted?: boolean; script?: StreamEvent[][]; budget?: number } = {}) {
    const { db } = database(kind);
    cleanups.push(() => db.close());
    let now = MIDNIGHT + 1 * 3600;
    const store = await Store.open(db, "main", { clock: () => now });
    const root = mkdtempSync(join(tmpdir(), "tidy-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const config: RuntimeConfig = {
      stateDir: join(root, "state"),
      projectDir: join(root, "project"),
      sessionsDir: null,
      policy: "ask",
      model: "account-model",
      idleSeconds: 60,
    };
    const script = opts.script ?? [];
    const requests: ProviderRequest[] = [];
    const factory = (): ModelProvider => ({
      id: "fake",
      async *stream(req) {
        requests.push(req);
        const next = script.shift();
        if (!next) throw new Error("no scripted reply left");
        yield* next;
      },
    });
    const sessions = new SessionManager(config, store, factory);
    cleanups.push(() => sessions.close());
    const folders = new FolderMirror(store, config.stateDir, opts.hosted === true);
    const bot = await store.createBot({ name: "Pilot", role: "Plans sailing trips" });
    const tidy = new NightlyTidy({
      store,
      sessions,
      stateDir: config.stateDir,
      folders,
      hour: 3,
      ...(opts.budget === undefined ? {} : { budget: opts.budget }),
    });
    const memory = join(botRoot(config.stateDir, bot), "memory");
    const file = (name: string) => {
      const path = join(memory, name);
      return existsSync(path) ? readFileSync(path, "utf8") : null;
    };
    const seed = (name: string, text: string) => {
      mkdirSync(join(memory, "notes"), { recursive: true });
      writeFileSync(join(memory, name), text);
    };
    return {
      db: db as Database,
      store,
      sessions,
      tidy,
      bot,
      requests,
      script,
      file,
      seed,
      folders,
      setNow: (value: number) => {
        now = value;
      },
    };
  }

  it("is off by default and switched per bot", async () => {
    const { store, bot } = await setup();
    expect(await tidyView(store.ctx, bot.id)).toEqual({
      enabled: false,
      lastRun: null,
      lastStatus: null,
    });
    expect(await setTidy(store.ctx, bot.id, true)).toMatchObject({ enabled: true });
    expect((await tidyView(store.ctx, bot.id)).enabled).toBe(true);
    await setTidy(store.ctx, bot.id, false);
    expect((await tidyView(store.ctx, bot.id)).enabled).toBe(false);
  });

  it("is due once a night after it was switched on, and not for other bots", async () => {
    const { store, tidy, bot, setNow } = await setup();
    await store.createBot({ name: "Cook", role: "Plans meals" });
    expect(await tidy.due()).toEqual([]);
    await setTidy(store.ctx, bot.id, true);
    // Switched on at 01:00; the night starts at 03:00.
    expect(await tidy.due()).toEqual([]);
    setNow(MIDNIGHT + 3 * 3600 + 5);
    expect((await tidy.due()).map((b) => b.id)).toEqual([bot.id]);
    const outcome = await tidy.run(bot);
    expect(outcome.status).toBe("nothing_new");
    expect(await tidy.due()).toEqual([]);
    setNow(MIDNIGHT + DAY + 3 * 3600);
    expect((await tidy.due()).map((b) => b.id)).toEqual([bot.id]);
  });

  it("skips the model when nothing is new and the files fit", async () => {
    const { store, tidy, bot, requests } = await setup();
    await setTidy(store.ctx, bot.id, true);
    expect((await tidy.run(bot)).status).toBe("nothing_new");
    expect(requests).toEqual([]);
    expect(await tidyView(store.ctx, bot.id)).toMatchObject({ lastStatus: "nothing_new" });
  });

  it("reviews what is new with only note tools and saves notes without asking", async () => {
    const { store, tidy, bot, requests, file } = await setup({
      script: [
        use("c1", "write_note", {
          name: "harbours",
          text: "Panaji opens at six.",
          summary: "Harbour opening hours",
        }),
        use("c2", "write_knowledge", { text: "# Knowledge\nThe person sails a dhow.\n" }),
        say("Added a harbour note."),
      ],
    });
    await setTidy(store.ctx, bot.id, true);
    await recordChat(store, bot.id, "user", "Panaji harbour opens at six, remember that");
    await recordChat(store, bot.id, "assistant", "Noted.");
    const outcome = await tidy.run(bot);
    expect(outcome).toMatchObject({ status: "completed", summary: "Added a harbour note." });
    const first = requests[0] as ProviderRequest;
    expect(first.model).toBe("account-model");
    expect(first.tools.map((t) => t.name).sort()).toEqual([...TIDY_TOOL_NAMES].sort());
    const prompt = JSON.stringify(first.messages);
    expect(prompt).toContain("Panaji harbour opens at six, remember that");
    expect(file("notes/harbours.md")).toBe("Panaji opens at six.");
    // The model's rewrite dropped the note's line; it is put back.
    expect(file("KNOWLEDGE.md")).toBe(
      "# Knowledge\nThe person sails a dhow.\n\n## Notes\n- notes/harbours.md: Harbour opening hours\n",
    );
    // No chat lines are left by the job, and what was read is not read again.
    const lines = await store.ctx.db.query("SELECT count(*) AS n FROM bot_chat");
    expect(Number(lines[0]?.n)).toBe(2);
    expect((await tidy.run(bot)).status).toBe("nothing_new");
  });

  it("changes PREFERENCES.md only for a preference the person stated", async () => {
    const { store, tidy, bot, requests, file, seed } = await setup({
      script: [
        use("c1", "write_preferences", {
          text: "# Preferences\nMetric units.",
          quote: "I like metric",
        }),
        use("c2", "write_preferences", {
          text: "# Preferences\nMetric units.",
          quote: "please always use  METRIC units",
        }),
        say("Saved one preference."),
      ],
    });
    seed("PREFERENCES.md", "# Preferences\n");
    await setTidy(store.ctx, bot.id, true);
    await recordChat(store, bot.id, "user", "Please always use metric units.");
    await recordChat(store, bot.id, "assistant", "I like metric too.");
    await tidy.run(bot);
    const results = JSON.stringify(requests[1]?.messages);
    expect(results).toContain("stated");
    expect(file("PREFERENCES.md")).toBe("# Preferences\nMetric units.");
  });

  it("asks the model to move detail into notes when the files are over budget", async () => {
    const big = `# Knowledge\n${"Long fact about tides and harbours.\n".repeat(20)}`;
    const { store, tidy, bot, requests, file, seed } = await setup({
      budget: 400,
      script: [
        say("Nothing to add."),
        use("c1", "write_note", { name: "tides", text: big, summary: "Tide facts" }),
        use("c2", "write_knowledge", { text: "# Knowledge\nSee notes.\n" }),
        say("Moved tide detail into a note."),
      ],
    });
    seed("KNOWLEDGE.md", big);
    await setTidy(store.ctx, bot.id, true);
    const outcome = await tidy.run(bot);
    expect(outcome.status).toBe("completed");
    expect(JSON.stringify(requests[1]?.messages)).toContain("budget");
    expect(file("KNOWLEDGE.md")).toBe(
      "# Knowledge\nSee notes.\n\n## Notes\n- notes/tides.md: Tide facts\n",
    );
  });

  it("moves detail into a note itself when the model leaves the files over budget", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `Fact number ${i} about the harbour.`);
    const big = `# Knowledge\n${lines.join("\n")}\n`;
    const { store, tidy, bot, file, seed } = await setup({
      budget: 300,
      script: [say("Done."), say("Still done."), say("Really done.")],
    });
    seed("KNOWLEDGE.md", big);
    seed("PREFERENCES.md", "# Preferences\n");
    await setTidy(store.ctx, bot.id, true);
    const outcome = await tidy.run(bot);
    expect(outcome.status).toBe("completed");
    const knowledge = file("KNOWLEDGE.md") as string;
    const preferences = file("PREFERENCES.md") as string;
    expect(knowledge.length + preferences.length).toBeLessThanOrEqual(300);
    expect(knowledge).toContain(`- notes/${OVERFLOW_NOTE}.md:`);
    expect(knowledge).toContain("Fact number 0 about the harbour.");
    const moved = file(`notes/${OVERFLOW_NOTE}.md`) as string;
    expect(moved).toContain("Fact number 29 about the harbour.");
    for (const line of lines) expect(`${knowledge}\n${moved}`).toContain(line);
  });

  it("keeps hosted notes in the database and records a failed run", async () => {
    const { store, tidy, bot, db, script } = await setup({
      hosted: true,
      script: [
        use("c1", "write_note", { name: "harbours", text: "Panaji", summary: "Harbours" }),
        say("Saved."),
      ],
    });
    await setTidy(store.ctx, bot.id, true);
    await recordChat(store, bot.id, "user", "Panaji harbour");
    expect((await tidy.run(bot)).status).toBe("completed");
    const files = await db.query(
      "SELECT file FROM bot_memory WHERE instance='main' AND file LIKE 'notes/%'",
    );
    expect(files.map((row) => row.file)).toEqual(["notes/harbours.md"]);
    await recordChat(store, bot.id, "user", "Another line");
    script.push([{ type: "error", message: "provider down" }]);
    expect((await tidy.run(bot)).status).toBe("failed");
    expect(await tidyView(store.ctx, bot.id)).toMatchObject({ lastStatus: "failed" });
  });

  it("waits for a bot that is busy and refuses a removed or switched-off one", async () => {
    const { store, tidy, bot } = await setup();
    await setTidy(store.ctx, bot.id, true);
    await recordChat(store, bot.id, "user", "Something new to tidy");
    await store.ctx.db.run("INSERT INTO leases VALUES(?,?,?)", [`bot-${bot.id}`, "other", 9e12]);
    expect((await tidy.run(bot)).status).toBe("busy");
    expect((await tidyView(store.ctx, bot.id)).lastStatus).toBeNull();
    await setTidy(store.ctx, bot.id, false);
    expect((await tidy.run(bot)).status).toBe("off");
    const gone: Bot = { ...bot, id: "missing" };
    expect((await tidy.run(gone)).status).toBe("off");
  });
});
