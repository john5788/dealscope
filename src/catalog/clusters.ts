// SPDX-License-Identifier: AGPL-3.0-or-later
// Price-cluster axis discovery (design §7.2 step 5): when one model's prices fall into two groups
// and some title word predicts the group ("body", "kit"), that word names a hidden axis.
// Prices are used in memory only and never stored (design §7.7).

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

export interface Split {
  /** Prices at or below go to the low group. */
  threshold: number;
  lowCount: number;
  highCount: number;
  /** Median of the high group ÷ median of the low group. */
  ratio: number;
  /** Share of the variance the split explains, 0 to 1. */
  betweenShare: number;
}

/** The best split of prices into two groups (least squares, one dimension). */
export function bestSplit(prices: readonly number[]): Split | null {
  const s = [...prices].sort((a, b) => a - b);
  const n = s.length;
  if (n < 4) return null;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const total = s.reduce((a, b) => a + (b - mean) ** 2, 0);
  if (total === 0) return null;
  const sse = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    return xs.reduce((a, b) => a + (b - m) ** 2, 0);
  };
  let best: Split | null = null;
  let bestSse = Number.POSITIVE_INFINITY;
  for (let i = 1; i < n; i++) {
    if (s[i] === s[i - 1]) continue;
    const low = s.slice(0, i);
    const high = s.slice(i);
    const e = sse(low) + sse(high);
    if (e < bestSse) {
      bestSse = e;
      best = {
        threshold: s[i - 1] as number,
        lowCount: low.length,
        highCount: high.length,
        ratio: median(high) / median(low),
        betweenShare: 1 - e / total,
      };
    }
  }
  return best;
}

export interface ClusterAxisInput {
  /** One entry per listing: its price and normalized title tokens. */
  items: { price: number; tokens: readonly string[] }[];
  /** Words that can't name a configuration: the model's own words, other axes' values, etc. */
  exclude: ReadonlySet<string>;
  minValueCount: number;
}

const MIN_RATIO = 1.2;
const MIN_BETWEEN = 0.75;
const MIN_PRECISION = 0.8;
const MIN_COVERAGE = 0.4;

/** The words that predict each price group, if the prices split clearly; otherwise null. */
export function clusterAxis(input: ClusterAxisInput): { low?: string; high?: string } | null {
  const split = bestSplit(input.items.map((i) => i.price));
  if (
    !split ||
    split.ratio < MIN_RATIO ||
    split.betweenShare < MIN_BETWEEN ||
    split.lowCount < input.minValueCount ||
    split.highCount < input.minValueCount
  ) {
    return null;
  }
  const counts = new Map<string, { low: number; high: number }>();
  for (const it of input.items) {
    const side = it.price <= split.threshold ? "low" : "high";
    for (const t of new Set(it.tokens)) {
      if (input.exclude.has(t) || /\d/.test(t)) continue;
      const c = counts.get(t) ?? { low: 0, high: 0 };
      c[side]++;
      counts.set(t, c);
    }
  }
  const pick = (side: "low" | "high"): string | undefined => {
    const size = side === "low" ? split.lowCount : split.highCount;
    let best: { token: string; score: number } | undefined;
    for (const [token, c] of counts) {
      const n = c.low + c.high;
      if (n < input.minValueCount) continue;
      const precision = c[side] / n;
      const coverage = c[side] / size;
      if (precision < MIN_PRECISION || coverage < MIN_COVERAGE) continue;
      const score = precision * coverage;
      if (!best || score > best.score || (score === best.score && token < best.token)) {
        best = { token, score };
      }
    }
    return best?.token;
  };
  const low = pick("low");
  const high = pick("high");
  if (!low && !high) return null;
  return { ...(low ? { low } : {}), ...(high ? { high } : {}) };
}
