import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GoogleLogin } from "../../src/accounts/google.ts";
import { AccountModels } from "../../src/accounts/models.ts";
import { AccountStore } from "../../src/accounts/store.ts";
import type { ModelProvider, ProviderRequest } from "../../src/agent/providers/types.ts";
import { ComputerKeys } from "../../src/computers/keys.ts";
import { computerSettings } from "../../src/computers/settings.ts";
import type { Database } from "../../src/db/database.ts";
import { ensureSchema } from "../../src/db/schema.ts";
import { AccountGateways } from "../../src/web/accounts.ts";
import { createApp } from "../../src/web/app.ts";
import { KEY } from "../support/accounts.ts";
import { backends, database } from "../support/fakeD1.ts";
import { reply } from "./support.ts";

const ORIGIN = "http://localhost:8765";
const DAYTONA_KEY = "dtn_key_for_tests_0123456789";

describe.each(backends)("%s backend", (kind) => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setup() {
    const { db } = database(kind);
    cleanups.push(() => db.close());
    const root = mkdtempSync(join(tmpdir(), "computer-web-"));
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
    const checks: string[] = [];
    const keys = new ComputerKeys(store, {
      fetch: async (input) => {
        checks.push(String(input));
        return new Response('{"items":[]}', { status: 200 });
      },
    });
    const requests: ProviderRequest[] = [];
    const provider: ModelProvider = {
      id: "fake",
      async *stream(req) {
        requests.push(req);
        yield* reply("ok");
      },
    };
    const gateways = new AccountGateways({
      store,
      login,
      stateDir: root,
      hosted: kind === "d1",
      db: db as Database,
      policy: "auto",
      model: "m",
      idleSeconds: 60,
      computer: computerSettings({ executor: "daytona" }),
      fixed: () => provider,
      computerKeys: keys,
    });
    cleanups.push(() => gateways.close());
    const handler = createApp({
      auth: {
        mode: "google",
        login,
        models: new AccountModels(store),
        computer: keys,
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
    const run = async (token: string, text: string) => {
      const created = await call("/api/runs", token, { method: "POST", json: { text } });
      const { id } = (await created.json()) as { id: string };
      for (let tries = 0; tries < 200; tries++) {
        const got = (await (await call(`/api/runs/${id}`, token)).json()) as { status: string };
        if (got.status === "completed" || got.status === "failed") return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    return { call, session, checks, requests, run };
  }

  it("saves, shows and removes the account's Daytona key, and gives bots a computer with it", async () => {
    const { call, session, checks, requests, run } = await setup();
    const alice = await session("alice");
    expect(await (await call("/api/account/computer", alice)).json()).toEqual({
      saved: false,
      provider: null,
    });

    await run(alice, "list files");
    expect(requests.at(-1)?.tools.map((t) => t.name)).not.toContain("Bash");

    const put = await call("/api/account/computer", alice, {
      method: "PUT",
      json: { key: DAYTONA_KEY },
    });
    expect(put.status).toBe(200);
    const shown = await put.text();
    expect(JSON.parse(shown)).toEqual({ saved: true, provider: "daytona" });
    expect(shown).not.toContain(DAYTONA_KEY);
    expect(checks).toEqual(["https://app.daytona.io/api/sandbox?limit=1"]);

    await run(alice, "list files again");
    expect(requests.at(-1)?.tools.map((t) => t.name)).toContain("Bash");

    const bob = await session("bob");
    expect(await (await call("/api/account/computer", bob)).json()).toEqual({
      saved: false,
      provider: null,
    });
    const removed = await call("/api/account/computer", alice, { method: "DELETE" });
    expect(await removed.json()).toEqual({ saved: false, provider: null });
  });
});
