// SPDX-License-Identifier: AGPL-3.0-or-later
// How far local listings are (design §6.3): from the search that found them, else from your home.
// Only local sites have a distance; a place the embedded list can't find is "unknown", never a
// guess, and such listings are kept everywhere.
import type { Database } from "bun:sqlite";
import { type ListingRow, linkDistances } from "../db/repo/listings.ts";
import { getUserSettings, getUserSourceLayers } from "../db/repo/settings.ts";
import { beyondRadius, placeDistance } from "../domain/places.ts";
import {
  overrideFor,
  type SearchParams,
  type SourceLayer,
  searchLocation,
} from "../domain/source-settings.ts";
import { isSourceName, SOURCES } from "../sources/registry.ts";
import type { Source } from "../sources/types.ts";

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

/**
 * Whether a local site's listing is beyond the radius these search settings ask of that site, for
 * one user: what a run drops (design §6.3), for a want's listings that other searches found. An
 * unknown place isn't beyond anything.
 */
export function beyondRadiusOf(
  db: Database,
  userId: number,
  params: SearchParams,
): (l: Pick<ListingRow, "source" | "location">) => boolean {
  const user = getUserSettings(db, userId);
  const layers = getUserSourceLayers(db, userId);
  const bySource = new Map<string, ReturnType<typeof searchLocation>>();
  return (l) => {
    if (!l.location || !isSourceName(l.source) || !isLocalSource(l.source)) return false;
    if (!bySource.has(l.source)) {
      const override = overrideFor(params, l.source);
      bySource.set(
        l.source,
        keepsAll(SOURCES[l.source], layers.get(l.source), override)
          ? null
          : searchLocation(user.home, user.radiusMiles, override),
      );
    }
    const at = bySource.get(l.source);
    return at != null && beyondRadius(l.location, at);
  };
}

/** Whether a source's settings, yours and the search's, keep every listing however far. */
function keepsAll(
  source: Source<unknown>,
  user: SourceLayer | undefined,
  override: SourceLayer,
): boolean {
  if (!source.keepsBeyondRadius) return false;
  try {
    return source.keepsBeyondRadius(
      source.settings.parse({ ...(user?.options ?? {}), ...(override.options ?? {}) }),
    );
  } catch {
    return false;
  }
}
