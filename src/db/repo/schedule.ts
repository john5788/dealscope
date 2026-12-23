// SPDX-License-Identifier: AGPL-3.0-or-later
// What the scheduler reads (design §12). These cross users on purpose: the scheduler works for
// everyone, and each run it queues acts only as the search's own user.
import type { Database } from "bun:sqlite";

export interface ScheduledSearch {
  searchId: number;
  userId: number;
  scheduleMinutes: number;
  /** The latest run's id and start, whatever its status; null when it has never run. */
  lastRunId: number | null;
  lastRunAt: string | null;
}

export interface ScheduledWant {
  wantId: number;
  userId: number;
  scheduleMinutes: number;
  searches: { searchId: number; lastRunId: number | null; lastRunAt: string | null }[];
}

const LATEST_RUN = `
  (SELECT r.id FROM runs r WHERE r.search_id = s.id ORDER BY r.id DESC LIMIT 1) AS lastRunId,
  (SELECT r.started_at FROM runs r WHERE r.search_id = s.id ORDER BY r.id DESC LIMIT 1) AS lastRunAt`;

/** SYSTEM QUERY (crosses users on purpose): saved searches with a schedule. */
export function scheduledSearches(db: Database): ScheduledSearch[] {
  return db
    .query<ScheduledSearch, []>(
      `SELECT s.id AS searchId, s.user_id AS userId, s.schedule_minutes AS scheduleMinutes,
              ${LATEST_RUN}
       FROM searches s
       WHERE s.kind = 'saved' AND s.archived_at IS NULL AND s.schedule_minutes > 0
       ORDER BY s.id`,
    )
    .all();
}

/** SYSTEM QUERY (crosses users on purpose): active wants with a schedule, and their searches. */
export function scheduledWants(db: Database): ScheduledWant[] {
  const rows = db
    .query<
      {
        wantId: number;
        userId: number;
        scheduleMinutes: number;
        searchId: number | null;
        lastRunId: number | null;
        lastRunAt: string | null;
      },
      []
    >(
      `SELECT w.id AS wantId, w.user_id AS userId, w.schedule_minutes AS scheduleMinutes,
              s.id AS searchId, ${LATEST_RUN}
       FROM wants w
       LEFT JOIN searches s ON s.want_id = w.id AND s.user_id = w.user_id
         AND s.kind = 'want' AND s.archived_at IS NULL
       WHERE w.status = 'active' AND w.schedule_minutes > 0
       ORDER BY w.id, s.id`,
    )
    .all();
  const out = new Map<number, ScheduledWant>();
  for (const r of rows) {
    let w = out.get(r.wantId);
    if (!w) {
      w = {
        wantId: r.wantId,
        userId: r.userId,
        scheduleMinutes: r.scheduleMinutes,
        searches: [],
      };
      out.set(r.wantId, w);
    }
    if (r.searchId !== null) {
      w.searches.push({ searchId: r.searchId, lastRunId: r.lastRunId, lastRunAt: r.lastRunAt });
    }
  }
  return [...out.values()];
}

/** SYSTEM QUERY (crosses users on purpose): scratch searches past their expiry. */
export function expiredScratchSearches(
  db: Database,
  now: string,
): { searchId: number; userId: number }[] {
  return db
    .query<{ searchId: number; userId: number }, [string]>(
      `SELECT id AS searchId, user_id AS userId FROM searches
       WHERE kind = 'scratch' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY id`,
    )
    .all(now);
}

/**
 * SYSTEM QUERY (crosses users on purpose): provisional products that active wants name, as the
 * phrase a catalog lookup samples (their names).
 */
export function provisionalWantedProducts(db: Database): string[] {
  return db
    .query<{ name: string }, []>(
      `SELECT DISTINCT m.display_name AS name FROM wants w
       JOIN want_products p ON p.want_id = w.id
       JOIN catalog_models m ON m.id = p.model_id
       WHERE w.status = 'active' AND m.status = 'provisional' AND m.merged_into IS NULL
       ORDER BY name`,
    )
    .all()
    .map((r) => r.name);
}
