import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GoogleLogin } from "../../src/accounts/google.ts";
import { AccountModels } from "../../src/accounts/models.ts";
import { type Account, AccountStore } from "../../src/accounts/store.ts";
import type { ModelProvider } from "../../src/agent/providers/types.ts";
import type { Database } from "../../src/db/database.ts";
import { ensureSchema } from "../../src/db/schema.ts";
import { AccountGateways } from "../../src/web/accounts.ts";
import { createApp } from "../../src/web/app.ts";
import { KEY } from "../support/accounts.ts";
import { backends, database } from "../support/fakeD1.ts";
import { type FakeProvider, fakeProvider } from "../support/fakeProvider.ts";
import { gated, Harness, readEvents, reply, toolCall } from "./support.ts";

const ORIGIN = "http://localhost:8765";
const VALUE = "tok-value-never-shown-1234";

const finished = (records: Record<string, unknown>[]) =>
  records.some((r) => r.type === "run_finished");

describe.each(backends)("%s backend", (kind) => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setup(provider: ModelProvider, approvalSeconds = 60) {
    const { db } = database(kind);
    cleanups.push(() => db.close());
    const root = mkdtempSync(join(tmpdir(), "secrets-web-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    await ensureSchema(db);
    const store = await AccountStore.open(db, "realm", KEY);
    const login = new GoogleLogin(store, {
      origin: ORIGIN,
      clientId: "client",
      clientSecret: "secret",
      emails: ["alice@example.test", "bob@example.test"],
      domains: [],
    });
    const gateways = new AccountGateways({
      store,
      login,
      stateDir: root,
      hosted: kind === "d1",
      db: db as Database,
      policy: "auto",
      model: "m",
      idleSeconds: 60,
      approvalSeconds,
      fixed: () => provider,
    });
    cleanups.push(() => gateways.close());
    const handler = createApp({
      auth: {
        mode: "google",
        login,
        models: new AccountModels(store),
        gateway: (account) => gateways.gateway(account),
      },
    });
    const session = (name: string) => store.signIn(`${name}-s`, `${name}@example.test`, null);
    const call = (path: string, token: string, init: { method?: string; json?: unknown } = {}) => {
      const headers = new Headers({ host: "localhost:8765", cookie: `gateway_session=${token}` });
      if (init.method && init.method !== "GET") headers.set("origin", ORIGIN);
      return handler(
        new Request(`${ORIGIN}${path}`, {
          method: init.method ?? "GET",
          headers,
          ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
        }),
      );
    };
    const chiefOf = async (token: string) => {
      const bots = (await (await call("/api/bots", token)).json()) as {
        id: string;
        chief: boolean;
      }[];
      return bots.find((b) => b.chief)?.id as string;
    };
    const gatewayOf = async (token: string) =>
      gateways.gateway((await store.session(token)) as Account);
    return { call, session, chiefOf, gatewayOf };
  }

  it("asks for a secret, takes it from the person and gives it only to commands", async () => {
    const provider = gated([
      toolCall("request_secret", { name: "SERVICE_TOKEN", reason: "To call the service" }, "c1"),
      toolCall("Bash", { command: 'echo "token is $SERVICE_TOKEN"' }, "c2"),
      reply("done"),
    ]);
    const { call, session, chiefOf } = await setup(provider);
    const alice = await session("alice");
    const chief = await chiefOf(alice);
    const created = await call("/api/runs", alice, { method: "POST", json: { text: "work" } });
    const { id } = (await created.json()) as { id: string };
    const asked = await readEvents(await call(`/api/runs/${id}/events`, alice), (r) =>
      r.some((e) => e.type === "secret_requested"),
    );
    expect(asked.find((e) => e.type === "secret_requested")).toMatchObject({
      id: "c1",
      bot: chief,
      name: "SERVICE_TOKEN",
      reason: "To call the service",
    });

    const saved = await call(`/api/bots/${chief}/secrets/SERVICE_TOKEN`, alice, {
      method: "PUT",
      json: { value: VALUE },
    });
    expect(await saved.json()).toEqual({ names: ["SERVICE_TOKEN"] });
    const records = await readEvents(await call(`/api/runs/${id}/events`, alice), finished);
    expect(records.find((e) => e.type === "secret_resolved")).toMatchObject({
      id: "c1",
      name: "SERVICE_TOKEN",
      given: true,
    });
    expect(records.at(-1)).toMatchObject({ status: "completed", answer: "done" });
    // The command had the value; the model only ever saw a marker in its place.
    const seen = JSON.stringify(provider.requests);
    expect(seen).toContain("token is [SERVICE_TOKEN hidden]");
    expect(seen).not.toContain(VALUE);
    expect(JSON.stringify(records)).not.toContain(VALUE);
    const listed = await call(`/api/bots/${chief}/secrets`, alice);
    expect(await listed.text()).not.toContain(VALUE);
  });

  it("lists, refuses and removes secrets, each account seeing only its own", async () => {
    const { call, session, chiefOf } = await setup(gated([]));
    const alice = await session("alice");
    const chief = await chiefOf(alice);
    const path = `/api/bots/${chief}/secrets`;
    expect(await (await call(path, alice)).json()).toEqual({ names: [] });
    const put = (name: string, json: unknown) =>
      call(`${path}/${name}`, alice, { method: "PUT", json });
    expect((await put("PATH", { value: "x" })).status).toBe(400);
    expect((await put("lower", { value: "x" })).status).toBe(400);
    expect((await put("GOOD", { value: "" })).status).toBe(400);
    expect((await put("GOOD", { value: "x", extra: 1 })).status).toBe(400);
    expect((await put("GOOD", { value: VALUE })).status).toBe(200);
    expect((await call("/api/bots/nobody/secrets", alice)).status).toBe(404);

    const bob = await session("bob");
    expect((await call(path, bob)).status).toBe(404);
    expect((await call(`${path}/GOOD`, bob, { method: "DELETE" })).status).toBe(404);

    const removed = await call(`${path}/GOOD`, alice, { method: "DELETE" });
    expect(await removed.json()).toEqual({ names: [] });
    expect((await call(`${path}/GOOD`, alice, { method: "DELETE" })).status).toBe(404);
  });

  it("tells the bot when no value comes in time", async () => {
    const provider = gated([
      toolCall("request_secret", { name: "LATE_TOKEN", reason: "Needed for the export" }),
      reply("carried on"),
    ]);
    const { call, session } = await setup(provider, 1);
    const alice = await session("alice");
    const created = await call("/api/runs", alice, { method: "POST", json: { text: "work" } });
    const { id } = (await created.json()) as { id: string };
    const records = await readEvents(await call(`/api/runs/${id}/events`, alice), finished);
    expect(records.find((e) => e.type === "secret_resolved")).toMatchObject({ given: false });
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain("No value for LATE_TOKEN");
  });

  it("offers no secret requests in scheduled runs", async () => {
    const provider: FakeProvider = fakeProvider([reply("ran"), reply("ran")]);
    const { session, gatewayOf } = await setup(provider);
    const gateway = await gatewayOf(await session("alice"));
    const chief = await gateway.store.chief();
    const route = await gateway.journal.route(gateway.actor, null);
    const signal = new AbortController().signal;
    await gateway.sessions.background(route, chief, "nightly", {
      readOnly: false,
      signal,
      unattended: true,
      detached: true,
    });
    await gateway.sessions.background(route, chief, "by hand", {
      readOnly: false,
      signal,
      detached: true,
    });
    const offered = provider.requests.map((r) => r.tools.map((t) => t.name));
    expect(offered[0]).not.toContain("request_secret");
    expect(offered[1]).toContain("request_secret");
  });
});

describe.each(backends)("%s backend, token mode", (kind) => {
  let h: Harness;
  afterEach(async () => {
    await h.close();
  });

  it("has no secrets to list or ask for", async () => {
    h = new Harness(kind);
    const provider = gated([reply("ok")]);
    const gateway = await h.gateway(provider);
    const { call } = h.app(gateway);
    const chief = await gateway.store.chief();
    expect((await call(`/api/bots/${chief.id}/secrets`)).status).toBe(404);
    await call("/api/runs", { method: "POST", json: { text: "go" } });
    await gateway.dispatcher.idle();
    expect(provider.requests[0]?.tools.map((t) => t.name)).not.toContain("request_secret");
  });
});
