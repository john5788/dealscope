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
  fetchedAt: string;
}

/** One listing an eBay search for a product's asking prices found. */
export interface FoundListing {
  /** eBay's item id, to tell it from a live listing Dealscope has. */
  itemId: string | null;
  title: string;
  /** Shipping included. */
  price: number;
  condition: string | null;
  listedAt: string | null;
  categoryId: string | null;
}

/** What an eBay search for a product's asking prices found, not sorted to products yet. */
export interface FoundOnEbay {
  listings: readonly FoundListing[];
  fetchedAt: string;
}

/**
 * The listings behind each summary, in memory only and for its 6 hours: with them, a change in the
 * live market or the catalog is added up again instead of asking eBay again. Never written to the
 * database, so a restart leaves the summaries.
 */
const found = new WeakMap<Database, Map<string, FoundOnEbay>>();
const foundKey = (modelId: number, condition: string) => `${modelId}|${condition}`;
const foundEnds = (f: FoundOnEbay) => Date.parse(f.fetchedAt) + ASKING_TTL_MS;

export function putFound(db: Database, modelId: number, condition: string, f: FoundOnEbay): void {
  const all = found.get(db) ?? new Map<string, FoundOnEbay>();
  found.set(db, all);
  all.set(foundKey(modelId, condition), f);
}

/** For tests: forget what the searches found, as a restart does. */
export const forgetFound = (db: Database): void => void found.delete(db);

/** What the last search found, unless that's 6 hours ago. */
export function getFound(
  db: Database,
  modelId: number,
  condition: string,
  now: string,
): FoundOnEbay | null {
  const f = found.get(db)?.get(foundKey(modelId, condition));
  return f && foundEnds(f) > Date.parse(now) ? f : null;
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
 * At startup: the summaries stay, for their 6 hours, and are used until eBay is asked again, which
 * happens when they're next shown: another release may have sorted their listings. Rows in another
 * shape go.
 */
export function dropOtherShapes(db: Database): void {
  db.run("DELETE FROM comps_cache WHERE coalesce(json_extract(summary_json, '$.shape'), 1) <> ?", [
    ASKING_SHAPE,
  ]);
}

/**
 * Drop cached asking prices: one product's in one condition, or all of them. A summary is only
 * as good as the sorting it was made with, so a catalog change makes it wrong. What the searches
 * found stays then, to be sorted again; for one product it goes too, since a listing of it was said to
 * be something else, and the search may have found that one.
 */
export function clearAsking(db: Database, target?: { modelId: number; condition: string }): void {
  if (target) found.get(db)?.delete(foundKey(target.modelId, target.condition));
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
  // Rows in another shape are dropped at startup (dropOtherShapes).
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
  const searched = [...(found.get(db)?.values() ?? [])]
    .map(foundEnds)
    .filter((t) => t > Date.parse(now));
  const ends = [
    ...searched,
    ...(summary ? [Date.parse(summary)] : []),
    ...(seen ? [Date.parse(seen) + maxAgeMs] : []),
  ];
  return ends.length ? Math.min(...ends) : null;
}

/** Drop expired eBay summaries: they may not be kept past 6 hours (design §7.7). */
export function purgeExpiredAsking(db: Database, now: string): number {
  const all = found.get(db);
  for (const [k, f] of all ?? []) if (foundEnds(f) <= Date.parse(now)) all?.delete(k);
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
