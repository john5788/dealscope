// SPDX-License-Identifier: AGPL-3.0-or-later
// How far local listings are (design §6.3): from the search that found them, else from your home.
// Only local sites have a distance; a place the embedded list can't find is "unknown", never a
// guess, and such listings are kept everywhere.
import type { Database } from "bun:sqlite";
import { type ListingRow, linkDistances } from "../db/repo/listings.ts";
import { getUserSettings } from "../db/repo/settings.ts";
import { placeDistance } from "../domain/places.ts";
import { isSourceName, SOURCES } from "../sources/registry.ts";

export interface Distance {
  /** Miles to the listing's place; null when unknown or not a local site. */
  miles: number | null;
  /** A local site's listing whose place can't be found: worth a look before driving. */
  unknown: boolean;
}

const NONE: Distance = { miles: null, unknown: false };

export function isLocalSource(source: string): boolean {
  return isSourceName(source) && SOURCES[source].local === true;
}

/** Distances for listings, for one user: the nearest of their searches' links, else from home. */
export function distancesFor(
  db: Database,
  userId: number,
  listings: ReadonlyMap<number, ListingRow>,
): Map<number, Distance> {
  const local = [...listings.values()].filter((l) => isLocalSource(l.source));
  const out = new Map<number, Distance>();
  for (const l of listings.values()) out.set(l.id, NONE);
  if (local.length === 0) return out;
  const linked = linkDistances(
    db,
    userId,
    local.map((l) => l.id),
  );
  const home = getUserSettings(db, userId).home;
  for (const l of local) {
    const miles =
      linked.get(l.id) ??
      (home && l.location ? (placeDistance(l.location, home)?.miles ?? null) : null);
    out.set(
      l.id,
      miles === null
        ? { miles: null, unknown: true }
        : { miles: Math.round(miles), unknown: false },
    );
  }
  return out;
}
