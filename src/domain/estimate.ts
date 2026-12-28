// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables and the estimated sale price (design §8): pure functions over price points.
// Every number says which kind it is, how many points it rests on and how old they are.

/** Points a comparable needs before it's used (design §8.1). */
export const MIN_POINTS = 5;
/** Market observations lose half their weight every 60 days (build plan open question 7). */
export const HALF_LIFE_DAYS = 60;
/** ...and drop out once older than this. */
export const STALE_AFTER_DAYS = 240;
/** Asking prices younger than this count fully; older ones fade (design §8.2). */
export const FRESH_ASKING_DAYS = 30;
/** Sales the instance needs before its calibration factor is used: one sale isn't a pattern. */
export const MIN_CALIBRATION_SALES = MIN_POINTS;
/** Sales a category needs before it gets its own calibration factor. */
export const CATEGORY_SPLIT_AT = 20;
/** The gap assumed between asking and accepted prices until there's data. */
export const DEFAULT_OFFER_GAP = 0.1;

export type RealSource = "local_sold" | "reported_sold";
export type RangeSource = RealSource | "estimated";
export type Confidence = "high" | "medium" | "low";

export interface CompPoint {
  source: RealSource;
  price: number;
  /** Before ageing: 1 for a plain sale, more for stronger evidence. */
  weight: number;
  /** How many sales it stands for ("14 sold, median $540" is 14). Default 1. */
  n?: number;
  ageDays: number;
}

export function ageWeight(ageDays: number): number {
  if (ageDays > STALE_AFTER_DAYS) return 0;
  return 0.5 ** (Math.max(0, ageDays) / HALF_LIFE_DAYS);
}

/** A weighted quantile; where the cumulative weight lands exactly on a boundary, the two values average. */
export function weightedQuantile(
  values: readonly { value: number; weight: number }[],
  q: number,
): number {
  const vs = values.filter((v) => v.weight > 0).sort((a, b) => a.value - b.value);
  if (vs.length === 0) return Number.NaN;
  const total = vs.reduce((a, v) => a + v.weight, 0);
  const target = q * total;
  let cum = 0;
  for (let i = 0; i < vs.length; i++) {
    cum += (vs[i] as { weight: number }).weight;
    const here = (vs[i] as { value: number }).value;
    if (Math.abs(cum - target) < 1e-9 && i + 1 < vs.length)
      return (here + (vs[i + 1] as { value: number }).value) / 2;
    if (cum > target) return here;
  }
  return (vs.at(-1) as { value: number }).value;
}

export interface Range {
  /** The typical price: the median of real sales, or for an estimate the estimate itself. */
  typical: number;
  low: number;
  high: number;
  /** Data points behind it. */
  count: number;
  /** Median age of the points, in days. */
  ageDays: number;
  /** An estimate's second-cheapest asking price, for judging a low price on few of them (isOutlier). */
  secondLow?: number;
}

export interface ChosenRange extends Range {
  source: RangeSource;
  /** The product line's name when the product alone had too little data; null when it's its own. */
  line: string | null;
  confidence: Confidence;
  note: string;
}

function rangeOf(points: readonly CompPoint[]): Range {
  const weighted = points.map((p) => ({
    value: p.price,
    weight: p.weight * ageWeight(p.ageDays) * (p.n ?? 1),
  }));
  const ages = points.map((p) => ({ value: p.ageDays, weight: 1 }));
  return {
    typical: Math.round(weightedQuantile(weighted, 0.5)),
    low: Math.min(...points.map((p) => p.price)),
    high: Math.max(...points.map((p) => p.price)),
    count: points.reduce((a, p) => a + (p.n ?? 1), 0),
    ageDays: Math.round(weightedQuantile(ages, 0.5)),
  };
}

const countOf = (points: readonly CompPoint[]) => points.reduce((a, p) => a + (p.n ?? 1), 0);

const SOURCE_LABEL: Record<RangeSource, string> = {
  local_sold: "local sales",
  reported_sold: "reported sales",
  estimated: "the estimated sale price",
};

