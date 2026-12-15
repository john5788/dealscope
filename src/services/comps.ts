// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables and pricing (design §8): local sales, reported sales, the calibrated estimate from
// eBay asking prices (cached as summaries for at most 6 hours), bounds and suggested offers.
import type { Database } from "bun:sqlite";
import { loadCatalog, resolveModelId } from "../db/repo/catalog.ts";
import { listingsClaimedAs } from "../db/repo/claims.ts";
import { listingsClassifiedAs } from "../db/repo/classifications.ts";
import {
  type CachedAsking,
  getAsking,
  getCalibrationRow,
  putAsking,
  setCalibrationRow,
} from "../db/repo/comps.ts";
import { soldReported } from "../db/repo/feedback.ts";
import { getListings, listingChecks, listingObservations } from "../db/repo/listings.ts";
import { comparablePurchases, visibleModelNotes, visibleObservations } from "../db/repo/market.ts";
import { type CatalogModel, classify, indexCatalog } from "../domain/classify.ts";
import { extractConditionSignals } from "../domain/conditions.ts";
import { isGone } from "../domain/derive.ts";
import {
  askingSummary,
  CATEGORY_SPLIT_AT,
  type Calibration,
  type ChosenRange,
  type CompPoint,
  calibrationFrom,
  chooseRange,
  type Estimate,
  estimateFromAsking,
  isOutlier,
  type OfferGap,
  offerGap,
  suggestOffer,
  weightedQuantile,
} from "../domain/estimate.ts";
import {
  boundsFrom,
  impossibleCombos,
  isLive,
  type MarketBounds,
  observationAge,
  pricedToGo,
  scamWarnings,
  sellerQuestions,
  timingAdvice,
} from "../domain/market.ts";
import { sellerName } from "../domain/matching.ts";
import type { EbaySource } from "../sources/ebay.ts";
import type { SourceContext } from "../sources/types.ts";
import { loadFacts, modelResolver, viewsFor } from "./listing-facts.ts";

export type CompCondition = "used" | "new";

export interface CompsTarget {
  modelId: number;
  constraints: Record<string, string>;
  condition: CompCondition;
}

export const conditionGroup = (c: string | null | undefined): CompCondition =>
  c === "new" || c === "open_box" ? "new" : "used";

const DAY = 86_400_000;
const days = (from: string, to: string) => Math.max(0, (Date.parse(to) - Date.parse(from)) / DAY);
/** A user id that has made no claims: the shared view, for facts everyone's comparables use. */
const SHARED_VIEW = 0;
/** Listings in these states are left out of comparables (design §8.4). */
const EXCLUDED_SIGNALS = new Set(["for_parts", "damaged", "bad_condition", "scam"]);

function liveModel(db: Database, modelId: number): CatalogModel | null {
  const live = resolveModelId(db, modelId);
  return loadCatalog(db).models.find((m) => m.id === live) ?? null;
}

function lastRunFinished(db: Database, runId: number): string | null {
  return (
    db
      .query<{ at: string | null }, [number]>("SELECT finished_at AS at FROM runs WHERE id = ?")
      .get(runId)?.at ?? null
  );
}

/**
 * Local sales: listings confirmed gone (their last price), weighted up when the price dropped
 * first or someone said it sold; plus "Bought it" prices (design §8.1). Accessories, damaged,
 * for-parts, scam-flagged and disputed listings are left out (design §8.4).
 */
function localSold(
  db: Database,
  userId: number,
  model: CatalogModel,
  cond: CompCondition,
  now: string,
): CompPoint[] {
  const catalog = loadCatalog(db);
  const r = modelResolver(db, catalog);
  const ids = [
    ...new Set([...listingsClassifiedAs(db, [model.id]), ...listingsClaimedAs(db, [model.id])]),
  ];
  const listings = getListings(db, ids);
  const soldSaid = soldReported(db, ids);
  const views = viewsFor(db, SHARED_VIEW, ids, catalog);
  const out: CompPoint[] = [];
  for (const [id, facts] of loadFacts(db, ids)) {
    const l = listings.get(id);
    const v = views.get(id);
    if (!l || !v || r.resolve(v.modelId ?? -1) !== model.id) continue;
    if (v.flags.includes("accessory") || v.flags.includes("wrong_product") || v.disputed.length)
      continue;
    if (facts.signals.some((s) => EXCLUDED_SIGNALS.has(s)) || conditionGroup(l.condition) !== cond)
      continue;
    const obs = listingObservations(db, id);
    const last = obs.at(-1);
    if (!last || last.price === null || !isGone(listingChecks(db, id), obs)) continue;
    const first = obs.find((o) => o.price !== null)?.price ?? last.price;
    const at = lastRunFinished(db, last.runId) ?? l.last_seen_at;
    out.push({
      source: "local_sold",
      price: last.price,
      weight: last.price < first || soldSaid.has(id) ? 1.5 : 1,
      ageDays: days(at, now),
      axes: v.axes,
    });
  }
  for (const p of comparablePurchases(db, userId, [model.id])) {
    if (conditionGroup(p.condition) !== cond) continue;
    out.push({
      source: "local_sold",
      price: p.price,
      weight: 2,
      ageDays: days(p.boughtAt, now),
      axes: p.constraints,
    });
  }
  return out;
}

