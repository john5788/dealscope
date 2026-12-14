// SPDX-License-Identifier: AGPL-3.0-or-later
// Building the catalog (design §7.2): sample eBay, mine, store plain facts, reclassify. Without
// eBay keys it falls back to marketplace titles alone, which is much weaker.
import type { Database } from "bun:sqlite";
import { type MinedModel, type MiningResult, mineSample } from "../catalog/mining.ts";
import {
  addAliases,
  addAxisValues,
  aliasesOf,
  bumpCatalogVersion,
  getModel,
  insertModel,
  listModels,
  recordSample,
  resolveModelId,
  setModelStatus,
  upsertMpn,
} from "../db/repo/catalog.ts";
import { countClassifiedAs } from "../db/repo/classifications.ts";
import { findPhrase, titleTokens } from "../domain/normalize.ts";
import type { EbaySource } from "../sources/ebay.ts";
import type { SourceContext } from "../sources/types.ts";
import { reclassifyStale } from "./classification.ts";

/** Supporting listings before a model is established (build plan open question 8). */
export const ESTABLISH_AT = 15;
export const SAMPLE_ITEMS = 200;
export const SAMPLE_DETAILS = 100;
/** Marketplace titles a phrase needs before the title-only fallback makes it a model. */
export const TITLE_FALLBACK_AT = 5;

export interface ApplyResult {
  created: string[];
  established: string[];
  /** True when the catalog changed and its version was bumped. */
  changed: boolean;
}

/**
 * Store what a sample taught: new models (provisional), aliases, axis values and MPNs. A model
 * seen in an earlier sample becomes established once this sample's support plus the local
 * listings classified to it reach ESTABLISH_AT. Support is used here and never stored.
 */
export function applyMining(
  db: Database,
  result: MiningResult,
  sample: { query: string; items: number; details: number },
  at: string,
): ApplyResult {
  return db.transaction((): ApplyResult => {
    recordSample(db, { ...sample, fetchedAt: at });
    const created: string[] = [];
    const established: string[] = [];
    let changed = false;
    // Aliases already used by another live model stay with it; the catalog report shows overlaps.
    const owners = new Map<string, number>();
    for (const m of listModels(db)) {
      if (m.status === "rejected") continue;
      for (const a of aliasesOf(db, m.id)) owners.set(a, m.id);
    }
    for (const m of result.models) {
      const ins = insertModel(
        db,
        {
          key: m.key,
          brand: m.brand,
          family: m.family,
          model: m.model,
          series: m.series,
          displayName: m.displayName,
        },
        at,
      );
      const id = resolveModelId(db, ins.id);
      if (id === null) continue; // rejected by the owner: stays rejected
      if (ins.created) {
        created.push(m.key);
        changed = true;
      }
      const aliases = m.aliases.filter((a) => (owners.get(a) ?? id) === id);
      if (addAliases(db, id, aliases).length) changed = true;
      for (const a of aliases) owners.set(a, id);
      if (addAxisValues(db, id, m.axes)) changed = true;
      for (const p of m.mpns) if (upsertMpn(db, p.mpn, id, p.axes)) changed = true;
      const row = getModel(db, id);
      if (
        !ins.created &&
        row?.status === "provisional" &&
        m.support + countClassifiedAs(db, id) >= ESTABLISH_AT
      ) {
        setModelStatus(db, id, "established", at);
        established.push(row.key);
        changed = true;
      }
    }
    if (changed) bumpCatalogVersion(db, at);
    return { created, established, changed };
  })();
}

export interface CatalogDeps {
  db: Database;
  /** The eBay source and its context, when production keys are configured; null otherwise. */
  ebay: { source: EbaySource; ctx: SourceContext } | null;
  now?: () => Date;
}

export interface LookupResult extends ApplyResult {
  query: string;
  method: "ebay" | "titles";
  sampled: number;
  reclassified: number;
}

/** Mine a phrase now (request_catalog_lookup), then reclassify what the change affects. */
export async function lookupCatalog(deps: CatalogDeps, phrase: string): Promise<LookupResult> {
  const at = () => (deps.now ?? (() => new Date()))().toISOString();
  const query = titleTokens(phrase).join(" ");
  if (!query) throw new Error('Give a product phrase to look up, e.g. "garmin fenix 8".');
  let result: MiningResult;
  let method: LookupResult["method"];
  let sampled: number;
  let details = 0;
  if (deps.ebay) {
    const items = await deps.ebay.source.catalogSample(
      { text: phrase, items: SAMPLE_ITEMS, details: SAMPLE_DETAILS },
      deps.ebay.ctx,
    );
    result = mineSample(items);
    method = "ebay";
    sampled = items.length;
    details = items.filter((i) => Object.keys(i.aspects).length > 0).length;
  } else {
    const titles = localTitlesContaining(deps.db, query);
    result = titleFallback(deps.db, query, titles);
    method = "titles";
    sampled = titles.length;
  }
  const applied = applyMining(deps.db, result, { query, items: sampled, details }, at());
  const reclassified = applied.changed
    ? deps.db.transaction(() => reclassifyStale(deps.db, at()))()
    : [];
  return { ...applied, query, method, sampled, reclassified: reclassified.length };
}

function localTitlesContaining(db: Database, query: string): string[] {
  const phrase = query.split(" ");
  return db
    .query<{ title: string }, []>("SELECT title FROM listings WHERE source <> 'ebay'")
    .all()
    .map((r) => r.title)
    .filter((t) => findPhrase(titleTokens(t), phrase));
}

/**
 * Without eBay: the phrase itself becomes a provisional model when enough marketplace titles use
 * it. The brand is taken from a known brand in the phrase or just before it in titles.
 */
function titleFallback(db: Database, query: string, titles: readonly string[]): MiningResult {
  const empty: MiningResult = {
    models: [],
    productCategories: [],
    accessoryWords: [],
    excluded: { offCategory: 0, accessory: 0 },
  };
  if (titles.length < TITLE_FALLBACK_AT) return empty;
  const brands = new Set(listModels(db).map((m) => m.brand));
  let tokens = query.split(" ");
  let brand = tokens.find((t) => brands.has(t)) ?? null;
  if (brand) tokens = tokens.filter((t) => t !== brand);
  if (!brand) {
    const before = titles
      .map((t) => {
        const tt = titleTokens(t);
        const at = findPhrase(tt, tokens);
        return at && at.start > 0 ? tt[at.start - 1] : undefined;
      })
      .filter((t): t is string => !!t && brands.has(t));
    brand = before[0] ?? "unknown";
  }
  // A bare family word ("fenix") is not a model.
  if (tokens.length === 0 || (tokens.length === 1 && !/\d/.test(tokens[0] as string))) return empty;
  const model: MinedModel = {
    key: `${brand}|${tokens[0]}|${tokens.slice(1).join(" ")}`,
    brand,
    family: tokens[0] as string,
    model: tokens.slice(1).join(" "),
    series: tokens[1] ?? null,
    displayName: [brand === "unknown" ? "" : brand, ...tokens]
      .filter(Boolean)
      .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
      .join(" "),
    aliases: [tokens.join(" ")],
    axes: [],
    mpns: [],
    support: titles.length,
  };
  return { ...empty, models: [model] };
}
