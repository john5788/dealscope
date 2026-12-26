// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants (design §7.1, §7.3): specific catalog products or a whole product line, matched against
// the whole shared listing pool, with generated searches. Personal: every call acts for one user.
import type { Database } from "bun:sqlite";
import { codesOf, getModel, loadCatalog, resolveModelId } from "../db/repo/catalog.ts";
import { insertChange } from "../db/repo/changes.ts";
import { listingsClaimedAs } from "../db/repo/claims.ts";
import {
  listingsClassifiedAs,
  listingsInLineOnly,
  listingsWithCandidates,
} from "../db/repo/classifications.ts";
import { currentPrice, getListings, listingGone } from "../db/repo/listings.ts";
import { listRuns } from "../db/repo/runs.ts";
import {
  type Actor,
  deleteSearchRow,
  insertSearch,
  listSearches,
  touchSearches,
  updateSearch,
  wantsOfSearches,
} from "../db/repo/searches.ts";
import {
  activeWants,
  archiveWantRow,
  deleteWantRow,
  getWant,
  insertWant,
  listWants,
  restoreWantRow,
  setWantProducts,
  touchWants,
  updateWant,
  updateWantParams,
  type WantPatch,
  type WantRow,
  type WantSnapshot,
  wantMatchNoted,
  wantObservedListings,
} from "../db/repo/wants.ts";
import { type Catalog, classify, indexCatalog, titleRulesOut } from "../domain/classify.ts";
import {
  generateQueries,
  isTemporary,
  type ListingView,
  type MatchLevel,
  matchLevel,
  scopeLines,
  scopeModels,
  type WantSpec,
} from "../domain/matching.ts";
import { normalizeMpns, spellingOf, titleTokens } from "../domain/normalize.ts";
import { parseQuery } from "../domain/query-syntax.ts";
import { byExactScore, type RankingWeights, type ScorePart } from "../domain/ranking.ts";
import { wantDue } from "../domain/schedule.ts";
import { type SearchParams, SearchParamsSchema } from "../domain/source-settings.ts";
import { type CompCondition, conditionGroup, pricingTargets } from "./comps.ts";
import { beyondRadiusOf } from "./distance.ts";
import { viewsFor } from "./listing-facts.ts";
import { scoreListings } from "./ranking.ts";

export type { WantRow };

/** A want request the caller can fix; the message says how. */
export class WantError extends Error {}

export interface WantInput {
  /** Plain words, e.g. "Fenix 8 51mm AMOLED". Resolved against the catalog. */
  spec?: string;
  /** Specific products, any of which will do. */
  productIds?: number[];
  /** A whole product line, by key ("any Fenix 8"). */
  line?: string | null;
  textFilter?: string | null;
  name?: string;
  targetPrice?: number | null;
  maxPrice?: number | null;
  condition?: string | null;
  params?: SearchParams;
  scheduleMinutes?: number | null;
  createdBy: Actor;
}

export interface WantCreated {
  wantId: number;
  /** True when the catalog doesn't know the product and the want matches on text alone. */
  temporary: boolean;
  queries: string[];
  searchIds: number[];
  /** want_match rows written for listings already in the pool. */
  matches: number;
  /**
   * A phrase to sample eBay for when a product is still provisional (design §7.2: a want that
   * touches an area the catalog covers only provisionally triggers mining). Null otherwise.
   */
  lookup: string | null;
}

/**
 * "Fenix 8 51mm AMOLED" → that product; words that fit several products equally → all of them;
 * a line's name alone ("Garmin Fenix 8") → the line; otherwise a temporary want on the words.
 */
