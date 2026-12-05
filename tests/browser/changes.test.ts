import { describe, expect, it } from "vitest";
import { describeChange, siteNoteName } from "../../src/browser/changes.ts";
import type { Snapshot } from "../../src/browser/page.ts";
import { BrowserRegistry } from "../../src/browser/registry.ts";
import { BotBrowser } from "../../src/browser/tools.ts";
import { fakeCdp } from "../support/fakeCdp.ts";

const KEY = { accountId: "a".repeat(32), token: "tok-123" };
const text = (out: { content: { type: string; text?: string }[] }) =>
  out.content.map((c) => c.text ?? "").join("");
/** Lines a real page carries around what a test changes, so a change list is the shorter answer. */
const FILLER = Array.from({ length: 30 }, (_, i) => `Aisle ${i + 1}: mugs, plates and bowls`).join(
  "\n",
);

function page(over: Partial<Snapshot> = {}): Snapshot {
  return {
    title: "Shop",
    url: "https://shop.test/cart",
    text: `Your cart\nOne blue mug\nTotal: 12\n${FILLER}`,
    textCut: false,
    controls: [
      { n: 1, kind: "button", label: "Remove" },
      { n: 2, kind: "button", label: "Check out" },
    ],
    controlsCut: false,
    ...over,
  };
}

describe("what changed on a page", () => {
  it("names only the text and controls that changed when the address stays", () => {
    const before = page();
    const after = page({
      text: `Your cart\nOne blue mug\nTotal: 12\nCoupon applied\n${FILLER}`,
      controls: [...before.controls, { n: 3, kind: "link", label: "Undo coupon" }],
    });
    const said = describeChange(before, after);
    expect(said).toContain("Same page");
    expect(said).toContain("+ Coupon applied");
    expect(said).toContain('[3] link "Undo coupon"');
    expect(said).not.toContain("One blue mug");
    expect(said).not.toContain('"Check out"');
    expect(said).toMatch(/browser_snapshot/);
  });

  it("says what text and controls went away", () => {
    const before = page();
    const after = page({
      text: `Your cart\nTotal: 0\n${FILLER}`,
      controls: [{ n: 1, kind: "button", label: "Check out" }],
    });
    const said = describeChange(before, after);
    expect(said).toContain("- One blue mug");
    expect(said).toContain("- Total: 12");
    expect(said).toContain("+ Total: 0");
    // A control that is still there under a new number means the old numbers no longer hold.
    expect(said).toContain('[1] button "Check out"');
  });

  it("lists every control again when the numbers moved", () => {
    const before = page();
    const after = page({
      controls: [
        { n: 1, kind: "link", label: "Help" },
        { n: 2, kind: "button", label: "Remove" },
        { n: 3, kind: "button", label: "Check out" },
      ],
    });
    const said = describeChange(before, after);
    expect(said).toMatch(/numbers changed/i);
    expect(said).toContain('[2] button "Remove"');
    expect(said).toContain('[3] button "Check out"');
  });

  it("describes the whole page when the address changed or nothing came before", () => {
    const before = page();
    const after = page({ url: "https://shop.test/pay", title: "Pay", text: "Card details" });
    expect(describeChange(before, after)).toContain("Address: https://shop.test/pay");
    expect(describeChange(before, after)).toContain("Card details");
    expect(describeChange(undefined, before)).toContain("One blue mug");
  });

  it("says plainly when nothing changed", () => {
    expect(describeChange(page(), page())).toMatch(/nothing on the page changed/i);
  });
});

describe("site note names", () => {
  it("turns a host into a note name", () => {
    expect(siteNoteName("https://www.GitHub.com/login")).toBe("site-github-com");
    expect(siteNoteName("https://docs.shop.test:8443/a")).toBe("site-docs-shop-test");
    expect(siteNoteName("not a url")).toBeNull();
  });
});

describe("browser tools report changes", () => {
  function setup(notes?: Record<string, string>) {
    const fake = fakeCdp();
    const registry = new BrowserRegistry({ open: fake.open, settleMs: 20, commandMs: 200 });
    const browser = new BotBrowser(registry, "acct", async () => KEY);
    const call = (name: string, input: unknown) =>
      browser.call("bot-1", "run-1", { id: "c", name, input }, undefined, {
        note: (name) => notes?.[name] ?? null,
      });
    return { fake, browser, call };
  }

  it("answers a click with the change and a snapshot with the whole page", async () => {
    const { fake, call } = setup();
    fake.state.page = { ...fake.state.page, text: `Line one\nLine two\n${FILLER}` };
    await call("browser_open", { url: "https://a.test" });
    fake.state.page = { ...fake.state.page, text: `Line one\nLine two\nThanks!\n${FILLER}` };
    const clicked = text(await call("browser_click", { control: 1 }));
    expect(clicked).toContain("+ Thanks!");
    expect(clicked).not.toContain("Line one");
    const full = text(await call("browser_snapshot", {}));
    expect(full).toContain("Line one");
    expect(full).toContain("Thanks!");
  });

  it("shows the bot's note on a site when it opens a page there", async () => {
    const { call } = setup({ "site-a-test": "Log in through the second button." });
    const out = text(await call("browser_open", { url: "https://a.test/home" }));
    expect(out).toContain("notes/site-a-test.md");
    expect(out).toContain("Log in through the second button.");
  });

  it("forgets a run's last page when the run ends", async () => {
    const { fake, browser, call } = setup();
    await call("browser_open", { url: "https://a.test" });
    await browser.end("run-1");
    fake.state.page = { ...fake.state.page, text: "Fresh text" };
    await call("browser_open", { url: "https://a.test" });
    const out = text(await call("browser_click", { control: 1 }));
    expect(out).toMatch(/nothing on the page changed/i);
  });
});
