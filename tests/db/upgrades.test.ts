import { spawn } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureSchema, SCHEMA_VERSION } from "../../src/db/schema.ts";
import { SqliteDatabase } from "../../src/db/sqlite.ts";
import { UPGRADES } from "../../src/db/upgrades.ts";
import { Store } from "../../src/store/store.ts";
import { FakeD1 } from "../support/fakeD1.ts";
import { allRows, SHARED_FIXTURE, stepBack } from "./olderFile.ts";

/** The versions a file can be found at and still be brought to 22 here. */
const OLDER = Array.from({ length: 21 }, (_, index) => index + 1);

type Row = Record<string, unknown>;

/** How a table is made: its columns and indexes, in a form two files can be compared by. */
function shape(path: string): Record<string, unknown> {
  const db = new BetterSqlite3(path, { readonly: true });
  try {
    const out: Record<string, unknown> = {};
    const items = db
      .prepare(
        "SELECT type,name,tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' " +
          "AND name <> 'schema_migrations' ORDER BY type,name",
      )
      .all() as { type: string; name: string; tbl_name: string }[];
    for (const item of items) {
      if (item.type === "table") {
        out[`table ${item.name}`] = db
          .prepare(`SELECT name,type,"notnull",dflt_value,pk FROM pragma_table_info(?)`)
          .all(item.name);
      } else if (item.type === "index") {
        const listed = (
          db
            .prepare('SELECT name,"unique",partial FROM pragma_index_list(?)')
            .all(item.tbl_name) as { name: string }[]
        ).find((entry) => entry.name === item.name);
        const columns = db.prepare("SELECT name FROM pragma_index_info(?)").all(item.name);
        out[`index ${item.name}`] = { on: item.tbl_name, listed, columns };
      } else {
        out[`${item.type} ${item.name}`] = item.tbl_name;
      }
    }
    return out;
  } finally {
    db.close();
  }
}

/** Rows as sorted JSON, so two tables compare without caring about row order. */
function asSet(rows: Row[], columns: string[]): string[] {
  return rows
    .map((row) =>
      JSON.stringify(
        columns.map((name) => row[name]),
        (_, value) => (typeof value === "bigint" ? value.toString() : value),
      ),
    )
    .sort();
}

