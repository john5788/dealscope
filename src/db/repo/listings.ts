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

/** What's kept of each listing's source data (for eBay, the safe item-summary fields). */
export function rawJsonFor(db: Database, ids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  const stmt = db.query<{ raw: string | null }, [number]>(
    "SELECT raw_json AS raw FROM listings WHERE id = ?",
  );
  for (const id of ids) {
    const raw = stmt.get(id)?.raw;
    if (raw) out.set(id, raw);
  }
  return out;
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
      `SELECT o.run_id AS runId, o.listing_id AS listingId, o.price AS price, o.shipping AS shipping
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
      `SELECT o.run_id AS runId, o.listing_id AS listingId, o.price AS price, o.shipping AS shipping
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

export interface DetailsRow {
  description: string | null;
  photos: string[];
  postedAt: string | null;
  fetchedAt: string;
}

/** Fetched details (shared facts). Seller data is never stored for eBay (design §7.7). */
export function getDetails(db: Database, listingId: number): DetailsRow | null {
  const r = db
    .query<
      {
        description: string | null;
        photos: string | null;
        postedAt: string | null;
        fetchedAt: string;
      },
      [number]
    >(
      `SELECT description, photos_json AS photos, posted_at AS postedAt, fetched_at AS fetchedAt
       FROM listing_details WHERE listing_id = ?`,
    )
    .get(listingId);
  if (!r) return null;
  const photos = r.photos ? (JSON.parse(r.photos) as unknown) : [];
  return {
    description: r.description,
    photos: Array.isArray(photos) ? photos.filter((p): p is string => typeof p === "string") : [],
    postedAt: r.postedAt,
    fetchedAt: r.fetchedAt,
  };
}

export function putDetails(
  db: Database,
  listingId: number,
  d: { description: string | null; photos: readonly string[]; postedAt: string | null },
  at: string,
): void {
  db.run(
    `INSERT INTO listing_details (listing_id, description, photos_json, posted_at, fetched_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (listing_id) DO UPDATE SET description = excluded.description,
       photos_json = excluded.photos_json, posted_at = excluded.posted_at,
       fetched_at = excluded.fetched_at`,
    [listingId, d.description, JSON.stringify(d.photos), d.postedAt, at],
  );
}

/** Price history across every search: observations of finished runs, oldest first. */
export function priceHistory(
  db: Database,
  listingId: number,
): { runId: number; price: number | null; at: string }[] {
  return db
    .query<{ runId: number; price: number | null; at: string }, [number]>(
      `SELECT o.run_id AS runId, o.price, COALESCE(r.finished_at, r.started_at) AS at
       FROM observations o JOIN runs r ON r.id = o.run_id
       WHERE o.listing_id = ? AND r.status IN ('ok', 'partial') ORDER BY o.run_id`,
    )
    .all(listingId);
}

export function checkHistory(
  db: Database,
  listingId: number,
): { checkedAt: string; result: string; method: string; detail: string | null }[] {
  return db
    .query<{ checkedAt: string; result: string; method: string; detail: string | null }, [number]>(
      `SELECT checked_at AS checkedAt, result, method, detail FROM availability_checks
       WHERE listing_id = ? ORDER BY id`,
    )
    .all(listingId);
}

/**
 * SYSTEM QUERY (crosses users on purpose): remove listings nobody needs any more, after a search
 * is deleted (design §5.1): not observed anywhere, and with no marks, notes, feedback, claims,
 * comparisons, want matches or purchases from anyone. Returns how many went.
 */
export function removeOrphanListings(db: Database): number {
  return db.run(
    `DELETE FROM listings WHERE
       NOT EXISTS (SELECT 1 FROM observations o WHERE o.listing_id = listings.id)
       AND NOT EXISTS (SELECT 1 FROM listing_marks m WHERE m.listing_id = listings.id)
       AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.listing_id = listings.id)
       AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.listing_id = listings.id)
       AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.listing_id = listings.id)
       AND NOT EXISTS (SELECT 1 FROM comparison_items ci WHERE ci.listing_id = listings.id)
       AND NOT EXISTS (SELECT 1 FROM changes ch WHERE ch.listing_id = listings.id AND ch.kind = 'want_match')
       AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.listing_id = listings.id)
       AND NOT EXISTS (SELECT 1 FROM market_observations mo WHERE mo.listing_id = listings.id)`,
  ).changes;
}
