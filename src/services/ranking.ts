// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranking listings for one user (design §11): gathers each listing's inputs (comparables, marks,
// feedback, friend warnings, rules, market knowledge) and calls the pure rank().
import type { Database } from "bun:sqlite";
import { loadCatalog } from "../db/repo/catalog.ts";
import { factualReasonsFor, userFeedbackFor } from "../db/repo/feedback.ts";
import { getListings, pricesFor, rawJsonFor } from "../db/repo/listings.ts";
import { visibleModelNotes, visibleObservations } from "../db/repo/market.ts";
import { getMarks } from "../db/repo/marks.ts";
import { acceptedRules } from "../db/repo/preferences.ts";
import { timed } from "../db/timing.ts";
import { buyingOf, isAuctionOnly } from "../domain/buying.ts";
import { ownThings } from "../domain/classify.ts";
import { isOutlier, pricedLikeOthers } from "../domain/estimate.ts";
import { friendWarnings } from "../domain/feedback.ts";
import { pricedToGo, scamWarnings } from "../domain/market.ts";
import type { MatchLevel } from "../domain/matching.ts";
import { readPrices } from "../domain/peers.ts";
import { RANKING_WEIGHTS, type RankingWeights, rank, type Score } from "../domain/ranking.ts";
import {
  forTheSearched,
  isTheSearched,
  offersBox,
  offersTheSearched,
  offersThing,
  otherItems,
  productWords,
  readSearch,
  readTitle,
  searchesForAds,
  soldBeside,
  thingsSearchedFor,
} from "../domain/text.ts";
import {
  askedByOthers,
  type Comparables,
  comparables,
  conditionGroup,
  type PricingData,
  perProductCost,
  pricesKey,
  pricingData,
  unitsApart,
} from "./comps.ts";
import { viewsFor } from "./listing-facts.ts";

export interface RankContext {
  /** The search's words; null in a want's view. */
  query: string | null;
  /** Each listing's level for the want being viewed. */
  wantLevels?: ReadonlyMap<number, { level: MatchLevel; reasons: readonly string[] }>;
  /** What a want is for (its products' names), for relevance in its view (query is null there). */
  relevanceQueries?: readonly string[];
  /** Listings you said are the wrong product for the search being viewed. */
  wrongHere?: ReadonlyMap<number, "user" | "agent">;
  now: string;
  weights?: RankingWeights;
  /** Products whose eBay asking prices are being fetched now (pricesKey), to say so. */
  loading?: ReadonlySet<string>;
  /** What pricing has read already, when several rankings are worked out in one go. */
  pricing?: PricingData;
}

/** The same function, working out each id's answer once. */
function once<T>(work: (id: number) => T): (id: number) => T {
  const done = new Map<number, T>();
  return (id) => {
    if (!done.has(id)) done.set(id, work(id));
    return done.get(id) as T;
  };
}

export const scoreListings = timed("scoring", score);