export function resolveSpec(
  catalog: Catalog,
  spec: string,
): { productIds: number[]; line: string | null; textFilter: string | null } {
  const c = classify(
    { title: spec, description: null, mpn: null, condition: null },
    indexCatalog(catalog),
  );
  const notProduct = { productIds: [], line: null, textFilter: spec.trim() };
  if (c.flags.includes("accessory")) return notProduct;
  if (c.line) {
    const line = catalog.models.find((m) => m.line?.key === c.line)?.line;
    const lineWords = new Set(titleTokens(line?.name ?? ""));
    const brand = catalog.models.find((m) => m.line?.key === c.line)?.brand ?? "";
    for (const t of brand.split(" ")) lineWords.add(t);
    // Nothing besides the brand and the line: the whole line.
    if (titleTokens(spec).every((t) => lineWords.has(t)))
      return { productIds: [], line: c.line, textFilter: null };
  }
  if (c.modelId !== null) return { productIds: [c.modelId], line: null, textFilter: null };
  if (c.candidates.length) return { productIds: [...c.candidates], line: null, textFilter: null };
  // The catalog doesn't know it (yet): every word must be in the title.
  return notProduct;
}

function specOf(w: WantRow): WantSpec {
  return { productIds: w.productIds, line: w.line, textFilter: w.textFilter };
}

/**
 * The want's spec with its products resolved through merges (a merged-away product still works).
 * A rejected or deleted product stays as an id nothing has, so the want doesn't turn into a
 * temporary one.
 */
function liveSpec(db: Database, w: WantRow): WantSpec {
  const s = specOf(w);
  return { ...s, productIds: s.productIds.map((id) => resolveModelId(db, id) ?? -1) };
}

/**
 * What a want's listings are matched against for relevance: the names of its products, else its
 * line's, else its words. Not its searches, which are broad on purpose ("m12" finds every M12).
 */
function wantNames(db: Database, userId: number, wantId: number): string[] {
  const want = getWant(db, userId, wantId);
  if (!want) return [];
  const { products, line } = wantTargets(db, want);
  if (products.length) return products.map((p) => p.displayName);
  if (line) return [line.name];
  return want.textFilter ? [want.textFilter] : [];
}

/** Live product ids for the given ones, checked against the catalog. */
function checkProducts(db: Database, catalog: Catalog, ids: readonly number[]): number[] {
  const out: number[] = [];
  for (const id of ids) {
    const live = resolveModelId(db, id);
    if (live === null || !catalog.models.some((m) => m.id === live))
      throw new WantError(
        `Unknown product ${id}. Use the catalog search or ask for a catalog lookup first.`,
      );
    if (!out.includes(live)) out.push(live);
  }
  return out;
}

function checkLine(catalog: Catalog, line: string | null | undefined): string | null {
  if (!line) return null;
  if (!catalog.models.some((m) => m.line?.key === line))
    throw new WantError(`Unknown product line "${line}". Lines are listed on the Catalog page.`);
  return line;
}

function checkTextFilter(textFilter: string | null): void {
  if (!textFilter) return;
  try {
    parseQuery(textFilter.replace(/^\s*-/, "x -"));
  } catch (err) {
    throw new WantError(`The text filter doesn't parse: ${(err as Error).message}`);
  }
}

/** A want's name from what it targets: "Any Garmin Fenix 8", or its products' names. */
function defaultName(catalog: Catalog, spec: WantSpec): string {
  const names = spec.productIds
    .map((id) => catalog.models.find((m) => m.id === id)?.displayName)
    .filter((n): n is string => !!n);
  const line = spec.line ? catalog.models.find((m) => m.line?.key === spec.line)?.line : null;
  const parts = [...(line ? [`Any ${line.name}`] : []), ...names];
  if (parts.length === 0) return spec.textFilter ?? "Want";
  return parts.length <= 2 ? parts.join(" or ") : `${parts[0]} and ${parts.length - 1} more`;
}

