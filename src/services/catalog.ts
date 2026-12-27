// SPDX-License-Identifier: AGPL-3.0-or-later
// Building the catalog (design §7.2): sample eBay, mine specific products, store plain facts,
// reclassify. Without eBay keys it falls back to marketplace titles alone, which is much weaker.
import type { Database } from "bun:sqlite";
import {
  isSet,
  type MinedProduct,
  type MiningResult,
  MODEL_NAME,
  mineSample,
  SIBLING_SHARE,
} from "../catalog/mining.ts";
import {
  addAliases,
  addCodes,
  aliasesOf,
  bumpCatalogVersion,
  getModel,
  getModelByKey,
  insertModel,
  listModels,
  type ModelRow,
  modelByCode,
  recordSample,
  resolveModelId,
  setModelNames,
  setModelStatus,
} from "../db/repo/catalog.ts";
import { countClassifiedAs, listingsClassifiedAs } from "../db/repo/classifications.ts";
import { getListings } from "../db/repo/listings.ts";
import { canonical, type ProductLine } from "../domain/classify.ts";
import { findPhrase, normalizeMpns, titleTokens } from "../domain/normalize.ts";
import { unitCount } from "../domain/text.ts";
import type { EbaySource } from "../sources/ebay.ts";
import type { SourceContext } from "../sources/types.ts";
import { reclassifyStale } from "./classification.ts";
import { ServiceError } from "./service-error.ts";

/** Supporting listings before a product is established (build plan open question 8). */
export const ESTABLISH_AT = 15;
export const SAMPLE_ITEMS = 200;
export const SAMPLE_DETAILS = 100;
/** Marketplace titles a phrase needs before the title-only fallback makes it a product. */
export const TITLE_FALLBACK_AT = 5;

export interface ApplyResult {
  created: string[];
  established: string[];
  /** True when the catalog changed and its version was bumped. */
  changed: boolean;
}

/**
 * The stored product a mined one is: the product that already has one of its part numbers or
 * barcodes, else the one with its key. Null when it's new. A rejected product comes back as
 * itself, so the caller can leave it alone.
 */
function existingFor(db: Database, m: MinedProduct): ModelRow | null {
  for (const code of m.codes) {
    const id = modelByCode(db, code);
    if (id === null) continue;
    const live = resolveModelId(db, id);
    const row = getModel(db, live ?? id);
    if (row) return row;
  }
  return getModelByKey(db, m.key);
}

/**
 * Store what a sample taught: new products (provisional), their part numbers, barcodes and seller
 * names. A product found by a shared part number is the same product, whatever this sample calls
 * it. A known product becomes established once this sample's support plus the local listings
 * classified to it reach ESTABLISH_AT. Support is used here and never stored.
 */
