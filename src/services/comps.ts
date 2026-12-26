// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables and pricing (design §8): local sales, reported sales, the calibrated estimate from
// eBay asking prices (cached as summaries for at most 6 hours), bounds and suggested offers. Per
// product, falling back to the product's whole line when the product alone has too little.
import type { Database } from "bun:sqlite";
import { loadCatalog, resolveModelId } from "../db/repo/catalog.ts";
import { listingsClaimedAs } from "../db/repo/claims.ts";
import { listingsClassifiedAs } from "../db/repo/classifications.ts";
import {
  type CachedAsking,
  clearAsking,
  getAsking,
  getCalibrationRow,
  putAsking,
  resetCalibration,
  setCalibrationRow,
} from "../db/repo/comps.ts";
import { soldReported } from "../db/repo/feedback.ts";
import { currentPrice, getListings, listingGone, listingPrices } from "../db/repo/listings.ts";
import { visibleModelNotes, visibleObservations } from "../db/repo/market.ts";
import { type CatalogModel, classify, indexCatalog } from "../domain/classify.ts";
import { extractConditionSignals } from "../domain/conditions.ts";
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
  MIN_CALIBRATION_SALES,
  type OfferGap,
  offerGap,
  suggestOffer,
  weightedQuantile,
} from "../domain/estimate.ts";
import {
  boundsFrom,
  isLive,
  type MarketBounds,
  observationAge,
  pricedToGo,
  scamWarnings,
  sellerQuestions,
  timingAdvice,
} from "../domain/market.ts";
import { sellerName } from "../domain/matching.ts";
import { unitCount } from "../domain/text.ts";
import type { EbaySource } from "../sources/ebay.ts";
import type { SourceContext } from "../sources/types.ts";
import { loadFacts, modelResolver, viewsFor } from "./listing-facts.ts";

export type CompCondition = "used" | "new";

export interface CompsTarget {
  modelId: number;
  condition: CompCondition;
}

/** New is new; open box, refurbished and every other grade is used (the owner's rule). */
export const conditionGroup = (c: string | null | undefined): CompCondition =>
  c === "new" ? "new" : "used";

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

/** The live products in a product's line, itself included. */
function lineProducts(db: Database, model: CatalogModel): CatalogModel[] {
  if (!model.line) return [model];
  const key = model.line.key;
  return loadCatalog(db).models.filter((m) => m.line?.key === key);
}

/**
 * Local sales: listings confirmed gone (their last price), weighted up when the price dropped
 * first or someone said it sold (design §8.1). Accessories, damaged,
 * for-parts, scam-flagged and disputed listings are left out, and so are listings that could be
 * one of several products (design §8.4). eBay listings never count: an ended eBay listing isn't
 * kept as price history (design §7.7), and "ended" there is as often unsold as sold.
 */
function localSold(
  db: Database,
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
    if (!l || l.source === "ebay" || !v || r.resolve(v.modelId ?? -1) !== model.id) continue;
    if (v.flags.includes("accessory") || v.flags.includes("not_a_product") || v.disputed.length)
      continue;
    if (facts.signals.some((s) => EXCLUDED_SIGNALS.has(s)) || conditionGroup(l.condition) !== cond)
      continue;
    // A 2-pack sold isn't what one is worth.
    if (unitCount(l.title) !== productUnits(model)) continue;
    const history = listingPrices(db, id);
    const last = history.at(-1);
    if (!last || last.price === null || !listingGone(db, id)) continue;
    const first = history.find((o) => o.price !== null)?.price ?? last.price;
    // Sold around when it was last seen.
    out.push({
      source: "local_sold",
      price: last.price,
      weight: last.price < first || soldSaid.has(id) ? 1.5 : 1,
      ageDays: days(l.last_seen_at, now),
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
        },
      ];
    });
}

/**
 * The calibration factor for a category and condition: the category's own once it has enough
 * sales. Under MIN_CALIBRATION_SALES the factor stays 1: a sale or two (or a listing that ended
 * unsold) would move every estimate on the instance.
 */
