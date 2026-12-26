// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../src/db/connection.ts";
import { currentVersion, MigrationError, migrate, schemaDrift } from "../src/db/migrate.ts";
import { MIGRATIONS } from "../src/db/migrations/index.ts";
import { makeTempDir, onTempCleanup, REPO_ROOT } from "./helpers/tmp.ts";

function freshDb(): { db: Database; dir: string } {
  const dir = makeTempDir("db");
  const db = openDatabase(join(dir, "dealscope.db"));
  onTempCleanup(() => db.close());
  return { db, dir };
}

function tables(db: Database): string[] {
  return db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((r) => r.name);
}

function columns(db: Database, table: string): string[] {
  return db
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .map((r) => r.name);
}

describe("migrations", () => {
  test("every .sql file is listed, in order", () => {
    const files = readdirSync(join(REPO_ROOT, "src", "db", "migrations"))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(MIGRATIONS.map((m) => `${m.name}.sql`)).toEqual(files);
    MIGRATIONS.forEach((m, i) => {
      expect(m.version).toBe(i + 1);
      expect(m.name.startsWith(String(m.version).padStart(4, "0"))).toBe(true);
    });
  });

  test("a fresh database migrates to the latest version, with WAL and foreign keys", () => {
    const { db, dir } = freshDb();
    const r = migrate(db, { backupsDir: dir });
    expect(r).toEqual({ from: 0, to: MIGRATIONS.length, applied: MIGRATIONS.map((m) => m.name) });
    expect(currentVersion(db)).toBe(MIGRATIONS.length);
    expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe(
      "wal",
    );
    expect(db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(
      1,
    );
    expect(tables(db)).toContain("users");
    expect(tables(db)).toContain("listing_prices");
    expect(tables(db)).toContain("search_listings");
    expect(tables(db)).not.toContain("observations");
  });

  test("running again is a no-op and takes no backup", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir });
    const again = migrate(db, { backupsDir: dir });
    expect(again.applied).toEqual([]);
    expect(again.backupFile).toBeUndefined();
  });

  test("pending migrations on an existing database take a backup first", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir });
    const extra = [
      ...MIGRATIONS,
      {
        version: MIGRATIONS.length + 1,
        name: "9999_test",
        sql: "CREATE TABLE t (x INTEGER) STRICT;",
      },
    ];
    const r = migrate(db, {
      backupsDir: dir,
      migrations: extra,
      now: () => new Date("2026-12-12T10:00:00Z"),
    });
    expect(r.applied).toEqual(["9999_test"]);
    expect(r.backupFile).toBeDefined();
    expect(existsSync(r.backupFile as string)).toBe(true);
    const backup = openDatabase(r.backupFile as string);
    expect(currentVersion(backup)).toBe(MIGRATIONS.length);
    expect(tables(backup)).not.toContain("t");
    backup.close();
  });

  test("a failing migration rolls back completely", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir });
    const bad = [
      ...MIGRATIONS,
      {
        version: MIGRATIONS.length + 1,
        name: "9999_bad",
        sql: "CREATE TABLE ok_t (x INTEGER); SELECT * FROM nope;",
      },
    ];
    expect(() => migrate(db, { backupsDir: dir, migrations: bad })).toThrow();
    expect(tables(db)).not.toContain("ok_t");
    expect(currentVersion(db)).toBe(MIGRATIONS.length);
  });

  test("a database newer than this build is refused", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir });
    db.run("INSERT INTO schema_version (version, name, applied_at) VALUES (999, 'future', 'x')");
    expect(() => migrate(db, { backupsDir: dir })).toThrow(MigrationError);
  });
});

