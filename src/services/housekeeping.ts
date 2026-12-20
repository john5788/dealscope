// SPDX-License-Identifier: AGPL-3.0-or-later
// Daily housekeeping, at startup and every day, whether or not the scheduler is on: all local.
//   - A SQLite online backup of the database into data/backups/, keeping the last 7 (design §4.3).
//   - Expired sessions, OAuth codes, OAuth clients that never connected, old request counts.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pruneOAuth } from "../auth/oauth.ts";
import { deleteExpiredSessions } from "../db/repo/auth.ts";
import { pruneUsage } from "./usage.ts";

export const KEEP_BACKUPS = 7;
const DAILY = /^dealscope-(\d{4}-\d{2}-\d{2})\.db$/;

/**
 * Today's backup, unless there is one already: VACUUM INTO writes a consistent copy while the
 * database stays in use. Older daily backups beyond the last 7 are removed; migration backups
 * (pre-migrate-*) are left alone.
 */
export function backupDatabase(
  db: Database,
  dir: string,
  now: Date,
): { file: string | null; removed: string[] } {
  const name = `dealscope-${now.toISOString().slice(0, 10)}.db`;
  const file = join(dir, name);
  let made: string | null = null;
  if (!existsSync(file)) {
    const part = `${file}.part`;
    rmSync(part, { force: true });
    db.run("VACUUM INTO ?", [part]);
    // Renamed only once complete, so a crash never leaves a half backup under the real name.
    renameSync(part, file);
    made = file;
  }
  const daily = readdirSync(dir)
    .filter((f) => DAILY.test(f))
    .sort()
    .reverse();
  const removed = daily.slice(KEEP_BACKUPS);
  for (const f of removed) rmSync(join(dir, f), { force: true });
  return { file: made, removed };
}

export interface HousekeepingResult {
  backup: string | null;
  sessions: number;
  oauthCodes: number;
  oauthClients: number;
  usageRows: number;
}

export function housekeeping(db: Database, backupsDir: string, now: Date): HousekeepingResult {
  const backup = backupDatabase(db, backupsDir, now).file;
  const oauth = pruneOAuth(db, now);
  return {
    backup,
    sessions: deleteExpiredSessions(db, now.toISOString()),
    oauthCodes: oauth.codes,
    oauthClients: oauth.clients,
    usageRows: pruneUsage(db, now),
  };
}
