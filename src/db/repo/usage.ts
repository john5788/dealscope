// SPDX-License-Identifier: AGPL-3.0-or-later
// Requests to each marketplace, per hour and user (design §12): the shared request budget and the
// owner's usage page. These are SYSTEM QUERIES (they cross users on purpose): the budget is the
// instance's, and only the owner sees usage per person.
import type { Database } from "bun:sqlite";

/** The hour bucket of a time: "2026-12-20T14". */
export const hourOf = (iso: string) => iso.slice(0, 13);
const HOUR_MS = 3600_000;

export function addRequest(db: Database, source: string, userId: number, at: string): void {
  const time = Date.parse(at);
  recentTo(db, source, time).push({ at: time, n: 1 });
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

/** When each source was sent requests in the last hour, in memory: the table only has hour totals. */
const sent = new WeakMap<Database, Map<string, { at: number; n: number }[]>>();

/**
 * The source's recent requests. The first look after a start takes the table's totals, each as sent
 * as late as it can have been: that holds things back too long, never too short.
 */
function recentTo(db: Database, source: string, now: number): { at: number; n: number }[] {
  const all = sent.get(db) ?? new Map<string, { at: number; n: number }[]>();
  sent.set(db, all);
  let recent = all.get(source);
  if (!recent) {
    const hourStart = now - (now % HOUR_MS);
    const current = requestsSince(db, source, hourOf(new Date(now).toISOString()));
    const before =
      requestsSince(db, source, hourOf(new Date(now - HOUR_MS).toISOString())) - current;
    recent = [
      { at: hourStart - 1, n: before },
      { at: now, n: current },
    ];
  }
  recent = recent.filter((r) => r.n > 0 && r.at > now - HOUR_MS);
  all.set(source, recent);
  return recent;
}

/** For tests: forget when requests were sent, as a restart does. */
export const forgetSent = (db: Database): void => void sent.delete(db);

/** SYSTEM QUERY: requests to a source in the last 60 minutes, whatever the clock hour. */
export const requestsInLastHour = (db: Database, source: string, now: Date): number =>
  recentTo(db, source, now.getTime()).reduce((n, r) => n + r.n, 0);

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
