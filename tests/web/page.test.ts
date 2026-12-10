import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/web/app.ts";
import { loadInterface, version } from "../../src/web/page.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "bott-web-"));
  made.push(dir);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, "utf8");
  return dir;
}

function app(ui: ReturnType<typeof loadInterface>) {
  return createApp({
    // The page and its files never reach the gateway, so none is needed here.
    auth: { mode: "token", token: "t".repeat(43), gateway: null as never },
    ...(ui ? { page: ui.page, assets: ui.assets } : {}),
  });
}

describe("the interface files", () => {
  it("reads the page and the files it loads", () => {
    const ui = loadInterface(
      folder({ "index.html": "<p>hi</p>", "app.js": "go()", "app.css": "p{}" }),
    );
    expect(ui?.page).toBe("<p>hi</p>");
    expect(ui?.assets.get("/app.js")).toEqual({
      type: "text/javascript;charset=utf-8",
      body: "go()",
    });
    expect(ui?.assets.get("/app.css")?.type).toBe("text/css;charset=utf-8");
    expect(ui?.assets.has("/icon.svg")).toBe(false);
  });

  it("names each file with a digest of its text, so a changed file is fetched again", () => {
    const page = '<script src="/app.js"></script><link href="/app.css">';
    const first = loadInterface(folder({ "index.html": page, "app.js": "one()" }));
    const second = loadInterface(folder({ "index.html": page, "app.js": "two()" }));
    expect(first?.page).toContain(`"/app.js?v=${version("one()")}"`);
    expect(second?.page).toContain(`"/app.js?v=${version("two()")}"`);
    expect(version("one()")).not.toBe(version("two()"));
    // A file that is not there is left as the page names it.
    expect(first?.page).toContain('href="/app.css"');
  });

  it("is absent when the folder has no page", () => {
    expect(loadInterface(folder({ "app.js": "x" }))).toBeNull();
    expect(loadInterface(null)).toBeNull();
  });

  it("finds the project's own page", () => {
    const ui = loadInterface();
    expect(ui?.page).toMatch(/<script type="module" src="\/app\.js\?v=[0-9a-f]{12}"><\/script>/);
    expect(ui?.page).toMatch(/href="\/app\.css\?v=[0-9a-f]{12}"/);
    expect([...(ui?.assets.keys() ?? [])].sort()).toEqual(["/app.css", "/app.js", "/icon.svg"]);
  });

  it("serves the page and its files to anyone, with headers that keep others out", async () => {
    const handler = app(loadInterface(folder({ "index.html": "<p>page</p>", "app.js": "go()" })));
    const page = await handler(new Request("http://localhost/"));
    expect(await page.text()).toBe("<p>page</p>");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const script = await handler(new Request("http://localhost/app.js"));
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript;charset=utf-8");
    expect(await script.text()).toBe("go()");
    const head = await handler(new Request("http://localhost/app.js", { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("serves nothing else from outside /api, and writes to no file", async () => {
    const handler = app(loadInterface(folder({ "index.html": "<p>page</p>", "app.js": "go()" })));
    expect((await handler(new Request("http://localhost/index.html"))).status).toBe(404);
    expect((await handler(new Request("http://localhost/../package.json"))).status).toBe(404);
    expect((await handler(new Request("http://localhost/app.js", { method: "POST" }))).status).toBe(
      404,
    );
  });
});
