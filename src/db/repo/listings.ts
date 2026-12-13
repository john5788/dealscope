// SPDX-License-Identifier: AGPL-3.0-or-later
// Listings, observations and availability checks: shared facts (design §5.1). Personal state
// (marks, notes, hides) lives in other tables and is always read per user.
import type { Database } from "bun:sqlite";
import type { DerivedCheck, DerivedObservation } from "../../domain/derive.ts";

export interface ListingInput {
  source: string;
  sourceListingId: string;
  url: string;
  title: string;
  imageUrl: string | null;
  location: string | null;
  condition: string;
  seller: string | null;
  mpn: string | null;
  category: string | null;
  rawJson: string | null;
}

export interface ListingRow {
  id: number;
  source: string;
  source_listing_id: string;
  url: string;
  title: string;
  image_url: string | null;
  location: string | null;
  condition: string | null;
  seller: string | null;
  mpn: string | null;
  category: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

/**
 * Insert or refresh a listing by (source, source_listing_id). Optional fields keep their old
 * value when a later result lacks them (e.g. a Craigslist photo that didn't match this time).
 */
export function upsertListing(db: Database, l: ListingInput, at: string): number {
  // Defence in depth: the schema also refuses an eBay seller (design §7.7).
  const seller = l.source === "ebay" ? null : l.seller;
  const row = db
    .query<{ id: number }, (string | null)[]>(
      `INSERT INTO listings (source, source_listing_id, url, title, image_url, location, condition,
         seller, mpn, category, first_seen_at, last_seen_at, raw_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (source, source_listing_id) DO UPDATE SET
         url = excluded.url,
         title = excluded.title,
         image_url = COALESCE(excluded.image_url, image_url),
         location = COALESCE(excluded.location, location),
         condition = excluded.condition,
         seller = COALESCE(excluded.seller, seller),
         mpn = COALESCE(excluded.mpn, mpn),
         category = COALESCE(excluded.category, category),
         last_seen_at = excluded.last_seen_at,
         raw_json = COALESCE(excluded.raw_json, raw_json)
       RETURNING id`,
    )
    .get(
      l.source,
      l.sourceListingId,
      l.url,
      l.title,
      l.imageUrl,
      l.location,
      l.condition,
      seller,
      l.mpn,
      l.category,
      at,
      at,
      l.rawJson,
    );
  if (!row) throw new Error("upsert into listings returned no id");
  return row.id;
}

export function getListings(db: Database, ids: readonly number[]): Map<number, ListingRow> {
  const out = new Map<number, ListingRow>();
  if (ids.length === 0) return out;
  const stmt = db.query<ListingRow, [number]>(
    `SELECT id, source, source_listing_id, url, title, image_url, location, condition, seller, mpn,
       category, first_seen_at, last_seen_at FROM listings WHERE id = ?`,
  );
  for (const id of ids) {
    const r = stmt.get(id);
    if (r) out.set(id, r);
  }
  return out;
}

export function insertObservation(
  db: Database,
  o: {
    runId: number;
    listingId: number;
    price: number | null;
    shipping: number | null;
    position: number;
  },
): void {
  db.run(
    "INSERT INTO observations (run_id, listing_id, price, shipping, position) VALUES (?, ?, ?, ?, ?)",
    [o.runId, o.listingId, o.price, o.shipping, o.position],
  );
}

/** One search's observations from its finished runs. */
export function searchObservations(db: Database, searchId: number): DerivedObservation[] {
  return db
    .query<DerivedObservation, [number]>(
      `SELECT o.run_id AS runId, o.listing_id AS listingId, o.price AS price
       FROM observations o JOIN runs r ON r.id = o.run_id
       WHERE r.search_id = ? AND r.status IN ('ok', 'partial')`,
    )
    .all(searchId);
}

/**
 * A listing's observations from finished runs of every search (prices are shared facts).
 * `exceptRunId` leaves out a run that is still being written.
 */
export function listingObservations(
  db: Database,
  listingId: number,
  exceptRunId: number | null = null,
): DerivedObservation[] {
  return db
    .query<DerivedObservation, [number, number]>(
      `SELECT o.run_id AS runId, o.listing_id AS listingId, o.price AS price
       FROM observations o JOIN runs r ON r.id = o.run_id
       WHERE o.listing_id = ? AND r.status IN ('ok', 'partial') AND r.id <> ?
       ORDER BY o.run_id`,
    )
    .all(listingId, exceptRunId ?? -1);
}

export function listingChecks(db: Database, listingId: number): DerivedCheck[] {
  return db
    .query<DerivedCheck, [number]>(
      `SELECT id, listing_id AS listingId, result, after_run_id AS afterRunId
       FROM availability_checks WHERE listing_id = ? ORDER BY id`,
    )
    .all(listingId);
}

export function insertCheck(
  db: Database,
  c: {
    listingId: number;
    checkedAt: string;
    result: "live" | "gone" | "unknown";
    method: string;
    detail: string | null;
    afterRunId: number | null;
  },
): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO availability_checks (listing_id, checked_at, result, method, detail, after_run_id)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(c.listingId, c.checkedAt, c.result, c.method, c.detail, c.afterRunId);
  if (!row) throw new Error("insert into availability_checks returned no id");
  return row.id;
}

export interface Tracker {
  userId: number;
  /** The user's search that most recently observed the listing; null if only a mark ties them. */
  searchId: number | null;
}

/**
 * SYSTEM QUERY (crosses users on purpose): who follows a listing, for fanning out shared facts
 * such as price changes and gone/back to each user's change log. Followers are users with an
 * unarchived search that observed it, or a mark on it other than "passed". Returns user and
 * search ids only; nothing personal is read.
 */
export function listingTrackers(
  db: Database,
  listingId: number,
  exceptRunId: number | null = null,
): Tracker[] {
  const bySearch = db
    .query<{ userId: number; searchId: number; lastRun: number }, [number, number]>(
      `SELECT s.user_id AS userId, s.id AS searchId, MAX(r.id) AS lastRun
       FROM observations o
       JOIN runs r ON r.id = o.run_id
       JOIN searches s ON s.id = r.search_id
       WHERE o.listing_id = ? AND r.id <> ? AND r.status IN ('ok', 'partial')
         AND s.archived_at IS NULL
       GROUP BY s.user_id, s.id`,
    )
    .all(listingId, exceptRunId ?? -1);
  const best = new Map<number, { searchId: number; lastRun: number }>();
  for (const r of bySearch) {
    const cur = best.get(r.userId);
    if (!cur || r.lastRun > cur.lastRun) best.set(r.userId, r);
  }
  const out: Tracker[] = [...best].map(([userId, r]) => ({ userId, searchId: r.searchId }));
  const marked = db
    .query<{ userId: number }, [number]>(
      `SELECT user_id AS userId FROM listing_marks
       WHERE listing_id = ? AND (verdict IS NULL OR verdict <> 'passed')`,
    )
    .all(listingId);
  for (const m of marked) {
    if (!best.has(m.userId)) out.push({ userId: m.userId, searchId: null });
  }
  return out.sort((a, b) => a.userId - b.userId);
}
