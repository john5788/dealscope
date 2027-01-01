// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranking (design §11): one pure function. A base deal score (0–100) from relevance, price
// against comparables, condition and shipping, then adjustments from your marks, feedback,
// friends, wants, rules and market knowledge. Every point comes with a reason.

import { priceChange } from "./derive.ts";
import {
  type FactualReason,
  isFactual,
  type PreferenceRule,
  REASON_LABELS,
  warningTexts,
} from "./feedback.ts";
import type { MatchLevel } from "./matching.ts";
import { CHEAP, type PeerPrices } from "./peers.ts";
import {
  checkTitle,
  forTheSearched,
  offeredFree,
  readSearch,
  type SearchReading,
  titleSimilarity,
} from "./text.ts";

/** Starting values, to be tuned with use. The version changes whenever a weight does. */
export const RANKING_WEIGHTS = {
  version: 10,
  relevance: 20,
  relevanceWithoutQuery: 15,
  priceNeutral: 25,
  priceSpan: 50,
  noPrice: 10,
  outlierPrice: 10,
  /**
   * Without a comparable, a price under this share of the search's typical one is treated like an
   * outlier: a placeholder ($1), another item, a scam or a broken unit. Where the prices vary a lot,
   * it's called one only when it's also far below the cheaper ones (usualLow).
   */
  peerOutlierShare: 0.3,
  /**
   * A low price only counts as much as Dealscope knows what the item is: "one of these products"
   * gets this share of the price's swing from neutral. A known product gets all of it; an unknown
   * one, in a search, the share its title matches the search, and none in a want.
   */
  candidatesPriceShare: 0.5,
  /**
   * "One of these products" priced under this share of the cheapest of them is more likely another
   * item (a charger, a part) than a bargain: its price isn't credited. As a known product's range
   * calls a possible scam (estimate.ts isOutlier), without calling it one.
   */
  candidatesFloorShare: 0.7,
  /**
   * Where a search brought two kinds of things (consoles and games), this share of the price counts next to
   * the dearer's, for what's surely one of those, and less the less likely it is.
   */
  variedPriceShare: 0.8,
  /** ...and this share over their typical price: a dearer one is often a better one. */
  variedOverShare: 0.4,
  /** A part named in the title is cheap next to the item under this share of its price. */
  partShare: 0.5,
  /** What a part's low price earns: nothing. */
  partPrice: 0,
  conditionNew: 8,
  conditionUsed: 4,
  freeShipping: 5,
  accessoryPenalty: -70,
  accessoryCap: 30,
  modelMismatchPenalty: -65,
  modelMismatchCap: 35,
  /** The title doesn't give the model number searched for ("Garmin Fenix" for "fenix 8"). */
  modelNotStated: -20,
  /** The title doesn't give the size searched for ("M18 battery" for "m18 6ah"). */
  sizeNotStated: -8,
  /**
   * The title leaves out only the maker or line searched for ("4070 12GB Gaming PC" for "rtx 4070"). The cap
   * keeps a cheap one below those that say everything; the model number, when that's missing too, costs more
   * and counts instead.
   */
  nameNotStated: -10,
  nameNotStatedCap: 40,
  priceDropMax: 12,
  priceDropFull: 0.2,
  tooMuch: -35,
  targetMet: 15,
  passed: -50,
  thumbsUp: 10,
  /** The least a 👎 of yours costs: reasons that cost less are topped up to this. */
  thumbsDown: -40,
  /** "Wrong product for this search": in that search only. */
  wrongProduct: -40,
  /** ...and its score stays at most this, so it sorts below everything not marked. */
  wrongProductCap: 0,
  badState: -30,
  scam: -60,
  friendEach: -5,
  friendCap: -15,
  agentUp: 6,
  agentDown: -15,
  agentFactor: 0.5,
  wantMatch: 10,
  wantLikely: 3,
  wantMismatch: -30,
  scamPattern: -40,
  nearRetail: -20,
  nearRetailShare: 0.95,
  pricedToGo: 5,
  /**
   * An auction's bid counts toward its price score over its last this-many hours, rising from not
   * at all to fully at the end: far out, the bid says little about what it'll sell for.
   */
  auctionRampHours: 24,
} as const;

