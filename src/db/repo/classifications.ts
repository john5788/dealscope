// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifications (design §7.3): the rules' verdict on each listing, once for everyone.
import type { Database } from "bun:sqlite";
import type { Classification } from "../../domain/classify.ts";

export interface ClassificationRow {
  listingId: number;
  modelId: number | null;
  family: string | null;
  axes: Record<string, string>;
  confidence: number;
  flags: string[];
  leftover: string[];
  matched: string | null;
  catalogVersion: number;
  classifiedAt: string;
}

interface Raw {
  listingId: number;
  modelId: number | null;
  family: string | null;
  axes: string;
  confidence: number;
  flags: string;
  catalogVersion: number;
  classifiedAt: string;
}

function parse(r: Raw): ClassificationRow {
  const f = JSON.parse(r.flags) as {
    flags?: string[];
    leftover?: string[];
    matched?: string | null;
  };
  return {
    listingId: r.listingId,
    modelId: r.modelId,
    family: r.family,
    axes: JSON.parse(r.axes) as Record<string, string>,
    confidence: r.confidence,
    flags: f.flags ?? [],
    leftover: f.leftover ?? [],
    matched: f.matched ?? null,
    catalogVersion: r.catalogVersion,
    classifiedAt: r.classifiedAt,
  };
}

const COLUMNS = `listing_id AS listingId, model_id AS modelId, family, axes_json AS axes, confidence,
  flags_json AS flags, catalog_version AS catalogVersion, classified_at AS classifiedAt`;

export function upsertClassification(
  db: Database,
  listingId: number,
  c: Classification,
  catalogVersion: number,
  at: string,
): void {
  db.run(
    `INSERT INTO classifications (listing_id, model_id, family, axes_json, confidence, flags_json,
       catalog_version, classified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (listing_id) DO UPDATE SET model_id = excluded.model_id, family = excluded.family,
       axes_json = excluded.axes_json, confidence = excluded.confidence,
       flags_json = excluded.flags_json, catalog_version = excluded.catalog_version,
       classified_at = excluded.classified_at`,
    [
      listingId,
      c.modelId,
      c.family,
      JSON.stringify(c.axes),
      c.confidence,
      JSON.stringify({ flags: c.flags, leftover: c.leftover, matched: c.matched }),
      catalogVersion,
      at,
    ],
  );
}

export function getClassifications(
  db: Database,
  listingIds: readonly number[],
): Map<number, ClassificationRow> {
  const out = new Map<number, ClassificationRow>();
  const stmt = db.query<Raw, [number]>(
    `SELECT ${COLUMNS} FROM classifications WHERE listing_id = ?`,
  );
  for (const id of listingIds) {
    const r = stmt.get(id);
    if (r) out.set(id, parse(r));
  }
  return out;
}

/** Listings classified to any of these models. */
export function listingsClassifiedAs(db: Database, modelIds: readonly number[]): number[] {
  if (modelIds.length === 0) return [];
  return db
    .query<{ id: number }, number[]>(
      `SELECT listing_id AS id FROM classifications
       WHERE model_id IN (${modelIds.map(() => "?").join(",")}) ORDER BY listing_id`,
    )
    .all(...modelIds)
    .map((r) => r.id);
}

/** Listings classified against an older catalog, or never classified. */
export function staleListings(db: Database, version: number): number[] {
  return db
    .query<{ id: number }, [number]>(
      `SELECT l.id FROM listings l LEFT JOIN classifications c ON c.listing_id = l.id
       WHERE c.listing_id IS NULL OR c.catalog_version < ? ORDER BY l.id`,
    )
    .all(version)
    .map((r) => r.id);
}

/** Classifications that left model-like words after their alias, for finding new models. */
export function classificationsWithLeftovers(db: Database): ClassificationRow[] {
  return db
    .query<Raw, []>(
      `SELECT ${COLUMNS} FROM classifications
       WHERE model_id IS NOT NULL AND json_array_length(flags_json, '$.leftover') > 0`,
    )
    .all()
    .map(parse);
}

export function countClassifiedAs(db: Database, modelId: number): number {
  return (
    db
      .query<{ n: number }, [number]>(
        "SELECT COUNT(*) AS n FROM classifications WHERE model_id = ?",
      )
      .get(modelId)?.n ?? 0
  );
}

/** What classification reads from a listing: its title, MPN, condition and fetched description. */
export interface ClassifyInput {
  id: number;
  source: string;
  title: string;
  mpn: string | null;
  condition: string | null;
  description: string | null;
}

export function classifyInputs(db: Database, listingIds: readonly number[]): ClassifyInput[] {
  const stmt = db.query<ClassifyInput, [number]>(
    `SELECT l.id, l.source, l.title, l.mpn, l.condition, d.description
     FROM listings l LEFT JOIN listing_details d ON d.listing_id = l.id WHERE l.id = ?`,
  );
  return listingIds.map((id) => stmt.get(id)).filter((r): r is ClassifyInput => r !== null);
}
