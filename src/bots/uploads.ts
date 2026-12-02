/**
 * Files sent to a bot on a hosted server whose bots have no sandbox computer. Such a server
 * keeps nothing on disk between requests, so the files are kept in the database and laid into
 * the bot's uploads folder before each run, as notes and skills are.
 */

import type { Workspace } from "../agent/tools/workspace.ts";
import type { Store } from "../store/store.ts";

/**
 * Largest file the database keeps. A D1 row holds about 2 MB, and files are stored as base64
 * text, which D1's HTTP interface carries safely but which is a third larger than the file.
 */
export const DATABASE_FILE_BYTES = 1_400_000;

const TABLE =
  "CREATE TABLE IF NOT EXISTS bot_uploads(instance TEXT NOT NULL, bot TEXT NOT NULL, " +
  "name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, data TEXT NOT NULL, " +
  "created REAL NOT NULL, PRIMARY KEY(instance,bot,name))";

export class UploadShelf {
  private made: Promise<void> | undefined;

  constructor(
    private readonly store: Store,
    readonly folder: string,
  ) {}

  private ready(): Promise<void> {
    this.made ??= this.store.ctx.db.run(TABLE).then(
      () => {},
      (error: unknown) => {
        this.made = undefined;
        throw error;
      },
    );
    return this.made;
  }

  /** The stored files' names and sizes for the bot. */
  async list(bot: string): Promise<{ name: string; size: number }[]> {
    await this.ready();
    const rows = await this.store.ctx.db.query(
      "SELECT name,size FROM bot_uploads WHERE instance=? AND bot=? ORDER BY name",
      [this.store.ctx.instance, bot],
    );
    return rows.map((row) => ({ name: String(row.name), size: Number(row.size) }));
  }

  async put(bot: string, name: string, type: string, data: Buffer): Promise<void> {
    await this.ready();
    const { db, instance, clock } = this.store.ctx;
    await db.run(
      "INSERT INTO bot_uploads(instance,bot,name,type,size,data,created) VALUES(?,?,?,?,?,?,?) " +
        "ON CONFLICT(instance,bot,name) DO UPDATE SET type=excluded.type,size=excluded.size," +
        "data=excluded.data,created=excluded.created",
      [instance, bot, name, type, data.length, data.toString("base64"), clock()],
    );
  }

  /** Writes each stored file the workspace lacks, or holds at another size, into its folder. */
  async fill(bot: string, ws: Workspace): Promise<void> {
    for (const { name, size } of await this.list(bot)) {
      const target = await ws.realpath(`${this.folder}/${name}`);
      if (target === null) continue;
      if ((await ws.stat(target))?.size === size) continue;
      const [row] = await this.store.ctx.db.query(
        "SELECT data FROM bot_uploads WHERE instance=? AND bot=? AND name=?",
        [this.store.ctx.instance, bot, name],
      );
      if (row) await ws.writeFile(target, Buffer.from(String(row.data), "base64"));
    }
  }

  /** Drops every file stored for the bot. */
  async forget(bot: string): Promise<void> {
    await this.ready();
    await this.store.ctx.db.run("DELETE FROM bot_uploads WHERE instance=? AND bot=?", [
      this.store.ctx.instance,
      bot,
    ]);
  }
}