export type RankingWeights = { [K in keyof typeof RANKING_WEIGHTS]: number };

export interface FeedbackView {
  vote: 1 | -1 | null;
  reasons: readonly string[];
  note?: string | null;
}

export interface RankInput {
  /** The search's words; null in a want's view. */
  query: string | null;
  title: string;
  price: number | null;
  shipping: number | null;
  condition: string | null;
  firstPrice: number | null;
  /**
   * What Dealscope knows the item is: a product, one of several ("candidates"), or nothing.
   * It decides how much the price counts (candidatesPriceShare).
   */
  identity: "product" | "candidates" | "unknown";
  /**
   * How many the listing is against how many the product is, when they differ ("2 Pack" of a
   * single): its price is judged per one of the product.
   */
  units?: { listing: number; product: number };
  /** What a want is for (its products' names): in its view, relevance is the best title match. */
  relevanceQueries?: readonly string[];
  /** The comparable range in use (design §8), or null. */
  comparable: { typical: number; low: number; high: number; count: number; label: string } | null;
  /**
   * eBay's asking prices for its product are being fetched now, and it's judged without them: on
   * the other results, or on an estimate from a few listings.
   */
  pricesLoading?: boolean;
  /** Other results' prices (accessories, wanted ads and $0 left out), for when there are no comparables. */
  peerPrices: readonly number[];
  /** What the results say those prices are of (see readPrices); without it, their middle is compared with. */
  peers?: PeerPrices | null;
  outlier: boolean;
  /** An accessory, and just what was searched for: a case in a search for "iphone 15 case". */
  searchedFor?: boolean;
  /** What the search is for, as the results' titles teach (see readSearch). */
  search?: SearchReading | null;
  /** Classification flags in your view (accessory, …). */
  flags: readonly string[];
  /** Condition signals on the listing. */
  signals: readonly string[];
  mark: { verdict: "saved" | "passed" | "bought" | null; targetPrice: number | null } | null;
  mine: FeedbackView | null;
  agent: FeedbackView | null;
  friends: Partial<Record<FactualReason, number>>;
  want: { level: MatchLevel; reasons: readonly string[] } | null;
  /** You said it's the wrong product for the search being viewed. */
  wrongHere: boolean;
  /** Who said so: you, or your assistant. */
  wrongHereBy?: "user" | "agent" | undefined;
  /**
   * Only an auction (no Buy It Now): its price is the current bid. Price drops, targets and retail
   * don't apply, and the bid counts toward the price score only near the end (auctionRampHours).
   * hoursLeft is null when the end isn't known: the bid then doesn't count.
   */
  auction: { hoursLeft: number | null } | null;
  rules: readonly { rule: PreferenceRule; text: string }[];
  /** Warnings from scam-pattern notes. */
  scam: readonly string[];
  retail: number | null;
  pricedToGo: string | null;
}

/** One contribution to a score, with its points: what the score tooltip lists. */
export interface ScorePart {
  label: string;
  points: number;
  /** Base deal score (0–100) or an adjustment on top of it. */
  kind: "base" | "adjustment";
}

export interface Score {
  value: number;
  base: number;
  reasons: string[];
  warnings: string[];
  /** How the score was reached: every contribution with its points, in order. */
  parts: ScorePart[];
  /** The comparable price it was judged against, when there was one (shown for auctions). */
  typical?: { price: number; label: string };
  /** eBay's prices for its product are still being fetched, so the score may change. */
  pricesLoading?: boolean;
  /** Dealscope itself warns of a scam: priced far below its product's range, or a scam pattern. */
  possibleScam?: boolean;
}