export function applyMining(
  db: Database,
  result: MiningResult,
  sample: { query: string; items: number; details: number },
  at: string,
): ApplyResult & { ids: Map<string, number | null> } {
  return db.transaction(() => {
    recordSample(db, { ...sample, fetchedAt: at });
    const created: string[] = [];
    const established: string[] = [];
    /** Each mined product's stored id; null when the owner rejected it. */
    const ids = new Map<string, number | null>();
    let changed = false;
    // Seller names already used by another live product stay with it.
    const owners = new Map<string, number>();
    for (const m of listModels(db)) {
      if (m.status === "rejected") continue;
      for (const a of aliasesOf(db, m.id)) owners.set(a, m.id);
    }
    // A stored product may hold what this sample tells apart: a battery and its 2-pack, merged. It
    // only learns from the one that's as many as its name says, or its price would be a 2-pack's.
    const stored = new Map(result.products.map((m) => [m, existingFor(db, m)]));
    const notIts = (m: MinedProduct, row: ModelRow) => {
      const units = unitCount(row.displayName);
      return (
        unitCount(m.displayName) !== units &&
        [...stored].some(([o, r]) => r?.id === row.id && unitCount(o.displayName) === units)
      );
    };
    for (const m of result.products) {
      // One stored earlier in this loop may have its part number, too.
      const found = stored.get(m) ?? existingFor(db, m);
      if (found?.status === "rejected") {
        ids.set(m.key, null);
        continue;
      }
      if (found && notIts(m, found)) {
        ids.set(m.key, found.id);
        continue;
      }
      let id: number;
      let isNew = false;
      if (found) {
        id = found.id;
        // A product added by hand, or learned from titles alone, gets its line from eBay.
        if (found.line === null && m.line) {
          setModelNames(db, id, { line: m.line }, at);
          changed = true;
        }
      } else {
        const ins = insertModel(
          db,
          { key: m.key, brand: m.brand, line: m.line, displayName: m.displayName },
          at,
        );
        id = ins.id;
        isNew = ins.created;
        if (isNew) {
          created.push(m.key);
          changed = true;
        }
      }
      ids.set(m.key, id);
      if (addCodes(db, id, m.codes).length) changed = true;
      const line = getModel(db, id)?.line?.key ?? m.line?.key ?? null;
      const aliases = m.aliases.filter(
        (a) => (owners.get(a) ?? id) === id && !commonInLine(db, line, id, a),
      );
      if (addAliases(db, id, aliases).length) changed = true;
      for (const a of aliases) owners.set(a, id);
      const row = getModel(db, id);
      if (
        !isNew &&
        row?.status === "provisional" &&
        m.support + countClassifiedAs(db, id) >= ESTABLISH_AT
      ) {
        setModelStatus(db, id, "established", at);
        established.push(row.key);
        changed = true;
      }
    }
    if (changed) bumpCatalogVersion(db, at);
    return { created, established, changed, ids };
  })();
}

/** At least this many titles of a line's other products before they can say a name is common. */
const LINE_TITLES_TO_JUDGE = 10;
/** The most of them read: enough to judge, few enough to stay quick. */
const LINE_TITLES_READ = 500;

/**
 * Whether a seller name is common in the titles of listings Dealscope already sorted to the line's
 * other products (in more than SIBLING_SHARE of them, its words in any order). Mining checks the
 * same against the sample's other products, but a narrow lookup ("m12 xc3.0") has few, so a name
 * like "batteries 12v" looks rare there while it fits most of the line. A model name ("xc4.0") is
 * judged as mining judges it: a kit's and a 2-pack's listings name what's in them.
 */
