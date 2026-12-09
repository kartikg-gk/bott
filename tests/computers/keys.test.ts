import { afterEach, describe, expect, it } from "vitest";
import { HttpError } from "../../src/accounts/http.ts";
import { AccountStore } from "../../src/accounts/store.ts";
import { ComputerKeys } from "../../src/computers/keys.ts";
import type { Database } from "../../src/db/database.ts";
import { KEY } from "../support/accounts.ts";
import { type Backend, backends, database } from "../support/fakeD1.ts";

const DAYTONA_KEY = "dtn_0123456789abcdef0123456789abcdef";

/** Answers key checks: "bad" keys get 401, "down" 500, "off" no answer; others a list. */
function fakeDaytona() {
  const asked: { url: string; auth: string | null }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const auth = request.headers.get("authorization") ?? request.headers.get("x-api-key");
    asked.push({ url: request.url, auth });
    if (auth?.includes("off")) throw new TypeError("fetch failed");
    if (auth?.includes("bad")) return new Response("{}", { status: 401 });
    if (auth?.includes("down")) return new Response("{}", { status: 500 });
    return new Response('{"items":[]}', { status: 200 });
  };
  return { asked, fetch };
}

describe.each(backends)("%s backend", (kind: Backend) => {
  const open: Database[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((db) => db.close()));
  });

  async function fresh() {
    const { db } = database(kind);
    open.push(db);
    const store = await AccountStore.open(db, "realm-1", KEY);
    const daytona = fakeDaytona();
    const keys = new ComputerKeys(store, { fetch: daytona.fetch });
    const account = String((await store.session(await store.signIn("s1", "a@x.test", null)))?.id);
    return { store, keys, account, daytona };
  }

  const signedIn = async () => true;

  async function status(promise: Promise<unknown>): Promise<number> {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(HttpError);
    return (error as HttpError).status;
  }

  it("starts with no key", async () => {
    const { keys, account } = await fresh();
    expect(await keys.settings(account)).toEqual({ saved: false, provider: null });
    expect(await keys.load(account)).toBeNull();
  });

  it("checks a key with Daytona by listing one sandbox, then keeps it sealed", async () => {
    const { store, keys, account, daytona } = await fresh();
    expect(await keys.save(account, { key: DAYTONA_KEY }, signedIn)).toEqual({
      saved: true,
      provider: "daytona",
    });
    expect(daytona.asked).toEqual([
      { url: "https://app.daytona.io/api/sandbox?limit=1", auth: `Bearer ${DAYTONA_KEY}` },
    ]);
    expect(await keys.load(account)).toEqual({ provider: "daytona", key: DAYTONA_KEY });
    const rows = await store.db.query("SELECT * FROM credentials");
    expect(JSON.stringify(rows)).not.toContain(DAYTONA_KEY);
    expect(await keys.remove(account)).toEqual({ saved: false, provider: null });
    expect(await keys.load(account)).toBeNull();
  });

  it("takes an E2B key instead, checked with E2B, and keeps only one provider's key", async () => {
    const { keys, account, daytona } = await fresh();
    await keys.save(account, { key: DAYTONA_KEY }, signedIn);
    const e2bKey = "e2b_0123456789abcdef0123456789abcdef";
    expect(await keys.save(account, { provider: "e2b", key: e2bKey }, signedIn)).toEqual({
      saved: true,
      provider: "e2b",
    });
    expect(daytona.asked.at(-1)).toEqual({
      url: "https://api.e2b.app/v2/sandboxes?limit=1",
      auth: e2bKey,
    });
    expect(await keys.load(account)).toEqual({ provider: "e2b", key: e2bKey });
    expect(await keys.settings(account)).toEqual({ saved: true, provider: "e2b" });
    expect(await status(keys.save(account, { provider: "modal", key: e2bKey }, signedIn))).toBe(
      400,
    );
  });

  it("refuses malformed, refused and unreachable keys, and a session that ended", async () => {
    const { keys, account } = await fresh();
    expect(await status(keys.save(account, { key: "short" }, signedIn))).toBe(400);
    expect(await status(keys.save(account, { key: DAYTONA_KEY, extra: 1 }, signedIn))).toBe(400);
    expect(await status(keys.save(account, "nope", signedIn))).toBe(400);
    expect(await status(keys.save(account, { key: `bad_${DAYTONA_KEY}` }, signedIn))).toBe(400);
    expect(await status(keys.save(account, { key: `down_${DAYTONA_KEY}` }, signedIn))).toBe(502);
    expect(await status(keys.save(account, { key: `off_${DAYTONA_KEY}` }, signedIn))).toBe(502);
    expect(await status(keys.save(account, { key: DAYTONA_KEY }, async () => false))).toBe(401);
    expect(await keys.load(account)).toBeNull();
  });
});
