import { afterEach, describe, expect, it } from "vitest";
import { BotApps } from "../../src/apps/access.ts";
import { AppRunner } from "../../src/apps/registry.ts";
import { MAX_WATCHERS } from "../../src/watch/store.ts";
import { backends } from "../support/fakeD1.ts";
import { fakeFetch } from "../support/fakeFetch.ts";
import { gated, Harness } from "./support.ts";

type Json = Record<string, unknown>;

describe.each(backends)("%s backend", (kind) => {
  let h: Harness;
  afterEach(async () => {
    await h.close();
  });

  async function start(withApps = true) {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([]));
    if (withApps) {
      const runner = new AppRunner({
        fetch: fakeFetch({}),
        accessToken: async () => "token",
        available: async (app) => app === "github",
      });
      gateway.sessions.apps = new BotApps(gateway.store, runner);
    }
    const chief = await gateway.store.chief();
    return { gateway, chief, call: h.app(gateway).call };
  }

  it("creates, lists and deletes a bot's watchers", async () => {
    const { gateway, chief, call } = await start();
    await gateway.store.setPlugin(chief.id, "github", true);
    const path = `/api/bots/${chief.id}/watchers`;
    const made = await call(path, {
      method: "POST",
      json: { kind: "github.issue", config: { repo: "acme/app" } },
    });
    expect(made.status).toBe(201);
    const watcher = (await made.json()) as Json;
    expect(watcher).toMatchObject({
      bot: chief.id,
      kind: "github.issue",
      app: "github",
      event: "github.issue",
      when: "on github.issue",
      config: { repo: "acme/app" },
      every: 300,
      failures: 0,
      lastError: null,
      ready: true,
    });
    expect(watcher).not.toHaveProperty("cursor");
    expect(watcher).not.toHaveProperty("actor");
    const second = (await (
      await call(path, {
        method: "POST",
        json: { kind: "gmail.message", config: { from: "ann@example.com" }, every: 600 },
      })
    ).json()) as Json;
    expect(second).toMatchObject({ event: "gmail.message", every: 600, ready: false });
    const again = (await (
      await call(path, { method: "POST", json: { kind: "github.issue", config: { repo: "a/b" } } })
    ).json()) as Json;
    expect(again.event).toBe("github.issue-2");
    const listed = (await (await call(path)).json()) as { kinds: Json[]; watchers: Json[] };
    expect(listed.kinds.map((k) => k.name)).toContain("calendar.starting");
    expect(listed.watchers.map((w) => w.id)).toEqual([watcher.id, second.id, again.id]);
    const gone = await call(`${path}/${watcher.id}`, { method: "DELETE" });
    expect(await gone.json()).toEqual({ deleted: watcher.id });
    expect((await call(`${path}/${watcher.id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("refuses unclear watchers, taken events and more than the limit", async () => {
    const { gateway, chief, call } = await start();
    const path = `/api/bots/${chief.id}/watchers`;
    const bad: Json[] = [
      { kind: "nothing" },
      { kind: "github.issue" },
      { kind: "github.issue", config: { repo: "../x" } },
      { kind: "calendar.starting", config: { minutes: 0 } },
      { kind: "gmail.message", event: "Bad Name" },
      { kind: "gmail.message", every: 5 },
      { kind: "gmail.message", extra: true },
    ];
    for (const json of bad) {
      expect((await call(path, { method: "POST", json })).status).toBe(400);
    }
    const first = await call(path, {
      method: "POST",
      json: { kind: "gmail.message", event: "mail" },
    });
    expect(first.status).toBe(201);
    const taken = await call(path, {
      method: "POST",
      json: { kind: "linear.issue", event: "mail" },
    });
    expect(taken.status).toBe(409);
    for (let i = 1; i < MAX_WATCHERS; i++) {
      await call(path, { method: "POST", json: { kind: "linear.issue" } });
    }
    const over = await call(path, { method: "POST", json: { kind: "linear.issue" } });
    expect(over.status).toBe(409);
    const temp = await gateway.store.createBot({ name: "T", role: "x", temporary: true });
    expect((await call(`/api/bots/${temp.id}/watchers`)).status).toBe(404);
  });

  it("deletes only the named bot's watcher", async () => {
    const { gateway, chief, call } = await start();
    const other = await gateway.store.createBot({ name: "Other", role: "x" });
    const made = (await (
      await call(`/api/bots/${chief.id}/watchers`, {
        method: "POST",
        json: { kind: "linear.issue" },
      })
    ).json()) as Json;
    const wrong = await call(`/api/bots/${other.id}/watchers/${made.id}`, { method: "DELETE" });
    expect(wrong.status).toBe(404);
  });

  it("answers 404 when the server has no connected apps", async () => {
    const { chief, call } = await start(false);
    expect((await call(`/api/bots/${chief.id}/watchers`)).status).toBe(404);
  });
});
