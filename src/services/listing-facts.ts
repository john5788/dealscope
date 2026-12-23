// SPDX-License-Identifier: AGPL-3.0-or-later
// A listing's shared facts (classification, claims, condition signals) and one user's view of
// them (design §5.2 "your value", "shared value").
import type { Database } from "bun:sqlite";
import { resolveModelId } from "../db/repo/catalog.ts";
import { claimsFor } from "../db/repo/claims.ts";
import { getClassifications } from "../db/repo/classifications.ts";
import { signalsFor } from "../db/repo/conditions.ts";
import { getListings } from "../db/repo/listings.ts";
import type { Catalog } from "../domain/classify.ts";
import { type ListingFacts, type ListingView, viewFor } from "../domain/matching.ts";

export function loadFacts(db: Database, listingIds: readonly number[]): Map<number, ListingFacts> {
  const ids = [...new Set(listingIds)];
  const listings = getListings(db, ids);
  const classes = getClassifications(db, ids);
  const claims = claimsFor(db, ids);
  const signals = signalsFor(db, ids);
  const out = new Map<number, ListingFacts>();
  for (const id of ids) {
    const l = listings.get(id);
    if (!l) continue;
    const c = classes.get(id);
    out.set(id, {
      listingId: id,
      title: l.title,
      classification: c
        ? { modelId: c.modelId, candidates: c.candidates, line: c.line, flags: c.flags }
        : null,
      claims: claims.get(id) ?? [],
      signals: (signals.get(id) ?? []).map((s) => s.signal),
    });
  }
  return out;
}

/** Turns stored model ids into live ones (following merges), with the catalog's statuses. */
export function modelResolver(db: Database, catalog: Catalog) {
  const status = new Map(catalog.models.map((m) => [m.id, m.status]));
  const lines = new Map(catalog.models.map((m) => [m.id, m.line?.key ?? null]));
  const cache = new Map<number, number | null>();
  const resolve = (id: number): number | null => {
    if (status.has(id)) return id;
    if (!cache.has(id)) cache.set(id, resolveModelId(db, id));
    return cache.get(id) ?? null;
  };
  return {
    resolve,
    status: (id: number) => status.get(id) ?? null,
    line: (id: number) => lines.get(id) ?? null,
  };
}

export function viewsFor(
  db: Database,
  userId: number,
  listingIds: readonly number[],
  catalog: Catalog,
): Map<number, ListingView> {
  const r = modelResolver(db, catalog);
  const out = new Map<number, ListingView>();
  for (const [id, f] of loadFacts(db, listingIds)) {
    out.set(id, viewFor(f, userId, r.status, r.resolve, r.line));
  }
  return out;
}
