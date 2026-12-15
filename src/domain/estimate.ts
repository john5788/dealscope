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
  /** The variant's known axis values. */
  axes: Record<string, string>;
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
  median: number;
  low: number;
  high: number;
  /** Data points behind it. */
  count: number;
  /** Median age of the points, in days. */
  ageDays: number;
}

export interface ChosenRange extends Range {
  source: RangeSource;
  /** Constraints left out to get enough data; empty when it's the variant's own. */
  dropped: string[];
  constraints: Record<string, string>;
  confidence: Confidence;
  note: string;
}

const matches = (axes: Record<string, string>, constraints: Record<string, string>) =>
  Object.entries(constraints).every(([a, v]) => axes[a] === v);

function rangeOf(points: readonly CompPoint[]): Range {
  const weighted = points.map((p) => ({
    value: p.price,
    weight: p.weight * ageWeight(p.ageDays) * (p.n ?? 1),
  }));
  const ages = points.map((p) => ({ value: p.ageDays, weight: 1 }));
  return {
    median: Math.round(weightedQuantile(weighted, 0.5)),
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

/**
 * The comparable range (design §8.1): the strongest source with enough points, for the variant
 * itself; when it's thin, constraints are dropped one at a time (the one whose removal adds the
 * most data first) and the range says so, at lower confidence.
 */
export function chooseRange(
  points: readonly CompPoint[],
  constraints: Record<string, string>,
  estimate: EstimateFor | null | ((constraints: Record<string, string>) => EstimateFor | null),
): ChosenRange | null {
  const live = points.filter((p) => ageWeight(p.ageDays) > 0);
  const estimateAt =
    typeof estimate === "function"
      ? estimate
      : (c: Record<string, string>) =>
          Object.keys(c).length === Object.keys(constraints).length ? estimate : null;
  let level = { ...constraints };
  const dropped: string[] = [];
  const exact = countOf(live.filter((p) => matches(p.axes, constraints)));
  for (;;) {
    const here = live.filter((p) => matches(p.axes, level));
    for (const source of ["local_sold", "reported_sold"] as const) {
      const pts = here.filter((p) => p.source === source);
      if (countOf(pts) >= MIN_POINTS) {
        const r = rangeOf(pts);
        const confidence: Confidence = dropped.length ? "low" : r.count >= 10 ? "high" : "medium";
        return finish({ ...r, source }, level, dropped, confidence, exact);
      }
    }
    const est = estimateAt(level);
    if (est && est.count >= MIN_POINTS) {
      return finish(
        { ...est, source: "estimated" },
        level,
        dropped,
        dropped.length ? "low" : (est.confidence ?? "medium"),
        exact,
      );
    }
    const axes = Object.keys(level);
    if (axes.length === 0) return null;
    // Drop the constraint whose removal adds the most points.
    const best = axes
      .map((a) => {
        const { [a]: _, ...rest } = level;
        return { axis: a, rest, n: countOf(live.filter((p) => matches(p.axes, rest))) };
      })
      .sort((x, y) => y.n - x.n || x.axis.localeCompare(y.axis))[0] as {
      axis: string;
      rest: Record<string, string>;
    };
    level = best.rest;
    dropped.push(best.axis);
  }
}

function finish(
  r: Range & { source: RangeSource },
  constraints: Record<string, string>,
  dropped: string[],
  confidence: Confidence,
  exact: number,
): ChosenRange {
  const base = `${r.count} ${r.source === "estimated" ? "eBay asking prices" : SOURCE_LABEL[r.source]}`;
  const kept = Object.values(constraints);
  const note = dropped.length
    ? `range based on ${kept.length ? kept.join(" ") : "the model"}, all ${dropped.join(" and ")} values (${base}); only ${exact} for the exact variant`
    : `from ${SOURCE_LABEL[r.source]} (${base})`;
  return { ...r, dropped: [...dropped], constraints, confidence, note };
}

/** Aggregates of live eBay asking prices: the only form they're cached in (design §7.7). */
export interface AskingSummary {
  count: number;
  median: number;
  low: number;
  high: number;
  /** Freshness-weighted percentiles. */
  p25: number;
  p32: number;
  p40: number;
}

export function askingSummary(
  asks: readonly { price: number; ageDays: number | null }[],
): AskingSummary | null {
  if (asks.length === 0) return null;
  const fresh = (age: number | null) =>
    age === null || age <= FRESH_ASKING_DAYS
      ? 1
      : 0.5 ** ((age - FRESH_ASKING_DAYS) / FRESH_ASKING_DAYS);
  const w = asks.map((a) => ({ value: a.price, weight: fresh(a.ageDays) }));
  const plain = asks.map((a) => ({ value: a.price, weight: 1 }));
  return {
    count: asks.length,
    median: Math.round(weightedQuantile(plain, 0.5)),
    low: Math.min(...asks.map((a) => a.price)),
    high: Math.max(...asks.map((a) => a.price)),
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
 * The estimated sale price (design §8.2): the lower part of the asking range (about the 32nd
 * percentile, weighted to fresh listings) times the calibration factor, within the bounds.
 */
export function estimateFromAsking(
  s: AskingSummary | null,
  cal: Calibration,
  bounds: Bounds,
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
  const basis = `${s.count} eBay asking prices, ${cal.calibrated ? `calibration from ${cal.points} sales` : "uncalibrated: no sales recorded yet"}`;
  return { value, median: value, low, high, count: s.count, ageDays: 0, confidence, basis };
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

const round5 = (n: number) => Math.round(n / 5) * 5;
const pct = (g: number) => `${Math.round(g * 100)}%`;

/** An opening offer (design §8.3): the usual discount off asking, no higher than the comparable. */
export function suggestOffer(input: {
  listPrice: number;
  comparable: number | null;
  gap: OfferGap;
}): { offer: number; reason: string } {
  const offAsking = input.listPrice * (1 - input.gap.gap);
  const offer = round5(Math.min(offAsking, input.comparable ?? Number.POSITIVE_INFINITY));
  const how = input.gap.typical
    ? `these usually go about ${pct(input.gap.gap)} under asking`
    : `with no offer data yet, assuming a typical ${pct(input.gap.gap)} under asking`;
  const sold =
    input.comparable === null ? "" : `, and sell around $${Math.round(input.comparable)}`;
  return {
    offer,
    reason: `listed at $${Math.round(input.listPrice)}; ${how}${sold}: offer about $${offer}`,
  };
}

/** Far below the comparable range: a possible scam or broken unit, unless a reported low covers it. */
export function isOutlier(
  price: number,
  range: Pick<Range, "median" | "low" | "high">,
  reportedLow: number | null,
): boolean {
  if (reportedLow !== null && price >= reportedLow) return false;
  return price < 0.7 * range.low;
}