/** Reported sales and accepted offers, visible to this user and not stale (design §7.9). */
function reportedSold(
  db: Database,
  userId: number,
  model: CatalogModel,
  cond: CompCondition,
  now: string,
): CompPoint[] {
  return visibleObservations(db, userId, {
    modelIds: [model.id],
    kinds: ["sold", "offer_accepted"],
  })
    .filter((o) => isLive(o, now) && conditionGroup(o.condition ?? "used") === cond)
    .flatMap((o): CompPoint[] => {
      const price =
        o.price ??
        (o.priceLow !== null && o.priceHigh !== null ? (o.priceLow + o.priceHigh) / 2 : null);
      if (price === null) return [];
      return [
        {
          source: "reported_sold",
          price,
          weight: o.confidence,
          n: o.count ?? 1,
          ageDays: observationAge(o, now),
          axes: o.constraints,
        },
      ];
    });
}

/** The calibration factor for a category and condition: the category's own once it has enough sales. */
export function calibrationFor(
  db: Database,
  category: string | null,
  condition: CompCondition,
): Calibration {
  const own = category ? getCalibrationRow(db, category, condition) : null;
  const row =
    own && own.points >= CATEGORY_SPLIT_AT ? own : getCalibrationRow(db, "all", condition);
  return row && row.points > 0
    ? { factor: row.factor, points: row.points, calibrated: true }
    : { factor: 1, points: 0, calibrated: false };
}

/** The usual gap between asking and accepted prices for this model (design §8.3). */
function gapFor(db: Database, userId: number, model: CatalogModel, now: string): OfferGap {
  const gaps: number[] = [];
  for (const o of visibleObservations(db, userId, {
    modelIds: [model.id],
    kinds: ["offer_accepted"],
  })) {
    if (isLive(o, now) && o.price !== null && o.priceHigh !== null && o.priceHigh > 0)
      gaps.push(1 - o.price / o.priceHigh);
  }
  // Local listings whose price dropped before they disappeared.
  for (const id of listingsClassifiedAs(db, [model.id])) {
    const obs = listingObservations(db, id);
    const first = obs.find((o) => o.price !== null)?.price;
    const last = obs.at(-1)?.price;
    if (first && last && last < first && isGone(listingChecks(db, id), obs))
      gaps.push(1 - last / first);
  }
  return offerGap(gaps);
}

export interface Comparables {
  target: CompsTarget;
  model: { id: number; name: string };
  /** The range in use, or null when nothing has enough data. */
  range: ChosenRange | null;
  /** The estimated sale price for the variant (or the broadest level with asking data). */
  estimate: Estimate | null;
  /** Live eBay asking prices for the variant, when cached (never more than 6 hours old). */
  asking: (CachedAsking & { ageHours: number }) | null;
  /** Real sales behind each source, for the variant itself. */
  sales: { local: number; reported: number };
  bounds: MarketBounds;
  calibration: Calibration;
  gap: OfferGap;
}