export function createWant(
  db: Database,
  userId: number,
  input: WantInput,
  at: string,
): WantCreated {
  const catalog = loadCatalog(db);
  let productIds = input.productIds ?? [];
  let line = input.line ?? null;
  let textFilter = input.textFilter ?? null;
  if (input.spec !== undefined && productIds.length === 0 && line === null) {
    const r = resolveSpec(catalog, input.spec);
    productIds = r.productIds;
    line = r.line;
    textFilter = textFilter ?? r.textFilter;
  }
  productIds = checkProducts(db, catalog, productIds);
  line = checkLine(catalog, line);
  if (productIds.length === 0 && line === null && !textFilter)
    throw new WantError(
      "Say what you want: catalog products, a product line, or words to look for.",
    );
  checkTextFilter(textFilter);
  const params = SearchParamsSchema.parse(input.params ?? {});
  const spec: WantSpec = { productIds, line, textFilter };
  const name = input.name?.trim() || input.spec?.trim() || defaultName(catalog, spec);

  return db.transaction((): WantCreated => {
    const wantId = insertWant(db, {
      userId,
      name,
      productIds,
      line,
      textFilter,
      targetPrice: input.targetPrice ?? null,
      maxPrice: input.maxPrice ?? null,
      condition: input.condition ?? null,
      paramsJson: JSON.stringify(params),
      scheduleMinutes: input.scheduleMinutes ?? null,
      createdBy: input.createdBy,
      createdAt: at,
    });
    const want = getWant(db, userId, wantId) as WantRow;
    const queries = generateQueries(
      specOf(want),
      catalog.models,
      partNumberQueries(db, catalog, productIds),
    );
    const searchIds = queries.map((q) =>
      insertSearch(db, {
        userId,
        kind: "want",
        wantId,
        name: q,
        query: q,
        paramsJson: JSON.stringify(params),
        scheduleMinutes: input.scheduleMinutes ?? null,
        createdBy: input.createdBy,
        createdAt: at,
      }),
    );
    const matches = noteWantMatches(db, { wantIds: [wantId], at, runId: null });
    const provisional = [...scopeModels(spec, catalog.models)]
      .map((id) => catalog.models.find((m) => m.id === id))
      .find((m) => m?.status === "provisional");
    const lookup = provisional ? provisional.displayName : null;
    return { wantId, temporary: isTemporary(spec), queries, searchIds, matches, lookup };
  })();
}

/**
 * "Want this kind": a want for a listing's product as you see it. When the listing could be one of
 * several products, the want takes the ones chosen (productIds, from its candidates), or all of
 * them; wholeLine wants the product's whole line instead.
 */
export function wantFromListing(
  db: Database,
  userId: number,
  listingId: number,
  input: Omit<WantInput, "spec" | "line"> & { wholeLine?: boolean; createdBy: Actor },
  at: string,
): WantCreated {
  const catalog = loadCatalog(db);
  const view = viewsFor(db, userId, [listingId], catalog).get(listingId);
  if (!view) throw new WantError("No such listing.");
  const { wholeLine, ...rest } = input;
  if (wholeLine) {
    if (!view.line) throw new WantError("The catalog doesn't know this listing's product line.");
    return createWant(db, userId, { ...rest, productIds: [], line: view.line }, at);
  }
  const options = view.modelId !== null ? [view.modelId] : view.candidates;
  if (options.length === 0) {
    throw new WantError(
      "The catalog doesn't know this listing's product. Say which product it is, or create a want from words.",
    );
  }
  const chosen = input.productIds?.length ? input.productIds : options;
  const outside = chosen.filter((id) => !options.includes(resolveModelId(db, id) ?? -1));
  if (outside.length) throw new WantError("Choose from the products this listing could be.");
  return createWant(db, userId, { ...rest, productIds: chosen }, at);
}

/** Change a want; its products and line are checked against the catalog. */
export function editWant(
  db: Database,
  userId: number,
  wantId: number,
  patch: WantPatch,
  at: string,
): WantRow {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  if (want.status === "archived") throw new WantError(ARCHIVED);
  const catalog = loadCatalog(db);
  if (patch.productIds !== undefined)
    patch = { ...patch, productIds: checkProducts(db, catalog, patch.productIds) };
  if (patch.line !== undefined) patch = { ...patch, line: checkLine(catalog, patch.line) };
  if (patch.textFilter !== undefined) checkTextFilter(patch.textFilter);
  const after: WantSpec = {
    productIds: patch.productIds ?? want.productIds,
    line: patch.line !== undefined ? patch.line : want.line,
    textFilter: patch.textFilter !== undefined ? patch.textFilter : want.textFilter,
  };
  if (isTemporary(after) && !after.textFilter)
    throw new WantError("A want needs products, a product line, or words to look for.");
  db.transaction(() => {
    updateWant(db, userId, wantId, patch, at);
    noteWantMatches(db, { wantIds: [wantId], at, runId: null });
  })();
  return getWant(db, userId, wantId) as WantRow;
}

