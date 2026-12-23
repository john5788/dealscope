// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranking listings for one user (design §11): gathers each listing's inputs (comparables, marks,
// feedback, friend warnings, rules, market knowledge) and calls the pure rank().
import type { Database } from "bun:sqlite";
import { loadCatalog } from "../db/repo/catalog.ts";
import { factualReasonsFor, userFeedbackFor } from "../db/repo/feedback.ts";
import { getListings, listingObservations, rawJsonFor } from "../db/repo/listings.ts";
import { visibleModelNotes, visibleObservations } from "../db/repo/market.ts";
import { getMarks } from "../db/repo/marks.ts";
import { acceptedRules } from "../db/repo/preferences.ts";
import { buyingOf, isAuctionOnly } from "../domain/buying.ts";
import { isOutlier } from "../domain/estimate.ts";
import { friendWarnings } from "../domain/feedback.ts";
import { impossibleCombos, pricedToGo, scamWarnings } from "../domain/market.ts";
import type { MatchLevel } from "../domain/matching.ts";
import { RANKING_WEIGHTS, type RankingWeights, rank, type Score } from "../domain/ranking.ts";
import { forTheSearched } from "../domain/text.ts";
import { type Comparables, comparables, conditionGroup } from "./comps.ts";
import { viewsFor } from "./listing-facts.ts";

export interface RankContext {
  /** The search's words; null in a want's view. */
  query: string | null;
  /** Each listing's level for the want being viewed. */
  wantLevels?: ReadonlyMap<number, { level: MatchLevel; reasons: readonly string[] }>;
  /** Listings you said are the wrong product for the search being viewed. */
  wrongHere?: ReadonlySet<number>;
  now: string;
  weights?: RankingWeights;
}

export function scoreListings(
  db: Database,
  userId: number,
  listingIds: readonly number[],
  ctx: RankContext,
): Map<number, Score> {
  const catalog = loadCatalog(db);
  const views = viewsFor(db, userId, listingIds, catalog);
  const listings = getListings(db, listingIds);
  const raws = rawJsonFor(db, listingIds);
  const marks = getMarks(db, userId, listingIds);
  const feedback = userFeedbackFor(db, userId, listingIds);
  const factual = factualReasonsFor(db, listingIds);
  const rules = acceptedRules(db, userId);
  const prices = new Map(
    listingIds.map((id) => {
      const obs = listingObservations(db, id);
      return [
        id,
        {
          current: obs.at(-1)?.price ?? null,
          first: obs.find((o) => o.price !== null)?.price ?? null,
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
  // Accessories and auctions' current bids would skew what the others are compared with.
  const accessory = (id: number) =>
    !!views.get(id)?.flags.includes("accessory") ||
    (!!ctx.query && forTheSearched(ctx.query, listings.get(id)?.title ?? "") !== null);
  const peerPrices = listingIds
    .filter((id) => !accessory(id) && !auction.has(id))
    .map((id) => prices.get(id)?.current)
    .filter((p): p is number => typeof p === "number");

  const compsCache = new Map<string, Comparables | null>();
  const out = new Map<number, Score>();
  for (const id of listingIds) {
    const v = views.get(id);
    const l = listings.get(id);
    if (!v || !l) continue;
    const model = v.modelId === null ? null : catalog.models.find((m) => m.id === v.modelId);
    let comps: Comparables | null = null;
    let notes: ReturnType<typeof visibleModelNotes> = [];
    let obs: ReturnType<typeof visibleObservations> = [];
    if (model) {
      const axes = new Set(model.axes.map((a) => a.axis));
      const constraints = Object.fromEntries(Object.entries(v.axes).filter(([a]) => axes.has(a)));
      const cond = conditionGroup(l.condition);
      const key = JSON.stringify([model.id, constraints, cond]);
      if (!compsCache.has(key)) {
        compsCache.set(
          key,
          comparables(db, userId, { modelId: model.id, constraints, condition: cond }, ctx.now),
        );
      }
      comps = compsCache.get(key) ?? null;
      notes = visibleModelNotes(db, userId, { modelIds: [model.id] });
      obs = visibleObservations(db, userId, { modelIds: [model.id] });
    }
    const price = prices.get(id)?.current ?? null;
    const range = comps?.range ?? null;
    const est = comps?.estimate ?? null;
    const comparable = range
      ? {
          median: range.median,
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
            median: est.value,
            low: est.low,
            high: est.high,
            count: est.count,
            label: "the estimated sale price",
          }
        : null;
    const fb = feedback.get(id);
    const mark = marks.get(id);
    out.set(
      id,
      rank(
        {
          query: ctx.query,
          title: l.title,
          price,
          shipping: null,
          condition: l.condition,
          firstPrice: prices.get(id)?.first ?? null,
          comparable,
          peerPrices: peerPrices.filter((p) => p !== price),
          outlier:
            price !== null &&
            comparable !== null &&
            isOutlier(price, comparable, comps?.bounds.low ?? null),
          flags: v.flags,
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
          auction: auction.has(id) ? { hoursLeft: auction.get(id) ?? null } : null,
          rules,
          scam: scamWarnings({ title: l.title, price, source: l.source }, notes),
          retail: comps?.bounds.retail ?? null,
          pricedToGo: pricedToGo(price, obs, ctx.now),
          impossible: impossibleCombos(v.axes, notes),
        },
        ctx.weights ?? RANKING_WEIGHTS,
      ),
    );
  }
  return out;
}
