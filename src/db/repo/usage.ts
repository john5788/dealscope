// SPDX-License-Identifier: AGPL-3.0-or-later
// Requests to each marketplace, per hour and user (design §12): the shared request budget and the
// owner's usage page. These are SYSTEM QUERIES (they cross users on purpose): the budget is the
// instance's, and only the owner sees usage per person.
import type { Database } from "bun:sqlite";

/** The hour bucket of a time: "2026-12-20T14". */
export const hourOf = (iso: string) => iso.slice(0, 13);

export function addRequest(db: Database, source: string, userId: number, at: string): void {
  db.run(
    `INSERT INTO source_requests (hour, source, user_id, requests) VALUES (?, ?, ?, 1)
     ON CONFLICT (hour, source, user_id) DO UPDATE SET requests = requests + 1`,
    [hourOf(at), source, userId],
  );
}

/** SYSTEM QUERY: requests to a source in the hours from `fromHour` on (inclusive). */
export function requestsSince(db: Database, source: string, fromHour: string): number {
  return (
    db
      .query<{ n: number | null }, [string, string]>(
        "SELECT sum(requests) AS n FROM source_requests WHERE source = ? AND hour >= ?",
      )
      .get(source, fromHour)?.n ?? 0
  );
}

/**
 * SYSTEM QUERY: requests to a source in about the last 60 minutes. Requests are counted by the hour,
 * so of the hour before this one it takes the share that's still within 60 minutes.
 */
export function requestsInLastHour(db: Database, source: string, now: Date): number {
  const thisHour = hourOf(now.toISOString());
  const hourBefore = hourOf(new Date(now.getTime() - 3600_000).toISOString());
  const current = requestsSince(db, source, thisHour);
  const before = requestsSince(db, source, hourBefore) - current;
  return current + before * (1 - (now.getTime() % 3600_000) / 3600_000);
}

/** SYSTEM QUERY: requests per user and source since an hour. */
export function requestsByUser(
  db: Database,
  fromHour: string,
): { userId: number; source: string; requests: number }[] {
  return db
    .query<{ userId: number; source: string; requests: number }, [string]>(
      `SELECT user_id AS userId, source, sum(requests) AS requests FROM source_requests
       WHERE hour >= ? GROUP BY user_id, source ORDER BY user_id, source`,
    )
    .all(fromHour);
}

/** SYSTEM QUERY: runs per user since a time. */
export function runsByUser(db: Database, since: string): { userId: number; runs: number }[] {
  return db
    .query<{ userId: number; runs: number }, [string]>(
      `SELECT s.user_id AS userId, count(*) AS runs FROM runs r JOIN searches s ON s.id = r.search_id
       WHERE r.started_at >= ? GROUP BY s.user_id`,
    )
    .all(since);
}

/** SYSTEM QUERY: saved searches and wants per user. */
export function countsByUser(
  db: Database,
): { userId: number; savedSearches: number; scratchSearches: number; wants: number }[] {
  return db
    .query<{ userId: number; savedSearches: number; scratchSearches: number; wants: number }, []>(
      `SELECT u.id AS userId,
         (SELECT count(*) FROM searches s WHERE s.user_id = u.id AND s.kind = 'saved' AND s.archived_at IS NULL) AS savedSearches,
         (SELECT count(*) FROM searches s WHERE s.user_id = u.id AND s.kind = 'scratch' AND s.archived_at IS NULL) AS scratchSearches,
         (SELECT count(*) FROM wants w WHERE w.user_id = u.id) AS wants
       FROM users u ORDER BY u.id`,
    )
    .all();
}

/** SYSTEM QUERY: forget hours older than this. */
export function pruneRequests(db: Database, beforeHour: string): number {
  return db.run("DELETE FROM source_requests WHERE hour < ?", [beforeHour]).changes;
}
