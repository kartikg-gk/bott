/**
 * Saved app watchers: what each one looks for, for which bot, and how far it has read. The
 * tables are made on first use, so databases that never watch an app stay as they were.
 */

import { ConstraintError, type Database, type Row } from "../db/database.ts";
import type { StoreContext } from "../store/context.ts";

/** Most watchers one account may keep. */
export const MAX_WATCHERS = 20;

const TABLES = [
  "CREATE TABLE IF NOT EXISTS app_watchers(id INTEGER PRIMARY KEY AUTOINCREMENT, " +
    "instance TEXT NOT NULL, bot TEXT NOT NULL, actor INTEGER NOT NULL, kind TEXT NOT NULL, " +
    "event TEXT NOT NULL, config TEXT NOT NULL, every INTEGER NOT NULL, cursor TEXT, " +
    "next_poll REAL NOT NULL, last_poll REAL, failures INTEGER NOT NULL DEFAULT 0, " +
    "last_error TEXT, created REAL NOT NULL, UNIQUE(instance,event))",
  "CREATE INDEX IF NOT EXISTS app_watchers_due ON app_watchers(instance,next_poll)",
  "CREATE TABLE IF NOT EXISTS app_watch_notes(instance TEXT NOT NULL, event TEXT NOT NULL, " +
    "delivery TEXT NOT NULL, note TEXT NOT NULL, created REAL NOT NULL, " +
    "PRIMARY KEY(instance,event,delivery))",
];

const made = new WeakSet<Database>();

/** Makes the watcher tables once per open database; each statement stands alone. */
export async function ensureWatchTables(db: Database): Promise<void> {
  if (made.has(db)) return;
  for (const sql of TABLES) await db.run(sql);
  made.add(db);
}

export interface Watcher {
  id: number;
  bot: string;
  /** The person whose event jobs it wakes. */
  actor: number;
  kind: string;
  /** The event it raises; unique within the account. */
  event: string;
  config: Record<string, unknown>;
  /** Seconds between looks while all is well. */
  every: number;
  /** How far it has read, in the kind's own shape; null before its first look. */
  cursor: unknown;
  nextPoll: number;
  lastPoll: number | null;
  /** Failed looks in a row. */
  failures: number;
  lastError: string | null;
  created: number;
}

export type NewWatcher = Pick<Watcher, "bot" | "actor" | "kind" | "event" | "config" | "every">;

/** Another watcher of the account already raises that event. */
export class EventTaken extends Error {
  constructor(event: string) {
    super(`Another watcher already raises the event "${event}"`);
  }
}

const COLUMNS =
  "id,bot,actor,kind,event,config,every,cursor,next_poll,last_poll,failures,last_error,created";

