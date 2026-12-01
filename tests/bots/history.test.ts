import { afterEach, describe, expect, it } from "vitest";
import { HISTORY_CAP, searchHistory } from "../../src/bots/history.ts";
import { recordChat } from "../../src/bots/profiles.ts";
import type { Database } from "../../src/db/database.ts";
import { Store } from "../../src/store/store.ts";
import { type Backend, backends, database } from "../support/fakeD1.ts";

describe.each(backends)("%s backend", (kind: Backend) => {
  const open: Database[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((db) => db.close()));
  });

  async function setup() {
    const { db } = database(kind);
    open.push(db);
    const store = await Store.open(db, "main", { clock: () => 1_800_000_000 });
    const bot = await store.createBot({ name: "Pilot", role: "Plans sailing trips" });
    const other = await store.createBot({ name: "Cook", role: "Plans meals" });
    return { db, store, bot, other };
  }

  async function task(db: Database, bot: string, goal: string, answer: string, finished: number) {
    await db.run(
      "INSERT INTO tasks(instance,chat,user,actor,thread,bot,goal,policy,follow_up,status,answer," +
        "created,finished) VALUES('main',1,1,1,0,?,?,'auto',0,'completed',?,?,?)",
      [bot, goal, answer, finished - 10, finished],
    );
  }

  it("finds the bot's own conversations and run results by every keyword", async () => {
    const { db, store, bot, other } = await setup();
    await recordChat(store, bot.id, "user", "Plan a trip to Panaji harbour");
    await recordChat(store, bot.id, "assistant", "Panaji harbour opens at six");
    await recordChat(store, bot.id, "user", "What about Kochi?");
    await recordChat(store, other.id, "user", "Panaji harbour fish curry");
    await task(db, bot.id, "Check harbour fees", "Panaji charges 40 a night", 1_700_000_100);
    await task(db, other.id, "Panaji harbour market", "Fish at dawn", 1_700_000_200);
    await db.run(
      "INSERT INTO delegations(instance,route,bot,task,status,answer,created,finished) " +
        "VALUES('main',1,?,'Tide table for PANAJI harbour','completed','High at noon',1,1700000300)",
      [bot.id],
    );
    const found = await searchHistory(store.ctx, bot.id, { query: "panaji  Harbour" });
    expect(found.results.map((r) => [r.source, r.kind])).toEqual([
      ["conversation", "assistant"],
      ["conversation", "user"],
      ["delegation", "completed"],
      ["task", "completed"],
    ]);
    expect(found.results[0]?.text).toBe("Panaji harbour opens at six");
    expect(found.results[2]).toMatchObject({
      at: 1_700_000_300,
      text: "Tide table for PANAJI harbour\nAnswer: High at noon",
    });
    expect(found.next).toBeNull();
    const runs = await searchHistory(store.ctx, bot.id, { query: "panaji", in: "runs" });
    expect(runs.results.map((r) => r.source)).toEqual(["delegation", "task"]);
    const chats = await searchHistory(store.ctx, bot.id, { query: "kochi", in: "conversations" });
    expect(chats.results.map((r) => r.text)).toEqual(["What about Kochi?"]);
  });

  it("reads LIKE wildcards in the query as plain characters", async () => {
    const { store, bot } = await setup();
    await recordChat(store, bot.id, "user", "Discount is 50% off");
    await recordChat(store, bot.id, "user", "Discount is 50 off");
    await recordChat(store, bot.id, "user", "snake_case name");
    await recordChat(store, bot.id, "user", "snakeXcase name");
    const percent = await searchHistory(store.ctx, bot.id, { query: "50%" });
    expect(percent.results.map((r) => r.text)).toEqual(["Discount is 50% off"]);
    const under = await searchHistory(store.ctx, bot.id, { query: "snake_case" });
    expect(under.results.map((r) => r.text)).toEqual(["snake_case name"]);
  });

  it("pages through matches and stops at the cap", async () => {
    const { store, bot } = await setup();
    for (let i = 0; i < HISTORY_CAP + 5; i++) await recordChat(store, bot.id, "user", `buoy ${i}`);
    const first = await searchHistory(store.ctx, bot.id, { query: "buoy", limit: 3 });
    expect(first.results.map((r) => r.text)).toEqual(["buoy 204", "buoy 203", "buoy 202"]);
    expect(first.next).toBe(3);
    const second = await searchHistory(store.ctx, bot.id, { query: "buoy", limit: 3, offset: 3 });
    expect(second.results.map((r) => r.text)).toEqual(["buoy 201", "buoy 200", "buoy 199"]);
    const last = await searchHistory(store.ctx, bot.id, {
      query: "buoy",
      limit: 20,
      offset: HISTORY_CAP - 20,
    });
    expect(last.results).toHaveLength(20);
    expect(last.next).toBeNull();
    expect(last.capped).toBe(true);
  });

  it("cuts long text to a window around the first match", async () => {
    const { store, bot } = await setup();
    await recordChat(store, bot.id, "assistant", `${"a ".repeat(400)}anchor${" b".repeat(400)}`);
    const [hit] = (await searchHistory(store.ctx, bot.id, { query: "anchor" })).results;
    expect(hit?.text.length).toBeLessThanOrEqual(402);
    expect(hit?.text).toContain("anchor");
    expect(hit?.text.startsWith("…")).toBe(true);
    expect(hit?.text.endsWith("…")).toBe(true);
  });

  it("refuses a query with no words", async () => {
    const { store, bot } = await setup();
    await expect(searchHistory(store.ctx, bot.id, { query: "   " })).rejects.toThrow(/word/);
  });
});
