// SPDX-License-Identifier: AGPL-3.0-or-later
// One item posted more than once (design §8.2): on two local sites, or taken down and posted again. It's
// shown as the same one and counted once. Only the title, the price, the place and the dates can tell: no site
// says so, and sellers' names aren't compared across sites.
import { normalizeText } from "./text.ts";

/** A local site's listing, as far as it tells which item it is. */
export interface Posted {
  listingId: number;
  source: string;
  title: string;
  price: number | null;
  /** Where the seller says it is ("Corona, CA"). */
  place: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** A shorter title ("iPhone 15") may be anyone's, at a round price too. */
const MIN_WORDS = 4;

/**
 * For each listing that's likely the same item as others, those others. The same title, price and place, and:
 *   - on two sites: a local seller's one item, posted on both;
 *   - on one site, one gone from view before the other appeared: posted again.
 * Two at once on one site are two for sale, like a bulk seller's many, and both count. So do two in different
 * cities: sellers of one product often pick the same plain title and round price ("Milwaukee M12 Battery
 * Charger", $12). Missing a pair only lists it twice; joining two hides one and leaves it out of the estimate.
 */
export function sameItems(listings: Iterable<Posted>): Map<number, number[]> {
  const alike = new Map<string, Posted[]>();
  for (const l of listings) {
    const title = normalizeText(l.title);
    const place = normalizeText(l.place ?? "");
    if (!l.price || l.price < 0 || !place || title.split(" ").length < MIN_WORDS) continue;
    const key = `${l.price} ${place} | ${title}`;
    alike.set(key, [...(alike.get(key) ?? []), l]);
  }
  const out = new Map<number, number[]>();
  for (const group of alike.values()) {
    if (group.length < 2) continue;
    // Each site's items, every one with its postings in order: a new posting continues the one that had
    // gone from view.
    const bySite = new Map<string, Posted[][]>();
    for (const l of group.toSorted((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))) {
      const items = bySite.get(l.source) ?? [];
      bySite.set(l.source, items);
      const before = items.find((i) => (i.at(-1) as Posted).lastSeenAt < l.firstSeenAt);
      if (before) before.push(l);
      else items.push([l]);
    }
    const most = Math.max(...[...bySite.values()].map((items) => items.length));
    for (let i = 0; i < most; i++) {
      const ids = [...bySite.values()].flatMap((items) => items[i] ?? []).map((l) => l.listingId);
      for (const id of ids)
        if (ids.length > 1)
          out.set(
            id,
            ids.filter((x) => x !== id),
          );
    }
  }
  return out;
}
