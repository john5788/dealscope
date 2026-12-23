// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants (design §7.1, §7.3): a catalog model plus constraints, matched against the whole shared
// listing pool, with generated searches. Personal: every call acts for one user.
import type { Database } from "bun:sqlite";
import { getModel, loadCatalog, resolveModelId } from "../db/repo/catalog.ts";
import { insertChange } from "../db/repo/changes.ts";
import { listingsClaimedAs } from "../db/repo/claims.ts";
import { listingsClassifiedAs } from "../db/repo/classifications.ts";
import { listingChecks, listingObservations, removeOrphanListings } from "../db/repo/listings.ts";
import { listRuns } from "../db/repo/runs.ts";
import { type Actor, insertSearch, listSearches, updateSearch } from "../db/repo/searches.ts";
import {
  activeWants,
  deleteWantRow,
  getWant,
  insertWant,
  listWants,
  updateWant,
  updateWantParams,
  type WantPatch,
  type WantRow,
  wantMatchNoted,
  wantObservedListings,
} from "../db/repo/wants.ts";
import { type Catalog, type CatalogModel, classify, indexCatalog } from "../domain/classify.ts";
import { isGone } from "../domain/derive.ts";
import {
  generateQueries,
  type MatchLevel,
  matchLevel,
  scopeModels,
  type WantScope,
  type WantSpec,
} from "../domain/matching.ts";
import { titleTokens } from "../domain/normalize.ts";
import { parseQuery } from "../domain/query-syntax.ts";
import type { RankingWeights, ScorePart } from "../domain/ranking.ts";
import { wantDue } from "../domain/schedule.ts";
import { type SearchParams, SearchParamsSchema } from "../domain/source-settings.ts";
import { viewsFor } from "./listing-facts.ts";
import { scoreListings } from "./ranking.ts";

export type { WantRow };

/** A want request the caller can fix; the message says how. */
export class WantError extends Error {}

export interface WantInput {
  /** Plain words, e.g. "Fenix 8 51mm sapphire". Resolved against the catalog. */
  spec?: string;
  modelId?: number;
  scope?: WantScope;
  constraints?: Record<string, string>;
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
   * A phrase to sample eBay for when the model is still provisional (design §7.2: a want that
   * touches an area the catalog covers only provisionally triggers mining). Null otherwise.
   */
  lookup: string | null;
}

const norm = (v: string) => titleTokens(v).join(" ");

/** "Fenix 8 51mm sapphire" → the Fenix 8 with size and lens constraints, or a temporary want. */
export function resolveSpec(
  catalog: Catalog,
  spec: string,
): { modelId: number | null; constraints: Record<string, string>; textFilter: string | null } {
  const c = classify(
    { title: spec, description: null, mpn: null, condition: null },
    indexCatalog(catalog),
  );
  if (c.modelId !== null && !c.flags.includes("uncertain") && !c.flags.includes("ambiguous")) {
    return { modelId: c.modelId, constraints: c.axes, textFilter: null };
  }
  // The catalog doesn't know it (yet): every word must be in the title.
  return { modelId: null, constraints: {}, textFilter: spec.trim() };
}

function checkConstraints(
  model: CatalogModel,
  constraints: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [axis, value] of Object.entries(constraints)) {
    const a = norm(axis);
    const known = model.axes.filter((x) => x.axis === a).map((x) => x.value);
    if (known.length === 0) {
      const axes = [...new Set(model.axes.map((x) => x.axis))];
      throw new WantError(
        `${model.displayName} has no "${axis}" axis. Known axes: ${axes.length ? axes.join(", ") : "none yet"}.`,
      );
    }
    const v = norm(value);
    if (!known.includes(v)) {
      throw new WantError(
        `"${value}" isn't a known ${a} for ${model.displayName}. Known: ${known.join(", ")}.`,
      );
    }
    out[a] = v;
  }
  return out;
}

function specOf(w: WantRow): WantSpec {
  return {
    modelId: w.modelId,
    scope: w.scope,
    constraints: w.constraints,
    textFilter: w.textFilter,
  };
}

/** The want's spec with its model resolved through merges (a merged-away model still works). */
function liveSpec(db: Database, w: WantRow): WantSpec {
  const s = specOf(w);
  return s.modelId === null ? s : { ...s, modelId: resolveModelId(db, s.modelId) ?? -1 };
}