const ARCHIVED =
  "This want is archived. Restore it first (restore_want), which rebuilds its searches.";

/**
 * Replace a want's generated queries (you or the agent can edit them). Searches for queries it no
 * longer has are deleted: the listings they found keep their prices (design §5.1).
 */
export function setWantQueries(
  db: Database,
  userId: number,
  wantId: number,
  queries: readonly string[],
  at: string,
): number[] {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  if (want.status === "archived") throw new WantError(ARCHIVED);
  const wanted = [...new Set(queries.map((q) => q.trim()).filter(Boolean))];
  if (wanted.length === 0 || wanted.length > 6) throw new WantError("Give one to six queries.");
  for (const q of wanted) parseQuery(q);
  return db.transaction(() => {
    updateWant(db, userId, wantId, {}, at);
    const existing = listSearches(db, userId, { wantId, includeArchived: true });
    for (const s of existing) {
      if (!wanted.includes(s.query) || s.archived_at) deleteSearchRow(db, userId, s.id);
    }
    const have = new Set(existing.filter((s) => !s.archived_at).map((s) => s.query));
    for (const q of wanted) {
      if (have.has(q)) continue;
      insertSearch(db, {
        userId,
        kind: "want",
        wantId,
        name: q,
        query: q,
        paramsJson: want.paramsJson,
        scheduleMinutes: want.scheduleMinutes,
        createdBy: "user",
        createdAt: at,
      });
    }
    return listSearches(db, userId, { wantId }).map((s) => s.id);
  })();
}

/**
 * matchLevel with the catalog's judgement of titles: a listing of unknown product whose title rules
 * out every product a want names in its line is a mismatch, not likely (design §7.3).
 */
function judge(catalog: Catalog) {
  const index = indexCatalog(catalog);
  const lineOf = (id: number) => catalog.models.find((m) => m.id === id)?.line?.key ?? null;
  return (spec: WantSpec, v: ListingView, scope: ReadonlySet<number>, lines: ReadonlySet<string>) =>
    matchLevel(
      spec,
      v,
      scope,
      lines,
      (id) => titleRulesOut({ title: v.title, mpn: null }, id, index),
      lineOf,
    );
}

export interface WantMatch {
  listingId: number;
  level: MatchLevel;
  reasons: string[];
}

function poolFor(
  db: Database,
  want: WantRow,
  spec: WantSpec,
  scope: ReadonlySet<number>,
): number[] {
  const ids = new Set<number>(wantObservedListings(db, want.userId, want.id));
  const models = [...scope];
  for (const id of listingsClassifiedAs(db, models)) ids.add(id);
  for (const id of listingsClaimedAs(db, models)) ids.add(id);
  // Listings that could be one of the want's products, and for a line want, listings in the line
  // whose product isn't known yet.
  for (const id of listingsWithCandidates(db, models)) ids.add(id);
  if (spec.line) for (const id of listingsInLineOnly(db, spec.line)) ids.add(id);
  if (isTemporary(spec) && spec.textFilter) {
    // A temporary want reads the whole pool's titles.
    for (const r of db.query<{ id: number }, []>("SELECT id FROM listings").all()) ids.add(r.id);
  }
  // Another search (a wider one, or someone else's) may have found it farther away than the
  // want's own radius: the want leaves it out, as its own run would have (design §6.3).
  const far = farFor(db, want);
  const rows = getListings(db, [...ids]);
  return [...ids].filter((id) => !far(rows.get(id))).sort((a, b) => a - b);
}

