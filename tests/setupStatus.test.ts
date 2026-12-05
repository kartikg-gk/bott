import { describe, expect, it } from "vitest";
import { setupStatus } from "../src/setupStatus.ts";
import { createApp } from "../src/web/app.ts";
import { gated, Harness, TOKEN } from "./web/support.ts";

describe("setup status", () => {
  it("turns each doctor line into a check and says whether anything needs fixing", async () => {
    let runs = 0;
    const status = setupStatus(
      async (out) => {
        runs++;
        out("ok    Origin http://localhost:8765");
        out("fix   D1 needs all three settings; set CLOUDFLARE_ACCOUNT_ID as well");
        out("note  tesseract is not installed; images and scanned pages cannot be read");
        out("1 to fix.");
        return 1;
      },
      { keepMs: 60_000, clock: () => 1000 },
    );
    const first = await status();
    expect(first).toEqual({
      ready: false,
      checks: [
        { level: "ok", text: "Origin http://localhost:8765" },
        { level: "fix", text: "D1 needs all three settings; set CLOUDFLARE_ACCOUNT_ID as well" },
        {
          level: "note",
          text: "tesseract is not installed; images and scanned pages cannot be read",
        },
      ],
    });
    // Checks run programs and ask outside services, so one look is reused for a while.
    await status();
    expect(runs).toBe(1);
  });

  it("looks again once the kept answer is old, and shares a look already going", async () => {
    let now = 0;
    let runs = 0;
    const status = setupStatus(
      async (out) => {
        runs++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        out("ok    Everything");
        return 0;
      },
      { keepMs: 1000, clock: () => now },
    );
    const [a, b] = await Promise.all([status(), status()]);
    expect(runs).toBe(1);
    expect(a).toEqual(b);
    expect(a.ready).toBe(true);
    now = 2000;
    await status();
    expect(runs).toBe(2);
  });

  it("is served at /api/setup to someone signed in, and only then", async () => {
    const h = new Harness("sqlite");
    try {
      const gateway = await h.gateway(gated([]));
      const handler = createApp({
        auth: { mode: "token", token: TOKEN, gateway },
        setup: async () => ({ ready: true, checks: [{ level: "ok", text: "All set" }] }),
      });
      const ask = (token?: string) =>
        handler(
          new Request("http://127.0.0.1/api/setup", {
            headers: token ? { authorization: `Bearer ${token}` } : {},
          }),
        );
      expect((await ask()).status).toBe(401);
      const answer = await ask(TOKEN);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({
        ready: true,
        checks: [{ level: "ok", text: "All set" }],
      });
    } finally {
      await h.close();
    }
  });
});
