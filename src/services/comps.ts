// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables and pricing (design §8): local sales, reported sales, the calibrated estimate from
// the live market's asking prices (the listings Dealscope found on every marketplace, with an eBay
// search's added when they're too few, cached as summaries for at most 6 hours), bounds and
// suggested offers. Per product, falling back to its whole line when the product has too little.
import type { Database } from "bun:sqlite";
import { loadCatalog, resolveModelId } from "../db/repo/catalog.ts";
import { listingsClaimedAs } from "../db/repo/claims.ts";
import { listingsClassifiedAs } from "../db/repo/classifications.ts";
import {
  ASKING_TTL_MS,
  type CachedAsking,
  clearAsking,
  getAsking,
  getCalibrationRow,
  putAsking,
  resetCalibration,
  setCalibrationRow,
} from "../db/repo/comps.ts";
import { soldReported } from "../db/repo/feedback.ts";
import {
  confirmedGone,
  currentPrice,
  getListings,
  type ListingRow,
  listingGone,
  listingPrices,
  rawJsonFor,
} from "../db/repo/listings.ts";
import { visibleModelNotes, visibleObservations } from "../db/repo/market.ts";
import { buyingOf, isAuctionOnly } from "../domain/buying.ts";
import {
  type Catalog,
  type CatalogModel,
  classify,
  indexCatalog,
  otherDashedCodes,
  saysKit,
} from "../domain/classify.ts";
import { extractConditionSignals } from "../domain/conditions.ts";
import {
  type AskingFrom,
  type AskingSummary,
  askingSummary,
  CATEGORY_SPLIT_AT,
  type Calibration,
  type ChosenRange,
  type CompPoint,
  calibrationFrom,
  chooseRange,
  cleanAsking,
  type Estimate,
  estimateFromAsking,
  filledAs,
  fillRoom,
  isOutlier,
  MIN_CALIBRATION_SALES,
  type OfferGap,
  offerGap,
  pricedLikeOthers,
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
import { isUnitToken, titleTokens } from "../domain/normalize.ts";
import { type Posted, sameItems } from "../domain/same-item.ts";
import { unitCount } from "../domain/text.ts";
import type { AskingComp, EbaySource } from "../sources/ebay.ts";
import type { SourceContext } from "../sources/types.ts";
import { isLocalSource } from "./distance.ts";
import { loadFacts, modelResolver, viewsFor } from "./listing-facts.ts";
import { partNumberQueries } from "./part-numbers.ts";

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
 * one of several products (design §8.4). One posted again, or seen since on another site, wasn't sold, and an
 * item gone from two sites was sold once (sameItems). eBay listings never count: an ended eBay listing isn't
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
  const own = ownCodes(catalog, model.id);
  const soldSaid = soldReported(db, ids);
  const views = viewsFor(db, SHARED_VIEW, ids, catalog);
  const same = sameItems(postedLocally(listings.values()));
  const counted = new Set<number>();
  const out: CompPoint[] = [];
  for (const [id, facts] of loadFacts(db, ids)) {
    const l = listings.get(id);
    const v = views.get(id);
    if (!l || l.source === "ebay" || !v || r.resolve(v.modelId ?? -1) !== model.id) continue;
    if (!pricesProduct(model, own, l, v, facts.signals, cond)) continue;
    const history = listingPrices(db, id);
    const last = history.at(-1);
    if (!last || last.price === null || !confirmedGone(db, id)) continue;
    const others = same.get(id) ?? [];
    const seenSince = (x: number) => (listings.get(x)?.last_seen_at ?? "") > l.last_seen_at;
    if (others.some((x) => counted.has(x) || seenSince(x))) continue;
    counted.add(id);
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

/** What the local sites' listings say of which item each is (see sameItems). eBay's may be one of many. */
export const postedLocally = (listings: Iterable<ListingRow>): Posted[] =>
  [...listings]
    .filter((l) => isLocalSource(l.source))
    .map((l) => ({
      listingId: l.id,
      source: l.source,
      title: l.title,
      price: l.price,
      place: l.location,
      firstSeenAt: l.first_seen_at,
      lastSeenAt: l.last_seen_at,
    }));

/**
 * Whether a listing of the product says what one of it is worth (design §8.4): not an accessory,
 * not "no product", not disputed, not damaged, for parts or scam-flagged, in the condition asked,
 * and one of it: not a 2-pack of a single, nor a kit with another item's part number.
 */
function pricesProduct(
  model: CatalogModel,
  own: ReadonlySet<string>,
  l: { title: string; condition: string | null },
  v: { flags: readonly string[]; disputed: readonly unknown[] },
  signals: readonly string[],
  cond: CompCondition,
): boolean {
  if (v.flags.includes("accessory") || v.flags.includes("not_a_product") || v.disputed.length)
    return false;
  if (signals.some((s) => EXCLUDED_SIGNALS.has(s)) || conditionGroup(l.condition) !== cond)
    return false;
  return (
    listingUnits(l.title, model) === productUnits(model) &&
    otherDashedCodes(l.title, own).length === 0
  );
}

/**
 * A listing seen this recently, and not confirmed gone, is live in the market; an eBay listing
 * only within 6 hours (design §7.7).
 */
export const MARKET_LIVE_DAYS = 30;
/**
 * With this many live listings of a product in the market, they alone set its estimate; with
 * fewer, an eBay search's asking prices fill them up to it (design §8.2).
 */
export const MARKET_ENOUGH = 10;

/** A live listing of the product, on any marketplace: what the market asks for it now. */
export interface MarketPoint {
  listingId: number;
  source: string;
  price: number;
  title: string;
  /** The listing's own price and shipping; `price` is the two together, what the estimate counts. */
  itemPrice: number;
  shipping: number | null;
  /** How long it's been listed, for weighting fresh listings up. */
  ageDays: number;
  /** eBay's item id, so an eBay search's copy of it isn't counted twice. */
  ebayItemId: string | null;
}

/**
 * The live market for a product (design §8.2): every listing Dealscope found of it, on every
 * marketplace and from anyone's searches, seen in the last MARKET_LIVE_DAYS (eBay's in the last 6
 * hours) and not gone, priced
 * (an auction's current bid isn't an asking price), and saying what one of it is worth. A product
 * is a product, wherever it's listed. One item posted on two local sites, or posted again, is one (see
 * sameItems): its newest sighting counts.
 */
export function marketListings(
  db: Database,
  model: CatalogModel,
  cond: CompCondition,
  now: string,
): MarketPoint[] {
  // eBay's listing data may be at most 6 hours old in an estimate (design §7.7): an older eBay
  // sighting is left to the eBay search, which finds it again if it's still up.
  const found = foundListings(db, model, cond, now, ASKING_TTL_MS);
  const rows = getListings(
    db,
    found.map((m) => m.listingId),
  );
  const same = sameItems(postedLocally(rows.values()));
  const seenAt = (id: number) => rows.get(id)?.last_seen_at ?? "";
  const newer = (a: number, b: number) => seenAt(a).localeCompare(seenAt(b)) || a - b;
  return found.filter((m) => (same.get(m.listingId) ?? []).every((x) => newer(m.listingId, x) > 0));
}

/**
 * Which live listings a product has, and at what prices. An eBay summary made beside others is out
 * of date: since then a listing was found, changed its price, or went.
 */
const marketKey = (market: readonly MarketPoint[]): string =>
  market
    .map((m) => `${m.listingId}:${m.price}`)
    .toSorted()
    .join(" ");

/**
 * What the product's sellers ask, for telling a low market price from a possible scam
 * (pricedLikeOthers): the live market's listings, and eBay's for as long as the others'. No price
 * is made from these. A second seller asking about the same is no less a second seller six hours
 * later, and two eBay listings mustn't both turn into scams overnight.
 */
export function askedByOthers(
  db: Database,
  target: CompsTarget,
  now: string,
): { listingId: number; price: number; title: string }[] {
  const model = liveModel(db, target.modelId);
  return model ? foundListings(db, model, target.condition, now, MARKET_LIVE_DAYS * DAY) : [];
}

/** The product's listings seen in the last MARKET_LIVE_DAYS, an eBay one within its own limit. */
function foundListings(
  db: Database,
  model: CatalogModel,
  cond: CompCondition,
  now: string,
  ebayMaxAgeMs: number,
): MarketPoint[] {
  const catalog = loadCatalog(db);
  const r = modelResolver(db, catalog);
  const ids = [
    ...new Set([...listingsClassifiedAs(db, [model.id]), ...listingsClaimedAs(db, [model.id])]),
  ];
  const listings = getListings(db, ids);
  const raws = rawJsonFor(db, ids);
  const own = ownCodes(catalog, model.id);
  const views = viewsFor(db, SHARED_VIEW, ids, catalog);
  const out: MarketPoint[] = [];
  for (const [id, facts] of loadFacts(db, ids)) {
    const l = listings.get(id);
    const v = views.get(id);
    if (!l || l.price === null || !v || r.resolve(v.modelId ?? -1) !== model.id) continue;
    const age = Date.parse(now) - Date.parse(l.last_seen_at);
    if (age > (l.source === "ebay" ? ebayMaxAgeMs : MARKET_LIVE_DAYS * DAY)) continue;
    if (!pricesProduct(model, own, l, v, facts.signals, cond)) continue;
    if (isAuctionOnly(buyingOf(l.source, raws.get(id))) || listingGone(db, id, now)) continue;
    out.push({
      listingId: id,
      source: l.source,
      // What it costs to get it, as a score judges a listing: price and shipping.
      price: Math.round((l.price + (l.shipping ?? 0)) * 100) / 100,
      itemPrice: l.price,
      shipping: l.shipping,
      title: l.title,
      ageDays: days(l.first_seen_at, now),
      ebayItemId: l.source === "ebay" ? l.source_listing_id : null,
    });
  }
  return out;
}

/** The asking prices an estimate stands on, with where they came from (design §8.2). */
export interface AskingInUse {
  summary: AskingSummary;
  category: string | null;
  from: AskingFrom;
  /** Which of the live market's listings it counted. */
  listingIds: readonly number[];
  /** When the eBay search behind it ran; null when it's the market's listings alone. */
  fetchedAt: string | null;
}

/**
 * The live market's listings when there are MARKET_ENOUGH; else the summary made when an eBay
 * search last added its asking prices to them (at most 6 hours old); else the market's alone. A
 * summary the market has changed since is made again when it's shown (needsEbayAsking); until then,
 * or while eBay can't be asked, it still beats a few listings alone.
 */
function askingFor(
  db: Database,
  modelId: number,
  cond: CompCondition,
  now: string,
  market: readonly MarketPoint[],
): AskingInUse | null {
  const cached = getAsking(db, modelId, cond, now);
  if (cached && market.length < MARKET_ENOUGH) {
    const { summary, category, from, listingIds, fetchedAt } = cached;
    return { summary, category, from, listingIds, fetchedAt };
  }
  const summary = askingSummary(market.map((m) => ({ price: m.price, ageDays: m.ageDays })));
  if (!summary) return null;
  return {
    summary,
    category: cached?.category ?? null,
    from: { market: summary.count, ebay: 0 },
    listingIds: market
      .filter((m) => m.price >= summary.kept.from && m.price <= summary.kept.to)
      .map((m) => m.listingId),
    fetchedAt: null,
  };
}

/** What pricing reads of a listing's shared view: its product, and whether it says that one's price. */
function pricedAs(db: Database, listingId: number): { modelId: number | null; view: string } {
  const v = viewsFor(db, SHARED_VIEW, [listingId], loadCatalog(db)).get(listingId);
  return {
    modelId: v?.modelId ?? null,
    view: JSON.stringify([v?.modelId ?? null, v?.disputed ?? [], v?.flags ?? []]),
  };
}

/**
 * Run a change to what a listing is said to be (a claim made, replaced or withdrawn), and drop the
 * cached asking prices of the products it left and joined: they counted the listing where it was,
 * or don't count it where it is. The next look at their comparables makes them again.
 */
export function repricing<T>(db: Database, listingId: number, change: () => T): T {
  const before = pricedAs(db, listingId);
  const out = change();
  const after = pricedAs(db, listingId);
  if (before.view === after.view) return out;
  const condition = conditionGroup(getListings(db, [listingId]).get(listingId)?.condition);
  for (const modelId of new Set([before.modelId, after.modelId]))
    if (modelId !== null) clearAsking(db, { modelId, condition });
  return out;
}

/**
 * Whether a product's estimate needs an eBay search now: its live market has fewer than
 * MARKET_ENOUGH listings, and no search in the last 6 hours added to them as they are now (or a
 * refresh was asked). Gives the market it's needed for (marketKey), or null when it isn't.
 *
 * The search is made again rather than the new listings added to the summary: they're often the very
 * eBay listings it counted, and it keeps no ids to tell (design §7.7).
 */
export function needsEbayAsking(
  db: Database,
  target: CompsTarget,
  now: string,
  opts: { evenIfCached?: boolean } = {},
): string | null {
  const model = liveModel(db, target.modelId);
  if (!model) return null;
  const market = marketListings(db, model, target.condition, now);
  if (market.length >= MARKET_ENOUGH) return null;
  const key = marketKey(market);
  if (!opts.evenIfCached && getAsking(db, model.id, target.condition, now)?.market === key)
    return null;
  return key;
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
    if (first && last && last < first && confirmedGone(db, id)) gaps.push(1 - last / first);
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
  /**
   * The asking prices the estimate stands on: the live market's, with an eBay search's added when
   * they were too few (that search never more than 6 hours old).
   */
  asking: (AskingInUse & { ageHours: number | null }) | null;
  /** The live listings of the product on every marketplace: what the estimate counts first. */
  market: MarketRow[];
  /** Real sales behind each source, for the product itself. */
  sales: { local: number; reported: number };
  bounds: MarketBounds;
  calibration: Calibration;
  gap: OfferGap;
}

/** A live listing of the product, as the comparables show it. */
export interface MarketRow {
  listingId: number;
  source: string;
  title: string;
  /** The listing's price and shipping, as the site gives them. */
  price: number;
  shipping: number | null;
  /** What it costs to get it, price and shipping: what the estimate counts. */
  cost: number;
  /**
   * Whether the estimate counts it: one far under or over the others' median is left out, and one
   * found since the last eBay search isn't counted when eBay couldn't be asked again.
   */
  counted: boolean;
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
  const market = marketListings(db, model, cond, now);
  const asking = askingFor(db, model.id, cond, now, market);
  const calibration = calibrationFor(db, asking?.category ?? null, cond);
  const estimate = estimateFromAsking(asking?.summary ?? null, calibration, bounds, asking?.from);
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
      ? {
          ...asking,
          ageHours:
            asking.fetchedAt === null
              ? null
              : Math.round(days(asking.fetchedAt, now) * 24 * 10) / 10,
        }
      : null,
    market: market.map((m) => ({
      listingId: m.listingId,
      source: m.source,
      title: m.title,
      price: m.itemPrice,
      shipping: m.shipping,
      cost: m.price,
      counted: asking?.listingIds.includes(m.listingId) ?? false,
    })),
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
  /** The ZIP eBay works out shipping to, as in searches: without one, much of it is missing. */
  zip?: string | null;
}

/**
 * How many units the product itself is: what its name or seller names say ("2 Pack", "2 pk").
 * eBay's catalogue title for a 2-pack doesn't always say so, but what sets it apart in sellers'
 * titles does.
 */
export function productUnits(model: CatalogModel): number {
  if (isKit(model)) return kitCount(model.displayName);
  return Math.max(unitCount(model.displayName), ...model.aliases.map((a) => unitCount(a)));
}

const isKit = (model: CatalogModel) => saysKit(titleTokens(model.displayName));

/**
 * How many kits a title is. A count beside a size or a capacity is of what's in one ("Starter Kit
 * 2x 5.0Ah Batteries"), unless it says "kits"; without one it's of the kit ("Repair Kit 2 Pack").
 */
function kitCount(title: string, brand = ""): number {
  const tokens = titleTokens(title);
  const measured = tokens.some((t) => isUnitToken(t) || /\d\.\d/.test(t));
  return measured && !/\b(?:kits|bundles|combos)\b/i.test(title) ? 1 : unitCount(title, brand);
}

/**
 * How many units a listing of the product is. One that says no count is one of the product, so of
 * a 2-pack it's two: it was filed there by the 2-pack's own part number or by someone's claim.
 */
export function listingUnits(title: string, model: CatalogModel): number {
  const said = isKit(model) ? kitCount(title, model.brand) : unitCount(title, model.brand);
  return said > 1 ? said : productUnits(model);
}

/**
 * What a listing costs per one of the product, as its comparables are priced: price and shipping,
 * divided by how many it is ("2 Pack" of a single: half), so a 2-pack is judged per unit.
 */
export function perProductCost(
  l: { title: string; price: number; shipping: number | null },
  model: CatalogModel,
): number {
  return ((l.price + (l.shipping ?? 0)) * productUnits(model)) / listingUnits(l.title, model);
}

/** How many the listing and the product are, when they differ ("2 Pack" of a single), else null. */
export function unitsApart(
  title: string,
  model: CatalogModel,
): { listing: number; product: number } | null {
  const units = { listing: listingUnits(title, model), product: productUnits(model) };
  return units.listing === units.product ? null : units;
}

/** The product's own part numbers and barcodes, normalized. */
function ownCodes(catalog: Catalog, modelId: number): Set<string> {
  return new Set([...catalog.codes].filter(([, id]) => id === modelId).map(([c]) => c));
}

/**
 * Add an eBay search's asking prices to a product's live market and cache the summary (§7.7: summaries
 * only, at most 6 hours). It searches the product's name and, when sellers' way of writing it is
 * known, its part number: many titles give only one of them ("48-11-2430 M12 REDLITHIUM 3.0").
 * Listings are classified with the same pipeline as everything else, so a sibling product, a "one
 * of these" listing or an accessory never lands in its range.
 */
export async function refreshAsking(
  deps: AskingDeps,
  target: CompsTarget,
): Promise<CachedAsking | null> {
  if (!deps.ebay) return null;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const model = liveModel(deps.db, target.modelId);
  if (!model) return null;
  const catalog = loadCatalog(deps.db);
  const texts = [`${model.brand} ${sellerName(model)}`];
  const partNumber = partNumberQueries(deps.db, catalog, [model.id]).get(model.id);
  if (partNumber) texts.push(partNumber);
  const comps: AskingComp[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const found = await deps.ebay.source.comps(
      { text, condition: target.condition, limit: 200, zip: deps.zip ?? null },
      deps.ebay.ctx,
    );
    for (const c of found) {
      if (c.itemId && seen.has(c.itemId)) continue;
      if (c.itemId) seen.add(c.itemId);
      comps.push(c);
    }
  }
  const index = indexCatalog(catalog);
  const own = ownCodes(catalog, model.id);
  const kept: {
    itemId: string | null;
    price: number;
    ageDays: number | null;
    category: string | null;
  }[] = [];
  for (const c of comps) {
    if (conditionGroup(c.condition) !== target.condition) continue;
    // "Impact Driver 3453-20 w/ CP2.0 Battery" is a kit: the battery's name is in it, not its price.
    if (otherDashedCodes(c.title, own).length) continue;
    const k = classify(
      { title: c.title, description: null, mpn: null, condition: c.condition },
      index,
    );
    if (k.modelId !== model.id || k.flags.includes("accessory") || k.flags.includes("ambiguous"))
      continue;
    // "48-11-2430 2 Pack" names the product's part number, but it's two of them: not its price.
    if (listingUnits(c.title, model) !== productUnits(model)) continue;
    if (
      extractConditionSignals({ title: c.title, description: null, condition: c.condition }).some(
        (s) => EXCLUDED_SIGNALS.has(s.signal),
      )
    )
      continue;
    kept.push({
      itemId: c.itemId,
      price: c.price + (c.shipping ?? 0),
      ageDays: c.listedAt ? days(c.listedAt, now) : null,
      category: c.categoryId,
    });
  }
  // The live market's listings come first; the search adds the ones it doesn't already have.
  const market = marketListings(deps.db, model, target.condition, now);
  const inMarket = new Set(market.map((m) => m.ebayItemId).filter((x) => x !== null));
  const added = kept.filter((k) => !(k.itemId && inMarket.has(k.itemId)));
  const categories = kept.map((k) => k.category).filter((c): c is string => !!c);
  const category =
    categories.sort(
      (a, b) => categories.filter((x) => x === b).length - categories.filter((x) => x === a).length,
    )[0] ?? null;
  const room = fillRoom(market.length, MARKET_ENOUGH);
  return deps.db.transaction(() => {
    const all = [
      ...market.map((m) => ({ ...m, fills: false })),
      ...added.map((a) => ({ ...a, listingId: -1, fills: true })),
    ];
    const summary = askingSummary(all, room);
    const counted = cleanAsking(all, room);
    const ebayCounted = counted.filter((c) => c.fills).length;
    const ebayCountsAs = filledAs(counted, room);
    // Nothing on eBay is this product now: the old prices go too, rather than pass for fresh.
    if (summary && ebayCounted)
      putAsking(
        deps.db,
        model.id,
        target.condition,
        {
          summary,
          category,
          from: {
            market: counted.length - ebayCounted,
            ebay: ebayCounted,
            ...(ebayCountsAs === null ? {} : { ebayCountsAs }),
          },
          listingIds: counted.flatMap((c) => (c.fills ? [] : [c.listingId])),
          market: marketKey(market),
        },
        now,
      );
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
      const asking =
        n === 0 ? null : askingFor(db, model.id, cond, at, marketListings(db, model, cond, at));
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
  // An accessory's product is the one it's for, whose price says nothing about its own.
  const model =
    view.modelId === null || view.flags.includes("accessory")
      ? null
      : catalog.models.find((m) => m.id === view.modelId);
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
  const target = { modelId: model.id, condition: conditionGroup(listing.condition) };
  const comps = comparables(db, userId, target, now);
  const notes = visibleModelNotes(db, userId, { modelIds: [model.id] });
  const outlierAt = (cost: number) =>
    !!comps?.range &&
    isOutlier(cost, comps.range, comps.bounds.low ?? null) &&
    !pricedLikeOthers(askedByOthers(db, target, now), {
      listingId,
      price: cost,
      title: listing.title,
    });
  const obs = visibleObservations(db, userId, { modelIds: [model.id] });
  const comparable = comps?.range?.typical ?? comps?.estimate?.value ?? null;
  // What people report ("under $300 is a scam", "these go fast under $450") is about one product.
  const priceOfOne =
    price === null ? null : perProductCost({ title: listing.title, price, shipping: null }, model);
  return {
    comparables: comps,
    price,
    offer:
      price === null || !comps
        ? null
        : suggestOffer({
            listPrice: price,
            comparable,
            gap: comps.gap,
            shipping: listing.shipping,
            units: unitsApart(listing.title, model),
          }),
    // Far under the range, unless another seller asks about the same: then it's the market's price.
    outlier:
      price !== null && comps?.range
        ? outlierAt(
            perProductCost({ title: listing.title, price, shipping: listing.shipping }, model),
          )
        : false,
    questions: sellerQuestions(notes),
    timing: timingAdvice(obs, now),
    pricedToGo: pricedToGo(priceOfOne, obs, now),
    scam: scamWarnings({ title: listing.title, price: priceOfOne, source: listing.source }, notes),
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
 * given first (a want's own products). Listings whose product isn't clear have none, nor do
 * accessories; gone ones aren't priced.
 */
export function pricingTargets(
  db: Database,
  userId: number,
  listingIds: readonly number[],
  now: string,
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
  const ids = listingIds.filter((id) => !listingGone(db, id, now));
  const views = viewsFor(db, userId, ids, loadCatalog(db));
  const listings = getListings(db, ids);
  for (const id of ids) {
    const v = views.get(id);
    const modelId = v?.flags.includes("accessory") ? null : v?.modelId;
    if (modelId !== null && modelId !== undefined)
      add({ modelId, condition: conditionGroup(listings.get(id)?.condition) }, 1);
  }
  return [...counts.values()]
    .sort((a, b) => b.n - a.n || a.modelId - b.modelId)
    .map(({ modelId, condition }) => ({ modelId, condition }));
}