/** Whether a listing is beyond the radius the want's settings ask of its site. */
function farFor(
  db: Database,
  want: Pick<WantRow, "userId" | "paramsJson">,
): (l: Parameters<ReturnType<typeof beyondRadiusOf>>[0] | undefined) => boolean {
  const beyond = beyondRadiusOf(
    db,
    want.userId,
    SearchParamsSchema.parse(JSON.parse(want.paramsJson)),
  );
  return (l) => l !== undefined && beyond(l);
}

/**
 * Over the want's max price: hidden everywhere the want shows its listings (design §7.1). A max
 * means nothing higher. Judged on the current price, so a listing that drops under it appears;
 * an unknown price isn't over anything.
 */
function overMax(
  db: Database,
  want: Pick<WantRow, "maxPrice">,
  listingId: number,
  price?: number | null,
): boolean {
  if (want.maxPrice === null) return false;
  const p = price !== undefined ? price : currentPrice(db, listingId);
  return p !== null && p > want.maxPrice;
}

/** Levels for every listing in the want's pool, for its own user. Matches first. */
export function wantMatches(db: Database, userId: number, wantId: number): WantMatch[] {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  const catalog = loadCatalog(db);
  const spec = liveSpec(db, want);
  const scope = scopeModels(spec, catalog.models);
  const lines = scopeLines(spec, catalog.models);
  const views = viewsFor(db, userId, poolFor(db, want, spec, scope), catalog);
  const order: Record<MatchLevel, number> = { match: 0, likely: 1, mismatch: 2 };
  const out: WantMatch[] = [];
  const level = judge(catalog);
  for (const v of views.values()) {
    const r = level(spec, v, scope, lines);
    out.push({ listingId: v.listingId, ...r });
  }
  // Mismatches are kept for transparency, but only those the want's own searches found: a
  // listing someone moved out of scope with a claim isn't worth listing.
  const own = new Set(wantObservedListings(db, userId, wantId));
  return out
    .filter((m) => m.level !== "mismatch" || own.has(m.listingId))
    .filter((m) => !overMax(db, want, m.listingId))
    .sort((a, b) => order[a.level] - order[b.level] || a.listingId - b.listingId);
}

export interface WantResult extends WantMatch {
  score: number;
  baseScore: number;
  reasons: string[];
  warnings: string[];
  /** The comparable price it was judged against, when there was one. */
  typical: { price: number; label: string } | null;
  /** How the score was reached, part by part. */
  parts: ScorePart[];
}

/** How many listings still up match the want at each level (the sidebar shows these). */
export function wantMatchCounts(
  db: Database,
  userId: number,
  wantId: number,
): Record<MatchLevel, number> {
  const out: Record<MatchLevel, number> = { match: 0, likely: 0, mismatch: 0 };
  for (const m of wantMatches(db, userId, wantId)) {
    if (!listingGone(db, m.listingId)) out[m.level] += 1;
  }
  return out;
}

/**
 * The want's matches, ranked in its own view (design §11: want level counts here), matches first.
 * Gone listings are left out, as in the counts, unless includeGone (get_results filters them itself).
 */
export function wantResults(
  db: Database,
  userId: number,
  wantId: number,
  now: string,
  weights?: RankingWeights,
  opts: { includeGone?: boolean } = {},
): WantResult[] {
  const matches = wantMatches(db, userId, wantId).filter(
    (m) => opts.includeGone || !listingGone(db, m.listingId),
  );
  const levels = new Map(matches.map((m) => [m.listingId, { level: m.level, reasons: m.reasons }]));
  const scores = scoreListings(
    db,
    userId,
    matches.map((m) => m.listingId),
    {
      query: null,
      relevanceQueries: wantNames(db, userId, wantId),
      wantLevels: levels,
      now,
      ...(weights ? { weights } : {}),
    },
  );
  const order: Record<MatchLevel, number> = { match: 0, likely: 1, mismatch: 2 };
  return matches
    .map((m) => {
      const s = scores.get(m.listingId);
      return {
        ...m,
        score: s?.value ?? 0,
        baseScore: s?.base ?? 0,
        reasons: s?.reasons ?? m.reasons,
        warnings: s?.warnings ?? [],
        typical: s?.typical ?? null,
        parts: s?.parts ?? [],
      };
    })
    .sort(
      (a, b) =>
        order[a.level] - order[b.level] ||
        b.score - a.score ||
        byExactScore(a, b) ||
        a.listingId - b.listingId,
    );
}