function parse(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toWatcher(row: Row): Watcher {
  const config = parse(row.config);
  return {
    id: Number(row.id),
    bot: String(row.bot),
    actor: Number(row.actor),
    kind: String(row.kind),
    event: String(row.event),
    config: config && typeof config === "object" ? (config as Record<string, unknown>) : {},
    every: Number(row.every),
    cursor: parse(row.cursor),
    nextPoll: Number(row.next_poll),
    lastPoll: row.last_poll === null || row.last_poll === undefined ? null : Number(row.last_poll),
    failures: Number(row.failures),
    lastError:
      row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    created: Number(row.created),
  };
}

/** One account's watchers and the notes they keep about what they raised. */
export class WatchStore {
  private constructor(private readonly ctx: StoreContext) {}

  static async open(ctx: StoreContext): Promise<WatchStore> {
    await ensureWatchTables(ctx.db);
    return new WatchStore(ctx);
  }

  /** Saves a watcher that looks first right away. Throws EventTaken for an event in use. */
  async add(input: NewWatcher): Promise<Watcher> {
    const { db, instance, clock } = this.ctx;
    const now = clock();
    let rows: Row[];
    try {
      rows = await db.query(
        "INSERT INTO app_watchers(instance,bot,actor,kind,event,config,every,next_poll,created) " +
          `VALUES(?,?,?,?,?,?,?,?,?) RETURNING ${COLUMNS}`,
        [
          instance,
          input.bot,
          input.actor,
          input.kind,
          input.event,
          JSON.stringify(input.config),
          input.every,
          now,
          now,
        ],
      );
    } catch (error) {
      if (error instanceof ConstraintError) throw new EventTaken(input.event);
      throw error;
    }
    return toWatcher(rows[0] as Row);
  }

  /** The account's watchers, or one bot's, oldest first. */
  async list(bot?: string): Promise<Watcher[]> {
    const { db, instance } = this.ctx;
    const rows = await db.query(
      `SELECT ${COLUMNS} FROM app_watchers WHERE instance=?${bot === undefined ? "" : " AND bot=?"} ` +
        "ORDER BY id",
      bot === undefined ? [instance] : [instance, bot],
    );
    return rows.map(toWatcher);
  }

  async count(): Promise<number> {
    const { db, instance } = this.ctx;
    const rows = await db.query("SELECT count(*) AS n FROM app_watchers WHERE instance=?", [
      instance,
    ]);
    return Number(rows[0]?.n ?? 0);
  }

  async get(id: number): Promise<Watcher | null> {
    const { db, instance } = this.ctx;
    const rows = await db.query(`SELECT ${COLUMNS} FROM app_watchers WHERE instance=? AND id=?`, [
      instance,
      id,
    ]);
    return rows[0] ? toWatcher(rows[0]) : null;
  }

  /** Removes a watcher, only when it belongs to `bot` if one is named. */
  async remove(id: number, bot?: string): Promise<boolean> {
    const { db, instance } = this.ctx;
    const params = bot === undefined ? [instance, id] : [instance, id, bot];
    const removed = await db.run(
      `DELETE FROM app_watchers WHERE instance=? AND id=?${bot === undefined ? "" : " AND bot=?"}`,
      params,
    );
    return removed > 0;
  }

  /** Watchers whose next look is due, the longest waiting first. */
  async due(now: number, limit: number): Promise<Watcher[]> {
    if (limit <= 0) return [];
    const { db, instance } = this.ctx;
    const rows = await db.query(
      `SELECT ${COLUMNS} FROM app_watchers WHERE instance=? AND next_poll<=? ` +
        "ORDER BY next_poll,id LIMIT ?",
      [instance, now, limit],
    );
    return rows.map(toWatcher);
  }

  /**
   * Records a good look: the new cursor, no failures and the next look. Only lands while the
   * cursor is still the one `watcher` was read with, so two looks never both move it.
   */
  async advance(watcher: Watcher, cursor: unknown, next: number, now: number): Promise<boolean> {
    const { db, instance } = this.ctx;
    const before = watcher.cursor === null ? null : JSON.stringify(watcher.cursor);
    const changed = await db.run(
      "UPDATE app_watchers SET cursor=?,next_poll=?,last_poll=?,failures=0,last_error=NULL " +
        "WHERE instance=? AND id=? AND cursor IS ?",
      [JSON.stringify(cursor), next, now, instance, watcher.id, before],
    );
    return changed > 0;
  }

  /** Records a failed look: one more failure in a row, why, and when to try again. */
  async setback(watcher: Watcher, reason: string, next: number, now: number): Promise<void> {
    const { db, instance } = this.ctx;
    await db.run(
      "UPDATE app_watchers SET failures=failures+1,last_error=?,next_poll=?,last_poll=? " +
        "WHERE instance=? AND id=?",
      [reason, next, now, instance, watcher.id],
    );
  }

  /** Puts a look off without counting a failure, for a watcher that may not run yet. */
  async hold(watcher: Watcher, reason: string, next: number): Promise<void> {
    const { db, instance } = this.ctx;
    await db.run("UPDATE app_watchers SET last_error=?,next_poll=? WHERE instance=? AND id=?", [
      reason,
      next,
      instance,
      watcher.id,
    ]);
  }

  /** Keeps a short line about the item behind a delivery; the first one written stays. */
  async saveNote(event: string, delivery: string, note: string, now: number): Promise<void> {
    const { db, instance } = this.ctx;
    await db.run(
      "INSERT OR IGNORE INTO app_watch_notes(instance,event,delivery,note,created) " +
        "VALUES(?,?,?,?,?)",
      [instance, event, delivery, note, now],
    );
  }

  async note(event: string, delivery: string): Promise<string | null> {
    const { db, instance } = this.ctx;
    const rows = await db.query(
      "SELECT note FROM app_watch_notes WHERE instance=? AND event=? AND delivery=?",
      [instance, event, delivery],
    );
    return rows[0] ? String(rows[0].note) : null;
  }

  /** Drops notes written before `before`. */
  async dropNotes(before: number): Promise<void> {
    const { db, instance } = this.ctx;
    await db.run("DELETE FROM app_watch_notes WHERE instance=? AND created<?", [instance, before]);
  }
}
