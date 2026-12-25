// SPDX-License-Identifier: AGPL-3.0-or-later
// The run executor (design §12): one execution of a search.
//   1. create the run with the next seq        2. parse the query; sources get positive terms only
//   3. fetch each enabled source, paging, isolated from the others
//   4. dedupe by (source, id), filter titles with the operators and prices with the range
//   5. upsert listings and insert observations
//   6. classify against the catalog, find recurring new models, suggest a catalog lookup
//   8. write the change log, want matches last  9. finish with the status and per-source results
//   7. the availability pass: after the run is written, because checks go to the network; its
//      gone rows follow the run's other changes. Then new listings' thumbnails are pre-warmed.
// Steps 5, 6, 8 and 9 happen in one transaction, so a run's observations only ever appear together
// with its final status.
import type { Database } from "bun:sqlite";
import { loadCatalog } from "../db/repo/catalog.ts";
import { type ChangeInput, insertChange } from "../db/repo/changes.ts";
import { getClassifications } from "../db/repo/classifications.ts";
import {
  insertObservation,
  listingChecks,
  listingObservations,
  listingTrackers,
  searchObservations,
  upsertListing,
} from "../db/repo/listings.ts";
import { listingTargets } from "../db/repo/marks.ts";
import { finishRun, type RunTrigger, startRun } from "../db/repo/runs.ts";
import { getSearch } from "../db/repo/searches.ts";
import { getUserSettings, getUserSourceLayers, type UserSettings } from "../db/repo/settings.ts";
import { getSourceHealth, recordSourceFailure, recordSourceOk } from "../db/repo/source-health.ts";
import { crossedTarget, isGone, priceChange } from "../domain/derive.ts";
import { beyondRadius } from "../domain/places.ts";
import { matchesTitle, type ParsedQuery, parseQuery } from "../domain/query-syntax.ts";
import { type SourceHold, sourceHold } from "../domain/schedule.ts";
import {
  type EffectiveSourceSettings,
  mergeSourceSettings,
  overrideFor,
  type SearchParams,
  SearchParamsSchema,
  type SourceLayer,
} from "../domain/source-settings.ts";
import {
  failureFields,
  type RawListing,
  type Source,
  SourceBlocked,
  SourceBudgetExhausted,
  type SourceContext,
  type SourceName,
  SourceNotConfigured,
} from "../sources/types.ts";
import { availabilityPass, type CheckTally } from "./availability.ts";
import { classifyListings } from "./classification.ts";
import type { OwnerLimits } from "./sources.ts";
import { actingFor } from "./usage.ts";
import { noteWantMatches } from "./wants.ts";

/** Results asked of a source per page; each source also applies its own maximum. */
export const PAGE_SIZE = 50;

export class SearchNotFoundError extends Error {}

export interface RunDeps {
  db: Database;
  /** In display order. Tests pass fake sources. */
  sources: readonly Source<unknown>[];
  contextFor: (name: SourceName) => SourceContext;
  owner: OwnerLimits;
  now?: () => Date;
  /**
   * Asks the background queue to mine a phrase: after a run whose listings mostly matched no
   * catalog model (design §12 step 6), and for models the run found in titles (design §7.2).
   */
  requestCatalogLookup?: (phrase: string) => boolean;
  /** Step 7, on by default. */
  availabilityPass?: boolean;
  /** Given new listings' photo URLs after the run, to fetch in the background (design §12). */
  prewarmImages?: (urls: string[]) => void;
  /** Why a source's shared request budget stops it now, or null (design §12). */
  budget?: (name: SourceName) => string | null;
  /** The server log: each source failure, with the site's details. */
  log?: { warn(msg: string, fields?: Record<string, unknown>): void };
}

/** A run of at least this many listings, mostly unclassified, suggests a catalog lookup. */
export const LOOKUP_MIN_LISTINGS = 10;
export const LOOKUP_UNCLASSIFIED_SHARE = 0.5;