function commonInLine(db: Database, line: string | null, id: number, alias: string): boolean {
  if (!line) return false;
  const own = getModel(db, id);
  const besideSets = MODEL_NAME.test(alias) && !!own && !isSet(own.displayName);
  const others = listModels(db)
    .filter((m) => m.id !== id && m.status !== "rejected" && m.line?.key === line)
    .filter((m) => !besideSets || !isSet(m.displayName))
    .map((m) => m.id);
  if (others.length === 0) return false;
  const ids = listingsClassifiedAs(db, others).slice(0, LINE_TITLES_READ);
  if (ids.length < LINE_TITLES_TO_JUDGE) return false;
  const words = alias.split(" ").map(canonical);
  const titles = [...getListings(db, ids).values()].map(
    (l) => new Set(titleTokens(l.title).map(canonical)),
  );
  const holding = titles.filter((t) => words.every((w) => t.has(w))).length;
  return holding / titles.length > SIBLING_SHARE;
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
  const { ids, ...applied } = applyMining(
    deps.db,
    result,
    { query, items: sampled, details },
    at(),
  );
  const reclassified = applied.changed
    ? deps.db.transaction(() => reclassifyStale(deps.db, at()))()
    : [];
  const models: LookupResult["models"] = [];
  const rejected: LookupResult["rejected"] = [];
  for (const m of [...result.products].sort((a, b) => b.support - a.support)) {
    const id = ids.get(m.key);
    if (id === null) {
      const row = existingFor(deps.db, m);
      if (row && !rejected.some((x) => x.id === row.id))
        rejected.push({ id: row.id, displayName: row.displayName });
      continue;
    }
    const live = id === undefined ? null : getModel(deps.db, id);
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

/** A typed name in title case, word by word: "fenix 8" → "Fenix 8". */
const titleCase = (tokens: readonly string[]) =>
  tokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(" ");

/** The key a product named only by words gets, from mining or by hand. */
const nameKey = (brand: string, tokens: readonly string[]) => `name:${brand}|${tokens.join(" ")}`;

/**
 * Without eBay: the phrase itself becomes a provisional product when enough marketplace titles
 * use it, with the phrase as its only seller name. The brand is a known brand in the phrase or
 * just before it in titles.
 */
function titleFallback(db: Database, query: string, titles: readonly string[]): MiningResult {
  const empty: MiningResult = {
    products: [],
    productCategories: [],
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
  // A bare family word ("fenix") is not a product.
  if (tokens.length === 0 || (tokens.length === 1 && !/\d/.test(tokens[0] as string))) return empty;
  const product: MinedProduct = {
    key: nameKey(brand, tokens),
    brand,
    line: null,
    displayName: titleCase(brand === "unknown" ? tokens : [brand, ...tokens]),
    aliases: [tokens.join(" ")],
    codes: [],
    support: titles.length,
  };
  return { ...empty, products: [product] };
}

export interface HandProductInput {
  brand: string;
  name: string;
  /** The line it belongs to, e.g. "Milwaukee M18"; optional. */
  line?: string | null | undefined;
  /** Its part number, e.g. "48-11-1865"; optional. */
  partNumber?: string | null | undefined;
}

interface HandName {
  brand: string;
  key: string;
  tokens: string[];
  displayName: string;
  line: ProductLine | null;
  codes: string[];
}

/** Brand words off the front of typed words, keeping the typed spelling of the rest. */
function withoutBrand(text: string, brandTokens: readonly string[], brandTyped: string) {
  let tokens = titleTokens(text);
  let typed = text.trim().split(/\s+/);
  if (brandTokens.every((t, i) => tokens[i] === t)) {
    tokens = tokens.slice(brandTokens.length);
    typed = typed.slice(brandTyped.trim().split(/\s+/).length);
  }
  return { tokens, typed };
}

/**
 * A brand, name, line and part number as typed, keyed the way mining keys them. "Garmin Fenix 8"
 * typed as the name loses the repeated brand.
 */
function handName(db: Database, input: HandProductInput): HandName {
  const brandTokens = titleTokens(input.brand);
  if (brandTokens.length === 0) throw new ServiceError('Give the brand, e.g. "Milwaukee".');
  const brand = brandTokens.join(" ");
  const { tokens, typed } = withoutBrand(input.name, brandTokens, input.brand);
  // A line's name alone ("M18") would claim every product in the line.
  const whole = listModels(db).find((m) => m.line?.key === `${brand}|${tokens.join(" ")}`)?.line;
  if (whole)
    throw new ServiceError(
      `${whole.name} is a whole product line. Name the specific product in it, with what sets it apart (size, capacity, kit).`,
    );
  if (tokens.length === 0)
    throw new ServiceError('Give the product\'s name, e.g. "M18 High Output XC6.0 battery".');
  if (tokens.length === 1 && !/\d/.test(tokens[0] as string))
    throw new ServiceError(
      `Name the product, not just its range: "Fenix 8 51mm", not "Fenix". One word alone would match every product in it.`,
    );
  const codes = normalizeMpns(input.partNumber ?? null);
  if (input.partNumber?.trim() && codes.length === 0)
    throw new ServiceError(`"${input.partNumber}" doesn't look like a part number.`);
  let line: ProductLine | null = null;
  if (input.line?.trim()) {
    const l = withoutBrand(input.line, brandTokens, input.brand);
    if (l.tokens.length === 0) throw new ServiceError('Give the line\'s name, e.g. "M18".');
    line = {
      key: `${brand}|${l.tokens.join(" ")}`,
      name: `${input.brand.trim()} ${l.typed.join(" ") || l.tokens.join(" ")}`,
    };
  }
  const first = codes[0];
  return {
    brand,
    key: first ? `code:${first}` : nameKey(brand, tokens),
    tokens,
    displayName: `${input.brand.trim()} ${typed.join(" ") || tokens.join(" ")}`,
    line,
    codes,
  };
}

export interface FoundProduct {
  modelId: number;
  key: string;
  displayName: string;
  status: string;
}

/**
 * The live product a typed name or part number stands for exactly (find_product), or null: by
 * part number first, then by the name as add_product would key it.
 */
export function findProduct(db: Database, input: HandProductInput): FoundProduct | null {
  let row: ModelRow | null = null;
  for (const code of normalizeMpns(input.partNumber ?? null)) {
    const id = modelByCode(db, code);
    if (id !== null) {
      row = getModel(db, id);
      break;
    }
  }
  if (!row && !input.partNumber?.trim()) {
    const n = handName(db, input);
    row = getModelByKey(db, nameKey(n.brand, n.tokens));
  }
  const id = row ? resolveModelId(db, row.id) : null;
  const live = id === null ? null : getModel(db, id);
  return live
    ? { modelId: live.id, key: live.key, displayName: live.displayName, status: live.status }
    : null;
}

export interface HandProductResult {
  modelId: number;
  key: string;
  displayName: string;
  /** False when the catalog already had this product: nothing new was added. */
  created: boolean;
  reclassified: number;
}

/**
 * A product added by hand (add_product), for one the catalog couldn't learn: no eBay keys, and
 * too few listings use the name for the title fallback. Its part number, when given, makes a later
 * lookup fill in this same product rather than add a second one. It starts provisional, named only
 * by what was typed. Nothing is recorded as a sample, so lookups for it aren't held off.
 */
export function addProductByHand(
  db: Database,
  input: HandProductInput,
  at: string,
): HandProductResult {
  const n = handName(db, input);
  const existing = findExisting(db, n);
  if (existing?.status === "rejected")
    throw new ServiceError(
      `The owner rejected ${existing.displayName}, so it can't be added again. Restore it on the Catalog page instead.`,
      "conflict",
    );
  const added = db.transaction(() => {
    const ins = existing
      ? { id: existing.id, created: false }
      : insertModel(
          db,
          { key: n.key, brand: n.brand, line: n.line, displayName: n.displayName },
          at,
        );
    const id = ins.id;
    let changed = ins.created;
    if (!ins.created && n.line && getModel(db, id)?.line === null) {
      setModelNames(db, id, { line: n.line }, at);
      changed = true;
    }
    if (addCodes(db, id, n.codes).length) changed = true;
    // The seller name stays with a live product that already has it.
    const alias = n.tokens.join(" ");
    const owner = listModels(db).find(
      (m) => m.id !== id && m.status !== "rejected" && aliasesOf(db, m.id).includes(alias),
    );
    if (!owner && addAliases(db, id, [alias]).length) changed = true;
    if (changed) bumpCatalogVersion(db, at);
    return { id, created: ins.created, changed };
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

/** The stored product typed details name: by part number, then by key. Live, or rejected. */
function findExisting(db: Database, n: HandName): ModelRow | null {
  for (const code of n.codes) {
    const id = modelByCode(db, code);
    if (id === null) continue;
    return getModel(db, resolveModelId(db, id) ?? id);
  }
  const row = getModelByKey(db, n.key) ?? getModelByKey(db, nameKey(n.brand, n.tokens));
  if (!row) return null;
  return getModel(db, resolveModelId(db, row.id) ?? row.id);
}