/** Comparables for a model plus constraints (design §8), as one user sees them. */
export function comparables(
  db: Database,
  userId: number,
  target: CompsTarget,
  now: string,
): Comparables | null {
  const model = liveModel(db, target.modelId);
  if (!model) return null;
  const t = { ...target, modelId: model.id };
  const cond = t.condition;
  const points = [
    ...localSold(db, userId, model, cond, now),
    ...reportedSold(db, userId, model, cond, now),
  ];
  const bounds = boundsFrom(visibleObservations(db, userId, { modelIds: [model.id] }), now);
  const modelAsking = getAsking(db, model.id, {}, cond, now);
  const calibration = calibrationFor(db, modelAsking?.category ?? null, cond);
  const estimateAt = (c: Record<string, string>) =>
    estimateFromAsking(getAsking(db, model.id, c, cond, now)?.summary ?? null, calibration, bounds);
  const asking = getAsking(db, model.id, t.constraints, cond, now);
  const exact = points.filter((p) =>
    Object.entries(t.constraints).every(([a, v]) => p.axes[a] === v),
  );
  return {
    target: t,
    model: { id: model.id, name: model.displayName },
    range: chooseRange(points, t.constraints, estimateAt),
    estimate: estimateAt(t.constraints) ?? estimateAt({}),
    asking: asking
      ? { ...asking, ageHours: Math.round(days(asking.fetchedAt, now) * 24 * 10) / 10 }
      : null,
    sales: {
      local: exact.filter((p) => p.source === "local_sold").length,
      reported: exact
        .filter((p) => p.source === "reported_sold")
        .reduce((a, p) => a + (p.n ?? 1), 0),
    },
    bounds,
    calibration,
    gap: gapFor(db, userId, model, now),
  };
}

export interface AskingDeps {
  db: Database;
  ebay: { source: EbaySource; ctx: SourceContext } | null;
  now?: () => Date;
}

/** Every subset of the constraints, so fallback levels find their own summaries. */
function subsets(c: Record<string, string>): Record<string, string>[] {
  const entries = Object.entries(c);
  const out: Record<string, string>[] = [];
  for (let mask = 0; mask < 1 << entries.length; mask++) {
    out.push(Object.fromEntries(entries.filter((_, i) => mask & (1 << i))));
  }
  return out;
}

/**
 * Fetch live eBay asking prices for a model and cache summaries for the variant and every broader
 * level (design §7.7: summaries only, at most 6 hours). Listings are classified with the same
 * pipeline as everything else, so a 47mm or a band never lands in a 51mm's range.
 */
export async function refreshAsking(
  deps: AskingDeps,
  target: CompsTarget,
): Promise<CachedAsking | null> {
  if (!deps.ebay) return null;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const model = liveModel(deps.db, target.modelId);
  if (!model) return null;
  const comps = await deps.ebay.source.comps(
    { text: `${model.brand} ${sellerName(model)}`, condition: target.condition, limit: 200 },
    deps.ebay.ctx,
  );
  const index = indexCatalog(loadCatalog(deps.db));
  const kept: {
    price: number;
    ageDays: number | null;
    axes: Record<string, string>;
    category: string | null;
  }[] = [];
  for (const c of comps) {
    if (conditionGroup(c.condition) !== target.condition) continue;
    const k = classify(
      { title: c.title, description: null, mpn: null, condition: c.condition },
      index,
    );
    if (k.modelId !== model.id || k.flags.includes("accessory") || k.flags.includes("uncertain"))
      continue;
    if (
      extractConditionSignals({ title: c.title, description: null, condition: c.condition }).some(
        (s) => EXCLUDED_SIGNALS.has(s.signal),
      )
    )
      continue;
    kept.push({
      price: c.price,
      ageDays: c.listedAt ? days(c.listedAt, now) : null,
      axes: k.axes,
      category: c.categoryId,
    });
  }
  const categories = kept.map((k) => k.category).filter((c): c is string => !!c);
  const category =
    categories.sort(
      (a, b) => categories.filter((x) => x === b).length - categories.filter((x) => x === a).length,
    )[0] ?? null;
  return deps.db.transaction(() => {
    for (const level of subsets(target.constraints)) {
      const asks = kept.filter((k) => Object.entries(level).every(([a, v]) => k.axes[a] === v));
      const summary = askingSummary(asks);
      if (summary)
        putAsking(deps.db, model.id, level, target.condition, { summary, category }, now);
    }
    return getAsking(deps.db, model.id, target.constraints, target.condition, now);
  })();
}

/**
 * Re-learn the calibration factor (design §8.2 step 3) from every model with shared real sales and
 * fresh asking prices: sales-weighted median of sold ÷ asking, split by category once there's
 * enough. Only shared data counts: the factor is the instance's. Keeps the old factor when no
 * model has both right now.
 */