/**
 * Write a want_match change the first time a listing matches (or likely matches) a want for its
 * user (design §7.3). Limit to some listings (after a run, a claim) or some wants (a new want).
 * Returns the rows written.
 */
export function noteWantMatches(
  db: Database,
  opts: {
    listingIds?: readonly number[];
    wantIds?: readonly number[];
    runId: number | null;
    at: string;
    /** Prices seen in the run being written, as it saw them. */
    prices?: ReadonlyMap<number, number | null>;
  },
): number {
  const catalog = loadCatalog(db);
  const wants = activeWants(db).filter((w) => !opts.wantIds || opts.wantIds.includes(w.id));
  const only = opts.listingIds ? new Set(opts.listingIds) : null;
  let judged: ReturnType<typeof judge> | null = null;
  let written = 0;
  for (const want of wants) {
    const spec = liveSpec(db, want);
    const scope = scopeModels(spec, catalog.models);
    const lines = scopeLines(spec, catalog.models);
    let pool = poolFor(db, want, spec, scope);
    if (only) pool = pool.filter((id) => only.has(id));
    if (pool.length === 0) continue;
    const views = viewsFor(db, want.userId, pool, catalog);
    for (const v of views.values()) {
      judged ??= judge(catalog);
      const { level } = judged(spec, v, scope, lines);
      if (level === "mismatch" || wantMatchNoted(db, want.userId, want.id, v.listingId)) continue;
      // Over the max: not a match yet. Once a run sees it under, it's noted then.
      if (overMax(db, want, v.listingId, opts.prices?.get(v.listingId))) continue;
      insertChange(db, {
        userId: want.userId,
        searchId: null,
        wantId: want.id,
        listingId: v.listingId,
        kind: "want_match",
        newValue: opts.prices?.has(v.listingId)
          ? (opts.prices.get(v.listingId) ?? null)
          : currentPrice(db, v.listingId),
        runId: opts.runId,
        createdAt: opts.at,
      });
      written++;
    }
  }
  return written;
}

/** The products a want points at today, and its line, for display. */
export function wantTargets(
  db: Database,
  want: WantRow,
): { products: { id: number; displayName: string }[]; line: { key: string; name: string } | null } {
  const products = want.productIds
    .map((id) => getModel(db, resolveModelId(db, id) ?? id))
    .filter((m) => m !== null)
    .map((m) => ({ id: m.id, displayName: m.displayName }));
  const line = want.line
    ? (loadCatalog(db).models.find((m) => m.line?.key === want.line)?.line ?? {
        key: want.line,
        name: want.line.split("|").join(" "),
      })
    : null;
  return { products, line };
}

/**
 * The products and conditions a want's listings are priced against, most listings first: its own
 * products, then those of its matches and likely ones still up. A line want, or one with several
 * products, has no single price, but each of its listings is priced by its own product.
 */
export function wantPricingTargets(
  db: Database,
  userId: number,
  wantId: number,
): { modelId: number; condition: CompCondition }[] {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  const condition = conditionGroup(want.condition ?? "used");
  const own = liveSpec(db, want)
    .productIds.filter((id) => id > 0)
    .map((modelId) => ({ modelId, condition }));
  const ids = wantMatches(db, userId, wantId)
    .filter((m) => m.level !== "mismatch")
    .map((m) => m.listingId);
  return pricingTargets(db, userId, ids, own);
}

