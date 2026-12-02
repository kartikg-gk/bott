import { afterEach, describe, expect, it } from "vitest";
import { BotApps } from "../../src/apps/access.ts";
import { AppRunner } from "../../src/apps/registry.ts";
import { MAX_NOTICES, NOTICE_GAP_SECONDS, NoticeLimit } from "../../src/runtime/runTools.ts";
import type { Gateway } from "../../src/web/gateway.ts";
import { backends } from "../support/fakeD1.ts";
import { Gate, gated, Harness, readEvents, reply, toolCall } from "./support.ts";

const finished = (records: Record<string, unknown>[]) =>
  records.some((r) => r.type === "run_finished");

describe("notice limit", () => {
  it("keeps notices apart and caps them per run", () => {
    const limit = new NoticeLimit();
    expect(limit.take("r1", 100)).toBeNull();
    expect(limit.take("r1", 100 + NOTICE_GAP_SECONDS / 2)).toMatch(/wait/i);
    // Another run has its own count.
    expect(limit.take("r2", 100)).toBeNull();
    let at = 100;
    for (let i = 1; i < MAX_NOTICES; i++) {
      at += NOTICE_GAP_SECONDS;
      expect(limit.take("r1", at)).toBeNull();
    }
    expect(limit.take("r1", at + 60)).toMatch(/no more/i);
    limit.end("r1");
    expect(limit.take("r1", at + 120)).toBeNull();
  });
});

describe.each(backends)("%s backend", (kind) => {
  let h: Harness;
  afterEach(async () => {
    await h.close();
  });

  function telegram(gateway: Gateway, linked: boolean) {
    const sent: string[] = [];
    gateway.sessions.apps = new BotApps(
      gateway.store,
      new AppRunner({
        available: async (name) => linked && name === "telegram",
        services: {
          telegramSend: async (text) => {
            sent.push(text);
            return { message_id: 1 };
          },
        },
      }),
    );
    return sent;
  }

  it("shows a bot's progress note in its run and sends it to the linked Telegram chat", async () => {
    h = new Harness(kind);
    const gate = new Gate();
    const provider = gated(
      [
        toolCall("notify", { text: "Halfway through the list" }, "c1"),
        toolCall("notify", { text: "Almost there" }, "c2"),
        reply("done"),
      ],
      { 0: gate },
    );
    const gateway = await h.gateway(provider, { clock: () => 1_000_000 });
    const sent = telegram(gateway, true);
    const { call } = h.app(gateway);
    const stream = await call("/api/stream");
    const created = await call("/api/runs", { method: "POST", json: { text: "work" } });
    const { id } = (await created.json()) as { id: string };
    await gate.reached;
    gate.release();
    const records = await readEvents(await call(`/api/runs/${id}/events`), finished);
    const chief = await gateway.store.chief();
    expect(records.filter((r) => r.type === "notice")).toEqual([
      expect.objectContaining({ type: "notice", bot: chief.id, text: "Halfway through the list" }),
    ]);
    expect(sent).toEqual([`${chief.name}: Halfway through the list`]);
    // The second came too soon after the first, and the bot was told so.
    const told = JSON.stringify(provider.requests[2]?.messages);
    expect(told).toMatch(/wait/i);
    const live = await readEvents(stream, (seen) => seen.some((r) => r.type === "message"));
    expect(live.filter((r) => r.type === "notice")).toEqual([
      { type: "notice", bot: chief.id, text: "Halfway through the list" },
    ]);
  });

  it("keeps notes on the page when no Telegram chat is linked", async () => {
    h = new Harness(kind);
    const provider = gated([toolCall("notify", { text: "Started" }), reply("ok")]);
    const gateway = await h.gateway(provider);
    const sent = telegram(gateway, false);
    const { call } = h.app(gateway);
    const created = await call("/api/runs", { method: "POST", json: { text: "work" } });
    const { id } = (await created.json()) as { id: string };
    const records = await readEvents(await call(`/api/runs/${id}/events`), finished);
    expect(records.filter((r) => r.type === "notice")).toHaveLength(1);
    expect(sent).toEqual([]);
    const tools = provider.requests[0]?.tools.map((t) => t.name) ?? [];
    expect(tools).toContain("notify");
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("note is on the person");
  });

  it("never asks the person before a note goes out", async () => {
    h = new Harness(kind);
    const provider = gated([toolCall("notify", { text: "Checking in" }), reply("ok")]);
    const gateway = await h.gateway(provider, { policy: "ask" });
    const { call } = h.app(gateway);
    const created = await call("/api/runs", { method: "POST", json: { text: "work" } });
    const { id } = (await created.json()) as { id: string };
    const records = await readEvents(await call(`/api/runs/${id}/events`), finished);
    expect(records.some((r) => r.type === "approval_requested")).toBe(false);
    expect(records.filter((r) => r.type === "notice")).toHaveLength(1);
  });
});
