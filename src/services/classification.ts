// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifying listings against the catalog and recording their condition signals (design §7.3,
// §7.6), plus finding new models in words that keep following a known one (design §7.2).
import type { Database } from "bun:sqlite";
import {
  addAliases,
  bumpCatalogVersion,
  getModel,
  insertModel,
  loadCatalog,
} from "../db/repo/catalog.ts";
import {
  classificationsWithLeftovers,
  classifyInputs,
  getClassifications,
  staleListings,
  upsertClassification,
} from "../db/repo/classifications.ts";
import { replaceRuleSignals } from "../db/repo/conditions.ts";
import { getListings } from "../db/repo/listings.ts";
import { type Catalog, classify, indexCatalog } from "../domain/classify.ts";
import { extractConditionSignals } from "../domain/conditions.ts";
import { titleTokens } from "../domain/normalize.ts";

/** Distinct non-eBay listings a recurring leftover phrase needs before it becomes a model. */
export const DISCOVER_AT = 5;

/**
 * Classify listings and refresh their rule-based condition signals. Returns the listings whose
 * model, axes or flags changed.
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
    const c = classify(l, index);
    const prev = before.get(l.id);
    if (
      !prev ||
      prev.modelId !== c.modelId ||
      JSON.stringify(prev.axes) !== JSON.stringify(c.axes) ||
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

export interface Discovered {
  key: string;
  /** What to ask eBay about later, e.g. "garmin fenix 8 pro 2". */
  phrase: string;
}

/**
 * Recurring model-like words after a known model ("fenix 8 pro" + "2" in five listings) make a
 * low-confidence provisional model, "Fenix 8 Pro 2". Only marketplace titles count: eBay listings
 * feed the catalog through mining instead. Bumps the catalog version when anything is created.
 */
export function discoverFromLeftovers(db: Database, at: string): Discovered[] {
  const rows = classificationsWithLeftovers(db);
  const sources = getListings(
    db,
    rows.map((r) => r.listingId),
  );
  const groups = new Map<string, { modelId: number; leftover: string[]; listings: Set<number> }>();
  for (const r of rows) {
    if (r.modelId === null || sources.get(r.listingId)?.source === "ebay") continue;
    const k = `${r.modelId}|${r.leftover.join(" ")}`;
    const g = groups.get(k) ?? { modelId: r.modelId, leftover: r.leftover, listings: new Set() };
    g.listings.add(r.listingId);
    groups.set(k, g);
  }
  const out: Discovered[] = [];
  for (const g of groups.values()) {
    if (g.listings.size < DISCOVER_AT) continue;
    const base = getModel(db, g.modelId);
    if (!base || base.status === "rejected") continue;
    const extra = g.leftover.join(" ");
    const model = `${base.model} ${extra}`.trim();
    const key = `${base.brand}|${base.family}|${model}`;
    const shown = g.leftover.map((t) =>
      /^[a-z]+$/.test(t) ? t.charAt(0).toUpperCase() + t.slice(1) : t.toUpperCase(),
    );
    const { id, created } = insertModel(
      db,
      {
        key,
        brand: base.brand,
        family: base.family,
        model,
        series: base.series,
        displayName: `${base.displayName} ${shown.join(" ")}`,
        status: "provisional",
      },
      at,
    );
    if (!created) continue;
    addAliases(db, id, [titleTokens(`${base.family} ${model}`).join(" ")]);
    out.push({ key, phrase: `${base.brand} ${base.family} ${model}`.trim() });
  }
  if (out.length) bumpCatalogVersion(db, at);
  return out;
}
