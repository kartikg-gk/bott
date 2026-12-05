import { afterEach, describe, expect, it } from "vitest";
import { answerOwnCall } from "../../src/runtime/ownTools.ts";
import { backends } from "../support/fakeD1.ts";
import { gated, Harness } from "./support.ts";

const skill = (name: string, description = "Helps with things") =>
  `---\nname: ${name}\ndescription: ${description}\n---\nDo the thing.\n`;

describe.each(backends)("%s backend: a bot's backup", (kind) => {
  let h: Harness;
  afterEach(async () => {
    await h.close();
  });

  for (const hosted of [false, true]) {
    it(`takes a bot's notes and skills out and puts them into another bot${hosted ? ", hosted" : ""}`, async () => {
      h = new Harness(kind);
      const gateway = await h.gateway(gated([]), { hosted });
      const { call } = h.app(gateway);
      const ada = await gateway.store.createBot({ name: "Ada", role: "Reads papers" });
      await call(`/api/bots/${ada.id}/memory`, {
        method: "PUT",
        json: { file: "PREFERENCES.md", text: "Short answers." },
      });
      await answerOwnCall(
        {
          store: gateway.store,
          bot: ada,
          stateDir: gateway.runtime.stateDir,
          folders: gateway.folders,
        },
        {
          id: "c1",
          name: "write_note",
          input: { name: "ports", text: "Panaji opens at six.", summary: "Harbour hours" },
        },
      );
      await call(`/api/bots/${ada.id}/skills`, {
        method: "POST",
        json: { name: "papers", files: { "SKILL.md": skill("papers"), "how/steps.txt": "Read." } },
      });

      const taken = await call(`/api/bots/${ada.id}/backup`);
      expect(taken.status).toBe(200);
      const backup = await taken.json();
      expect(backup).toMatchObject({
        kind: "bott-bot-backup",
        version: 1,
        bot: { name: "Ada" },
        memory: { "PREFERENCES.md": "Short answers." },
        notes: { ports: "Panaji opens at six." },
        skills: { papers: { "SKILL.md": skill("papers"), "how/steps.txt": "Read." } },
      });
      expect(backup.memory["KNOWLEDGE.md"]).toContain("notes/ports.md: Harbour hours");
      expect(typeof backup.made).toBe("string");

      const bea = await gateway.store.createBot({ name: "Bea", role: "Plans trips" });
      const put = await call(`/api/bots/${bea.id}/backup`, { method: "POST", json: backup });
      expect(await put.json()).toEqual({ restored: { memory: 2, notes: 1, skills: 1 } });
      expect(await (await call(`/api/bots/${bea.id}/memory`)).json()).toEqual(backup.memory);
      expect(await (await call(`/api/bots/${bea.id}/notes`)).json()).toEqual([
        { name: "ports", summary: "Harbour hours", bytes: 20 },
      ]);
      expect(await (await call(`/api/bots/${bea.id}/skills/papers`)).json()).toEqual({
        name: "papers",
        files: backup.skills.papers,
      });
    });
  }

  it("refuses a backup it cannot read, before changing anything", async () => {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([]));
    const { call } = h.app(gateway);
    const ada = await gateway.store.createBot({ name: "Ada", role: "r" });
    const good = await (await call(`/api/bots/${ada.id}/backup`)).json();
    const bad = [
      {},
      { ...good, kind: "something-else" },
      { ...good, version: 2 },
      { ...good, memory: { "OTHER.md": "x" } },
      { ...good, notes: { "Bad Name": "x" } },
      { ...good, notes: { fine: 5 } },
      { ...good, skills: { papers: { "README.md": "no skill file" } } },
    ];
    for (const json of bad) {
      const out = await call(`/api/bots/${ada.id}/backup`, { method: "POST", json });
      expect(out.status, JSON.stringify(json)).toBe(400);
    }
    expect(await (await call(`/api/bots/${ada.id}/skills`)).json()).toEqual([]);
    expect((await call("/api/bots/missing/backup")).status).toBe(404);
    const temp = await gateway.store.createBot({ name: "Temp", role: "r", temporary: true });
    expect((await call(`/api/bots/${temp.id}/backup`)).status).toBe(404);
  });

  it("switches a bot's nightly GitHub backup and tries one on request", async () => {
    h = new Harness(kind);
    const gateway = await h.gateway(gated([]));
    const { call } = h.app(gateway);
    const ada = await gateway.store.createBot({ name: "Ada", role: "r" });
    const path = `/api/bots/${ada.id}/backup/github`;
    expect(await (await call(path)).json()).toEqual({
      enabled: false,
      repo: null,
      lastRun: null,
      lastStatus: null,
      lastProblem: null,
    });
    for (const json of [
      {},
      { enabled: "yes" },
      { enabled: true, extra: 1 },
      { enabled: true, repo: 5 },
      { enabled: true },
      { enabled: true, repo: "no slash" },
    ]) {
      const out = await call(path, { method: "PUT", json });
      expect(out.status, JSON.stringify(json)).toBe(400);
    }
    const on = await call(path, { method: "PUT", json: { enabled: true, repo: "ada-org/notes" } });
    expect(await on.json()).toMatchObject({ enabled: true, repo: "ada-org/notes" });
    // This account has no apps, so a write is refused in words the page can show.
    const tried = await call(`${path}/run`, { method: "POST" });
    expect(await tried.json()).toMatchObject({
      lastStatus: "failed",
      lastProblem: "GitHub is not connected for this account",
    });
    const off = await call(path, { method: "PUT", json: { enabled: false } });
    expect(await off.json()).toMatchObject({ enabled: false, repo: "ada-org/notes" });
    expect((await call("/api/bots/missing/backup/github")).status).toBe(404);
    const temp = await gateway.store.createBot({ name: "Temp", role: "r", temporary: true });
    expect((await call(`/api/bots/${temp.id}/backup/github/run`, { method: "POST" })).status).toBe(
      404,
    );
  });
});