export function calibrationFor(
  db: Database,
  category: string | null,
  condition: CompCondition,
): Calibration {
  const own = category ? getCalibrationRow(db, category, condition) : null;
  const row =
    own && own.points >= CATEGORY_SPLIT_AT ? own : getCalibrationRow(db, "all", condition);
  if (row && row.points >= MIN_CALIBRATION_SALES)
    return { factor: row.factor, points: row.points, calibrated: true };
  return { factor: 1, points: row?.points ?? 0, calibrated: false };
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
  // Local listings whose price dropped before they disappeared (not eBay's: design §7.7).
  const ids = listingsClassifiedAs(db, [model.id]);
  const listings = getListings(db, ids);
  for (const id of ids) {
    if (listings.get(id)?.source === "ebay") continue;
    const history = listingPrices(db, id);
    const first = history.find((o) => o.price !== null)?.price;
    const last = history.at(-1)?.price;
    if (first && last && last < first && listingGone(db, id)) gaps.push(1 - last / first);
  }
  return offerGap(gaps);
}

export interface Comparables {
  target: CompsTarget;
  model: { id: number; name: string };
  /** The product's line, when it has one. */
  line: { key: string; name: string } | null;
  /** The range in use, or null when nothing has enough data. */
  range: ChosenRange | null;
  /** The estimated sale price for the product. */
  estimate: Estimate | null;
  /** Live eBay asking prices for the product, when cached (never more than 6 hours old). */
  asking: (CachedAsking & { ageHours: number }) | null;
  /** Real sales behind each source, for the product itself. */
  sales: { local: number; reported: number };
  bounds: MarketBounds;
  calibration: Calibration;
  gap: OfferGap;
}

/** Comparables for a product (design §8), as one user sees them; its line when it's thin. */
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
    ...localSold(db, model, cond, now),
    ...reportedSold(db, userId, model, cond, now),
  ];
  const bounds = boundsFrom(visibleObservations(db, userId, { modelIds: [model.id] }), now);
  const asking = getAsking(db, model.id, cond, now);
  const calibration = calibrationFor(db, asking?.category ?? null, cond);
  const estimate = estimateFromAsking(asking?.summary ?? null, calibration, bounds);
  const siblings = lineProducts(db, model).filter((m) => m.id !== model.id);
  const line =
    model.line && siblings.length
      ? {
          name: model.line.name,
          points: [
            ...points,
            ...siblings.flatMap((m) => [
              ...localSold(db, m, cond, now),
              ...reportedSold(db, userId, m, cond, now),
            ]),
          ],
          estimate: null,
        }
      : null;
  return {
    target: t,
    model: { id: model.id, name: model.displayName },
    line: model.line,
    range: chooseRange({ points, estimate }, line),
    estimate,
    asking: asking
      ? { ...asking, ageHours: Math.round(days(asking.fetchedAt, now) * 24 * 10) / 10 }
      : null,
    sales: {
      local: points.filter((p) => p.source === "local_sold").length,
      reported: points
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

/**
 * Fetch live eBay asking prices for a product and cache their summary (design §7.7: summaries
 * only, at most 6 hours). Listings are classified with the same pipeline as everything else, so
 * a sibling product, a "one of these" listing or an accessory never lands in its range.
 */
/**
 * How many units the product itself is: what its name or seller names say ("2 Pack", "2 pk").
 * eBay's catalogue title for a 2-pack doesn't always say so, but what sets it apart in sellers'
 * titles does.
 */
function productUnits(model: CatalogModel): number {
  return Math.max(unitCount(model.displayName), ...model.aliases.map(unitCount));
}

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
  const kept: { price: number; ageDays: number | null; category: string | null }[] = [];
  for (const c of comps) {
    if (conditionGroup(c.condition) !== target.condition) continue;
    const k = classify(
      { title: c.title, description: null, mpn: null, condition: c.condition },
      index,
    );
    if (k.modelId !== model.id || k.flags.includes("accessory") || k.flags.includes("ambiguous"))
      continue;
    // "48-11-2430 2 Pack" names the product's part number, but it's two of them: not its price.
    if (unitCount(c.title) !== productUnits(model)) continue;
    if (
      extractConditionSignals({ title: c.title, description: null, condition: c.condition }).some(
        (s) => EXCLUDED_SIGNALS.has(s.signal),
      )
    )
      continue;
    kept.push({
      price: c.price,
      ageDays: c.listedAt ? days(c.listedAt, now) : null,
      category: c.categoryId,
    });
  }
  const categories = kept.map((k) => k.category).filter((c): c is string => !!c);
  const category =
    categories.sort(
      (a, b) => categories.filter((x) => x === b).length - categories.filter((x) => x === a).length,
    )[0] ?? null;
  return deps.db.transaction(() => {
    const summary = askingSummary(kept);
    // Nothing on eBay is this product now: the old prices go too, rather than pass for fresh.
    if (summary) putAsking(deps.db, model.id, target.condition, { summary, category }, now);
    else clearAsking(deps.db, { modelId: model.id, condition: target.condition });
    return getAsking(deps.db, model.id, target.condition, now);
  })();
}

/**
 * Re-learn the calibration factor (design §8.2 step 3) from every model with shared real sales and
 * fresh asking prices: sales-weighted median of sold ÷ asking, split by category once there's
 * enough. Only shared data counts: the factor is the instance's. Keeps the old factor when no
 * model has both right now; with no shared sales at all any more (a sale withdrawn, or a release
 * that stopped counting some), it's back to 1 from no sales.
 */
export function recalibrate(
  db: Database,
  at: string,
): { all: { factor: number; points: number }; changed: boolean } {
  const pairs: { soldMedian: number; askingMedian: number; points: number; category: string }[] =
    [];
  for (const cond of ["used", "new"] as const) {
    const condPairs: typeof pairs = [];
    let sales = 0;
    for (const model of loadCatalog(db).models) {
      const pts = [
        ...localSold(db, model, cond, at),
        ...reportedSold(db, SHARED_VIEW, model, cond, at),
      ];
      const n = pts.reduce((a, p) => a + (p.n ?? 1), 0);
      sales += n;
      const asking = getAsking(db, model.id, cond, at);
      if (!asking || n === 0) continue;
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
    if (sales === 0) resetCalibration(db, cond, at);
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
  const price = currentPrice(db, listingId);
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
      scam: scamWarnings({ title: listing.title, price, source: listing.source }, []),
    };
  }
  const comps = comparables(
    db,
    userId,
    { modelId: model.id, condition: conditionGroup(listing.condition) },
    now,
  );
  const notes = visibleModelNotes(db, userId, { modelIds: [model.id] });
  const obs = visibleObservations(db, userId, { modelIds: [model.id] });
  const comparable = comps?.range?.typical ?? comps?.estimate?.value ?? null;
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
  };
}