function score(
  db: Database,
  userId: number,
  listingIds: readonly number[],
  ctx: RankContext,
): Map<number, Score> {
  const catalog = ctx.pricing?.catalog ?? loadCatalog(db);
  const views = viewsFor(db, userId, listingIds, catalog);
  const listings = getListings(db, listingIds);
  const raws = rawJsonFor(db, listingIds);
  const marks = getMarks(db, userId, listingIds);
  const feedback = userFeedbackFor(db, userId, listingIds);
  const factual = factualReasonsFor(db, listingIds);
  const rules = acceptedRules(db, userId);
  const history = pricesFor(db, listingIds);
  const prices = new Map(
    listingIds.map((id) => {
      const l = listings.get(id);
      return [
        id,
        {
          current: l?.price ?? null,
          shipping: l?.shipping ?? null,
          first: history.get(id)?.find((o) => o.price !== null)?.price ?? null,
        },
      ];
    }),
  );
  // Auction-only listings, with the hours left until each ends (null when unknown).
  const auction = new Map<number, number | null>();
  for (const id of listingIds) {
    const l = listings.get(id);
    const b = l ? buyingOf(l.source, raws.get(id)) : null;
    if (!isAuctionOnly(b)) continue;
    const end = b?.endsAt ? Date.parse(b.endsAt) : Number.NaN;
    auction.set(id, Number.isNaN(end) ? null : (end - Date.parse(ctx.now)) / 3_600_000);
  }
  // A search for "iphone 15 case" is for the case: there, one "for iPhone 15" is no accessory.
  // "PS5" in a search for "playstation 5" is read with both names, as its results write them.
  const given = [...listings.values()].map((l) => l.title);
  const search = ctx.query ? readSearch(ctx.query, given) : null;
  const read = (title: string) => (search ? readTitle(search, title) : title);
  const titles = given.map(read);
  const titleOf = once((id) => read(listings.get(id)?.title ?? ""));
  const things = ctx.query
    ? thingsSearchedFor(ctx.query, titles, ownThings(ctx.query, catalog))
    : new Set<string>();
  // And one for a "sneaker box" is for boxes.
  const boxes = /\bbox(?:es)?\b/i.test(ctx.query ?? "");
  const beside = soldBeside(titles, things);
  const others = otherItems(titles, things);
  const words = search ? productWords(search, titles) : null;
  const searchedFor = once(
    (id) =>
      offersThing(titleOf(id), things, ctx.query ?? "", beside, others) ||
      offersTheSearched(titleOf(id), search?.sized ?? "", words?.called) ||
      (!!search && !!words && isTheSearched(titleOf(id), search, words)) ||
      (boxes && offersBox(titleOf(id))),
  );
  // In a search for "azzaro wanted", "wanted" is part of the name.
  const adsSearched = !!ctx.query && searchesForAds(ctx.query);
  const wantedAd = (id: number) => !adsSearched && !!views.get(id)?.flags.includes("wanted_ad");
  // Accessories, wanted ads and auctions' current bids would skew what the others are compared
  // with, and $0 isn't a price.
  const accessory = once(
    (id) =>
      !searchedFor(id) &&
      (!!views.get(id)?.flags.includes("accessory") ||
        (!!ctx.query && forTheSearched(ctx.query, titleOf(id)) !== null)),
  );
  const peerPrices = listingIds
    .filter((id) => !accessory(id) && !wantedAd(id) && !auction.has(id))
    .map((id) => prices.get(id)?.current)
    .filter((p): p is number => typeof p === "number" && p > 0);

  const peers = search
    ? readPrices(
        search,
        things,
        listingIds
          .filter((id) => !wantedAd(id))
          .map((id) => ({
            title: titleOf(id),
            price: auction.has(id) ? null : (prices.get(id)?.current ?? null),
            accessory: accessory(id),
          })),
      )
    : null;

  const pricing = ctx.pricing ?? pricingData(db, ctx.now, catalog);
  const compsCache = new Map<string, Comparables | null>();
  const compsOf = (modelId: number, condition: string | null): Comparables | null => {
    const cond = conditionGroup(condition);
    const key = `${modelId}|${cond}`;
    if (!compsCache.has(key))
      compsCache.set(key, comparables(db, userId, { modelId, condition: cond }, ctx.now, pricing));
    return compsCache.get(key) ?? null;
  };
  const notesOf = once((modelId) => visibleModelNotes(db, userId, { modelIds: [modelId] }));
  const reportsOf = once((modelId) => visibleObservations(db, userId, { modelIds: [modelId] }));
  const askedOf = (modelId: number, condition: string | null) =>
    askedByOthers(pricing, { modelId, condition: conditionGroup(condition) });
  /**
   * "One of these products": the middle of their typical prices, between the lowest and highest,
   * when any of them has one.
   */
  const candidatesComparable = (ids: readonly number[], condition: string | null) => {
    const typicals = ids
      .map((m) => {
        const c = compsOf(m, condition);
        return c?.range?.typical ?? c?.estimate?.value ?? null;
      })
      .filter((t): t is number => t !== null)
      .sort((a, b) => a - b);
    if (typicals.length === 0) return null;
    return {
      typical: typicals[Math.floor(typicals.length / 2)] as number,
      low: typicals[0] as number,
      high: typicals.at(-1) as number,
      count: typicals.length,
      label: "the products it could be",
    };
  };
  const out = new Map<number, Score>();
  for (const id of listingIds) {
    const v = views.get(id);
    const l = listings.get(id);
    if (!v || !l) continue;
    // An accessory's product is the one it's for, whose price says nothing about its own.
    const wanted = searchedFor(id);
    const itsOwn = !v.flags.includes("accessory") && !accessory(id);
    const model =
      v.modelId === null || !itsOwn ? null : catalog.models.find((m) => m.id === v.modelId);
    const candidates = itsOwn ? v.candidates : [];
    let comps: Comparables | null = null;
    let notes: ReturnType<typeof visibleModelNotes> = [];
    let obs: ReturnType<typeof visibleObservations> = [];
    if (model) {
      comps = compsOf(model.id, l.condition);
      notes = notesOf(model.id);
      obs = reportsOf(model.id);
    }
    const price = prices.get(id)?.current ?? null;
    const range = comps?.range ?? null;
    const est = comps?.estimate ?? null;
    const identity = model ? "product" : candidates.length > 0 ? "candidates" : "unknown";
    const comparable = !model
      ? identity === "candidates"
        ? candidatesComparable(candidates, l.condition)
        : null
      : range
        ? {
            typical: range.typical,
            low: range.low,
            high: range.high,
            count: range.count,
            label:
              range.source === "estimated"
                ? "the estimated sale price"
                : range.source === "local_sold"
                  ? "local sales"
                  : "reported sales",
          }
        : est
          ? {
              typical: est.value,
              low: est.low,
              high: est.high,
              count: est.count,
              label: "the estimated sale price",
            }
          : null;
    // Judged on real sales, or with eBay's last prices, it has what it needs.
    const judgedOn = comps?.range?.source;
    const isLoading = (modelId: number) =>
      !!ctx.loading?.has(pricesKey({ modelId, condition: conditionGroup(l.condition) }));
    const pricesLoading = model
      ? isLoading(model.id) &&
        !comps?.asking?.fetchedAt &&
        (judgedOn === undefined || judgedOn === "estimated")
      : !comparable && candidates.some(isLoading);
    const fb = feedback.get(id);
    const mark = marks.get(id);
    const cost =
      price !== null && model
        ? perProductCost(
            { title: l.title, price, shipping: prices.get(id)?.shipping ?? null },
            model,
          )
        : null;
    // A 2-pack of a single is priced per unit against the single's comparables.
    const units = model ? unitsApart(l.title, model) : null;
    // What people report about a price ("under $300 is a scam") is about one product.
    const priceOfOne =
      price !== null && model
        ? perProductCost({ title: l.title, price, shipping: null }, model)
        : price;
    out.set(
      id,
      rank(
        {
          query: search?.full ?? null,
          search,
          title: titleOf(id),
          price,
          shipping: prices.get(id)?.shipping ?? null,
          condition: l.condition,
          firstPrice: prices.get(id)?.first ?? null,
          identity,
          ...(units ? { units } : {}),
          ...(ctx.relevanceQueries ? { relevanceQueries: ctx.relevanceQueries } : {}),
          comparable,
          ...(pricesLoading ? { pricesLoading } : {}),
          peerPrices: peerPrices.filter((p) => p !== price),
          peers,
          // Judged on the product's own range: "one of these" products' prices aren't evidence.
          // Unless another seller asks about the same: then it's the market's price.
          // Judged per one of the product, shipping included, as its comparables are.
          outlier:
            cost !== null &&
            !!model &&
            (range ?? est) !== null &&
            isOutlier(
              cost,
              range ?? {
                low: est?.low ?? 0,
                count: est?.count ?? 0,
                secondLow: est?.secondLow ?? 0,
                source: "estimated",
              },
              comps?.bounds.low ?? null,
            ) &&
            !pricedLikeOthers(askedOf(model.id, l.condition), {
              listingId: id,
              price: cost,
              title: l.title,
            }),
          flags: v.flags.filter(
            (f) => !(wanted && f === "accessory") && !(adsSearched && f === "wanted_ad"),
          ),
          ...(wanted ? { searchedFor: true } : {}),
          signals: v.signals,
          mark: mark ? { verdict: mark.verdict, targetPrice: mark.targetPrice } : null,
          mine: fb?.mine
            ? { vote: fb.mine.vote, reasons: fb.mine.reasons, note: fb.mine.note }
            : null,
          agent: fb?.agent
            ? { vote: fb.agent.vote, reasons: fb.agent.reasons, note: fb.agent.note }
            : null,
          friends: friendWarnings(factual.get(id) ?? [], userId),
          want: ctx.wantLevels?.get(id) ?? null,
          wrongHere: ctx.wrongHere?.has(id) ?? false,
          wrongHereBy: ctx.wrongHere?.get(id),
          auction: auction.has(id) ? { hoursLeft: auction.get(id) ?? null } : null,
          rules,
          scam: scamWarnings({ title: l.title, price: priceOfOne, source: l.source }, notes),
          retail: comps?.bounds.retail ?? null,
          pricedToGo: pricedToGo(priceOfOne, obs, ctx.now),
        },
        ctx.weights ?? RANKING_WEIGHTS,
      ),
    );
  }
  return out;
}
