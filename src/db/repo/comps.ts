// SPDX-License-Identifier: AGPL-3.0-or-later
// The comparables cache and the calibration factor (design §5, §8). eBay asking prices are cached
// as summaries only (no per-listing rows) and for at most 6 hours (design §7.7).
import type { Database } from "bun:sqlite";
import type { AskingFrom, AskingSummary } from "../../domain/estimate.ts";

export const ASKING_TTL_MS = 6 * 3600 * 1000;

export interface CachedAsking {
  summary: AskingSummary;
  /** The eBay category most of the asking listings were in, for calibration by category. */
  category: string | null;
  /** How many of its prices were live listings Dealscope found, and how many an eBay search's. */
  from: AskingFrom;
  /** Which of our own listings it counted. */
  listingIds: number[];
  /**
   * The live market it was made beside (marketKey): once that differs, it's out of date. Null after
   * a restart (outdateAsking).
   */
  market: string | null;
  fetchedAt: string;
}

export function putAsking(
  db: Database,
  modelId: number,
  condition: string,
  value: Omit<CachedAsking, "fetchedAt">,
  at: string,
): void {
  const expires = new Date(Date.parse(at) + ASKING_TTL_MS).toISOString();
  db.run(
    `INSERT INTO comps_cache (model_id, condition, source, summary_json, fetched_at, expires_at)
     VALUES (?, ?, 'ebay_asking', ?, ?, ?)
     ON CONFLICT (model_id, condition, source) DO UPDATE SET
       summary_json = excluded.summary_json, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`,
    [modelId, condition, JSON.stringify({ ...value, shape: ASKING_SHAPE }), at, expires],
  );
}

/**
 * The shape of a cached summary. Raise it when CachedAsking or AskingSummary changes, so a new
 * release doesn't read an old one's rows.
 */
const ASKING_SHAPE = 1;

/**
 * At startup: every cached summary is out of date, since another release may have sorted its
 * listings, and is made again when next shown. Until then it still says more than nothing, for its
 * 6 hours. Rows in another shape go.
 */
export function outdateAsking(db: Database): void {
  db.run("DELETE FROM comps_cache WHERE coalesce(json_extract(summary_json, '$.shape'), 1) <> ?", [
    ASKING_SHAPE,
  ]);
  db.run("UPDATE comps_cache SET summary_json = json_set(summary_json, '$.market', null)");
}

/**
 * Drop cached asking prices: one product's in one condition, or all of them. A summary is only
 * as good as the sorting it was made with, so a catalog change makes it wrong.
 */
export function clearAsking(db: Database, target?: { modelId: number; condition: string }): void {
  if (target)
    db.run(
      "DELETE FROM comps_cache WHERE source = 'ebay_asking' AND model_id = ? AND condition = ?",
      [target.modelId, target.condition],
    );
  else db.run("DELETE FROM comps_cache WHERE source = 'ebay_asking'");
}

/** A fresh cached summary, or null. Expired rows are never returned. */
export function getAsking(
  db: Database,
  modelId: number,
  condition: string,
  now: string,
): CachedAsking | null {
  const r = db
    .query<{ json: string; fetchedAt: string }, [number, string, string]>(
      `SELECT summary_json AS json, fetched_at AS fetchedAt FROM comps_cache
       WHERE model_id = ? AND condition = ? AND source = 'ebay_asking' AND expires_at > ?`,
    )
    .get(modelId, condition, now);
  if (!r) return null;
  // Rows in another shape are dropped at startup (outdateAsking).
  const { shape: _, ...v } = JSON.parse(r.json) as Omit<CachedAsking, "fetchedAt"> & {
    shape?: number;
  };
  return { ...v, fetchedAt: r.fetchedAt };
}

/**
 * When the next of the eBay prices estimates use now gets too old for them (design §7.7): a cached
 * summary, or a listing not seen since. Null when they use none.
 */
export function nextAskingExpiry(db: Database, now: string, maxAgeMs: number): number | null {
  const summary = db
    .query<{ at: string | null }, [string]>(
      "SELECT min(expires_at) AS at FROM comps_cache WHERE expires_at > ?",
    )
    .get(now)?.at;
  const seen = db
    .query<{ at: string | null }, [string]>(
      "SELECT min(last_seen_at) AS at FROM listings WHERE source = 'ebay' AND last_seen_at > ?",
    )
    .get(new Date(Date.parse(now) - maxAgeMs).toISOString())?.at;
  const ends = [
    ...(summary ? [Date.parse(summary)] : []),
    ...(seen ? [Date.parse(seen) + maxAgeMs] : []),
  ];
  return ends.length ? Math.min(...ends) : null;
}

/** Drop expired eBay summaries: they may not be kept past 6 hours (design §7.7). */
export function purgeExpiredAsking(db: Database, now: string): number {
  return db.run("DELETE FROM comps_cache WHERE expires_at <= ?", [now]).changes;
}

export function getCalibrationRow(
  db: Database,
  category: string,
  condition: string,
): { factor: number; points: number } | null {
  return db
    .query<{ factor: number; points: number }, [string, string]>(
      "SELECT factor, points FROM calibration WHERE category = ? AND condition = ?",
    )
    .get(category, condition);
}

export function setCalibrationRow(
  db: Database,
  category: string,
  condition: string,
  value: { factor: number; points: number },
  at: string,
): void {
  db.run(
    `INSERT INTO calibration (category, condition, factor, points, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (category, condition) DO UPDATE SET factor = excluded.factor, points = excluded.points,
       updated_at = excluded.updated_at`,
    [category, condition, value.factor, value.points, at],
  );
}

/** Back to no calibration for a condition: factor 1 from no sales, in every category. */
export function resetCalibration(db: Database, condition: string, at: string): void {
  db.run(
    "UPDATE calibration SET factor = 1, points = 0, updated_at = ? WHERE condition = ? AND points > 0",
    [at, condition],
  );
}