type EstimateFor = Range & { confidence?: Confidence };

/** One level to price at: the product itself, or its whole line. */
export interface RangeLevel {
  points: readonly CompPoint[];
  estimate: EstimateFor | null;
}

/**
 * The comparable range (design §8.1): the strongest source with enough points, for the product
 * itself; when it's thin, the same for its whole line, saying so, at lower confidence.
 */
export function chooseRange(
  product: RangeLevel,
  line: (RangeLevel & { name: string }) | null = null,
): ChosenRange | null {
  const own = product.points.filter((p) => ageWeight(p.ageDays) > 0);
  const exact = countOf(own);
  const levels = [
    { ...product, points: own, name: null as string | null },
    ...(line ? [{ ...line, points: line.points.filter((p) => ageWeight(p.ageDays) > 0) }] : []),
  ];
  for (const level of levels) {
    const wide = level.name !== null;
    for (const source of ["local_sold", "reported_sold"] as const) {
      const pts = level.points.filter((p) => p.source === source);
      if (countOf(pts) >= MIN_POINTS) {
        const r = rangeOf(pts);
        const confidence: Confidence = wide ? "low" : r.count >= 10 ? "high" : "medium";
        return finish({ ...r, source }, level.name, confidence, exact);
      }
    }
    const est = level.estimate;
    if (est && est.count >= MIN_POINTS) {
      return finish(
        { ...est, source: "estimated" },
        level.name,
        wide ? "low" : (est.confidence ?? "medium"),
        exact,
      );
    }
  }
  return null;
}

function finish(
  r: Range & { source: RangeSource },
  line: string | null,
  confidence: Confidence,
  exact: number,
): ChosenRange {
  const base = `${r.count} ${r.source === "estimated" ? "asking prices" : SOURCE_LABEL[r.source]}`;
  const note = line
    ? `based on all ${line} products (${base}); only ${exact} ${exact === 1 ? "sale" : "sales"} of this one`
    : `from ${SOURCE_LABEL[r.source]} (${base})`;
  return { ...r, line, confidence, note };
}

/** Aggregates of live asking prices: the only form an eBay search's are cached in (design §7.7). */
export interface AskingSummary {
  count: number;
  /** The prices kept: none under the first or over the second (cleanAsking). */
  kept: { from: number; to: number };
  median: number;
  low: number;
  /** The second-cheapest price: the cheapest can be the very listing being judged. */
  secondLow: number;
  high: number;
  /** Freshness-weighted percentiles. */
  p25: number;
  p32: number;
  p40: number;
}

/**
 * An asking price under this share of the median is left out: a placeholder ($9.99), an accessory
 * that read as the product, or a broken unit. As a score treats a price far under a search's others.
 * One over the median divided by it is left out too: a kit or bundle that read as the product.
 */
export const ASKING_FLOOR_SHARE = 0.3;

/**
 * The asking prices an estimate keeps: none under ASKING_FLOOR_SHARE of the median (a placeholder,
 * an accessory, a broken unit) or over the median divided by it (a kit or bundle that read as the
 * product). The same share both ways.
 */
export function cleanAsking<T extends Filling>(
  all: readonly T[],
  room = Number.POSITIVE_INFINITY,
): T[] {
  const span = keptSpan(all, room);
  return span ? all.filter((a) => a.price >= span.from && a.price <= span.to) : [];
}

function keptSpan(all: readonly Filling[], room: number): { from: number; to: number } | null {
  if (all.length === 0) return null;
  const middle = weightedQuantile(
    weigh(all, room, () => 1),
    0.5,
  );
  const cents = (n: number) => Math.round(n * 100) / 100;
  return { from: cents(middle * ASKING_FLOOR_SHARE), to: cents(middle / ASKING_FLOOR_SHARE) };
}

/** An asking price; `fills` marks an eBay search's, which only fill up a short live market. */
interface Filling {
  price: number;
  fills?: boolean;
}
type Aged = Filling & { ageDays: number | null };

/** For each listing the live market is short, eBay's prices count as this many. */
export const FILL_PER_MISSING = 2.5;