describe("a database made by an earlier build of an edited migration", () => {
  const edited = (sql: string) => [{ version: 1, name: "0001_init", sql }];
  const BEFORE = "CREATE TABLE wants (id INTEGER PRIMARY KEY, spec TEXT) STRICT;";
  const AFTER = [
    "CREATE TABLE wants (id INTEGER PRIMARY KEY, spec TEXT, params_json TEXT) STRICT;",
    "CREATE TABLE catalog_state (id INTEGER PRIMARY KEY) STRICT;",
    "CREATE INDEX wants_spec ON wants (spec);",
  ].join("\n");

  test("a database that matches its migrations starts normally", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir });
    expect(schemaDrift(db)).toEqual([]);
    expect(() => migrate(db, { backupsDir: dir })).not.toThrow();
  });

  test("is refused, naming what's missing or different", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir, migrations: edited(BEFORE) });
    expect(schemaDrift(db, edited(AFTER))).toEqual([
      "table wants: missing column params_json",
      "missing table catalog_state",
      "missing index wants_spec",
    ]);
    const err = (() => {
      try {
        migrate(db, { backupsDir: dir, migrations: edited(AFTER) });
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(MigrationError);
    expect(String((err as Error).message)).toContain("Move the database aside");
    expect(String((err as Error).message)).toContain("missing table catalog_state");
  });

  test("tables the migrations don't make are reported too", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir });
    db.run("CREATE TABLE stray (x INTEGER)");
    expect(schemaDrift(db)).toEqual(["unexpected table stray"]);
    expect(() => migrate(db, { backupsDir: dir })).toThrow(MigrationError);
  });

  test("a newly added migration still applies; the check runs on the result", () => {
    const { db, dir } = freshDb();
    migrate(db, { backupsDir: dir, migrations: edited(BEFORE) });
    const next = [
      ...edited(BEFORE),
      { version: 2, name: "0002_x", sql: "ALTER TABLE wants ADD COLUMN params_json TEXT;" },
    ];
    expect(migrate(db, { backupsDir: dir, migrations: next }).applied).toEqual(["0002_x"]);
    expect(schemaDrift(db, next)).toEqual([]);
  });
});

describe("schema rules", () => {
  const { db, dir } = freshDb();
  migrate(db, { backupsDir: dir });

  // Personal data (design §4.5). Tables reached only through a personal parent are listed separately.
  const PERSONAL = [
    "sessions",
    "api_tokens",
    "user_settings",
    "user_source_settings",
    "wants",
    "searches",
    "listing_marks",
    "notes",
    "preferences",
    "preference_suggestions",
    "comparisons",
    "feedback",
    "agent_state",
    "activity",
    "changes",
  ];
  const PERSONAL_VIA_PARENT: Record<string, string> = {
    runs: "searches",
    search_listings: "searches",
    search_hides: "searches",
    comparison_items: "comparisons",
  };

  test("every personal table has a NOT NULL user_id", () => {
    for (const t of PERSONAL) {
      const col = db
        .query<{ name: string; type: string; notnull: number; pk: number }, []>(
          `PRAGMA table_info(${t})`,
        )
        .all()
        .find((c) => c.name === "user_id");
      // An INTEGER PRIMARY KEY is the rowid and can never be NULL, though SQLite reports notnull = 0.
      const notNull = col ? col.notnull === 1 || (col.pk === 1 && col.type === "INTEGER") : false;
      expect({ t, notNull }).toEqual({ t, notNull: true });
    }
  });

  test("tables reached through a personal parent reference it", () => {
    for (const [t, parent] of Object.entries(PERSONAL_VIA_PARENT)) {
      const fks = db
        .query<{ table: string }, []>(`PRAGMA foreign_key_list(${t})`)
        .all()
        .map((f) => f.table);
      expect({ t, fks }).toEqual({ t, fks: expect.arrayContaining([parent]) });
    }
  });

  test("no eBay-derived prices or counts in the catalog tables (design §7.7)", () => {
    for (const t of tables(db).filter((n) => n.startsWith("catalog_") && n !== "catalog_samples")) {
      const bad = columns(db, t).filter((c) => /price|count|median|sold|qty|quantity/i.test(c));
      expect({ t, bad }).toEqual({ t, bad: [] });
    }
  });

  test("eBay listings can't carry a seller (design §7.7)", () => {
    const insert = (source: string) =>
      db.run(
        "INSERT INTO listings (source, source_listing_id, url, title, seller, first_seen_at, last_seen_at) VALUES (?, ?, 'u', 't', 'someone', 'x', 'x')",
        [source, `id-${source}`],
      );
    expect(() => insert("ebay")).toThrow();
    expect(() => insert("craigslist")).not.toThrow();
  });

  test("foreign keys are enforced", () => {
    expect(() =>
      db.run(
        "INSERT INTO searches (user_id, kind, name, query, created_by, created_at) VALUES (424242, 'saved', 'n', 'q', 'user', 'x')",
      ),
    ).toThrow();
  });
});
