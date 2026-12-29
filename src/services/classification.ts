// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifying listings against the catalog and recording their condition signals (design §7.3,
// §7.6).
import type { Database } from "bun:sqlite";
import { loadCatalog } from "../db/repo/catalog.ts";
import {
  classifyInputs,
  getClassifications,
  staleListings,
  upsertClassification,
} from "../db/repo/classifications.ts";
import { replaceRuleSignals } from "../db/repo/conditions.ts";
import { type Catalog, classify, indexCatalog } from "../domain/classify.ts";
import { extractConditionSignals } from "../domain/conditions.ts";
import { isLocalSource } from "./distance.ts";

/**
 * Classify listings and refresh their rule-based condition signals. Returns the listings whose
 * product, candidates or flags changed.
 */
export function classifyListings(
  db: Database,
  listingIds: readonly number[],
  at: string,
  catalog: Catalog = loadCatalog(db),
): number[] {
  const index = indexCatalog(catalog);
  const before = getClassifications(db, listingIds);
  const changed: number[] = [];
  for (const l of classifyInputs(db, listingIds)) {
    // The local sites are classifieds, where people also post what they want to buy; eBay isn't.
    const classified = isLocalSource(l.source) ? { price: l.price } : undefined;
    const c = classify({ ...l, classified }, index);
    const prev = before.get(l.id);
    if (
      !prev ||
      prev.modelId !== c.modelId ||
      JSON.stringify(prev.candidates) !== JSON.stringify(c.candidates) ||
      JSON.stringify(prev.flags) !== JSON.stringify(c.flags)
    ) {
      changed.push(l.id);
    }
    upsertClassification(db, l.id, c, catalog.version, at);
    replaceRuleSignals(db, l.id, extractConditionSignals(l), at);
  }
  return changed;
}

/** Re-run classification for every listing classified against an older catalog. */
export function reclassifyStale(db: Database, at: string): number[] {
  const catalog = loadCatalog(db);
  return classifyListings(db, staleListings(db, catalog.version), at, catalog);
}
