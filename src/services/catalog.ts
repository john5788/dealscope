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
  getModelByKey,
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
import { ServiceError } from "./service-error.ts";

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
  /** Every live product the sample named, new or already known, most listings first. */
  models: { id: number; displayName: string }[];
  /** Products the sample named that the owner rejected: a lookup doesn't bring them back. */
  rejected: { id: number; displayName: string }[];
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
  const models: LookupResult["models"] = [];
  const rejected: LookupResult["rejected"] = [];
  for (const m of [...result.models].sort((a, b) => b.support - a.support)) {
    const row = getModelByKey(deps.db, m.key);
    if (row?.status === "rejected" && row.mergedInto === null) {
      rejected.push({ id: row.id, displayName: row.displayName });
      continue;
    }
    const id = row ? resolveModelId(deps.db, row.id) : null;
    const live = id === null ? null : getModel(deps.db, id);
    if (live && !models.some((x) => x.id === live.id))
      models.push({ id: live.id, displayName: live.displayName });
  }
  return {
    ...applied,
    query,
    method,
    sampled,
    reclassified: reclassified.length,
    models,
    rejected,
  };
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

export interface HandModelResult {
  modelId: number;
  key: string;
  displayName: string;
  /** False when the catalog already had this model: nothing was added. */
  created: boolean;
  reclassified: number;
}

interface HandName {
  brand: string;
  family: string;
  model: string;
  key: string;
  tokens: string[];
  displayName: string;
}

/**
 * A brand and a model name as typed, as mining would key them (brand|family|model, from
 * normalized words). "Garmin Fenix 8" typed as the name loses the repeated brand.
 */
function handName(input: { brand: string; name: string }): HandName {
  const brandTokens = titleTokens(input.brand);
  if (brandTokens.length === 0) throw new ServiceError('Give the brand, e.g. "Garmin".');
  let tokens = titleTokens(input.name);
  let typed = input.name.trim().split(/\s+/);
  if (brandTokens.every((t, i) => tokens[i] === t)) {
    tokens = tokens.slice(brandTokens.length);
    typed = typed.slice(input.brand.trim().split(/\s+/).length);
  }
  if (tokens.length === 0) throw new ServiceError('Give the product\'s name, e.g. "Fenix 8".');
  if (tokens.length === 1 && !/\d/.test(tokens[0] as string))
    throw new ServiceError(
      `Name the model, not just its family: "Fenix 8", not "Fenix". A family word alone would match every model in it.`,
    );
  const brand = brandTokens.join(" ");
  const family = tokens[0] as string;
  const model = tokens.slice(1).join(" ");
  return {
    brand,
    family,
    model,
    key: `${brand}|${family}|${model}`,
    tokens,
    displayName: `${input.brand.trim()} ${typed.join(" ") || tokens.join(" ")}`,
  };
}

/** The live catalog model a brand and name stand for exactly (find_model), or null. */
export function findModelByName(
  db: Database,
  input: { brand: string; name: string },
): { modelId: number; key: string; displayName: string; status: string } | null {
  const n = handName(input);
  const row = getModelByKey(db, n.key);
  const id = row ? resolveModelId(db, row.id) : null;
  const live = id === null ? null : getModel(db, id);
  return live
    ? { modelId: live.id, key: live.key, displayName: live.displayName, status: live.status }
    : null;
}

export interface HandModelResult {
  modelId: number;
  key: string;
  displayName: string;
  /** False when the catalog already had this model: nothing was added. */
  created: boolean;
  reclassified: number;
}

/**
 * A model added by hand (add_model), for a product the catalog couldn't learn: no eBay keys, and
 * too few listings use the name for the title fallback. Its key is built the way mining builds
 * one, so a later lookup fills in this same model with axes and aliases rather than adding a
 * second one. It starts provisional, named only by what was typed, with no axes. Nothing is
 * recorded as a sample, so lookups for it aren't held off.
 */
export function addModelByHand(
  db: Database,
  input: { brand: string; name: string },
  at: string,
): HandModelResult {
  const n = handName(input);
  const existing = getModelByKey(db, n.key);
  if (existing?.status === "rejected")
    throw new ServiceError(
      `The owner rejected ${existing.displayName}, so it can't be added again.`,
      "conflict",
    );
  const added = db.transaction(() => {
    const ins = insertModel(
      db,
      {
        key: n.key,
        brand: n.brand,
        family: n.family,
        model: n.model,
        series: n.tokens[1] ?? null,
        displayName: n.displayName,
      },
      at,
    );
    const id = resolveModelId(db, ins.id) ?? ins.id;
    // The alias stays with a live model that already has it; the catalog report shows overlaps.
    const alias = n.tokens.join(" ");
    const owner = listModels(db).find(
      (m) => m.id !== id && m.status !== "rejected" && aliasesOf(db, m.id).includes(alias),
    );
    const aliasAdded = owner ? false : addAliases(db, id, [alias]).length > 0;
    if (ins.created || aliasAdded) bumpCatalogVersion(db, at);
    return { id, created: ins.created, changed: ins.created || aliasAdded };
  })();
  const reclassified = added.changed ? db.transaction(() => reclassifyStale(db, at))().length : 0;
  const row = getModel(db, added.id);
  return {
    modelId: added.id,
    key: row?.key ?? n.key,
    displayName: row?.displayName ?? n.displayName,
    created: added.created,
    reclassified,
  };
}
