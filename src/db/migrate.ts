// SPDX-License-Identifier: AGPL-3.0-or-later
// Numbered SQL migrations with a schema_version table (design §4).
// Before applying migrations to an existing database, take a backup (design §4.6).
// After migrating, the database's schema must be exactly what the migrations build: a database
// made by an earlier build of an edited migration is refused with what differs, not left to fail
// later in a query.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { MIGRATIONS, type Migration } from "./migrations/index.ts";

export class MigrationError extends Error {}

export interface MigrateResult {
  from: number;
  to: number;
  applied: string[];
  backupFile?: string;
}

export function currentVersion(db: Database): number {
  db.run(
    "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT",
  );
  const row = db
    .query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM schema_version")
    .get();
  return row?.v ?? 0;
}

export function migrate(
  db: Database,
  opts: { backupsDir: string; now?: () => Date; migrations?: readonly Migration[] },
): MigrateResult {
  const migrations = opts.migrations ?? MIGRATIONS;
  const now = opts.now ?? (() => new Date());
  const from = currentVersion(db);
  const latest = migrations.at(-1)?.version ?? 0;
  if (from > latest) {
    throw new MigrationError(
      `the database is at schema version ${from}, newer than this Dealscope (${latest}). Use a newer release.`,
    );
  }
  const pending = migrations.filter((m) => m.version > from);
  const result: MigrateResult = { from, to: from, applied: [] };
  if (pending.length === 0) {
    assertSchemaMatches(db, migrations);
    return result;
  }

  if (from > 0) {
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    const file = join(opts.backupsDir, `pre-migrate-v${from}-${stamp}.db`);
    db.run("VACUUM INTO ?", [file]);
    result.backupFile = file;
  }

  const insert = db.prepare(
    "INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)",
  );
  for (const m of pending) {
    db.transaction(() => {
      db.run(m.sql);
      insert.run(m.version, m.name, now().toISOString());
    })();
    result.applied.push(m.name);
    result.to = m.version;
  }
  if (from > 0) assertSchemaMatches(db, migrations);
  return result;
}

interface SchemaObject {
  type: string;
  name: string;
  sql: string;
}

function schemaOf(db: Database): Map<string, SchemaObject> {
  const rows = db
    .query<SchemaObject, []>(
      "SELECT type, name, coalesce(sql, '') AS sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
    )
    .all();
  return new Map(rows.map((r) => [r.name, { ...r, sql: r.sql.replace(/\s+/g, " ").trim() }]));
}

function columnsOf(db: Database, table: string): string[] {
  return db
    .query<{ name: string }, []>(
      `SELECT name FROM pragma_table_info('${table.replace(/'/g, "''")}')`,
    )
    .all()
    .map((r) => r.name);
}

/**
 * How the database's schema differs from what the migrations build on an empty database, one
 * line per difference; empty when they match.
 */
export function schemaDrift(db: Database, migrations: readonly Migration[] = MIGRATIONS): string[] {
  const fresh = new Database(":memory:");
  try {
    currentVersion(fresh);
    for (const m of migrations) fresh.run(m.sql);
    const want = schemaOf(fresh);
    const have = schemaOf(db);
    const out: string[] = [];
    for (const [name, w] of want) {
      const h = have.get(name);
      if (!h) {
        out.push(`missing ${w.type} ${name}`);
        continue;
      }
      if (h.sql === w.sql) continue;
      if (w.type !== "table" || h.type !== "table") {
        out.push(`${w.type} ${name} is defined differently`);
        continue;
      }
      const wc = columnsOf(fresh, name);
      const hc = columnsOf(db, name);
      const missing = wc.filter((c) => !hc.includes(c));
      const extra = hc.filter((c) => !wc.includes(c));
      const parts = [
        missing.length ? `missing column ${missing.join(", ")}` : "",
        extra.length ? `unexpected column ${extra.join(", ")}` : "",
      ].filter(Boolean);
      out.push(`table ${name}: ${parts.length ? parts.join("; ") : "defined differently"}`);
    }
    for (const [name, h] of have) {
      if (!want.has(name)) out.push(`unexpected ${h.type} ${name}`);
    }
    return out;
  } finally {
    fresh.close();
  }
}

function assertSchemaMatches(db: Database, migrations: readonly Migration[]): void {
  const drift = schemaDrift(db, migrations);
  if (drift.length === 0) return;
  const version = migrations.at(-1)?.name ?? "none";
  throw new MigrationError(
    `the database's schema doesn't match this build's migrations (up to ${version}). It was ` +
      "probably made by an earlier build whose migration has since been edited (allowed only " +
      `before the first release). Move the database aside to start fresh.\n  - ${drift.join("\n  - ")}`,
  );
}