/** How each of your active wants sees one listing (get_listing): matches and likely ones only. */
export function wantLevelsForListing(
  db: Database,
  userId: number,
  listingId: number,
): { wantId: number; name: string; level: MatchLevel; reasons: string[] }[] {
  const catalog = loadCatalog(db);
  const view = viewsFor(db, userId, [listingId], catalog).get(listingId);
  if (!view) return [];
  const row = getListings(db, [listingId]).get(listingId);
  const out: { wantId: number; name: string; level: MatchLevel; reasons: string[] }[] = [];
  const level = judge(catalog);
  for (const want of listWants(db, userId)) {
    if (want.status !== "active" || farFor(db, want)(row)) continue;
    const spec = liveSpec(db, want);
    const scope = scopeModels(spec, catalog.models);
    // Only listings the want's results draw on: a listing in its line that another search found
    // isn't among them, so it isn't "likely" here either.
    if (!poolFor(db, want, spec, scope).includes(listingId)) continue;
    const r = level(spec, view, scope, scopeLines(spec, catalog.models));
    if (r.level !== "mismatch" && !overMax(db, want, listingId))
      out.push({ wantId: want.id, name: want.name, level: r.level, reasons: r.reasons });
  }
  return out;
}

/**
 * Delete a want with its generated searches; returns the want as it was. The listings they found
 * keep their prices; the daily cleanup removes those nothing else needs (design §5.3).
 */
export function deleteWant(db: Database, userId: number, wantId: number): WantRow {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  deleteWantRow(db, userId, wantId);
  return want;
}

/**
 * Note that the user or their assistant used searches and wants now (design §5.3): a search's
 * want counts as used too. Scheduled runs never call this.
 */
export function markUsed(
  db: Database,
  userId: number,
  used: { searchIds?: readonly number[]; wantIds?: readonly number[] },
  at: string,
): void {
  const searchIds = used.searchIds ?? [];
  if (searchIds.length) touchSearches(db, userId, searchIds, at);
  const wantIds = [...(used.wantIds ?? []), ...wantsOfSearches(db, userId, searchIds)];
  if (wantIds.length) touchWants(db, userId, wantIds, at);
}

/** What a want has found now, kept when it's archived (its listings may be pruned later). */
export function wantSnapshot(db: Database, userId: number, wantId: number): WantSnapshot {
  const up = wantMatches(db, userId, wantId).filter((m) => !listingGone(db, m.listingId));
  const prices = up
    .filter((m) => m.level === "match")
    .map((m) => currentPrice(db, m.listingId))
    .filter((p): p is number => p !== null)
    .sort((a, b) => a - b);
  return {
    matches: up.filter((m) => m.level === "match").length,
    likely: up.filter((m) => m.level === "likely").length,
    bestPrice: prices[0] ?? null,
    typicalPrice: prices.length ? (prices[Math.floor((prices.length - 1) / 2)] ?? null) : null,
  };
}

/**
 * Archive a want (design §5.3): what it found is kept as a snapshot, its searches are deleted, and
 * it stops counting as an active want, so its listings lapse like any others. It stays in the list.
 */
export function archiveWant(db: Database, userId: number, wantId: number, at: string): WantRow {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  if (want.status === "archived") throw new WantError("This want is already archived.");
  db.transaction(() => {
    const snapshot = wantSnapshot(db, userId, wantId);
    for (const s of listSearches(db, userId, { wantId, includeArchived: true }))
      deleteSearchRow(db, userId, s.id);
    archiveWantRow(db, userId, wantId, snapshot, at);
  })();
  return getWant(db, userId, wantId) as WantRow;
}

export interface WantRestored {
  want: WantRow;
  queries: string[];
  searchIds: number[];
  /** Products it named that the catalog no longer has: they're dropped from the want. */
  removedProducts: number[];
}

/**
 * Restore an archived want: active again, used now, with its queries generated afresh from today's
 * catalog and rules (merged products followed, deleted ones dropped). The caller runs it.
 */