/**
 * Order by the score before rounding: its parts add up to it. A listing $115 under its comparable
 * (59.8) ranks above one $130 under the other results' middle (59.6), though both show 60.
 */
export function byExactScore(
  a: { parts: readonly ScorePart[] },
  b: { parts: readonly ScorePart[] },
) {
  const sum = (x: { parts: readonly ScorePart[] }) => x.parts.reduce((t, p) => t + p.points, 0);
  return sum(b) - sum(a);
}

/** How much an auction's bid counts toward its price score: 0 far out, 1 at the end. */
export function auctionPriceWeight(hoursLeft: number | null, rampHours: number): number {
  if (hoursLeft === null || rampHours <= 0) return hoursLeft !== null && hoursLeft <= 0 ? 1 : 0;
  return clamp((rampHours - hoursLeft) / rampHours, 0, 1);
}

const hoursText = (h: number) =>
  h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${Math.round(h)}h`;

const BAD_STATES = ["damaged", "for_parts", "bad_condition"] as const;
const money = (n: number) => `$${Math.round(n)}`;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** Fewer prices than this don't show how much they vary. */
const SPREAD_MIN_PRICES = 8;
/** How many times the middle half's spread below its low end a price must be to stand out. */
const SPREAD_REACH = 1.5;

/**
 * Below this, a price stands out from a search's others: the usual test for outliers (one and a
 * half times the middle half's spread below its low end), on ratios, as prices go. Phones at $425
 * to $609 make $10 stand out; bikes at $95 to $500 don't make $50 stand out, only $1. Infinity when
 * there are too few to tell.
 */
export function usualLow(prices: readonly number[]): number {
  if (prices.length < SPREAD_MIN_PRICES) return Number.POSITIVE_INFINITY;
  const sorted = [...prices].sort((a, b) => a - b);
  const at = (share: number) => sorted[Math.floor(sorted.length * share)] as number;
  const low = at(0.25);
  return low / (at(0.75) / low) ** SPREAD_REACH;
}

export function rank(input: RankInput, w: RankingWeights = RANKING_WEIGHTS): Score {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const parts: ScorePart[] = [];

  // --- Base deal score.
  let base = 0;
  const addBase = (n: number, label: string) => {
    base += n;
    parts.push({ label, points: n, kind: "base" });
  };
  // An accessory by its phrasing (classification), or "for" what was searched even when the
  // catalog doesn't know the product yet ("band for fenix" in a search for "garmin fenix 8"). Not
  // when that accessory is what was searched for.
  const flagged = input.flags.includes("accessory");
  const forSearched = input.query && !flagged ? forTheSearched(input.query, input.title) : null;
  // Someone buying what was searched for: nothing is sold, and its price isn't an asking price.
  const wantedAd = input.flags.includes("wanted_ad");
  const accessory = !wantedAd && !input.searchedFor && (flagged || forSearched !== null);
  const matchWith = input.query
    ? [input.query]
    : input.relevanceQueries?.length
      ? input.relevanceQueries
      : null;
  let sim = 0;
  if (matchWith) {
    sim = Math.max(...matchWith.map((q) => titleSimilarity(q, input.title)));
    const match =
      sim >= 0.75
        ? "strong title match"
        : sim >= 0.45
          ? "reasonable title match"
          : "weak title match";
    const of = input.query ? "" : " with what the want is for";
    addBase(sim * w.relevance, `${match}${of} (${Math.round(sim * 100)}% of ${w.relevance})`);
    reasons.push(match);
  } else {
    addBase(w.relevanceWithoutQuery, "no search words to match");
  }
  // How much the price counts: all of it for a known product, some for one of several, and for an
  // unknown one as much as its title matches the search; nothing without a search (a want, your
  // saved listings), where the other listings are too mixed to compare with.
  const sure = wantedAd
    ? 0
    : input.identity === "product"
      ? 1
      : input.identity === "candidates"
        ? w.candidatesPriceShare
        : input.query
          ? sim
          : 0;

  // The price part: computed as for any listing, then for an auction blended with neutral by how
  // close it is to ending.
  let pricePoints = 0;
  const priceReasons: string[] = [];
  const priceWarnings: string[] = [];
  let typical: Score["typical"];
  const unknownYet = input.pricesLoading
    ? "eBay's prices for it are still loading"
    : "no comparables yet";
  if (input.price === null) {
    pricePoints = w.noPrice;
    priceWarnings.push("no price");
  } else if (sure === 0) {
    pricePoints = w.priceNeutral;
    priceReasons.push(
      wantedAd
        ? "not judged: a wanted ad's price isn't an asking price"
        : accessory
          ? "not judged: the product it's for says nothing about its price"
          : "not judged: the product isn't known",
    );
  } else {
    const shipped = input.price + (input.shipping ?? 0);
    const per = input.units ? input.units.product / input.units.listing : 1;
    const total = shipped * per;
    const what = input.units
      ? `${money(shipped)}${input.shipping ? " shipped" : ""} for ${input.units.listing}, ${money(total)} for ${input.units.product}, is `
      : input.shipping
        ? `shipped total ${money(total)} is `
        : "";
    if (input.comparable)
      typical = { price: input.comparable.typical, label: input.comparable.label };
    const against = input.comparable
      ? {
          price: input.comparable.typical,
          text: `${input.comparable.label} (${money(input.comparable.typical)}, ${input.comparable.count} points)`,
        }
      : input.peerPrices.length >= 2
        ? {
            price:
              input.peers?.typical ??
              ([...input.peerPrices].sort((a, b) => a - b)[
                Math.floor(input.peerPrices.length / 2)
              ] as number),
            text: null,
          }
        : null;
    const peer =
      input.comparable || accessory
        ? null
        : (input.peers?.kindOf(input.title, input.auction ? null : total) ?? null);
    // A low bid isn't a sign of a scam or a broken unit.
    if (input.outlier && !input.auction) {
      pricePoints = w.outlierPrice;
      // A multi-pack says what it was judged at per unit.
      const per = input.units ? ` (${what.replace(/, is $/, "")})` : "";
      priceWarnings.push(`far below the comparable range${per}: possible scam or broken unit`);
    } else if (
      input.identity === "candidates" &&
      input.comparable &&
      !input.auction &&
      total < w.candidatesFloorShare * input.comparable.low
    ) {
      pricePoints = w.outlierPrice;
      priceWarnings.push(
        `far below ${input.comparable.label} (the cheapest ${money(input.comparable.low)}): likely another item, a part or a broken unit`,
      );
    } else if (!input.comparable && !input.auction && shipped <= 1 && offeredFree(input.title)) {
      // Given away, and the title says so: no placeholder and no scam.
      pricePoints = w.priceNeutral + sure * (w.priceSpan - w.priceNeutral);
      priceReasons.push("free");
    } else if (
      against &&
      peer?.likely !== undefined &&
      (input.auction ||
        total >= w.peerOutlierShare * against.price ||
        total >= usualLow(input.peerPrices))
    ) {
      // One of the dearer kind, as far as that's likely, and otherwise another kind of item, whose price is
      // no deal next to theirs.
      const ratio = total / against.price;
      const full = clamp(w.priceNeutral + w.priceSpan * (1 - ratio), 0, w.priceSpan);
      const share = sure * (ratio < 1 ? w.variedPriceShare : w.variedOverShare);
      const asOne = w.priceNeutral + share * (full - w.priceNeutral);
      const other = input.auction ? w.priceNeutral : w.outlierPrice * Math.min(1, ratio / CHEAP);
      pricePoints = peer.likely * asOne + (1 - peer.likely) * other;
      priceReasons.push(
        peer.kind === "part"
          ? `not compared with the other results: the title says “${peer.item}”, which these sell for the item`
          : peer.kind === "cheaper"
            ? "priced and worded like the cheaper of these results: likely a part or another kind of item"
            : `compared with the other results: ${unknownYet}, counting ${Math.round(share * peer.likely * 100)}%: prices vary a lot, so as far as it's likely one of the dearer ones`,
      );
    } else if (against && peer?.kind === "part") {
      pricePoints =
        total < w.partShare * against.price && !input.auction ? w.partPrice : w.priceNeutral;
      priceReasons.push(
        `not compared with the other results: the title says “${peer.item}”, which these sell for the item`,
      );
    } else if (
      !input.comparable &&
      // An accessory costs less than what the others are: that's no sign of a scam.
      !accessory &&
      against &&
      !input.auction &&
      total < w.peerOutlierShare * against.price
    ) {
      pricePoints = w.outlierPrice;
      if (total < usualLow(input.peerPrices))
        priceWarnings.push(
          "far below the other results: a placeholder price, another item, a scam or a broken unit",
        );
      else
        priceReasons.push(
          "much cheaper than most of these results, whose prices vary a lot: maybe another kind of item",
        );
    } else if (against) {
      const ratio = total / against.price;
      const full = clamp(w.priceNeutral + w.priceSpan * (1 - ratio), 0, w.priceSpan);
      pricePoints = w.priceNeutral + sure * (full - w.priceNeutral);
      const counting =
        sure >= 1
          ? ""
          : input.identity === "candidates"
            ? `, counting ${Math.round(sure * 100)}%: one of several products`
            : `, counting ${Math.round(sure * 100)}%: as much as the title matches`;
      if (against.text) {
        const diff = against.price - total;
        priceReasons.push(
          `${what}${money(Math.abs(diff))} ${diff >= 0 ? "under" : "over"} ${against.text}${counting}${input.pricesLoading ? `; ${unknownYet}` : ""}`,
        );
      } else {
        priceReasons.push(`compared with the other results: ${unknownYet}${counting}`);
      }
    } else {
      pricePoints = w.priceNeutral;
      priceReasons.push(unknownYet);
    }
  }
  const priceLabel = priceWarnings[0] ?? priceReasons[0] ?? "price";
  if (input.auction) {
    const share = auctionPriceWeight(input.auction.hoursLeft, w.auctionRampHours);
    const left = input.auction.hoursLeft;
    addBase(
      w.priceNeutral + share * (pricePoints - w.priceNeutral),
      share === 0
        ? "price: neutral, an auction's bid doesn't count yet"
        : `price: ${priceLabel}, counting ${Math.round(share * 100)}% (auction)`,
    );
    if (share === 0) {
      reasons.push(
        left === null
          ? "an auction: the current bid isn't what it'll sell for"
          : `an auction ending in ${hoursText(left)}: the bid counts once it's under ${w.auctionRampHours}h`,
      );
    } else {
      reasons.push(
        left !== null && left <= 0
          ? "an auction that has ended: this was its last bid Dealscope saw"
          : `an auction ending in ${hoursText(left ?? 0)}: its bid counts for ${Math.round(share * 100)}%`,
      );
      reasons.push(...priceReasons);
      warnings.push(...priceWarnings);
    }
  } else {
    addBase(pricePoints, `price: ${priceLabel}`);
    reasons.push(...priceReasons);
    warnings.push(...priceWarnings);
  }

  const cond = input.condition ?? "";
  // New is new; open box and refurbished are used, as everywhere else.
  if (cond === "new") addBase(w.conditionNew, "condition: new");
  else if (cond === "used") addBase(w.conditionUsed, "condition: used");
  else if (cond === "open_box" || cond === "refurbished")
    addBase(w.conditionUsed, `condition: ${cond.replace("_", " ")} (used)`);
  if (input.shipping === 0) {
    addBase(w.freeShipping, "free shipping");
    reasons.push("free shipping");
  }
  // A penalty that also caps the base: the part is what it actually took away.
  const capBy = (penalty: number, cap: number, label: string) => {
    const before = base;
    base = Math.min(base + penalty, cap);
    parts.push({
      label: `${label} (${penalty ? `${penalty}, ` : ""}base at most ${cap})`,
      points: base - before,
      kind: "base",
    });
  };
  if (wantedAd) {
    const why = "a wanted ad: someone buying, not selling";
    capBy(w.accessoryPenalty, w.accessoryCap, why);
    reasons.push(why);
  }
  if (accessory) {
    const why = forSearched ? `an accessory: it's for “${forSearched}”` : "an accessory";
    capBy(w.accessoryPenalty, w.accessoryCap, why);
    reasons.push(why);
  }
  const check = input.query
    ? checkTitle(input.search ?? readSearch(input.query, []), input.title)
    : null;
  const mismatch = check?.mismatch ?? null;
  if (check && !mismatch) {
    // It may be the right one, but a title that says so ranks above one that doesn't.
    if (check.unstated.model) {
      addBase(w.modelNotStated, "model number not stated");
      reasons.push("model number not stated");
    }
    if (check.unstated.size) {
      addBase(w.sizeNotStated, "size not stated");
      reasons.push("size not stated");
    }
    if (check.missing) {
      const why = `the title doesn't say “${check.missing}”`;
      capBy(check.unstated.model ? 0 : w.nameNotStated, w.nameNotStatedCap, why);
      reasons.push(why);
    }
  }
  if (mismatch) {
    const why =
      mismatch.kind === "name"
        ? `a different product: the title doesn't say “${mismatch.name}”`
        : mismatch.kind === "size"
          ? `a different size: ${mismatch.other}, not ${mismatch.size}`
          : "a different model number";
    capBy(w.modelMismatchPenalty, w.modelMismatchCap, why);
    reasons.push(why);
  }
  const unclamped = base;
  base = clamp(base, 0, 100);
  if (base !== unclamped)
    parts.push({ label: "base kept within 0–100", points: base - unclamped, kind: "base" });

  // --- Adjustments.
  let adj = 0;
  const add = (n: number, reason: string) => {
    adj += n;
    reasons.push(reason);
    parts.push({ label: reason, points: n, kind: "adjustment" });
  };

  if (
    !input.auction &&
    input.price !== null &&
    input.firstPrice !== null &&
    priceChange(input.firstPrice, input.price) === "price_drop"
  ) {
    const drop = input.firstPrice - input.price;
    const pct = drop / input.firstPrice;
    add(
      Math.round(w.priceDropMax * Math.min(1, pct / w.priceDropFull)),
      `↓ ${money(drop)} (${Math.round(pct * 100)}%) since first seen`,
    );
  }

  const mine = input.mine;
  const mineReasons = mine?.reasons ?? [];
  // What your 👎's reasons cost on their own; a 👎 always costs at least w.thumbsDown.
  let reasonCost = 0;
  const addForReason = (n: number, reason: string) => {
    add(n, reason);
    reasonCost += Math.min(0, n);
  };
  const target = input.auction ? null : (input.mark?.targetPrice ?? null);
  const targetMet = target !== null && input.price !== null && input.price <= target;
  if (target !== null && input.price !== null) {
    if (targetMet) add(w.targetMet, `at or under your ${money(target)} target`);
    else if (mineReasons.includes("too_expensive"))
      addForReason(w.tooMuch, `above your ${money(target)} target`);
    else add(w.tooMuch, `above your ${money(target)} target`);
  } else if (mineReasons.includes("too_expensive")) {
    addForReason(w.tooMuch, "you said it's too expensive");
  }
  if (mineReasons.includes("not_interested")) addForReason(w.passed, "you passed on it");
  else if (input.mark?.verdict === "passed") add(w.passed, "you passed on it");
  if (mine?.vote === 1) add(w.thumbsUp, "you liked it");
  if (input.wrongHere)
    add(
      w.wrongProduct,
      input.wrongHereBy === "agent"
        ? "your assistant said it's the wrong product for this search"
        : "you said it's the wrong product for this search",
    );

  // Damaged, for parts or bad condition: from your feedback or a condition signal, counted once.
  for (const s of BAD_STATES) {
    if (mineReasons.includes(s)) addForReason(w.badState, REASON_LABELS[s]);
    else if (input.signals.includes(s)) add(w.badState, REASON_LABELS[s]);
  }
  if (mineReasons.includes("scam")) {
    addForReason(w.scam, "you flagged it as a scam");
    warnings.push("you flagged it as a scam");
  }
  // Every 👎 counts. A 👎 only for the price is answered once the price meets your target.
  const answered =
    targetMet && mineReasons.length > 0 && mineReasons.every((r) => r === "too_expensive");
  if (mine?.vote === -1 && !answered && reasonCost > w.thumbsDown)
    add(w.thumbsDown - reasonCost, "you gave it 👎");

  const friendCount = Object.values(input.friends).reduce((a, n) => a + (n ?? 0), 0);
  if (friendCount > 0) {
    const n = Math.max(w.friendCap, w.friendEach * friendCount);
    adj += n;
    const texts = warningTexts(input.friends);
    reasons.push(...texts);
    warnings.push(...texts);
    parts.push({ label: texts.join("; "), points: n, kind: "adjustment" });
  }

  // The assistant's feedback: like yours, at half weight, attributed.
  const agent = input.agent;
  if (agent) {
    const said = agent.note ? `Your assistant: ${agent.note}` : null;
    if (agent.vote === 1) add(w.agentUp, said ?? "your assistant liked it");
    if (agent.vote === -1) add(w.agentDown, said ?? "your assistant gave it 👎");
    for (const r of agent.reasons) {
      if (!isFactual(r)) continue;
      if ((BAD_STATES as readonly string[]).includes(r))
        add(w.badState * w.agentFactor, `Your assistant: ${REASON_LABELS[r]}`);
      if (r === "scam") {
        add(w.scam * w.agentFactor, "Your assistant: looks like a scam");
        warnings.push("Your assistant: looks like a scam");
      }
    }
  }

  if (input.want) {
    const why = input.want.reasons.length ? ` (${input.want.reasons.join(", ")})` : "";
    if (input.want.level === "match") add(w.wantMatch, `matches your want${why}`);
    else if (input.want.level === "likely") add(w.wantLikely, `likely matches your want${why}`);
    else add(w.wantMismatch, `doesn't match your want${why}`);
  }

  for (const { rule, text } of input.rules) {
    const hit =
      rule.kind === "signal"
        ? input.signals.includes(rule.signal)
        : input.flags.includes(rule.flag);
    if (hit) add(rule.adjust, text);
  }

  if (input.scam.length) {
    add(w.scamPattern, input.scam[0] as string);
    warnings.push(...input.scam);
  }
  if (
    !input.auction &&
    input.retail !== null &&
    input.price !== null &&
    input.price >= w.nearRetailShare * input.retail
  ) {
    add(w.nearRetail, `near the retail price (new is ${money(input.retail)})`);
  }
  if (input.pricedToGo) add(w.pricedToGo, input.pricedToGo);
  // Marked as not belonging in this search: below everything that isn't, whatever its price.
  if (input.wrongHere && base + adj > w.wrongProductCap) {
    const cut = w.wrongProductCap - (base + adj);
    adj += cut;
    parts.push({
      label: `wrong product for this search: kept at most ${w.wrongProductCap}`,
      points: cut,
      kind: "adjustment",
    });
  }

  return {
    value: Math.round(base + adj),
    base: Math.round(base),
    reasons,
    warnings,
    parts,
    ...(typical ? { typical } : {}),
    ...(input.pricesLoading ? { pricesLoading: true } : {}),
    ...((input.outlier && !input.auction) || input.scam.length ? { possibleScam: true } : {}),
  };
}
