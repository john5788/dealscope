// SPDX-License-Identifier: AGPL-3.0-or-later
// Numbered SQL migrations with a schema_version table (design §4).
// Before applying migrations to an existing database, take a backup (design §4.6).
import type { Database } from "bun:sqlite";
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
  if (pending.length === 0) return result;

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
  return result;
}