/**
 * How many listings an eBay search's prices may count as together, beside `market` live ones where
 * `enough` stand on their own. Counted in full, forty eBay prices would outvote nine live listings
 * and all vanish at the tenth, and the estimate would jump; counted as just the missing ones, two
 * live listings would outweigh eighty. In between, a tenth listing moves an estimate about as much
 * as any other, and the first few hardly move one that rests on many prices.
 */
export function fillRoom(market: number, enough: number): number {
  return market === 0 ? Number.POSITIVE_INFINITY : Math.max(0, enough - market) * FILL_PER_MISSING;
}

const fresh = (a: Aged) =>
  a.ageDays === null || a.ageDays <= FRESH_ASKING_DAYS
    ? 1
    : 0.5 ** ((a.ageDays - FRESH_ASKING_DAYS) / FRESH_ASKING_DAYS);

const fillTotal = <T extends Filling>(all: readonly T[], weight: (a: T) => number) =>
  all.reduce((sum, a) => sum + (a.fills ? weight(a) : 0), 0);

/**
 * Prices with their weights, the filling ones scaled down to `room` together. Scaled after their
 * age is counted: most eBay listings are months old and count for little already.
 */
function weigh<T extends Filling>(
  all: readonly T[],
  room: number,
  weight: (a: T) => number,
): { value: number; weight: number }[] {
  const total = fillTotal(all, weight);
  const share = total > room ? room / total : 1;
  return all.map((a) => ({ value: a.price, weight: weight(a) * (a.fills ? share : 1) }));
}

/** How many listings the filling prices were scaled down to, or null when they count in full. */
export function filledAs(asks: readonly Aged[], room: number): number | null {
  return fillTotal(asks, fresh) > room ? room : null;
}

/** What asking prices come to, the filling ones counting as at most `room` listings together. */
export function askingSummary(
  all: readonly Aged[],
  room = Number.POSITIVE_INFINITY,
): AskingSummary | null {
  const kept = keptSpan(all, room);
  const asks = cleanAsking(all, room);
  if (!kept || asks.length === 0) return null;
  const w = weigh(asks, room, fresh);
  const plain = weigh(asks, room, () => 1);
  const prices = asks.map((a) => a.price).sort((a, b) => a - b);
  const low = prices[0] as number;
  return {
    count: asks.length,
    kept,
    median: Math.round(weightedQuantile(plain, 0.5)),
    low,
    secondLow: prices[1] ?? low,
    high: prices.at(-1) as number,
    p25: Math.round(weightedQuantile(w, 0.25)),
    p32: Math.round(weightedQuantile(w, 0.32)),
    p40: Math.round(weightedQuantile(w, 0.4)),
  };
}

export interface Calibration {
  factor: number;
  /** Sales it was learned from. */
  points: number;
  calibrated: boolean;
}

export interface Bounds {
  /** The retail price: a ceiling. */
  retail?: number;
  /** The trade-in value: a floor. */
  tradeIn?: number;
  /** Reported lows and highs ("sells as low as $120"). */
  low?: number;
  high?: number;
}

export interface Estimate extends Range {
  value: number;
  confidence: Confidence;
  basis: string;
}

/**
 * Where an estimate's asking prices came from (design §8.2): live listings Dealscope found on any
 * marketplace, and when those were too few, an eBay search's.
 */
export interface AskingFrom {
  market: number;
  ebay: number;
  /** How many listings eBay's prices were scaled down to together; absent when they count in full. */
  ebayCountsAs?: number;
}

function askingFromText(f: AskingFrom): string {
  const market = `${f.market} live ${f.market === 1 ? "listing" : "listings"} on the marketplaces`;
  const ebay = `${f.ebay} eBay asking ${f.ebay === 1 ? "price" : "prices"}`;
  if (f.ebay === 0) return market;
  if (f.market === 0) return ebay;
  return f.ebayCountsAs === undefined
    ? `${market} and ${ebay} from a search to add to them`
    : `${market} and ${ebay} from a search, counted as ${f.ebayCountsAs} listings`;
}

