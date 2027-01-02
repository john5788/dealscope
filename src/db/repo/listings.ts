// SPDX-License-Identifier: AGPL-3.0-or-later
// Listings, their price history, search links and availability checks: shared facts (design
// §5.1). Personal state (marks, notes, hides) lives in other tables and is always read per user.
import type { Database } from "bun:sqlite";
import { buyingOf, hasEnded } from "../../domain/buying.ts";
import {
  type DerivedCheck,
  isGone,
  type PricePoint,
  type SearchSpan,
} from "../../domain/derive.ts";
import { byListing, idList, oneEach } from "../bulk.ts";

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
  price: number | null;
  shipping: number | null;
  last_run_id: number | null;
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
  const rows = db
    .query<{ id: number; raw: string }, [string]>(
      `SELECT id, raw_json AS raw FROM listings
       WHERE id IN (SELECT value FROM json_each(?)) AND raw_json <> ''`,
    )
    .all(idList(ids));
  return oneEach(
    ids,
    rows,
    (r) => r.id,
    (r) => r.raw,
  );
}

export function getListings(db: Database, ids: readonly number[]): Map<number, ListingRow> {
  if (ids.length === 0) return new Map();
  const rows = db
    .query<ListingRow, [string]>(
      `SELECT id, source, source_listing_id, url, title, image_url, location, condition, seller, mpn,
         category, price, shipping, last_run_id, first_seen_at, last_seen_at FROM listings
       WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(idList(ids));
  return oneEach(
    ids,
    rows,
    (r) => r.id,
    (r) => r,
  );
}

/** What a run is about to change: the listing's price and newest sighting before it. */
export interface Sighting {
  price: number | null;
  shipping: number | null;
  /** No price history yet: this is its first sighting anywhere. */
  first: boolean;
  lastRunId: number | null;
}

export function sightingBefore(db: Database, listingId: number): Sighting {
  const r = db
    .query<
      { price: number | null; shipping: number | null; lastRunId: number | null; n: number },
      [number]
    >(
      `SELECT price, shipping, last_run_id AS lastRunId,
         (SELECT COUNT(*) FROM listing_prices p WHERE p.listing_id = listings.id) AS n
       FROM listings WHERE id = ?`,
    )
    .get(listingId);
  return {
    price: r?.price ?? null,
    shipping: r?.shipping ?? null,
    first: !r || r.n === 0,
    lastRunId: r?.lastRunId ?? null,
  };
}

/**
 * Record a run's sighting of a listing (design §5.1): its newest run, and a price-history row when
 * it's new or its price or shipping changed. The listing carries the current price.
 */
export function recordSighting(
  db: Database,
  s: {
    listingId: number;
    runId: number;
    price: number | null;
    shipping: number | null;
    at: string;
  },
  before: Sighting = sightingBefore(db, s.listingId),
): void {
  if (before.first || before.price !== s.price || before.shipping !== s.shipping) {
    db.run(
      "INSERT INTO listing_prices (listing_id, run_id, price, shipping, seen_at) VALUES (?, ?, ?, ?, ?)",
      [s.listingId, s.runId, s.price, s.shipping, s.at],
    );
  }
  db.run("UPDATE listings SET price = ?, shipping = ?, last_run_id = ? WHERE id = ?", [
    s.price,
    s.shipping,
    s.runId,
    s.listingId,
  ]);
}

/** Link a search to a listing it saw in this run, or move the link's last sighting on. */
export function linkListing(
  db: Database,
  l: {
    searchId: number;
    listingId: number;
    seq: number;
    runId: number;
    distanceMiles: number | null;
    at: string;
  },
): void {
  db.run(
    `INSERT INTO search_listings (search_id, listing_id, first_seq, last_seq, last_run_id,
       distance_miles, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (search_id, listing_id) DO UPDATE SET last_seq = excluded.last_seq,
       last_run_id = excluded.last_run_id,
       distance_miles = COALESCE(excluded.distance_miles, distance_miles),
       last_seen_at = excluded.last_seen_at`,
    [l.searchId, l.listingId, l.seq, l.seq, l.runId, l.distanceMiles, l.at, l.at],
  );
}

/** A search's links, with the run that last saw each listing there. */
export function searchSpans(
  db: Database,
  searchId: number,
): (SearchSpan & { lastRunId: number })[] {
  return db
    .query<SearchSpan & { lastRunId: number }, [number]>(
      `SELECT listing_id AS listingId, first_seq AS firstSeq, last_seq AS lastSeq,
         last_run_id AS lastRunId
       FROM search_listings WHERE search_id = ? ORDER BY listing_id`,
    )
    .all(searchId);
}

/** The listings a search links to. */
export function searchListingIds(db: Database, searchId: number): number[] {
  return db
    .query<{ id: number }, [number]>(
      "SELECT listing_id AS id FROM search_listings WHERE search_id = ? ORDER BY listing_id",
    )
    .all(searchId)
    .map((r) => r.id);
}

/**
 * Drop a search's links to listings whose place is now outside its radius (a local site's run):
 * results show only what's within it, even what an earlier, wider run found.
 */
export function unlinkListings(
  db: Database,
  searchId: number,
  listingIds: readonly number[],
): number {
  let n = 0;
  const stmt = db.prepare("DELETE FROM search_listings WHERE search_id = ? AND listing_id = ?");
  for (const id of listingIds) n += stmt.run(searchId, id).changes;
  return n;
}

/**
 * Miles to each listing's place for this user: the nearest of their searches' links that knows it.
 * A listing none of their links places has no entry.
 */
export function linkDistances(
  db: Database,
  userId: number,
  listingIds: readonly number[],
): Map<number, number> {
  const rows = db
    .query<{ id: number; d: number }, [string, number]>(
      `SELECT sl.listing_id AS id, MIN(sl.distance_miles) AS d FROM search_listings sl
       JOIN searches s ON s.id = sl.search_id
       WHERE sl.listing_id IN (SELECT value FROM json_each(?)) AND s.user_id = ?
         AND sl.distance_miles IS NOT NULL
       GROUP BY sl.listing_id`,
    )
    .all(idList(listingIds), userId);
  return oneEach(
    listingIds,
    rows,
    (r) => r.id,
    (r) => r.d,
  );
}

/** A listing's price history from every search, oldest first. */
export const listingPrices = (db: Database, listingId: number): PricePoint[] =>
  pricesFor(db, [listingId]).get(listingId) ?? [];

/** The same for several listings. */
export function pricesFor(db: Database, ids: readonly number[]): Map<number, PricePoint[]> {
  const rows = db
    .query<PricePoint, [string]>(
      `SELECT run_id AS runId, listing_id AS listingId, price, shipping
       FROM listing_prices WHERE listing_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(idList(ids));
  return byListing(
    ids,
    rows,
    (r) => r.listingId,
    (r) => r,
  );
}

/** The listing's current price (its latest sighting's), or null. */
export function currentPrice(db: Database, listingId: number): number | null {
  return (
    db
      .query<{ p: number | null }, [number]>("SELECT price AS p FROM listings WHERE id = ?")
      .get(listingId)?.p ?? null
  );
}

/** Whether a check confirmed the listing gone (design §5.2): the newest conclusive one says so, unseen since. */
export const confirmedGone = (db: Database, listingId: number): boolean =>
  confirmedGoneAmong(db, [listingId]).has(listingId);

/** The ones among several that a check confirmed gone. */
export function confirmedGoneAmong(db: Database, ids: readonly number[]): Set<number> {
  const last = new Map(
    db
      .query<{ id: number; run: number | null }, [string]>(
        "SELECT id, last_run_id AS run FROM listings WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(idList(ids))
      .map((r) => [r.id, r.run]),
  );
  const gone = [...checksFor(db, ids)].filter(([id, c]) => isGone(c, last.get(id) ?? null));
  return new Set(gone.map(([id]) => id));
}

/** Whether the listing's own end has passed (an auction's, as eBay gave it): known without a check. */
export const listingEnded = (db: Database, listingId: number, now: string): boolean =>
  endedAmong(db, [listingId], now).length > 0;

/** The ones whose own end has passed. Only eBay gives one, and only in what's kept of its data. */
export const endedAmong = (db: Database, ids: readonly number[], now: string): number[] =>
  db
    .query<{ id: number; raw: string | null }, [string]>(
      `SELECT id, raw_json AS raw FROM listings
       WHERE id IN (SELECT value FROM json_each(?)) AND source = 'ebay'`,
    )
    .all(idList(ids))
    .filter((l) => hasEnded(buyingOf("ebay", l.raw), now))
    .map((l) => l.id);

/** Whether the listing can't be bought any more (design §5.2): it ended, or a check confirmed it gone. */
export const listingGone = (db: Database, listingId: number, now: string): boolean =>
  goneAmong(db, [listingId], now).has(listingId);

/** The ones among several that can't be bought any more. */
export const goneAmong = (db: Database, ids: readonly number[], now: string): Set<number> =>
  new Set([...confirmedGoneAmong(db, ids), ...endedAmong(db, ids, now)]);

export const listingChecks = (db: Database, listingId: number): DerivedCheck[] =>
  checksFor(db, [listingId]).get(listingId) ?? [];

/** Each listing's checks, oldest first. */
export function checksFor(db: Database, ids: readonly number[]): Map<number, DerivedCheck[]> {
  const rows = db
    .query<DerivedCheck, [string]>(
      `SELECT id, listing_id AS listingId, result, after_run_id AS afterRunId
       FROM availability_checks WHERE listing_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(idList(ids));
  return byListing(
    ids,
    rows,
    (r) => r.listingId,
    (r) => r,
  );
}

/**
 * When each listing was last checked, and last found still up, since a run last saw it. Ones not
 * checked since are left out.
 */
export function checkedSinceSeen(
  db: Database,
  ids: readonly number[],
): Map<number, { at: string; upAt: string | null }> {
  const out = new Map<number, { at: string; upAt: string | null }>();
  for (const r of db
    .query<{ id: number; at: string; result: string }, [string]>(
      `SELECT c.listing_id AS id, c.checked_at AS at, c.result FROM availability_checks c
       JOIN listings l ON l.id = c.listing_id
       WHERE c.listing_id IN (SELECT value FROM json_each(?))
         AND coalesce(c.after_run_id, -1) >= coalesce(l.last_run_id, -1)
       ORDER BY c.id`,
    )
    .all(idList(ids)))
    out.set(r.id, { at: r.at, upAt: r.result === "live" ? r.at : (out.get(r.id)?.upAt ?? null) });
  return out;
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
 * unarchived search linked to it, or a mark on it other than "passed". Returns user and search
 * ids only; nothing personal is read. A run asks before it writes its own links.
 */
export function listingTrackers(db: Database, listingId: number): Tracker[] {
  const bySearch = db
    .query<{ userId: number; searchId: number; lastRun: number }, [number]>(
      `SELECT s.user_id AS userId, s.id AS searchId, sl.last_run_id AS lastRun
       FROM search_listings sl JOIN searches s ON s.id = sl.search_id
       WHERE sl.listing_id = ? AND s.archived_at IS NULL`,
    )
    .all(listingId);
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

/** Price history across every search, oldest first: each price it has had, and when. */
export function priceHistory(
  db: Database,
  listingId: number,
): { runId: number; price: number | null; at: string }[] {
  return db
    .query<{ runId: number; price: number | null; at: string }, [number]>(
      `SELECT run_id AS runId, price, seen_at AS at FROM listing_prices
       WHERE listing_id = ? ORDER BY id`,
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

/** How long a link, and a saved or compared listing, lasts without a sighting (design §5.3). */
export const LAPSE_DAYS = 30;

/** SYSTEM QUERY: drop search links not seen since the cutoff. Returns how many went. */
export function lapseLinks(db: Database, cutoff: string): number {
  return db.run("DELETE FROM search_listings WHERE last_seen_at < ?", [cutoff]).changes;
}

/**
 * SYSTEM QUERY (crosses users on purpose): delete listings nothing needs any more (design §5.3):
 * no search links to it, and it wasn't seen since the cutoff while an active want matched it or
 * someone saved it or put it in a comparison. Its price history, marks, notes, feedback and claims
 * go with it; market notes about it stay without it. Returns how many went.
 */
export function pruneListings(db: Database, cutoff: string): number {
  return db.run(
    `DELETE FROM listings WHERE
       NOT EXISTS (SELECT 1 FROM search_listings sl WHERE sl.listing_id = listings.id)
       AND NOT (last_seen_at >= ? AND (
         EXISTS (SELECT 1 FROM changes ch JOIN wants w ON w.id = ch.want_id
                 WHERE ch.listing_id = listings.id AND ch.kind = 'want_match' AND w.status = 'active')
         OR EXISTS (SELECT 1 FROM listing_marks m WHERE m.listing_id = listings.id AND m.verdict = 'saved')
         OR EXISTS (SELECT 1 FROM comparison_items ci WHERE ci.listing_id = listings.id)))`,
    [cutoff],
  ).changes;
}
