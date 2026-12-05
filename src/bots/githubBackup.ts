/**
 * A bot's backup (backup.ts) written once a night to a GitHub repository the person names, as
 * `bott-backups/<bot id>.json`. The file can be sent back to POST /api/bots/:bot/backup as it
 * is. It is written through the account's GitHub connection, which must be allowed to write
 * to that repository; when GitHub refuses, the bot's backup status says so and the next night
 * tries again. A night whose files match what the repository holds writes nothing.
 *
 * The switch and the last outcome are hidden `bot_memory` rows, as the notes tidy-up keeps its
 * own, so they travel with the bot's other rows and need no table of their own.
 */

import type { AppContext } from "../apps/app.ts";
import { AppError, HttpError, NetworkError } from "../apps/http.ts";
import { nightStart } from "../runtime/tidy.ts";
import type { StoreContext } from "../store/context.ts";
import type { Store } from "../store/store.ts";
import { type BotBackup, takeBackup } from "./backup.ts";
import type { Bot } from "./bots.ts";
import type { FolderMirror } from "./folders.ts";

const SETTING = ".github-backup";
const PROGRESS = ".github-backed";
/** The folder in the repository that holds the backups, one file per bot. */
export const BACKUP_FOLDER = "bott-backups";
/** The hour of the day, in UTC, from which a bot's backup is due. */
export const BACKUP_HOUR = 2;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const API = "https://api.github.com";
const TOKEN_VARIABLE = "BOTT_GITHUB_TOKEN";

export type BackupStatus = "saved" | "unchanged" | "failed";

export interface GithubBackupView {
  enabled: boolean;
  repo: string | null;
  /** When the last backup was tried, in seconds. */
  lastRun: number | null;
  lastStatus: BackupStatus | null;
  /** Why the last try failed, in words safe to show. */
  lastProblem: string | null;
}

/** A setting the person should read about in plain words. */
export class BackupSettingError extends Error {}

/** Runs work with the account's GitHub connection. */
export type GithubAccess = <T>(work: (ctx: AppContext) => Promise<T>) => Promise<T>;

interface Setting {
  enabled: boolean;
  repo: string | null;
  since: number;
}

interface Progress {
  at: number;
  status: BackupStatus;
  problem: string | null;
}

function parsed(content: unknown): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(String(content));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The setting and progress rows, per bot; every bot's when `bot` is null. */
async function rows(ctx: StoreContext, bot: string | null) {
  const found = await ctx.db.query(
    "SELECT bot,file,content FROM bot_memory WHERE instance=? AND file IN (?,?)" +
      (bot === null ? "" : " AND bot=?"),
    bot === null ? [ctx.instance, SETTING, PROGRESS] : [ctx.instance, SETTING, PROGRESS, bot],
  );
  const byBot = new Map<string, { setting: Setting; progress: Progress | null }>();
  for (const row of found) {
    const id = String(row.bot);
    const entry = byBot.get(id) ?? { setting: settingOf(undefined), progress: null };
    const value = parsed(row.content) ?? undefined;
    if (row.file === SETTING) entry.setting = settingOf(value);
    else entry.progress = progressOf(value);
    byBot.set(id, entry);
  }
  return byBot;
}

const settingOf = (value: Record<string, unknown> | undefined): Setting => ({
  enabled: value?.enabled === true,
  repo: typeof value?.repo === "string" ? value.repo : null,
  since: Number(value?.since ?? 0),
});

const progressOf = (value: Record<string, unknown> | undefined): Progress | null =>
  value && typeof value.at === "number"
    ? {
        at: value.at,
        status: String(value.status) as BackupStatus,
        problem: typeof value.problem === "string" ? value.problem : null,
      }
    : null;

async function save(ctx: StoreContext, bot: string, file: string, value: object): Promise<void> {
  await ctx.db.run(
    "INSERT INTO bot_memory(instance,bot,file,content,updated) VALUES(?,?,?,?,?) " +
      "ON CONFLICT(instance,bot,file) DO UPDATE SET content=excluded.content,updated=excluded.updated",
    [ctx.instance, bot, file, JSON.stringify(value), ctx.clock()],
  );
}

export async function githubBackupView(ctx: StoreContext, bot: string): Promise<GithubBackupView> {
  const entry = (await rows(ctx, bot)).get(bot);
  const setting = entry?.setting ?? settingOf(undefined);
  return {
    enabled: setting.enabled,
    repo: setting.repo,
    lastRun: entry?.progress?.at ?? null,
    lastStatus: entry?.progress?.status ?? null,
    lastProblem: entry?.progress?.problem ?? null,
  };
}

/**
 * Switches the bot's GitHub backup on or off and sets its repository. Switching on needs a
 * repository and starts the wait for the next night.
 */
export async function setGithubBackup(
  ctx: StoreContext,
  bot: string,
  change: { enabled: boolean; repo?: string },
): Promise<GithubBackupView> {
  const current = (await rows(ctx, bot)).get(bot)?.setting ?? settingOf(undefined);
  const repo = change.repo ?? current.repo;
  if (change.repo !== undefined && !REPO.test(change.repo)) {
    throw new BackupSettingError("Name the repository as owner/name, such as ada-org/notes");
  }
  if (change.enabled && !repo) {
    throw new BackupSettingError("Choose a repository to keep the backup in first");
  }
  const since = change.enabled && !current.enabled ? ctx.clock() : current.since;
  await save(ctx, bot, SETTING, { enabled: change.enabled, repo, since });
  return githubBackupView(ctx, bot);
}