/**
 * The estimated sale price (design §8.2): the lower part of the asking range (about the 32nd
 * percentile, weighted to fresh listings) times the calibration factor, within the bounds.
 */
export function estimateFromAsking(
  s: AskingSummary | null,
  cal: Calibration,
  bounds: Bounds,
  from: AskingFrom = { market: 0, ebay: s?.count ?? 0 },
): Estimate | null {
  if (!s || s.count < MIN_POINTS) return null;
  const f = cal.factor;
  let value = Math.round(s.p32 * f);
  let low = Math.round(s.p25 * f);
  let high = Math.round(Math.max(s.p40, s.median) * f);
  if (bounds.retail !== undefined) {
    value = Math.min(value, bounds.retail);
    high = Math.min(high, bounds.retail);
    low = Math.min(low, bounds.retail);
  }
  if (bounds.low !== undefined) low = Math.min(low, bounds.low);
  if (bounds.tradeIn !== undefined) {
    value = Math.max(value, bounds.tradeIn);
    low = Math.max(low, Math.min(bounds.tradeIn, value));
  }
  const confidence: Confidence = !cal.calibrated
    ? "low"
    : s.count >= 20 && cal.points >= CATEGORY_SPLIT_AT
      ? "high"
      : "medium";
  const uncalibrated =
    cal.points > 0
      ? `uncalibrated: ${cal.points} ${cal.points === 1 ? "sale" : "sales"} so far, ${MIN_CALIBRATION_SALES} needed`
      : "uncalibrated: no sales recorded yet";
  const basis = `${askingFromText(from)}, ${cal.calibrated ? `calibration from ${cal.points} sales` : uncalibrated}`;
  const secondLow = Math.round(s.secondLow * f);
  return {
    value,
    typical: value,
    low,
    high,
    count: s.count,
    ageDays: 0,
    secondLow,
    confidence,
    basis,
  };
}

export interface CalibrationPair {
  soldMedian: number;
  askingMedian: number;
  points: number;
  category: string;
}

/**
 * One factor for the instance (design §8.2 step 3): the sales-weighted median of sold ÷ asking
 * across models; split by category once a category has CATEGORY_SPLIT_AT sales.
 */
export function calibrationFrom(pairs: readonly CalibrationPair[]): {
  all: { factor: number; points: number };
  byCategory: Record<string, { factor: number; points: number }>;
} {
  const fit = (ps: readonly CalibrationPair[]) => {
    const points = ps.reduce((a, p) => a + p.points, 0);
    if (points === 0) return { factor: 1, points: 0 };
    const f = weightedQuantile(
      ps
        .filter((p) => p.askingMedian > 0)
        .map((p) => ({ value: p.soldMedian / p.askingMedian, weight: p.points })),
      0.5,
    );
    return { factor: Math.round(f * 1000) / 1000, points };
  };
  const byCategory: Record<string, { factor: number; points: number }> = {};
  for (const cat of new Set(pairs.map((p) => p.category))) {
    const ps = pairs.filter((p) => p.category === cat);
    const fitted = fit(ps);
    if (fitted.points >= CATEGORY_SPLIT_AT) byCategory[cat] = fitted;
  }
  return { all: fit(pairs), byCategory };
}

export interface OfferGap {
  gap: number;
  points: number;
  /** False when it's the default, not learned. */
  typical: boolean;
}

/** The usual gap between asking and accepted prices, from at least three examples. */
export function offerGap(gaps: readonly number[]): OfferGap {
  const valid = gaps.filter((g) => g > 0 && g < 0.9);
  if (valid.length < 3) return { gap: DEFAULT_OFFER_GAP, points: valid.length, typical: false };
  const g = weightedQuantile(
    valid.map((value) => ({ value, weight: 1 })),
    0.5,
  );
  return { gap: Math.round(g * 100) / 100, points: valid.length, typical: true };
}

/**
 * An offer rounded the way people say prices: to $5, or to $1 under $100 ("$22", not "$25" for a
 * $25 listing). Rounding never lands at or above asking: then it's cut to the cent.
 */