export function restoreWant(
  db: Database,
  userId: number,
  wantId: number,
  at: string,
): WantRestored {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  if (want.status !== "archived") throw new WantError("This want isn't archived.");
  const catalog = loadCatalog(db);
  const live: number[] = [];
  const removedProducts: number[] = [];
  for (const id of want.productIds) {
    const to = resolveModelId(db, id);
    if (to === null || !catalog.models.some((m) => m.id === to)) removedProducts.push(id);
    else if (!live.includes(to)) live.push(to);
  }
  const spec: WantSpec = { productIds: live, line: want.line, textFilter: want.textFilter };
  if (spec.line && !catalog.models.some((m) => m.line?.key === spec.line)) spec.line = null;
  if (isTemporary(spec) && !spec.textFilter)
    throw new WantError(
      "Nothing this want named is in the catalog any more. Create a new want instead.",
    );
  return db.transaction((): WantRestored => {
    restoreWantRow(db, userId, wantId, at);
    setWantProducts(db, wantId, live);
    if (spec.line !== want.line) updateWant(db, userId, wantId, { line: spec.line }, at);
    const queries = generateQueries(spec, catalog.models, partNumberQueries(db, catalog, live));
    const searchIds = queries.map((q) =>
      insertSearch(db, {
        userId,
        kind: "want",
        wantId,
        name: q,
        query: q,
        paramsJson: want.paramsJson,
        scheduleMinutes: want.scheduleMinutes,
        createdBy: want.createdBy,
        createdAt: at,
      }),
    );
    noteWantMatches(db, { wantIds: [wantId], at, runId: null });
    return { want: getWant(db, userId, wantId) as WantRow, queries, searchIds, removedProducts };
  })();
}

/**
 * Each product's part number as sellers write it, for its own query: the one its listings and
 * names give most often ("48-11-2430"). None when nothing shows how it's written: the stored form
 * ("48112430") isn't how sellers write it. Barcodes aren't searched.
 */
function partNumberQueries(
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

/** The want's generated queries, active ones only. */
export function wantQueries(db: Database, userId: number, wantId: number): string[] {
  return listSearches(db, userId, { wantId }).map((s) => s.query);
}

export function getWantRow(db: Database, userId: number, wantId: number): WantRow | null {
  return getWant(db, userId, wantId);
}

export function listWantRows(db: Database, userId: number): WantRow[] {
  return listWants(db, userId);
}

/** Put a want's fields back as they were (undo of an edit). */
export function restoreWantFields(db: Database, userId: number, before: WantRow, at: string): void {
  db.transaction(() => {
    updateWant(
      db,
      userId,
      before.id,
      {
        name: before.name,
        productIds: before.productIds,
        line: before.line,
        textFilter: before.textFilter,
        targetPrice: before.targetPrice,
        maxPrice: before.maxPrice,
        condition: before.condition,
        // Edits refuse archived wants, so the state undone to was never archived.
        ...(before.status !== "archived" ? { status: before.status } : {}),
        scheduleMinutes: before.scheduleMinutes,
      },
      at,
    );
    noteWantMatches(db, { wantIds: [before.id], at, runId: null });
  })();
}

/** The want's active generated searches. */
/**
 * When the scheduler next runs an active want with a schedule (design §12); null otherwise, and
 * whenever the scheduler is off.
 */
export function wantNextRun(db: Database, w: WantRow, scheduling: boolean): string | null {
  if (!scheduling || w.status !== "active" || !w.scheduleMinutes) return null;
  const lasts = wantSearchIds(db, w.userId, w.id).map((id) => listRuns(db, id).at(-1) ?? null);
  const due = wantDue(w.id, w.scheduleMinutes, lasts);
  return due.getTime() === 0 ? w.createdAt : due.toISOString();
}

export function wantSearchIds(db: Database, userId: number, wantId: number): number[] {
  return listSearches(db, userId, { wantId }).map((s) => s.id);
}

/** Change the source settings a want's searches run with; they follow at once. */
export function setWantParams(
  db: Database,
  userId: number,
  wantId: number,
  params: SearchParams,
  at: string,
): void {
  const json = JSON.stringify(SearchParamsSchema.parse(params));
  if (getWant(db, userId, wantId)?.status === "archived") throw new WantError(ARCHIVED);
  if (!updateWantParams(db, userId, wantId, json, at)) throw new WantError("No such want.");
  for (const s of listSearches(db, userId, { wantId }))
    updateSearch(db, userId, s.id, { paramsJson: json });
}
