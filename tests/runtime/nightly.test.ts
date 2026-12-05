import { afterEach, describe, expect, it, vi } from "vitest";
import { inTurn } from "../../src/runtime/nightly.ts";

describe("nightly passes in turn", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs every pass, and one that fails does not keep the next from running", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ran: string[] = [];
    const nightly = inTurn([
      {
        label: "first",
        pass: {
          pass: async () => {
            ran.push("first");
            throw new Error("broke");
          },
        },
      },
      { label: "second", pass: { pass: async () => void ran.push("second") } },
    ]);
    await nightly.pass({});
    expect(ran).toEqual(["first", "second"]);
    expect(String(warn.mock.calls[0]?.[0])).toContain("first");
  });

  it("starts no further pass once stopped, and hands each pass the same options", async () => {
    const controller = new AbortController();
    const seen: unknown[] = [];
    const nightly = inTurn([
      {
        label: "first",
        pass: {
          pass: async (opts) => {
            seen.push(opts.signal);
            controller.abort();
          },
        },
      },
      { label: "second", pass: { pass: async () => void seen.push("second ran") } },
    ]);
    await nightly.pass({ signal: controller.signal });
    expect(seen).toEqual([controller.signal]);
  });
});