function roundOffer(n: number, asking: number): number {
  const step = n < 100 ? 1 : 5;
  const r = Math.round(n / step) * step;
  return r < asking && r > 0 ? r : Math.floor(n * 100) / 100;
}
const pct = (g: number) => `${Math.round(g * 100)}%`;

/**
 * An opening offer (design §8.3): the usual discount off asking, no higher than the comparable. The
 * comparable is one product's price with shipping, so it's taken as many times as the listing has
 * the product (`units`, when that's not once), less the shipping, which is paid on top of an offer.
 * None when the shipping alone costs that much.
 */
export function suggestOffer(input: {
  listPrice: number;
  comparable: number | null;
  gap: OfferGap;
  shipping?: number | null;
  units?: { listing: number; product: number } | null;
}): { offer: number; reason: string } | null {
  const shipping = input.shipping ?? 0;
  const { units } = input;
  const worth =
    input.comparable === null
      ? Number.POSITIVE_INFINITY
      : input.comparable * (units ? units.listing / units.product : 1) - shipping;
  if (worth <= 0) return null;
  const offAsking = input.listPrice * (1 - input.gap.gap);
  const offer = roundOffer(Math.min(offAsking, worth), input.listPrice);
  const how = input.gap.typical
    ? `these usually go about ${pct(input.gap.gap)} under asking`
    : `with no offer data yet, assuming a typical ${pct(input.gap.gap)} under asking`;
  const each = !units ? "" : units.product === 1 ? " each" : ` for ${units.product}`;
  const sold =
    input.comparable === null ? "" : `, and sell around $${Math.round(input.comparable)}${each}`;
  const count = units ? ` for ${units.listing}` : "";
  const ship = shipping > 0 ? ` plus $${Math.round(shipping)} shipping` : "";
  return {
    offer,
    reason: `listed at $${Math.round(input.listPrice)}${count}${ship}; ${how}${sold}: offer about $${Number.isInteger(offer) ? offer : offer.toFixed(2)}`,
  };
}

/** Another seller asking within this share of a price makes it a market price, not an outlier. */
export const PEER_PRICE_SHARE = 0.15;

/**
 * Whether another live listing of the product asks about the same (within PEER_PRICE_SHARE): then
 * a low price is what the market asks, not a possible scam, however far under the range it is. The
 * same title at the same price is likely the same seller posting twice, so it doesn't count.
 */
export function pricedLikeOthers(
  others: readonly { listingId: number; price: number; title: string }[],
  self: { listingId: number; price: number; title: string },
): boolean {
  const title = self.title.trim().toLowerCase();
  return others.some(
    (o) =>
      o.listingId !== self.listingId &&
      !(o.price === self.price && o.title.trim().toLowerCase() === title) &&
      // Of the higher of the two, so two listings vouch for each other or neither does.
      Math.abs(o.price - self.price) <= PEER_PRICE_SHARE * Math.max(o.price, self.price),
  );
}

/**
 * From fewer asking prices than this, the estimate's low end isn't solid enough to call a listing a
 * possible scam by: one of five being a 2-pack moves it. The second-cheapest price is used instead.
 */
export const OUTLIER_MIN_ASKING = 10;

/**
 * Far below the comparable range: a possible scam or broken unit, unless a reported low covers it.
 * With few asking prices behind an estimate (OUTLIER_MIN_ASKING), it has to be far below the
 * second-cheapest of them: how many an eBay search finds goes up and down by one or two, and the
 * warning shouldn't come and go with it. Not the cheapest, which can be this listing itself.
 */
export function isOutlier(
  price: number,
  range: Pick<Range, "low" | "count" | "secondLow"> & { source: RangeSource },
  reportedLow: number | null,
): boolean {
  if (reportedLow !== null && price >= reportedLow) return false;
  const few = range.source === "estimated" && range.count < OUTLIER_MIN_ASKING;
  return price < 0.7 * (few ? Math.min(range.low, range.secondLow ?? 0) : range.low);
}
