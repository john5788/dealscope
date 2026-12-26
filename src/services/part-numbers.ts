// SPDX-License-Identifier: AGPL-3.0-or-later
// A product's part number as sellers write it: wants search it, and so do its asking prices.
import type { Database } from "bun:sqlite";
import { codesOf } from "../db/repo/catalog.ts";
import { listingsClassifiedAs } from "../db/repo/classifications.ts";
import { getListings } from "../db/repo/listings.ts";
import type { Catalog } from "../domain/classify.ts";
import { normalizeMpns, spellingOf } from "../domain/normalize.ts";

/**
 * Each product's part number as sellers write it, for its own query: the one its listings and
 * names give most often ("48-11-2430"). None when nothing shows how it's written: the stored form
 * ("48112430") isn't how sellers write it. Barcodes aren't searched.
 */
export function partNumberQueries(
  db: Database,
  catalog: Catalog,
  productIds: readonly number[],
): Map<number, string> {
  const out = new Map<number, string>();
  for (const id of productIds) {
    // Only codes today's rules accept: one stored before a rule tightened ("2PACK") isn't searched.
    const codes = codesOf(db, id).filter((c) => !c.startsWith("G") && normalizeMpns(c)[0] === c);
    if (codes.length === 0) continue;
    const m = catalog.models.find((x) => x.id === id);
    const listings = [...getListings(db, listingsClassifiedAs(db, [id]).slice(0, 200)).values()];
    const texts = [
      ...(m ? [m.displayName, ...m.aliases] : []),
      ...listings.flatMap((l) => [l.title, ...(l.mpn ? [l.mpn] : [])]),
    ];
    const spelled = codes
      .map((c) => spellingOf(c, texts))
      .filter((s) => s !== null)
      .sort((a, b) => b.count - a.count)[0];
    if (spelled) out.set(id, spelled.text);
  }
  return out;
}