/** The backup without the moment it was taken, to tell whether anything really changed. */
const sameFiles = (a: BotBackup, b: unknown) =>
  JSON.stringify({ ...a, made: "" }) ===
  JSON.stringify({ ...(b as Record<string, unknown>), made: "" });

/** Why a write failed, in words safe to show: never GitHub's own reply. */
function problem(repo: string, error: unknown): string {
  if (error instanceof HttpError) {
    if ([401, 403, 404].includes(error.status)) {
      return (
        `GitHub would not let the backup into ${repo}; install the GitHub app on ${repo} ` +
        "with write access to its contents, then connect GitHub again if it asks"
      );
    }
    if (error.status === 409 || error.status === 422) {
      return "The backup file changed on GitHub while it was being written; the next night tries again";
    }
    return `GitHub answered with status ${error.status}`;
  }
  if (error instanceof NetworkError || error instanceof AppError) return error.message;
  return "The backup could not be written to GitHub";
}

async function githubToken(ctx: AppContext): Promise<string> {
  if (ctx.accounts) return ctx.token();
  const value = ctx.env[TOKEN_VARIABLE]?.trim();
  if (!value) throw new AppError("GitHub is not connected for this account");
  return value;
}

/** Writes `doc` to `path` in `repo` unless the file there holds the same files already. */
async function writeBackup(
  ctx: AppContext,
  repo: string,
  path: string,
  doc: BotBackup,
  signal: AbortSignal | undefined,
): Promise<BackupStatus> {
  const headers = {
    authorization: `Bearer ${await githubToken(ctx)}`,
    accept: "application/vnd.github+json",
  };
  const url = `${API}/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  const found = await ctx.fetch(url, { headers, ...(signal ? { signal } : {}) });
  let sha: string | undefined;
  if (found.status !== 404) {
    if (!found.ok) throw new HttpError(found.status);
    const file = (await found.json()) as { sha?: unknown; content?: unknown };
    if (typeof file.sha === "string") sha = file.sha;
    if (typeof file.content === "string") {
      const before = parsed(Buffer.from(file.content, "base64").toString("utf8"));
      if (before && sameFiles(doc, before)) return "unchanged";
    }
  }
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const written = await ctx.fetch(url, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      message: `Back up ${doc.bot.name}'s notes and skills`,
      content: Buffer.from(text, "utf8").toString("base64"),
      ...(sha ? { sha } : {}),
    }),
    ...(signal ? { signal } : {}),
  });
  if (!written.ok) throw new HttpError(written.status);
  return "saved";
}

export interface NightlyBackupOptions {
  store: Store;
  stateDir: string;
  /** Keeps notes and skills in the database on a hosted server. */
  folders?: FolderMirror | undefined;
  /** The account's GitHub connection; none for an account that has no apps. */
  github: GithubAccess | undefined;
  /** The hour of the day, in UTC, from which the backup is due; 02:00 when left out. */
  hour?: number;
}

/** Finds the bots whose GitHub backup is due and writes it for them, one after another. */
export class NightlyBackup {
  private readonly hour: number;

  constructor(private readonly opts: NightlyBackupOptions) {
    this.hour = opts.hour ?? BACKUP_HOUR;
  }

  private get ctx(): StoreContext {
    return this.opts.store.ctx;
  }

  /** The kept bots that have the backup on and have not had a try since the night began. */
  async due(): Promise<Bot[]> {
    const night = nightStart(this.ctx.clock(), this.hour);
    const state = await rows(this.ctx, null);
    const due: Bot[] = [];
    for (const bot of await this.opts.store.bots()) {
      const entry = state.get(bot.id);
      if (!entry?.setting.enabled || !entry.setting.repo) continue;
      const last = Math.max(entry.setting.since, entry.progress?.at ?? 0);
      if (last < night) due.push(bot);
    }
    return due;
  }

  async pass(opts: { signal?: AbortSignal }): Promise<void> {
    for (const bot of await this.due()) {
      if (opts.signal?.aborted) return;
      try {
        await this.run(bot, opts.signal);
      } catch (error) {
        console.warn(`The backup of ${bot.name} could not be written:`, error);
      }
    }
  }

  /** Writes one bot's backup now, whether or not it is due, and records how it went. */
  async run(bot: Bot, signal?: AbortSignal): Promise<GithubBackupView> {
    const at = this.ctx.clock();
    const repo = (await rows(this.ctx, bot.id)).get(bot.id)?.setting.repo;
    const record = (status: BackupStatus, why: string | null) =>
      save(this.ctx, bot.id, PROGRESS, { at, status, problem: why });
    const { github } = this.opts;
    if (!repo) {
      await record("failed", "No repository is set for the backup");
    } else if (!github) {
      await record("failed", "GitHub is not connected for this account");
    } else {
      const doc = await takeBackup(this.opts, bot, at);
      const path = `${BACKUP_FOLDER}/${bot.id}.json`;
      try {
        await record(await github((ctx) => writeBackup(ctx, repo, path, doc, signal)), null);
      } catch (error) {
        if (signal?.aborted) return githubBackupView(this.ctx, bot.id);
        await record("failed", problem(repo, error));
      }
    }
    return githubBackupView(this.ctx, bot.id);
  }
}
