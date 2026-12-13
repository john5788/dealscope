// SPDX-License-Identifier: AGPL-3.0-or-later
// Source health (design §6.1): instance-wide, updated after every attempt to use a source.
import type { Database } from "bun:sqlite";

export type HealthStatus = "ok" | "degraded" | "blocked" | "disabled";

export interface SourceHealthRow {
  source: string;
  status: HealthStatus;
  last_ok_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
}

/** Blocked this many runs in a row: the source is marked blocked until a manual test succeeds. */
export const BLOCKED_AFTER = 3;

export function getSourceHealth(db: Database, source: string): SourceHealthRow | null {
  return db
    .query<SourceHealthRow, [string]>("SELECT * FROM source_health WHERE source = ?")
    .get(source);
}

export function recordSourceOk(db: Database, source: string, at: string): void {
  db.run(
    `INSERT INTO source_health (source, status, last_ok_at, consecutive_failures)
     VALUES (?, 'ok', ?, 0)
     ON CONFLICT (source) DO UPDATE SET status = 'ok', last_ok_at = excluded.last_ok_at,
       consecutive_failures = 0`,
    [source, at],
  );
}

export function recordSourceFailure(
  db: Database,
  source: string,
  failure: { blocked: boolean; message: string },
  at: string,
): HealthStatus {
  const prev = getSourceHealth(db, source);
  const failures = (prev?.consecutive_failures ?? 0) + 1;
  const status: HealthStatus =
    failure.blocked && failures >= BLOCKED_AFTER ? "blocked" : "degraded";
  db.run(
    `INSERT INTO source_health (source, status, last_error_at, last_error, consecutive_failures)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (source) DO UPDATE SET status = excluded.status,
       last_error_at = excluded.last_error_at, last_error = excluded.last_error,
       consecutive_failures = excluded.consecutive_failures`,
    [source, status, at, failure.message.slice(0, 500), failures],
  );
  return status;
}
