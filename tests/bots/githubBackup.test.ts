import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppContext } from "../../src/apps/app.ts";
import { botRoot } from "../../src/bots/bots.ts";
import {
  BACKUP_FOLDER,
  githubBackupView,
  NightlyBackup,
  setGithubBackup,
} from "../../src/bots/githubBackup.ts";
import { Store } from "../../src/store/store.ts";
import { type Backend, backends, database } from "../support/fakeD1.ts";

const DAY = 86_400;
const MIDNIGHT = Date.UTC(2026, 11, 1) / 1000;

/** GitHub's file endpoints for one repository, kept in memory. */
function fakeGitHub(opts: { refuse?: number } = {}) {
  const files = new Map<string, { sha: string; text: string }>();
  const writes: { path: string; message: string; sha?: string }[] = [];
  let made = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const match = /^\/repos\/ada-org\/notes\/contents\/(.+)$/.exec(url.pathname);
    if (opts.refuse) return new Response("{}", { status: opts.refuse });
    if (!match) return new Response("{}", { status: 404 });
    const path = decodeURIComponent(match[1] as string);
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== "Bearer gh-token") {
      return new Response("{}", { status: 401 });
    }
    if ((init?.method ?? "GET") === "GET") {
      const file = files.get(path);
      if (!file) return new Response("{}", { status: 404 });
      return Response.json({
        sha: file.sha,
        encoding: "base64",
        content: Buffer.from(file.text, "utf8").toString("base64"),
      });
    }
    const body = JSON.parse(String(init?.body));
    const existing = files.get(path);
    if (existing && body.sha !== existing.sha) return new Response("{}", { status: 409 });
    const sha = `sha-${++made}`;
    files.set(path, { sha, text: Buffer.from(body.content, "base64").toString("utf8") });
    writes.push({ path, message: body.message, ...(body.sha ? { sha: body.sha } : {}) });
    return Response.json({ content: { sha } }, { status: existing ? 200 : 201 });
  };
  const github = <T>(work: (ctx: AppContext) => Promise<T>) =>
    work({ fetch, env: {}, accounts: true, token: async () => "gh-token", services: {} });
  return { files, writes, github };
}

describe.each(backends)("%s backend: nightly GitHub backup", (kind: Backend) => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function setup(github = fakeGitHub()) {
    const { db } = database(kind);
    cleanups.push(() => db.close());
    let now = MIDNIGHT + 3600;
    const store = await Store.open(db, "main", { clock: () => now });
    const stateDir = mkdtempSync(join(tmpdir(), "gh-backup-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const ada = await store.createBot({ name: "Ada", role: "Reads papers" });
    const memory = join(botRoot(stateDir, ada), "memory");
    mkdirSync(join(memory, "notes"), { recursive: true });
    writeFileSync(join(memory, "PREFERENCES.md"), "Short answers.");
    writeFileSync(join(memory, "notes", "ports.md"), "Panaji opens at six.");
    const nightly = new NightlyBackup({ store, stateDir, github: github.github, hour: 2 });
    return {
      store,
      ada,
      memory,
      github,
      nightly,
      at: (value: number) => {
        now = value;
      },
    };
  }

  it("is off until switched on with a repository", async () => {
    const { store, ada } = await setup();
    expect(await githubBackupView(store.ctx, ada.id)).toEqual({
      enabled: false,
      repo: null,
      lastRun: null,
      lastStatus: null,
      lastProblem: null,
    });
    await expect(setGithubBackup(store.ctx, ada.id, { enabled: true })).rejects.toThrow(
      /repository/,
    );
    await expect(
      setGithubBackup(store.ctx, ada.id, { enabled: true, repo: "not a repo" }),
    ).rejects.toThrow(/owner\/name/);
    const on = await setGithubBackup(store.ctx, ada.id, { enabled: true, repo: "ada-org/notes" });
    expect(on).toMatchObject({ enabled: true, repo: "ada-org/notes" });
    const off = await setGithubBackup(store.ctx, ada.id, { enabled: false });
    expect(off).toMatchObject({ enabled: false, repo: "ada-org/notes" });
  });

  it("writes the bot's backup once a night and leaves an unchanged file alone", async () => {
    const { store, ada, memory, github, nightly, at } = await setup();
    await setGithubBackup(store.ctx, ada.id, { enabled: true, repo: "ada-org/notes" });
    // Switched on at 01:00; the first backup waits for 02:00.
    expect(await nightly.due()).toEqual([]);
    at(MIDNIGHT + 2 * 3600 + 60);
    expect((await nightly.due()).map((b) => b.id)).toEqual([ada.id]);
    await nightly.pass({});
    const path = `${BACKUP_FOLDER}/${ada.id}.json`;
    expect(github.writes).toEqual([{ path, message: "Back up Ada's notes and skills" }]);
    const saved = JSON.parse(github.files.get(path)?.text ?? "{}");
    expect(saved).toMatchObject({
      kind: "bott-bot-backup",
      bot: { name: "Ada" },
      memory: { "PREFERENCES.md": "Short answers." },
      notes: { ports: "Panaji opens at six." },
    });
    expect(await githubBackupView(store.ctx, ada.id)).toMatchObject({
      lastRun: MIDNIGHT + 2 * 3600 + 60,
      lastStatus: "saved",
      lastProblem: null,
    });
    expect(await nightly.due()).toEqual([]);

    at(MIDNIGHT + DAY + 2 * 3600 + 60);
    await nightly.pass({});
    expect(github.writes).toHaveLength(1);
    expect((await githubBackupView(store.ctx, ada.id)).lastStatus).toBe("unchanged");

    at(MIDNIGHT + 2 * DAY + 2 * 3600 + 60);
    writeFileSync(join(memory, "notes", "ports.md"), "Panaji opens at seven now.");
    await nightly.pass({});
    expect(github.writes).toHaveLength(2);
    expect(github.writes[1]).toEqual({
      path,
      message: "Back up Ada's notes and skills",
      sha: "sha-1",
    });
    expect(JSON.parse(github.files.get(path)?.text ?? "{}").notes.ports).toBe(
      "Panaji opens at seven now.",
    );
  });

  it("says in plain words when GitHub refuses the write, and tries again the next night", async () => {
    const refused = fakeGitHub({ refuse: 403 });
    const { store, ada, nightly, at } = await setup(refused);
    await setGithubBackup(store.ctx, ada.id, { enabled: true, repo: "ada-org/notes" });
    at(MIDNIGHT + 2 * 3600 + 60);
    await nightly.pass({});
    const view = await githubBackupView(store.ctx, ada.id);
    expect(view.lastStatus).toBe("failed");
    expect(view.lastProblem).toMatch(/install the GitHub app on ada-org\/notes/);
    expect(await nightly.due()).toEqual([]);
    at(MIDNIGHT + DAY + 2 * 3600 + 60);
    expect((await nightly.due()).map((b) => b.id)).toEqual([ada.id]);
  });

  it("says so when the account has no GitHub connection", async () => {
    const { db } = database(kind);
    cleanups.push(() => db.close());
    let now = MIDNIGHT + 3 * 3600;
    const store = await Store.open(db, "main", { clock: () => now });
    const ada = await store.createBot({ name: "Ada", role: "r" });
    await setGithubBackup(store.ctx, ada.id, { enabled: true, repo: "ada-org/notes" });
    const nightly = new NightlyBackup({ store, stateDir: tmpdir(), github: undefined });
    now += DAY;
    await nightly.pass({});
    expect(await githubBackupView(store.ctx, ada.id)).toMatchObject({
      lastStatus: "failed",
      lastProblem: "GitHub is not connected for this account",
    });
  });
});
