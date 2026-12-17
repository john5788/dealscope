// SPDX-License-Identifier: AGPL-3.0-or-later
// What the image cache needs from the database: every listing's photo URLs, and which listings
// someone is keeping (design §12 "Image pruning").
import type { Database } from "bun:sqlite";

/** Each listing's main photo and its other photos (from fetched details). */
export function listingPhotoUrls(db: Database): { listingId: number; urls: string[] }[] {
  return db
    .query<{ id: number; image: string | null; photos: string | null }, []>(
      `SELECT l.id, l.image_url AS image, d.photos_json AS photos
       FROM listings l LEFT JOIN listing_details d ON d.listing_id = l.id`,
    )
    .all()
    .map((r) => {
      let photos: string[] = [];
      try {
        const parsed = r.photos ? (JSON.parse(r.photos) as unknown) : [];
        if (Array.isArray(parsed))
          photos = parsed.filter((p): p is string => typeof p === "string");
      } catch {
        // a malformed details row just contributes no photos
      }
      return { listingId: r.id, urls: [...(r.image ? [r.image] : []), ...photos] };
    });
}

/**
 * SYSTEM QUERY (crosses users on purpose): listings anyone is keeping, whose photos stay cached
 * at any age: marked, noted, given feedback, in a comparison, or matched to a want. Ids only.
 */
export function keptListingIds(db: Database): Set<number> {
  const rows = db
    .query<{ id: number }, []>(
      `SELECT listing_id AS id FROM listing_marks
       UNION SELECT listing_id FROM notes
       UNION SELECT listing_id FROM feedback
       UNION SELECT listing_id FROM comparison_items
       UNION SELECT listing_id FROM changes WHERE kind = 'want_match'`,
    )
    .all();
  return new Set(rows.map((r) => r.id));
}