export function recalibrate(
  db: Database,
  at: string,
): { all: { factor: number; points: number }; changed: boolean } {
  const pairs: { soldMedian: number; askingMedian: number; points: number; category: string }[] =
    [];
  for (const cond of ["used", "new"] as const) {
    const condPairs: typeof pairs = [];
    for (const model of loadCatalog(db).models) {
      const asking = getAsking(db, model.id, {}, cond, at);
      if (!asking) continue;
      const pts = [
        ...localSold(db, SHARED_VIEW, model, cond, at),
        ...reportedSold(db, SHARED_VIEW, model, cond, at),
      ];
      const n = pts.reduce((a, p) => a + (p.n ?? 1), 0);
      if (n === 0) continue;
      const soldMedian = weightedQuantile(
        pts.map((p) => ({ value: p.price, weight: (p.n ?? 1) * p.weight })),
        0.5,
      );
      condPairs.push({
        soldMedian,
        askingMedian: asking.summary.median,
        points: n,
        category: asking.category ?? "unknown",
      });
    }
    if (condPairs.length === 0) continue;
    const c = calibrationFrom(condPairs);
    db.transaction(() => {
      setCalibrationRow(db, "all", cond, c.all, at);
      for (const [cat, v] of Object.entries(c.byCategory)) setCalibrationRow(db, cat, cond, v, at);
    })();
    pairs.push(...condPairs);
  }
  const all = getCalibrationRow(db, "all", "used") ?? { factor: 1, points: 0 };
  return { all, changed: pairs.length > 0 };
}

export interface ListingPricing {
  comparables: Comparables | null;
  price: number | null;
  offer: { offer: number; reason: string } | null;
  outlier: boolean;
  questions: string[];
  timing: string[];
  pricedToGo: string | null;
  scam: string[];
  impossible: string[];
}

/** Everything about a listing's price, as one user sees it: for the drawer and get_listing. */
export function listingPricing(
  db: Database,
  userId: number,
  listingId: number,
  now: string,
): ListingPricing | null {
  const catalog = loadCatalog(db);
  const view = viewsFor(db, userId, [listingId], catalog).get(listingId);
  const listing = getListings(db, [listingId]).get(listingId);
  if (!view || !listing) return null;
  const price = listingObservations(db, listingId).at(-1)?.price ?? null;
  const model = view.modelId === null ? null : catalog.models.find((m) => m.id === view.modelId);
  if (!model) {
    return {
      comparables: null,
      price,
      offer: null,
      outlier: false,
      questions: [],
      timing: [],
      pricedToGo: null,
      scam: [],
      impossible: [],
    };
  }
  const axes = new Set(model.axes.map((a) => a.axis));
  const constraints = Object.fromEntries(Object.entries(view.axes).filter(([a]) => axes.has(a)));
  const comps = comparables(
    db,
    userId,
    { modelId: model.id, constraints, condition: conditionGroup(listing.condition) },
    now,
  );
  const notes = visibleModelNotes(db, userId, { modelIds: [model.id] });
  const obs = visibleObservations(db, userId, { modelIds: [model.id] });
  const comparable = comps?.range?.median ?? comps?.estimate?.value ?? null;
  return {
    comparables: comps,
    price,
    offer:
      price === null || !comps
        ? null
        : suggestOffer({ listPrice: price, comparable, gap: comps.gap }),
    outlier:
      price !== null && comps?.range
        ? isOutlier(price, comps.range, comps.bounds.low ?? null)
        : false,
    questions: sellerQuestions(notes),
    timing: timingAdvice(obs, now),
    pricedToGo: pricedToGo(price, obs, now),
    scam: scamWarnings({ title: listing.title, price, source: listing.source }, notes),
    impossible: impossibleCombos(view.axes, notes),
  };
}

/** A want's comparables and the offer to open with on a typically priced listing. */
export function wantPricing(
  db: Database,
  userId: number,
  want: { modelId: number | null; constraints: Record<string, string>; condition: string | null },
  now: string,
): { comparables: Comparables; offer: { offer: number; reason: string } | null } | null {
  if (want.modelId === null) return null;
  const comps = comparables(
    db,
    userId,
    {
      modelId: want.modelId,
      constraints: want.constraints,
      condition: conditionGroup(want.condition ?? "used"),
    },
    now,
  );
  if (!comps) return null;
  const comparable = comps.range?.median ?? comps.estimate?.value ?? null;
  const typical = comps.asking?.summary.median ?? comparable;
  return {
    comparables: comps,
    offer:
      typical === null ? null : suggestOffer({ listPrice: typical, comparable, gap: comps.gap }),
  };
}