describe("upgrading a SQLite file from an older schema", () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  function folder(): string {
    const made = mkdtempSync(join(tmpdir(), "upgrade-"));
    folders.push(made);
    return made;
  }

  function olderFile(version: number): string {
    const path = join(folder(), "gateway.sqlite3");
    copyFileSync(SHARED_FIXTURE, path);
    stepBack(path, version);
    return path;
  }

  async function open(path: string): Promise<void> {
    const db = new SqliteDatabase(path);
    try {
      await ensureSchema(db);
    } finally {
      await db.close();
    }
  }

  let freshShape: Record<string, unknown> | undefined;
  async function currentShape(): Promise<Record<string, unknown>> {
    if (!freshShape) {
      const path = join(folder(), "fresh.sqlite3");
      await open(path);
      // The fixture's account tables come from the account store, not the schema.
      const own = new Set(Object.keys(shape(path)));
      const fixture = shape(SHARED_FIXTURE);
      freshShape = Object.fromEntries(Object.entries(fixture).filter(([key]) => !own.has(key)));
      Object.assign(freshShape, shape(path));
    }
    return freshShape;
  }

  it("has one step for every version up to the current one", () => {
    expect(UPGRADES.at(-1)?.reaches).toBe(SCHEMA_VERSION);
    const reached = UPGRADES.map((step) => step.reaches);
    expect(reached).toEqual([...reached].sort((a, b) => a - b));
  });

  it.each(OLDER)("brings a file at schema %i to 22, keeping its rows", async (version) => {
    const path = olderFile(version);
    const before = allRows(path);
    await open(path);
    const db = new BetterSqlite3(path, { readonly: true });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(db.prepare("SELECT id FROM schema_migrations").all()).toEqual([
        { id: `gateway-${SCHEMA_VERSION}` },
      ]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      db.close();
    }
    const after = allRows(path);
    for (const [table, rows] of Object.entries(before)) {
      const columns = Object.keys(rows[0] ?? {});
      const kept = asSet(after[table] ?? [], columns);
      // From before 4, chats that had a session also get an owner row.
      if (table === "session_owners" && version < 4) {
        expect(kept, table).toEqual(expect.arrayContaining(asSet(rows, columns)));
      } else {
        expect(kept, table).toEqual(asSet(rows, columns));
      }
    }
    expect(shape(path)).toEqual(await currentShape());
  });

  it.each(OLDER)("keeps a copy of the file at schema %i beside it", async (version) => {
    const path = olderFile(version);
    await open(path);
    const copies = readdirSync(join(path, "..")).filter((name) =>
      /^gateway\.before-v22-\d+(-\d+)?\.sqlite3$/.test(name),
    );
    expect(copies).toHaveLength(1);
    const copy = new BetterSqlite3(join(path, "..", copies[0] as string), { readonly: true });
    try {
      expect(copy.pragma("user_version", { simple: true })).toBe(version);
    } finally {
      copy.close();
    }
  });

  it("writes its copy under a name of its own when another process took the name first", async () => {
    const path = olderFile(20);
    const place = join(path, "..");
    const now = 1_700_000_000_000;
    const taken = join(place, `gateway.before-v22-${now}.sqlite3`);
    writeFileSync(taken, "another process's copy");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await open(path);
    } finally {
      clock.mockRestore();
    }
    expect(readFileSync(taken, "utf8")).toBe("another process's copy");
    const copies = readdirSync(place).filter((name) => name.startsWith("gateway.before-v22-"));
    expect(copies).toHaveLength(2);
    const own = copies.find((name) => join(place, name) !== taken) as string;
    const copy = new BetterSqlite3(join(place, own), { readonly: true });
    try {
      expect(copy.pragma("user_version", { simple: true })).toBe(20);
    } finally {
      copy.close();
    }
  });

  it("adds write counters only where a file at 17 lacks them", async () => {
    const path = olderFile(17);
    const db = new BetterSqlite3(path);
    db.exec("ALTER TABLE inbox ADD COLUMN version INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE inbox SET version = 4");
    db.close();
    await open(path);
    const after = new BetterSqlite3(path, { readonly: true });
    try {
      expect(after.prepare("SELECT DISTINCT version FROM inbox").all()).toEqual([{ version: 4 }]);
      expect(after.prepare("SELECT DISTINCT version FROM jobs").all()).toEqual([{ version: 0 }]);
    } finally {
      after.close();
    }
  });

  it("leaves a file at the last step that worked when a later one fails", async () => {
    const path = olderFile(11);
    const db = new BetterSqlite3(path);
    // The step to 13 adds a column to jobs, which fails when jobs is a view.
    db.exec("ALTER TABLE jobs RENAME TO jobs_kept");
    db.exec("CREATE VIEW jobs AS SELECT * FROM jobs_kept");
    db.close();
    await expect(open(path)).rejects.toThrow(/view/);
    const after = new BetterSqlite3(path, { readonly: true });
    try {
      expect(after.pragma("user_version", { simple: true })).toBe(12);
      const names = after.prepare("SELECT name FROM sqlite_master").all();
      expect(names).toContainEqual({ name: "bot_profiles" });
      expect(names).not.toContainEqual({ name: "scheduler_leases" });
    } finally {
      after.close();
    }
  });

  it("hands the chats of a file from before bots to the chief, sessions and all", async () => {
    const path = olderFile(4);
    const old = new BetterSqlite3(path, { readonly: true });
    const route = old.prepare("SELECT * FROM routes ORDER BY id LIMIT 1").get() as Row;
    old.close();
    const db = new SqliteDatabase(path);
    try {
      const store = await Store.open(db, String(route.instance));
      const chief = await store.chief();
      const opened = await store.conversation(
        Number(route.chat),
        Number(route.user),
        Number(route.thread),
      );
      expect(opened).toMatchObject({ id: route.id, bot: chief.id, session: route.session });
    } finally {
      await db.close();
    }
  });

  it.each([1, 2, 3])(
    "gives a file at schema %i threads, routes and owners for its sessions",
    async (version) => {
      const path = olderFile(version);
      const old = new BetterSqlite3(path, { readonly: true });
      const chats = old.prepare("SELECT * FROM conversations WHERE session IS NOT NULL").all();
      old.close();
      expect(chats.length).toBeGreaterThan(0);
      await open(path);
      const db = new BetterSqlite3(path, { readonly: true });
      try {
        for (const chat of chats as Row[]) {
          const kept = db
            .prepare(
              "SELECT session,thread FROM conversations WHERE instance=? AND chat=? AND user=?",
            )
            .all(chat.instance, chat.chat, chat.user);
          expect(kept).toContainEqual({
            session: chat.session,
            thread: version < 3 ? 0 : chat.thread,
          });
          const owner = db
            .prepare("SELECT chat,user FROM session_owners WHERE instance=? AND session=?")
            .get(chat.instance, chat.session);
          expect(owner).toEqual({ chat: chat.chat, user: chat.user });
        }
        const strays = db.prepare("SELECT count(*) AS n FROM inbox WHERE route_user IS NOT user");
        expect(strays.get()).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    },
  );

  it("lets several processes open the same old file at once", async () => {
    const path = olderFile(1);
    const before = allRows(path);
    const start = Date.now() + 1500;
    const worker = fileURLToPath(new URL("./upgradeWorker.ts", import.meta.url));
    const runs = Array.from(
      { length: 4 },
      () =>
        new Promise<{ code: number | null; output: string }>((done) => {
          const child = spawn(process.execPath, ["--import", "tsx", worker, path, String(start)], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk) => {
            output += chunk;
          });
          child.stderr.on("data", (chunk) => {
            output += chunk;
          });
          child.on("close", (code) => done({ code, output }));
        }),
    );
    for (const run of await Promise.all(runs)) {
      expect(run, run.output).toMatchObject({ code: 0, output: "upgraded\n" });
    }
    const db = new BetterSqlite3(path, { readonly: true });
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      db.close();
    }
    const after = allRows(path);
    expect(asSet(after.inbox ?? [], Object.keys(before.inbox?.[0] ?? {}))).toEqual(
      asSet(before.inbox ?? [], Object.keys(before.inbox?.[0] ?? {})),
    );
    expect(shape(path)).toEqual(await currentShape());
  }, 60_000);

  it("makes no copy of a new or an up-to-date file", async () => {
    const place = folder();
    await open(join(place, "gateway.sqlite3"));
    await open(join(place, "gateway.sqlite3"));
    expect(readdirSync(place).filter((name) => name.includes("before"))).toEqual([]);
  });

  it("keeps the markers older builds wrote, and opens a file that has them", async () => {
    const path = olderFile(20);
    const db = new BetterSqlite3(path);
    db.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY)");
    db.exec("INSERT INTO schema_migrations VALUES ('gateway-18'),('gateway-19'),('gateway-20')");
    db.close();
    await open(path);
    await open(path);
    const marks = new BetterSqlite3(path, { readonly: true });
    try {
      expect(marks.prepare("SELECT id FROM schema_migrations ORDER BY id").all()).toEqual([
        { id: "gateway-18" },
        { id: "gateway-19" },
        { id: "gateway-20" },
        { id: "gateway-22" },
      ]);
    } finally {
      marks.close();
    }
  });

  it("refuses a file newer than this build, and one with tables but no version", async () => {
    const newer = new SqliteDatabase(":memory:");
    await newer.run("PRAGMA user_version = 23");
    await expect(ensureSchema(newer)).rejects.toThrow(
      "This database was written by a later version of bott; update bott to open it",
    );
    await newer.close();
    const unnumbered = new SqliteDatabase(":memory:");
    await unnumbered.run("CREATE TABLE notes(id INTEGER)");
    await expect(ensureSchema(unnumbered)).rejects.toThrow("tables but no schema version");
    await unnumbered.close();
  });

  /** An older hosted database: the rows of a file at `version`, marked as an older build did. */
  function hostedAt(version: number): string {
    const path = olderFile(version);
    const db = new BetterSqlite3(path);
    db.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO schema_migrations VALUES (?)").run(`gateway-${version}`);
    db.close();
    return path;
  }

  /** Every table's rows from before are all still there afterwards. */
  function expectRowsKept(before: Record<string, Row[]>, path: string, version: number): void {
    const after = allRows(path);
    for (const [table, rows] of Object.entries(before)) {
      const columns = Object.keys(rows[0] ?? {});
      const kept = asSet(after[table] ?? [], columns);
      if (table === "session_owners" && version < 4) {
        expect(kept, table).toEqual(expect.arrayContaining(asSet(rows, columns)));
      } else {
        expect(kept, table).toEqual(asSet(rows, columns));
      }
    }
  }

  function markers(path: string): string[] {
    const db = new BetterSqlite3(path, { readonly: true });
    try {
      return (db.prepare("SELECT id FROM schema_migrations ORDER BY id").all() as Row[]).map(
        (row) => String(row.id),
      );
    } finally {
      db.close();
    }
  }

  it.each(OLDER)(
    "brings a hosted database at gateway-%i to 22, keeping its rows",
    async (version) => {
      const path = hostedAt(version);
      const before = allRows(path);
      const fake = new FakeD1(path);
      await ensureSchema(fake.database());
      await ensureSchema(fake.database());
      fake.connection.close();
      expect(markers(path)).toEqual([`gateway-${version}`, "gateway-22"].sort());
      expectRowsKept(before, path, version);
      expect(shape(path)).toEqual(await currentShape());
    },
  );

  it.each([
    [1, "is never answered"],
    [1, "is carried out but its answer is lost"],
    [17, "is never answered"],
    [17, "is carried out but its answer is lost"],
  ])(
    "finishes a hosted upgrade from gateway-%i when run again after any request that %s",
    async (version, how) => {
      const template = hostedAt(version);
      const before = allRows(template);
      // How many requests a whole upgrade takes, measured on a copy.
      copyFileSync(template, join(template, "..", "count.sqlite3"));
      const counting = new FakeD1(join(template, "..", "count.sqlite3"));
      await ensureSchema(counting.database());
      counting.connection.close();
      const total = counting.requests.length;
      expect(total).toBeGreaterThan(5);
      const expected = await currentShape();
      for (let cut = 1; cut < total; cut += 1) {
        const path = join(template, "..", `cut-${cut}.sqlite3`);
        copyFileSync(template, path);
        const fake = new FakeD1(path);
        const failed = Response.json(
          { success: false, errors: [{ message: "connection reset" }] },
          { status: 500 },
        );
        fake.fault = () => {
          const at = fake.requests.length;
          if (at < cut) return undefined;
          if (at === cut && how.includes("carried out")) {
            const body = fake.requests[at - 1] as { sql: string; params: unknown[] };
            const statement = fake.connection.prepare(body.sql);
            if (statement.reader) statement.all(...body.params);
            else statement.run(...body.params);
          }
          return failed.clone();
        };
        await expect(ensureSchema(fake.database()), `cut at ${cut}`).rejects.toThrow();
        expect(markers(path), `cut at ${cut}`).not.toContain("gateway-22");
        fake.fault = null;
        await ensureSchema(fake.database());
        fake.connection.close();
        expect(markers(path), `cut at ${cut}`).toContain("gateway-22");
        expectRowsKept(before, path, version);
        expect(shape(path), `cut at ${cut}`).toEqual(expected);
        rmSync(path, { force: true });
      }
    },
    // Every request is cut once, so a gateway-1 upgrade runs a few hundred times: about a
    // minute here, and several on a busy runner.
    600_000,
  );

  it("refuses a hosted database a later build set up", async () => {
    const fake = new FakeD1();
    fake.connection.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY)");
    fake.connection.exec("INSERT INTO schema_migrations VALUES ('gateway-9'),('gateway-23')");
    await expect(ensureSchema(fake.database())).rejects.toThrow(
      "This database was written by a later version of bott; update bott to open it",
    );
    fake.connection.close();
  });
});