export interface SourceRunResult {
  source: SourceName;
  /** skipped: a scheduled run left out a failing or blocked source (design §6.1). */
  status: "ok" | "error" | "blocked" | "not_configured" | "disabled" | "skipped";
  /** Every page came back without an error: absence from this source's results means something. */
  complete: boolean;
  pages: number;
  /** Listings the source returned. */
  fetched: number;
  duplicates: number;
  /** Dropped by the search's -word, +word and "phrase" operators. */
  filteredByQuery: number;
  /** Dropped by the price range (listings without a price are kept). */
  outsidePriceRange: number;
  /** Local sites only: dropped because the listing's place is beyond the radius. */
  outsideRadius: number;
  /** Observed in this run. */
  kept: number;
  error?: string;
  /** The effective settings used (design §6.3). */
  settings?: {
    location: string | null;
    radiusMiles: number | null;
    priceMin?: number;
    priceMax?: number;
    condition: string;
    maxPages: number;
    options: unknown;
  };
  notes: string[];
}

export interface RunResult {
  runId: number;
  seq: number;
  status: "ok" | "partial" | "failed";
  error?: string;
  sources: SourceRunResult[];
  observed: number;
  changes: number;
  /** Of the changes, want_match rows. */
  wantMatches: number;
  /** Provisional models found from recurring words after known ones. */
  /** The phrase passed to requestCatalogLookup, if the run suggested one. */
  catalogLookup: string | null;
  /** Whether that phrase was queued for mining in the background (not when sampled lately). */
  catalogLookupQueued: boolean;
  /** What the availability pass found (step 7); zeros when it didn't run. */
  availability: CheckTally;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function emptyResult(source: SourceName): SourceRunResult {
  return {
    source,
    status: "ok",
    complete: false,
    pages: 0,
    fetched: 0,
    duplicates: 0,
    filteredByQuery: 0,
    outsidePriceRange: 0,
    outsideRadius: 0,
    kept: 0,
    notes: [],
  };
}

/** One source's effective settings for a user and a search (design §6.3). */
export function effectiveFor(
  source: Source<unknown>,
  deps: Pick<RunDeps, "owner">,
  user: UserSettings,
  userLayer: SourceLayer | undefined,
  params: SearchParams,
): EffectiveSourceSettings<unknown> {
  const owner = deps.owner[source.name];
  return mergeSourceSettings<unknown>({
    owner: { enabled: owner.enabled, maxPages: owner.maxPages },
    home: user.home,
    homeRadiusMiles: user.radiusMiles,
    user: userLayer,
    condition: params.condition,
    defaultMaxPages: user.maxPages,
    override: overrideFor(params, source.name),
    parseOptions: (raw) => source.settings.parse(raw),
    ...(owner.limitOptions ? { limitOptions: owner.limitOptions } : {}),
  });
}

function inPriceRange(price: number | null, min?: number, max?: number): boolean {
  if (price === null) return true;
  return (min === undefined || price >= min) && (max === undefined || price <= max);
}

/** Step 3 and 4 for one source. Never throws: every failure becomes part of the result. */
async function runSource(
  source: Source<unknown>,
  deps: RunDeps,
  query: ParsedQuery,
  settings: () => EffectiveSourceSettings<unknown>,
  hold: SourceHold | null,
  budget: string | null,
): Promise<{ result: SourceRunResult; listings: RawListing[] }> {
  const result = emptyResult(source.name);
  let eff: EffectiveSourceSettings<unknown>;
  try {
    eff = settings();
  } catch (err) {
    result.status = "not_configured";
    result.error = `invalid ${source.displayName} settings: ${message(err)}`;
    return { result, listings: [] };
  }
  result.notes.push(...eff.notes);
  result.settings = {
    location: eff.location?.label ?? null,
    radiusMiles: eff.location?.radiusMiles ?? null,
    condition: eff.condition,
    maxPages: eff.maxPages,
    options: eff.options,
    ...(eff.priceMin !== undefined ? { priceMin: eff.priceMin } : {}),
    ...(eff.priceMax !== undefined ? { priceMax: eff.priceMax } : {}),
  };
  if (!eff.enabled) {
    result.status = "disabled";
    return { result, listings: [] };
  }
  const ctx = deps.contextFor(source.name);
  const configured = source.configured(ctx.env);
  if (!configured.ok) {
    result.status = "not_configured";
    result.error = configured.reason ?? `${source.displayName} is not configured`;
    return { result, listings: [] };
  }
  const ready = source.ready?.({ location: eff.location, settings: eff.options });
  if (ready && !ready.ok) {
    result.status = "not_configured";
    result.error = `${source.displayName}: ${ready.reason ?? "not set up"}`;
    return { result, listings: [] };
  }
  if (budget) {
    result.status = "skipped";
    result.error = budget;
    return { result, listings: [] };
  }
  if (hold) {
    result.status = "skipped";
    result.error = `${source.displayName} ${hold.reason}`;
    return { result, listings: [] };
  }

  const fetched: RawListing[] = [];
  let cursor: string | undefined;
  try {
    while (result.pages < eff.maxPages) {
      const page = await source.search(
        {
          text: query.text,
          priceMin: eff.priceMin,
          priceMax: eff.priceMax,
          condition: eff.condition,
          location: eff.location,
          settings: eff.options,
          cursor,
          limit: PAGE_SIZE,
        },
        ctx,
      );
      result.pages++;
      fetched.push(...page.listings);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    result.complete = true;
  } catch (err) {
    if (err instanceof SourceNotConfigured && result.pages === 0) result.status = "not_configured";
    else if (err instanceof SourceBudgetExhausted) result.status = "skipped";
    else if (err instanceof SourceBlocked) result.status = "blocked";
    else result.status = "error";
    result.error = message(err);
    if (result.status === "error" || result.status === "blocked") {
      deps.log?.warn(`${source.name} failed in a run`, {
        ...failureFields(source.name, err),
        pagesDone: result.pages,
      });
    }
  }

  result.fetched = fetched.length;
  const seen = new Set<string>();
  const listings: RawListing[] = [];
  for (const l of fetched) {
    if (!l.sourceListingId || !l.title || !l.url) continue;
    if (seen.has(l.sourceListingId)) {
      result.duplicates++;
      continue;
    }
    seen.add(l.sourceListingId);
    if (query.hasFilters && !matchesTitle(query, l.title)) {
      result.filteredByQuery++;
      continue;
    }
    if (!inPriceRange(l.price, eff.priceMin, eff.priceMax)) {
      result.outsidePriceRange++;
      continue;
    }
    if (source.local && eff.location && l.location && beyondRadius(l.location, eff.location)) {
      result.outsideRadius++;
      continue;
    }
    listings.push(l);
  }
  result.kept = listings.length;
  return { result, listings };
}

function runStatus(results: SourceRunResult[]): RunResult["status"] {
  const searched = results.some((r) => r.pages > 0);
  if (!searched) return "failed";
  return results.some((r) => r.status === "error" || r.status === "blocked") ? "partial" : "ok";
}

function failureSummary(results: SourceRunResult[]): string {
  const reasons = results
    .filter((r) => r.status !== "ok")
    .map((r) => `${r.source}: ${r.error ?? r.status}`);
  return reasons.length ? `no source could search (${reasons.join("; ")})` : "no sources";
}

interface Observed {
  listingId: number;
  price: number | null;
}

/** Step 8: the change log for one run's observations (design §5.1, §5.2). */
function writeChanges(
  db: Database,
  run: { id: number; userId: number; searchId: number; at: string },
  observed: Observed[],
  seenBefore: Set<number>,
): number {
  let count = 0;
  const add = (c: Omit<ChangeInput, "runId" | "createdAt">) => {
    insertChange(db, { ...c, runId: run.id, createdAt: run.at });
    count++;
  };
  for (const { listingId, price } of observed) {
    // Everything known before this run; the run is still 'running', so it isn't included.
    const before = listingObservations(db, listingId, run.id);
    const previous = before.at(-1);
    const trackers = listingTrackers(db, listingId, run.id);
    const searchFor = (userId: number) =>
      userId === run.userId
        ? run.searchId
        : (trackers.find((t) => t.userId === userId)?.searchId ?? null);

    // "New" is per search: its own runs only.
    if (!seenBefore.has(listingId)) {
      add({ userId: run.userId, searchId: run.searchId, listingId, kind: "new", newValue: price });
    }
    // Prices, gone and back are shared facts: everyone following the listing hears about them.
    const kind = previous ? priceChange(previous.price, price) : null;
    if (kind && previous) {
      for (const t of trackers) {
        add({
          userId: t.userId,
          searchId: searchFor(t.userId),
          listingId,
          kind,
          oldValue: previous.price,
          newValue: price,
        });
      }
    }
    if (isGone(listingChecks(db, listingId), before)) {
      for (const t of trackers) {
        add({
          userId: t.userId,
          searchId: searchFor(t.userId),
          listingId,
          kind: "back",
          newValue: price,
        });
      }
    }
    for (const { userId, targetPrice } of listingTargets(db, listingId)) {
      if (crossedTarget(targetPrice, previous?.price, price)) {
        add({
          userId,
          searchId: searchFor(userId),
          listingId,
          kind: "target_met",
          oldValue: previous?.price ?? null,
          newValue: price,
        });
      }
    }
  }
  return count;
}

/** Run a search now. The caller passes the user it acts for; the search must be theirs. */
export function executeRun(
  deps: RunDeps,
  req: { userId: number; searchId: number; trigger: RunTrigger },
): Promise<RunResult> {
  // Requests the run makes count as its user's (design §12).
  return actingFor(req.userId, () => run(deps, req));
}

async function run(
  deps: RunDeps,
  req: { userId: number; searchId: number; trigger: RunTrigger },
): Promise<RunResult> {
  const { db } = deps;
  const clock = deps.now ?? (() => new Date());
  const iso = () => clock().toISOString();
  const search = getSearch(db, req.userId, req.searchId);
  if (!search) throw new SearchNotFoundError(`no search ${req.searchId} for this user`);

  const { id: runId, seq } = startRun(db, search.id, req.trigger, iso());
  const fail = (error: string, sources: SourceRunResult[] = []): RunResult => {
    finishRun(db, runId, "failed", sources, iso());
    return {
      runId,
      seq,
      status: "failed",
      error,
      sources,
      observed: 0,
      changes: 0,
      wantMatches: 0,
      catalogLookup: null,
      catalogLookupQueued: false,
      availability: { checked: 0, live: 0, gone: 0, unknown: 0 },
    };
  };

  try {
    let query: ParsedQuery;
    let params: SearchParams;
    try {
      query = parseQuery(search.query);
      params = SearchParamsSchema.parse(JSON.parse(search.params_json));
    } catch (err) {
      return fail(`the search can't run: ${message(err)}`);
    }
    const user = getUserSettings(db, req.userId);
    const layers = getUserSourceLayers(db, req.userId);
    // Scheduled runs leave out failing and blocked sources; manual runs try every source.
    const holdFor = (name: SourceName) =>
      req.trigger === "schedule" ? sourceHold(getSourceHealth(db, name), clock()) : null;

    // Sources are different sites, so they run side by side; each one pages on its own.
    const outcomes = await Promise.all(
      deps.sources.map((s) =>
        runSource(
          s,
          deps,
          query,
          () => effectiveFor(s, deps, user, layers.get(s.name), params),
          holdFor(s.name),
          deps.budget?.(s.name) ?? null,
        ),
      ),
    );
    const results = outcomes.map((o) => o.result);
    const status = runStatus(results);
    if (status === "failed") {
      db.transaction(() => recordHealth(db, results, iso()))();
      return fail(failureSummary(results), results);
    }

    const result = db.transaction((): RunResult => {
      const at = iso();
      const seenBefore = new Set(searchObservations(db, search.id).map((o) => o.listingId));
      const observed: Observed[] = [];
      for (const { result, listings } of outcomes) {
        listings.forEach((l, i) => {
          const listingId = upsertListing(
            db,
            {
              source: result.source,
              sourceListingId: l.sourceListingId,
              url: l.url,
              title: l.title,
              imageUrl: l.imageUrl,
              location: l.location,
              condition: l.condition,
              seller: l.seller,
              mpn: l.mpn ?? null,
              category: l.category ?? null,
              rawJson: l.raw === undefined ? null : JSON.stringify(l.raw),
            },
            at,
          );
          insertObservation(db, {
            runId,
            listingId,
            price: l.price,
            shipping: l.shipping,
            position: i + 1,
          });
          observed.push({ listingId, price: l.price });
        });
      }

      // Step 6: classification and condition signals.
      const ids = [...new Set(observed.map((o) => o.listingId))];
      classifyListings(db, ids, at, loadCatalog(db));
      const classes = getClassifications(db, ids);
      // Listings that could be one of several known products are known well enough.
      const unclassified = ids.filter((id) => {
        const c = classes.get(id);
        return c?.modelId == null && !c?.candidates.length;
      }).length;
      const catalogLookup =
        ids.length >= LOOKUP_MIN_LISTINGS && unclassified / ids.length >= LOOKUP_UNCLASSIFIED_SHARE
          ? query.text
          : null;

      // Step 8: the change log; want matches come last.
      const changes = writeChanges(
        db,
        { id: runId, userId: req.userId, searchId: search.id, at },
        observed,
        seenBefore,
      );
      const wantMatches = noteWantMatches(db, {
        listingIds: ids,
        runId,
        at,
        prices: new Map(observed.map((o) => [o.listingId, o.price])),
      });
      recordHealth(db, results, at);
      finishRun(db, runId, status, results, at);
      return {
        runId,
        seq,
        status,
        sources: results,
        observed: observed.length,
        changes: changes + wantMatches,
        wantMatches,
        catalogLookup,
        catalogLookupQueued: false,
        availability: { checked: 0, live: 0, gone: 0, unknown: 0 },
      };
    })();
    // A mining request for the background queue: the query, when most of what came back matched no
    // product (design §7.2).
    if (result.catalogLookup) {
      result.catalogLookupQueued = deps.requestCatalogLookup?.(result.catalogLookup) ?? false;
    }
    if (deps.prewarmImages) {
      const fresh = newListingImages(db, req.userId, runId);
      if (fresh.length) deps.prewarmImages(fresh);
    }
    if (deps.availabilityPass !== false) {
      result.availability = await availabilityPass(
        {
          db,
          sources: deps.sources,
          contextFor: deps.contextFor,
          enabled: (n) => deps.owner[n]?.enabled !== false,
          now: clock,
        },
        search.id,
      );
    }
    return result;
  } catch (err) {
    // A bug, not a source failure: record the run as failed, then let the caller see the error.
    fail(`internal error: ${message(err)}`);
    throw err;
  }
}

/** Photos of the listings this run found new, for pre-warming. */
function newListingImages(db: Database, userId: number, runId: number): string[] {
  return db
    .query<{ url: string }, [number, number]>(
      `SELECT l.image_url AS url FROM changes c JOIN listings l ON l.id = c.listing_id
       WHERE c.user_id = ? AND c.run_id = ? AND c.kind = 'new' AND l.image_url IS NOT NULL`,
    )
    .all(userId, runId)
    .map((r) => r.url);
}

function recordHealth(db: Database, results: SourceRunResult[], at: string): void {
  for (const r of results) {
    if (r.status === "ok") recordSourceOk(db, r.source, at);
    else if (r.status === "error" || r.status === "blocked") {
      recordSourceFailure(
        db,
        r.source,
        { blocked: r.status === "blocked", message: r.error ?? r.status },
        at,
      );
    }
  }
}
