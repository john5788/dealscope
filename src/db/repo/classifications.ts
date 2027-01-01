// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifications (design §7.3): the rules' verdict on each listing, once for everyone.
import type { Database } from "bun:sqlite";
import { CLASSIFY_RULES, type Classification } from "../../domain/classify.ts";
import { idList, oneEach } from "../bulk.ts";

export interface ClassificationRow {
  listingId: number;
  modelId: number | null;
  /** "One of these", when the product isn't clear. */
  candidates: number[];
  line: string | null;
  confidence: number;
  flags: string[];
  matched: string | null;
  catalogVersion: number;
  classifiedAt: string;
}

interface Raw {
  listingId: number;
  modelId: number | null;
  line: string | null;
  confidence: number;
  flags: string;
  catalogVersion: number;
  classifiedAt: string;
}

function parse(r: Raw): ClassificationRow {
  const f = JSON.parse(r.flags) as {
    flags?: string[];
    candidates?: number[];
    matched?: string | null;
  };
  return {
    listingId: r.listingId,
    modelId: r.modelId,
    candidates: f.candidates ?? [],
    line: r.line,
    confidence: r.confidence,
    flags: f.flags ?? [],
    matched: f.matched ?? null,
    catalogVersion: r.catalogVersion,
    classifiedAt: r.classifiedAt,
  };
}

const COLUMNS = `listing_id AS listingId, model_id AS modelId, line_key AS line, confidence,
  flags_json AS flags, catalog_version AS catalogVersion, classified_at AS classifiedAt`;

export function upsertClassification(
  db: Database,
  listingId: number,
  c: Classification,
  catalogVersion: number,
  at: string,
): void {
  db.run(
    `INSERT INTO classifications (listing_id, model_id, line_key, confidence, flags_json,
       catalog_version, classified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (listing_id) DO UPDATE SET model_id = excluded.model_id,
       line_key = excluded.line_key, confidence = excluded.confidence,
       flags_json = excluded.flags_json, catalog_version = excluded.catalog_version,
       classified_at = excluded.classified_at`,
    [
      listingId,
      c.modelId,
      c.line,
      c.confidence,
      JSON.stringify({
        flags: c.flags,
        candidates: c.candidates,
        matched: c.matched,
        rules: CLASSIFY_RULES,
      }),
      catalogVersion,
      at,
    ],
  );
}

export function getClassifications(
  db: Database,
  listingIds: readonly number[],
): Map<number, ClassificationRow> {
  const rows = db
    .query<Raw, [string]>(
      `SELECT ${COLUMNS} FROM classifications
       WHERE listing_id IN (SELECT value FROM json_each(?))`,
    )
    .all(idList(listingIds));
  return oneEach(listingIds, rows, (r) => r.listingId, parse);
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

/** Listings that could be one of these products ("one of these"), by their candidates. */
export function listingsWithCandidates(db: Database, modelIds: readonly number[]): number[] {
  if (modelIds.length === 0) return [];
  return db
    .query<{ id: number }, number[]>(
      `SELECT DISTINCT c.listing_id AS id FROM classifications c,
         json_each(c.flags_json, '$.candidates') j
       WHERE c.model_id IS NULL AND j.value IN (${modelIds.map(() => "?").join(",")})
       ORDER BY c.listing_id`,
    )
    .all(...modelIds)
    .map((r) => r.id);
}

/** Listings in a product line whose product isn't known. */
export function listingsInLineOnly(db: Database, lineKey: string): number[] {
  return db
    .query<{ id: number }, [string]>(
      `SELECT listing_id AS id FROM classifications
       WHERE model_id IS NULL AND line_key = ? ORDER BY listing_id`,
    )
    .all(lineKey)
    .map((r) => r.id);
}

/** Listings classified against an older catalog or older rules, or never classified. */
export function staleListings(db: Database, version: number): number[] {
  return db
    .query<{ id: number }, [number, number]>(
      `SELECT l.id FROM listings l LEFT JOIN classifications c ON c.listing_id = l.id
       WHERE c.listing_id IS NULL OR c.catalog_version < ?
         OR json_extract(c.flags_json, '$.rules') IS NOT ? ORDER BY l.id`,
    )
    .all(version, CLASSIFY_RULES)
    .map((r) => r.id);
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

/** What classification reads from a listing: its title, MPN, price, condition and fetched description. */
export interface ClassifyInput {
  id: number;
  source: string;
  title: string;
  mpn: string | null;
  condition: string | null;
  price: number | null;
  description: string | null;
}

export function classifyInputs(db: Database, listingIds: readonly number[]): ClassifyInput[] {
  const stmt = db.query<ClassifyInput, [number]>(
    `SELECT l.id, l.source, l.title, l.mpn, l.condition, l.price, d.description
     FROM listings l LEFT JOIN listing_details d ON d.listing_id = l.id WHERE l.id = ?`,
  );
  return listingIds.map((id) => stmt.get(id)).filter((r): r is ClassifyInput => r !== null);
}