/**
 * A want's comparables and the offer to open with on a typically priced listing. Only for a want
 * with one product: several products, or a whole line, have no single price.
 */
export function wantPricing(
  db: Database,
  userId: number,
  want: { productIds: readonly number[]; condition: string | null },
  now: string,
): { comparables: Comparables; offer: { offer: number; reason: string } | null } | null {
  const [only, ...more] = want.productIds;
  if (only === undefined || more.length) return null;
  const comps = comparables(
    db,
    userId,
    { modelId: only, condition: conditionGroup(want.condition ?? "used") },
    now,
  );
  if (!comps) return null;
  const comparable = comps.range?.typical ?? comps.estimate?.value ?? null;
  const typical = comps.asking?.summary.median ?? comparable;
  return {
    comparables: comps,
    offer:
      typical === null ? null : suggestOffer({ listPrice: typical, comparable, gap: comps.gap }),
  };
}

/**
 * The products and conditions these listings are priced against, most listings first, after any
 * given first (a want's own products). Listings whose product isn't clear have none; gone ones
 * aren't priced.
 */
export function pricingTargets(
  db: Database,
  userId: number,
  listingIds: readonly number[],
  first: readonly CompsTarget[] = [],
): CompsTarget[] {
  const counts = new Map<string, CompsTarget & { n: number }>();
  const add = (t: CompsTarget, n: number) => {
    const k = `${t.modelId}|${t.condition}`;
    const c = counts.get(k) ?? { ...t, n: 0 };
    c.n += n;
    counts.set(k, c);
  };
  for (const t of first) add(t, Number.MAX_SAFE_INTEGER);
  const ids = listingIds.filter((id) => !listingGone(db, id));
  const views = viewsFor(db, userId, ids, loadCatalog(db));
  const listings = getListings(db, ids);
  for (const id of ids) {
    const modelId = views.get(id)?.modelId;
    if (modelId !== null && modelId !== undefined)
      add({ modelId, condition: conditionGroup(listings.get(id)?.condition) }, 1);
  }
  return [...counts.values()]
    .sort((a, b) => b.n - a.n || a.modelId - b.modelId)
    .map(({ modelId, condition }) => ({ modelId, condition }));
}
