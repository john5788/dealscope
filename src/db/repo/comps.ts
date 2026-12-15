// SPDX-License-Identifier: AGPL-3.0-or-later
// The comparables cache and the calibration factor (design §5, §8). eBay asking prices are cached
// as summaries only (no per-listing rows) and for at most 6 hours (design §7.7).
import type { Database } from "bun:sqlite";
import type { AskingSummary } from "../../domain/estimate.ts";

export const ASKING_TTL_MS = 6 * 3600 * 1000;

/** One key per set of constraints, independent of order: "display type=amoled|size=51mm". */
export function constraintsKey(constraints: Record<string, string>): string {
  return Object.entries(constraints)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([a, v]) => `${a}=${v}`)
    .join("|");
}

export interface CachedAsking {
  summary: AskingSummary;
  /** The eBay category most of the asking listings were in, for calibration by category. */
  category: string | null;
  fetchedAt: string;
}

export function putAsking(
  db: Database,
  modelId: number,
  constraints: Record<string, string>,
  condition: string,
  value: { summary: AskingSummary; category: string | null },
  at: string,
): void {
  const expires = new Date(Date.parse(at) + ASKING_TTL_MS).toISOString();
  db.run(
    `INSERT INTO comps_cache (model_id, constraints_key, condition, source, summary_json, fetched_at, expires_at)
     VALUES (?, ?, ?, 'ebay_asking', ?, ?, ?)
     ON CONFLICT (model_id, constraints_key, condition, source) DO UPDATE SET
       summary_json = excluded.summary_json, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`,
    [modelId, constraintsKey(constraints), condition, JSON.stringify(value), at, expires],
  );
}

/** A fresh cached summary, or null. Expired rows are never returned. */
export function getAsking(
  db: Database,
  modelId: number,
  constraints: Record<string, string>,
  condition: string,
  now: string,
): CachedAsking | null {
  const r = db
    .query<{ json: string; fetchedAt: string }, [number, string, string, string]>(
      `SELECT summary_json AS json, fetched_at AS fetchedAt FROM comps_cache
       WHERE model_id = ? AND constraints_key = ? AND condition = ? AND source = 'ebay_asking' AND expires_at > ?`,
    )
    .get(modelId, constraintsKey(constraints), condition, now);
  if (!r) return null;
  const v = JSON.parse(r.json) as { summary: AskingSummary; category: string | null };
  return { ...v, fetchedAt: r.fetchedAt };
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