export function createWant(
  db: Database,
  userId: number,
  input: WantInput,
  at: string,
): WantCreated {
  const catalog = loadCatalog(db);
  let modelId: number | null = input.modelId ?? null;
  let constraints = input.constraints ?? {};
  let textFilter = input.textFilter ?? null;
  if (input.spec !== undefined && modelId === null) {
    const r = resolveSpec(catalog, input.spec);
    modelId = r.modelId;
    constraints = { ...r.constraints, ...constraints };
    textFilter = textFilter ?? r.textFilter;
  }
  if (modelId !== null) {
    const live = resolveModelId(db, modelId);
    const model = catalog.models.find((m) => m.id === live);
    if (!model) {
      throw new WantError(
        "Unknown model. Use the catalog search or ask for a catalog lookup first.",
      );
    }
    modelId = model.id;
    constraints = checkConstraints(model, constraints);
  } else if (!textFilter) {
    throw new WantError("Say what you want: a catalog model, or words to look for.");
  }
  if (textFilter) {
    try {
      parseQuery(textFilter.replace(/^\s*-/, "x -"));
    } catch (err) {
      throw new WantError(`The text filter doesn't parse: ${(err as Error).message}`);
    }
  }
  const params = SearchParamsSchema.parse(input.params ?? {});
  const model = modelId === null ? null : catalog.models.find((m) => m.id === modelId);
  const name =
    input.name?.trim() ||
    input.spec?.trim() ||
    (model ? [model.displayName, ...Object.values(constraints)].join(" ") : (textFilter ?? "Want"));

  return db.transaction((): WantCreated => {
    const wantId = insertWant(db, {
      userId,
      name,
      modelId,
      scope: input.scope ?? "model",
      constraints,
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
    const queries = generateQueries(specOf(want), catalog.models);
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
    const lookup =
      model?.status === "provisional"
        ? `${model.brand} ${model.family} ${model.model}`.trim()
        : null;
    return { wantId, temporary: modelId === null, queries, searchIds, matches, lookup };
  })();
}

/** "Want this kind": a want pre-filled from a listing's model and the axis values you see. */
export function wantFromListing(
  db: Database,
  userId: number,
  listingId: number,
  input: Omit<WantInput, "spec" | "modelId"> & { createdBy: Actor },
  at: string,
): WantCreated {
  const catalog = loadCatalog(db);
  const view = viewsFor(db, userId, [listingId], catalog).get(listingId);
  if (!view) throw new WantError("No such listing.");
  if (view.modelId === null) {
    throw new WantError(
      "The catalog doesn't know this listing's model. Add a model claim, or create a want from words.",
    );
  }
  const model = catalog.models.find((m) => m.id === view.modelId) as CatalogModel;
  const axes = new Set(model.axes.map((a) => a.axis));
  const constraints = Object.fromEntries(Object.entries(view.axes).filter(([a]) => axes.has(a)));
  return createWant(
    db,
    userId,
    { ...input, modelId: model.id, constraints: { ...constraints, ...input.constraints } },
    at,
  );
}

/** Change a want; constraints are checked against its model. */
export function editWant(
  db: Database,
  userId: number,
  wantId: number,
  patch: WantPatch,
  at: string,
): WantRow {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  const modelId = patch.modelId !== undefined ? patch.modelId : want.modelId;
  if (patch.constraints !== undefined || patch.modelId !== undefined) {
    if (modelId !== null) {
      const catalog = loadCatalog(db);
      const model = catalog.models.find((m) => m.id === resolveModelId(db, modelId));
      if (!model) throw new WantError("Unknown model.");
      patch = {
        ...patch,
        constraints: checkConstraints(model, patch.constraints ?? want.constraints),
      };
    }
  }
  db.transaction(() => {
    updateWant(db, userId, wantId, patch, at);
    noteWantMatches(db, { wantIds: [wantId], at, runId: null });
  })();
  return getWant(db, userId, wantId) as WantRow;
}

/** Replace a want's generated queries (you or the agent can edit them). Old searches are archived. */
export function setWantQueries(
  db: Database,
  userId: number,
  wantId: number,
  queries: readonly string[],
  at: string,
): number[] {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  const wanted = [...new Set(queries.map((q) => q.trim()).filter(Boolean))];
  if (wanted.length === 0 || wanted.length > 6) throw new WantError("Give one to six queries.");
  for (const q of wanted) parseQuery(q);
  return db.transaction(() => {
    const existing = listSearches(db, userId, { wantId });
    for (const s of existing) {
      if (!wanted.includes(s.query)) updateSearch(db, userId, s.id, { archivedAt: at });
    }
    const have = new Set(existing.map((s) => s.query));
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
  if (spec.modelId === null && spec.textFilter) {
    // A temporary want reads the whole pool's titles.
    for (const r of db.query<{ id: number }, []>("SELECT id FROM listings").all()) ids.add(r.id);
  }
  return [...ids].sort((a, b) => a - b);
}

/** Levels for every listing in the want's pool, for its own user. Matches first. */
export function wantMatches(db: Database, userId: number, wantId: number): WantMatch[] {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  const catalog = loadCatalog(db);
  const spec = liveSpec(db, want);
  const scope = scopeModels(spec, catalog.models);
  const views = viewsFor(db, userId, poolFor(db, want, spec, scope), catalog);
  const order: Record<MatchLevel, number> = { match: 0, likely: 1, mismatch: 2 };
  const out: WantMatch[] = [];
  for (const v of views.values()) {
    const r = matchLevel(spec, v, scope);
    out.push({ listingId: v.listingId, ...r });
  }
  // Mismatches are kept for transparency, but only those the want's own searches found: a
  // listing someone moved out of scope with a claim isn't worth listing.
  const own = new Set(wantObservedListings(db, userId, wantId));
  return out
    .filter((m) => m.level !== "mismatch" || own.has(m.listingId))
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
    if (!isGone(listingChecks(db, m.listingId), listingObservations(db, m.listingId))) {
      out[m.level] += 1;
    }
  }
  return out;
}

/** The want's matches, ranked in its own view (design §11: want level counts here), matches first. */
export function wantResults(
  db: Database,
  userId: number,
  wantId: number,
  now: string,
  weights?: RankingWeights,
): WantResult[] {
  const matches = wantMatches(db, userId, wantId);
  const levels = new Map(matches.map((m) => [m.listingId, { level: m.level, reasons: m.reasons }]));
  const scores = scoreListings(
    db,
    userId,
    matches.map((m) => m.listingId),
    { query: null, wantLevels: levels, now, ...(weights ? { weights } : {}) },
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
      (a, b) => order[a.level] - order[b.level] || b.score - a.score || a.listingId - b.listingId,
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
    /** Prices seen in a run that isn't finished yet, so not in the observations query. */
    prices?: ReadonlyMap<number, number | null>;
  },
): number {
  const catalog = loadCatalog(db);
  const wants = activeWants(db).filter((w) => !opts.wantIds || opts.wantIds.includes(w.id));
  const only = opts.listingIds ? new Set(opts.listingIds) : null;
  let written = 0;
  for (const want of wants) {
    const spec = liveSpec(db, want);
    const scope = scopeModels(spec, catalog.models);
    let pool = poolFor(db, want, spec, scope);
    if (only) pool = pool.filter((id) => only.has(id));
    if (pool.length === 0) continue;
    const views = viewsFor(db, want.userId, pool, catalog);
    for (const v of views.values()) {
      const { level } = matchLevel(spec, v, scope);
      if (level === "mismatch" || wantMatchNoted(db, want.userId, want.id, v.listingId)) continue;
      insertChange(db, {
        userId: want.userId,
        searchId: null,
        wantId: want.id,
        listingId: v.listingId,
        kind: "want_match",
        newValue: opts.prices?.has(v.listingId)
          ? (opts.prices.get(v.listingId) ?? null)
          : (listingObservations(db, v.listingId).at(-1)?.price ?? null),
        runId: opts.runId,
        createdAt: opts.at,
      });
      written++;
    }
  }
  return written;
}

/** The model a want points at today, for display. */
export function wantModel(db: Database, want: WantRow) {
  return want.modelId === null
    ? null
    : getModel(db, resolveModelId(db, want.modelId) ?? want.modelId);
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
  const out: { wantId: number; name: string; level: MatchLevel; reasons: string[] }[] = [];
  for (const want of listWants(db, userId)) {
    if (want.status !== "active") continue;
    const spec = liveSpec(db, want);
    const r = matchLevel(spec, view, scopeModels(spec, catalog.models));
    if (r.level !== "mismatch")
      out.push({ wantId: want.id, name: want.name, level: r.level, reasons: r.reasons });
  }
  return out;
}

/** Delete a want with its generated searches; returns the want as it was. */
export function deleteWant(db: Database, userId: number, wantId: number): WantRow {
  const want = getWant(db, userId, wantId);
  if (!want) throw new WantError("No such want.");
  deleteWantRow(db, userId, wantId);
  removeOrphanListings(db);
  return want;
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
        modelId: before.modelId,
        scope: before.scope,
        constraints: before.constraints,
        textFilter: before.textFilter,
        targetPrice: before.targetPrice,
        maxPrice: before.maxPrice,
        condition: before.condition,
        status: before.status,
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
  if (!updateWantParams(db, userId, wantId, json, at)) throw new WantError("No such want.");
  for (const s of listSearches(db, userId, { wantId }))
    updateSearch(db, userId, s.id, { paramsJson: json });
}
