import { afterEach, describe, expect, it } from "vitest";
import { AccountStore } from "../../src/accounts/store.ts";
import { BotSecrets, secretNameProblem } from "../../src/bots/secrets.ts";
import type { Database } from "../../src/db/database.ts";
import { ensureSchema } from "../../src/db/schema.ts";
import { KEY } from "../support/accounts.ts";
import { backends, database } from "../support/fakeD1.ts";

const TOKEN = "tok-123456789-abcdef";

describe("secret names", () => {
  it("takes upper-case names that are safe as environment variables", () => {
    for (const name of ["GITHUB_TOKEN", "A", "API_KEY_2"])
      expect(secretNameProblem(name)).toBeNull();
    for (const name of [
      "",
      "lower",
      "2FAST",
      "HAS-DASH",
      "PATH",
      "HOME",
      "LD_PRELOAD",
      "BASH_ENV",
      "BOTT_MASTER_KEY",
      "NODE_OPTIONS",
      "X".repeat(65),
      42,
    ]) {
      expect(secretNameProblem(name), String(name)).not.toBeNull();
    }
  });
});

describe.each(backends)("%s backend", (kind) => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open() {
    const { db } = database(kind);
    cleanups.push(() => db.close());
    await ensureSchema(db);
    const store = await AccountStore.open(db as Database, "realm", KEY);
    const account = async (name: string) => {
      const token = await store.signIn(`${name}-s`, `${name}@example.test`, null);
      return ((await store.session(token)) as { id: string }).id;
    };
    return { db, store, alice: await account("alice"), bob: await account("bob") };
  }

  it("seals each value to the account and bot and lists only names", async () => {
    const opened = await open();
    const { db, store } = opened;
    const alice = new BotSecrets(store, opened.alice);
    const bob = new BotSecrets(store, opened.bob);
    await alice.put("b1", "GITHUB_TOKEN", TOKEN);
    await alice.put("b1", "OTHER", "value-two");
    await alice.put("b2", "GITHUB_TOKEN", "for-b2-only");
    expect(await alice.names("b1")).toEqual(["GITHUB_TOKEN", "OTHER"]);
    expect(await alice.env("b1")).toEqual({ GITHUB_TOKEN: TOKEN, OTHER: "value-two" });
    expect(await alice.env("b2")).toEqual({ GITHUB_TOKEN: "for-b2-only" });
    expect(await bob.names("b1")).toEqual([]);
    const rows = await db.query("SELECT * FROM credentials", []);
    expect(
      JSON.stringify(
        rows.map((r) => [r.kind, r.name, Buffer.from(r.sealed as Uint8Array).toString("latin1")]),
      ),
    ).not.toContain(TOKEN);

    expect(await alice.remove("b1", "OTHER")).toBe(true);
    expect(await alice.remove("b1", "OTHER")).toBe(false);
    expect(await alice.names("b1")).toEqual(["GITHUB_TOKEN"]);
    await alice.clear("b1");
    expect(await alice.names("b1")).toEqual([]);
    expect(await alice.names("b2")).toEqual(["GITHUB_TOKEN"]);
  });

  it("refuses bad names and values", async () => {
    const { store, alice } = await open();
    const secrets = new BotSecrets(store, alice);
    await expect(secrets.put("b1", "PATH", "x")).rejects.toThrow(/name/i);
    await expect(secrets.put("b1", "OK", "")).rejects.toThrow(/value/i);
    await expect(secrets.put("b1", "OK", "a\0b")).rejects.toThrow(/value/i);
    await expect(secrets.put("b1", "OK", "x".repeat(8193))).rejects.toThrow(/value/i);
  });

  it("wakes a waiting request when a value arrives, here or in another process", async () => {
    const { store, alice } = await open();
    const here = new BotSecrets(store, alice, { pollMs: 10_000 });
    const waiting = here.wait("b1", "TOKEN", { ms: 5000 });
    await here.put("b1", "TOKEN", TOKEN);
    expect(await waiting).toBe(true);

    // A new value for a name that already has one counts as an answer too.
    const elsewhere = new BotSecrets(store, alice, { pollMs: 10 });
    const other = elsewhere.wait("b1", "TOKEN", { ms: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await here.put("b1", "TOKEN", "a-newer-value");
    expect(await other).toBe(true);
  });

  it("gives up when nothing arrives in time or the run stops", async () => {
    const { store, alice } = await open();
    const secrets = new BotSecrets(store, alice, { pollMs: 10 });
    expect(await secrets.wait("b1", "TOKEN", { ms: 50 })).toBe(false);
    const stop = new AbortController();
    const waiting = secrets.wait("b1", "TOKEN", { ms: 5000, signal: stop.signal });
    stop.abort();
    expect(await waiting).toBe(false);
  });
});
