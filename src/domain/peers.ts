// SPDX-License-Identifier: AGPL-3.0-or-later
// What a listing's price is compared with when nothing is known of its product (design §11): the other
// results of the search. They're often of several kinds: a search for a stroller brings its tubes and
// trays, and next to a $400 one a $15 tube is no bargain. So the results first say which they are.
import { itemIn, itemsNamed, kindWords, type SearchReading, wordsShared } from "./text.ts";

/** One of a search's results, its title as the search reads it (readTitle). */
export interface PeerListing {
  title: string;
  price: number | null;
  /** An accessory to what was searched for, by its phrasing. */
  accessory: boolean;
}

/**
 * How a price compares with the others:
 *   - "same": with the typical price of its kind;
 *   - "part": the title names something sold for the searched item, as the results teach ("tray");
 *   - "cheaper": it's priced and worded like the cheaper kind of things in the results.
 */
export type PeerKind = "same" | "part" | "cheaper";

export interface PeerPrices {
  /** The typical price of what was searched for, as far as the results tell. */
  typical: number;
  /** The results are of two kinds, and `typical` is the dearer's: a price counts for less. */
  varied: boolean;
  /** What `title` at `price` is next to them, with the word that says so for a part. */
  kindOf(title: string, price: number): { kind: PeerKind; item?: string };
}

/** The share of the search's words a title must have to be compared with. */
const MATCHES_WELL = 0.6;
/** Fewer prices than this say nothing about the results' kinds. */
const MIN_PRICES = 8;
/**
 * The share of the well-matching results that must be accessories or parts for the results to be of several
 * kinds.
 */
const MIXED_SHARE = 0.08;
/** How many times the lower quartile of the prices the upper must be for two kinds of price. */
const VARIED = 2;
/** The least share of the prices that the dearer kind must have: fewer are strays. */
const DEARER_SHARE = 0.2;
/** What's sold for the searched item costs less than this share of it. */
const PART_PRICE = 0.6;
/** Under this share of the typical price, one is cheap enough to be another kind's. */
const CHEAP = 0.5;
/** Worded like the cheaper kind: its words are e times as common there. Nearer 0, they say too little. */
const CHEAPER_WORDING = -1;

const quantile = (sorted: readonly number[], share: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] as number;

/** The price that best splits these into cheaper and dearer ones: the least variance within both, on ratios. */
export function dearerFrom(prices: readonly number[]): number {
  const logs = prices.map(Math.log).sort((a, b) => a - b);
  const sum = logs.reduce((a, b) => a + b, 0);
  const mean = sum / logs.length;
  let best = 0;
  let at = Number.NEGATIVE_INFINITY;
  let below = 0;
  for (let i = 1; i < logs.length; i++) {
    below += logs[i - 1] as number;
    if (logs[i] === logs[i - 1]) continue;
    const over = (sum - below) / (logs.length - i);
    const between = i * (below / i - mean) ** 2 + (logs.length - i) * (over - mean) ** 2;
    if (between <= best) continue;
    best = between;
    at = logs[i] as number;
  }
  return Math.exp(at);
}

/**
 * What a search's results say prices should be compared with, or null when they're of one kind, as far as
 * their titles tell, or too few: then every price is compared with the middle of the others. So cheap tables
 * and bikes stay on top of a search for them, however much those vary.
 */
export function readPrices(
  search: SearchReading,
  things: ReadonlySet<string>,
  results: readonly PeerListing[],
): PeerPrices | null {
  const priced = (l: readonly PeerListing[]) =>
    l.filter((r) => !r.accessory && r.price !== null && r.price > 0);
  const matching = results.filter((r) => wordsShared(search.full, r.title) >= MATCHES_WELL);
  const well = priced(matching).length >= MIN_PRICES ? matching : results;
  const pricesOf = (l: readonly PeerListing[]) =>
    priced(l)
      .map((r) => r.price as number)
      .sort((a, b) => a - b);
  const all = pricesOf(well);
  if (all.length < MIN_PRICES) return null;

  const items = itemsNamed(
    search,
    results.map((r) => r.title),
  );
  // What was searched for, when it goes with something: "battery" of a vacuum.
  const searched = things.size > 0 ? things : items.own;
  /** The prices of what was searched for, leaving out the titles that name one of these. */
  const without = (others: ReadonlySet<string>) => {
    const own = well.filter((r) => itemIn(r.title, others) === null);
    const named = own.filter((r) => searched.size === 0 || itemIn(r.title, searched) !== null);
    const sample = priced(named).length >= MIN_PRICES ? named : own;
    const prices = pricesOf(sample);
    if (prices.length < MIN_PRICES) return null;
    const from = dearerFrom(prices);
    const dearer = prices.filter((p) => p >= from);
    const varied =
      searched.size === 0 &&
      quantile(prices, 0.75) >= VARIED * quantile(prices, 0.25) &&
      dearer.length >= DEARER_SHARE * prices.length;
    return { sample, from, varied, typical: quantile(varied ? dearer : prices, 0.5) };
  };
  // Another name for the searched one costs as much ("Tail Light Assembly"); a part of it costs less.
  const first = without(items.others);
  if (!first) return null;
  const parts = new Set(
    [...items.others].filter((w) => {
      const prices = results
        .filter((r) => r.price !== null && r.price > 0 && itemIn(r.title, new Set([w])) !== null)
        .map((r) => r.price as number)
        .sort((a, b) => a - b);
      return prices.length > 0 && quantile(prices, 0.5) < PART_PRICE * first.typical;
    }),
  );
  const isOther = (r: PeerListing) =>
    itemIn(r.title, parts) !== null || (r.accessory && itemIn(r.title, searched) === null);
  if (well.filter(isOther).length < MIXED_SHARE * well.length) return null;
  const found = parts.size === items.others.size ? first : without(parts);
  if (!found) return null;
  const { sample, from, varied, typical } = found;
  const part = (title: string) => {
    const item = itemIn(title, parts);
    return item === null ? null : { kind: "part" as const, item };
  };
  if (!varied) return { typical, varied, kindOf: (title) => part(title) ?? { kind: "same" } };

  // Two kinds the titles don't name ("ps5": consoles and games). A cheap one worded like the dearer is a
  // bargain; worded like the cheaper, it's one of those.
  const words = new Map<string, { dear: number; cheap: number }>();
  const groups = { dear: 0, cheap: 0 };
  const counted = new Map<string, "dear" | "cheap">();
  for (const r of priced(sample)) {
    if (counted.has(r.title)) continue;
    const group = (r.price as number) >= from ? "dear" : "cheap";
    counted.set(r.title, group);
    groups[group]++;
    for (const w of kindWords(search, r.title)) {
      const n = words.get(w) ?? { dear: 0, cheap: 0 };
      n[group]++;
      words.set(w, n);
    }
  }
  /** Above 0, the title is worded like the dearer ones; without its own say. */
  const wording = (title: string) => {
    const own = counted.get(title);
    let sum = 0;
    for (const w of kindWords(search, title)) {
      const n = words.get(w);
      if (!n) continue;
      const dear = n.dear - (own === "dear" ? 1 : 0);
      const cheap = n.cheap - (own === "cheap" ? 1 : 0);
      if (dear + cheap === 0) continue;
      sum +=
        Math.log((dear + 0.5) / (groups.dear + 1)) - Math.log((cheap + 0.5) / (groups.cheap + 1));
    }
    return sum;
  };
  return {
    typical,
    varied,
    kindOf: (title, price) =>
      part(title) ?? {
        kind: price < CHEAP * typical && wording(title) < CHEAPER_WORDING ? "cheaper" : "same",
      },
  };
}
