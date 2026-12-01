import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FILE_BYTES, safeName } from "../../src/web/uploads.ts";
import { backends } from "../support/fakeD1.ts";
import { gated, Harness, readEvents, reply } from "./support.ts";

const finished = (records: Record<string, unknown>[]) =>
  records.some((r) => r.type === "run_finished");

function form(
  fields: Record<string, string>,
  files: [string, string | Uint8Array<ArrayBuffer>, string?][],
) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  for (const [name, data, type] of files) {
    body.append("file", new Blob([data], { type: type ?? "text/plain" }), name);
  }
  return body;
}

describe("upload names", () => {
  it("keeps only the last part and plain characters", () => {
    expect(safeName("../../etc/pass wd.txt")).toBe("pass_wd.txt");
    expect(safeName("C:\\Users\\me\\Report (final).PDF")).toBe("Report_final.pdf");
    expect(safeName("...hidden.csv")).toBe("hidden.csv");
    expect(safeName("ünïcode-名前.md")).toBe("n_code.md");
    expect(safeName(`${"a".repeat(300)}.txt`)).toHaveLength(100);
    expect(safeName(".txt")).toBe("file.txt");
  });
});

describe.each(backends)("%s backend", (kind) => {
  let h: Harness;
  afterEach(async () => {
    await h.close();
  });

  it("saves the files in the bot's workspace and tells the bot where they are", async () => {
    h = new Harness(kind);
    const provider = gated([reply("read them")]);
    const gateway = await h.gateway(provider);
    const { call } = h.app(gateway);
    const response = await call("/api/uploads", {
      method: "POST",
      body: form({ text: "Please sum these up" }, [
        ["notes.txt", "first file"],
        ["../sneaky name.csv", "a,b\n1,2\n", "text/csv"],
      ]),
    });
    expect(response.status).toBe(202);
    const created = (await response.json()) as {
      id: string;
      files: { name: string; path: string; size: number; type: string }[];
    };
    expect(created.files).toEqual([
      { name: "notes.txt", path: "uploads/notes.txt", size: 10, type: "text/plain" },
      { name: "sneaky_name.csv", path: "uploads/sneaky_name.csv", size: 8, type: "text/csv" },
    ]);
    const records = await readEvents(await call(`/api/runs/${created.id}/events`), finished);
    expect(records.at(-1)).toMatchObject({ status: "completed", answer: "read them" });

    const chief = await gateway.store.chief();
    const root = gateway.sessions.workspaceFor({ id: chief.id, chief: true }).root;
    expect(readFileSync(join(root, "uploads", "notes.txt"), "utf8")).toBe("first file");
    expect(readFileSync(join(root, "uploads", "sneaky_name.csv"), "utf8")).toBe("a,b\n1,2\n");
    const prompt = JSON.stringify(provider.requests[0]?.messages);
    expect(prompt).toContain("Please sum these up");
    expect(prompt).toContain("uploads/notes.txt");
    expect(prompt).toContain("uploads/sneaky_name.csv");
  });

  it("gives a second file of the same name a new name and sends it to the bot asked for", async () => {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([reply("one"), reply("two")]));
    const { call } = h.app(gateway);
    const made = await call("/api/bots", {
      method: "POST",
      json: { name: "Helper", role: "Helps" },
    });
    const bot = (await made.json()) as { id: string };
    const send = () =>
      call("/api/uploads", {
        method: "POST",
        body: form({ bot: bot.id }, [["data.json", "{}", "application/json"]]),
      });
    const first = (await (await send()).json()) as { files: { path: string }[] };
    await gateway.dispatcher.idle();
    const second = (await (await send()).json()) as { files: { path: string }[] };
    await gateway.dispatcher.idle();
    expect(first.files[0]?.path).toBe("uploads/data.json");
    expect(second.files[0]?.path).toBe("uploads/data-2.json");
    const found = await gateway.store.bot(bot.id);
    const root = gateway.sessions.workspaceFor(found as { id: string; chief: boolean }).root;
    expect(readdirSync(join(root, "uploads")).sort()).toEqual(["data-2.json", "data.json"]);
  });

  it("accepts files without text", async () => {
    h = new Harness(kind);
    const provider = gated([reply("ok")]);
    const gateway = await h.gateway(provider);
    const { call } = h.app(gateway);
    const response = await call("/api/uploads", {
      method: "POST",
      body: form({}, [["photo.png", new Uint8Array([137, 80, 78, 71]), "image/png"]]),
    });
    expect(response.status).toBe(202);
    await gateway.dispatcher.idle();
    expect(JSON.stringify(provider.requests[0]?.messages)).toContain("uploads/photo.png");
  });

  it("refuses kinds of file it does not take and saves nothing", async () => {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([]));
    const { call } = h.app(gateway);
    for (const [name, type] of [
      ["setup.exe", "application/octet-stream"],
      ["page.txt", "application/x-msdownload"],
      ["noextension", "text/plain"],
    ] as const) {
      const response = await call("/api/uploads", {
        method: "POST",
        body: form({ text: "x" }, [
          ["fine.txt", "ok"],
          [name, "MZ", type],
        ]),
      });
      expect(response.status).toBe(400);
    }
    const chief = await gateway.store.chief();
    const root = gateway.sessions.workspaceFor({ id: chief.id, chief: true }).root;
    expect(existsSync(join(root, "uploads"))).toBe(false);
    expect(await (await call("/api/runs")).json()).toEqual([]);
  });

  it("refuses requests that are too big, empty or not a form", async () => {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([]));
    const { call } = h.app(gateway);
    const big = new Uint8Array(MAX_FILE_BYTES + 1);
    const tooBig = await call("/api/uploads", {
      method: "POST",
      body: form({}, [["big.txt", big]]),
    });
    expect(tooBig.status).toBe(413);
    const none = await call("/api/uploads", { method: "POST", body: form({ text: "hi" }, []) });
    expect(none.status).toBe(400);
    const json = await call("/api/uploads", { method: "POST", json: { text: "hi" } });
    expect(json.status).toBe(400);
    const many = await call("/api/uploads", {
      method: "POST",
      body: form(
        {},
        Array.from({ length: 11 }, (_, i): [string, string] => [`f${i}.txt`, "x"]),
      ),
    });
    expect(many.status).toBe(400);
    const unknown = await call("/api/uploads", {
      method: "POST",
      body: form({ bot: "nobody" }, [["a.txt", "x"]]),
    });
    expect(unknown.status).toBe(404);
    const control = await call("/api/uploads", {
      method: "POST",
      body: form({ text: "/new" }, [["a.txt", "x"]]),
    });
    expect(control.status).toBe(400);
    expect(await (await call("/api/runs")).json()).toEqual([]);
  });
});
