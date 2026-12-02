import { afterEach, describe, expect, it } from "vitest";
import { recordChat } from "../../src/bots/profiles.ts";
import { answerOwnCall } from "../../src/runtime/ownTools.ts";
import { backends } from "../support/fakeD1.ts";
import { gated, Harness } from "./support.ts";

describe.each(backends)("%s backend: notes and the nightly tidy-up", (kind) => {
  let h: Harness;
  afterEach(async () => {
    await h.close();
  });

  it("switches a bot's tidy-up on and off", async () => {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([]));
    const { call } = h.app(gateway);
    const ada = await gateway.store.createBot({ name: "Ada", role: "Reads papers" });
    const view = async () => (await call(`/api/bots/${ada.id}/tidy`)).json();
    expect(await view()).toEqual({ enabled: false, lastRun: null, lastStatus: null });
    const on = await call(`/api/bots/${ada.id}/tidy`, { method: "PUT", json: { enabled: true } });
    expect(await on.json()).toEqual({ enabled: true, lastRun: null, lastStatus: null });
    expect((await view()).enabled).toBe(true);
    await call(`/api/bots/${ada.id}/tidy`, { method: "PUT", json: { enabled: false } });
    expect((await view()).enabled).toBe(false);
    for (const json of [{}, { enabled: "yes" }, { enabled: true, extra: 1 }]) {
      expect((await call(`/api/bots/${ada.id}/tidy`, { method: "PUT", json })).status).toBe(400);
    }
    expect((await call("/api/bots/missing/tidy")).status).toBe(404);
  });

  for (const hosted of [false, true]) {
    it(`lists and reads a bot's topic notes${hosted ? " kept in the database" : ""}`, async () => {
      h = new Harness(kind);
      const gateway = await h.gateway(gated([]), { hosted });
      const { call } = h.app(gateway);
      const ada = await gateway.store.createBot({ name: "Ada", role: "Reads papers" });
      expect(await (await call(`/api/bots/${ada.id}/notes`)).json()).toEqual([]);
      await answerOwnCall(
        {
          store: gateway.store,
          bot: ada,
          stateDir: gateway.runtime.stateDir,
          folders: gateway.folders,
        },
        {
          id: "c1",
          name: "write_note",
          input: { name: "ports", text: "Panaji opens at six.", summary: "Harbour hours" },
        },
      );
      expect(await (await call(`/api/bots/${ada.id}/notes`)).json()).toEqual([
        { name: "ports", summary: "Harbour hours", bytes: 20 },
      ]);
      expect(await (await call(`/api/bots/${ada.id}/notes/ports`)).json()).toEqual({
        name: "ports",
        text: "Panaji opens at six.",
      });
      expect((await call(`/api/bots/${ada.id}/notes/absent`)).status).toBe(404);
      expect((await call(`/api/bots/${ada.id}/notes/Bad%20Name`)).status).toBe(404);
    });
  }

  it("hides temporary bots", async () => {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([]));
    const { call } = h.app(gateway);
    const temp = await gateway.store.createBot({ name: "Temp", role: "r", temporary: true });
    await recordChat(gateway.store, temp.id, "user", "hi");
    expect((await call(`/api/bots/${temp.id}/notes`)).status).toBe(404);
    expect((await call(`/api/bots/${temp.id}/tidy`)).status).toBe(404);
  });
});
