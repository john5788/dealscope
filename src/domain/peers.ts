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
export interface PeerKind {
  kind: "same" | "part" | "cheaper";
  /** The word that says so, for a part. */
  item?: string;
  /** How likely it's of the kind that `typical` is the price of, from 0 to 1, where the results are of two. */
  likely?: number;
}

export interface PeerPrices {
  /** The typical price of what was searched for, as far as the results tell. */
  typical: number;
  /** The results are of two kinds, and `typical` is the dearer's: a price counts as far as it's likely one. */
  varied: boolean;
  /** What `title` at `price` is next to them; null for a price that says nothing of it (an auction's bid). */
  kindOf(title: string, price: number | null): PeerKind;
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
export const CHEAP = 0.5;
/**
 * A word counts as if it were in this many more titles, spread over both kinds as all titles are: one or two
 * titles with "vintage" or "white" say little, eight of nine with "hand" a lot.
 */
const PRIOR_TITLES = 4;
/** Past this many words no other title has, more say nothing new: they're one name ("Opto 22 Logic SNAP"). */
const MOST_UNKNOWN = 4;

/** A price this many times nearer the cheaper ones' than the dearer's, on ratios, counts as e to this power. */
const PRICED_CHEAPER = 3;
/** ...and one nearer the dearer's, for it: less, as other things cost that much too. */
const PRICED_DEARER = 0.5;
/** Less likely than this to be one of the dearer, a cheap one is said to be another kind of item. */
const UNLIKELY = 1 / 3;

/** How many of the dearer kind, and of the cheaper: fractions, as far as each is likely one. */
type Counts = [dearer: number, cheaper: number];
/** One of the results, and how likely it is of the dearer kind, as far as known. */
interface Sorted {
  price: number;
  words: ReadonlySet<string>;
  likely: number;
}
/** The odds that one with these words at this price is of the dearer kind, as a power of e. */
type Odds = (words: ReadonlySet<string>, price: number | null, own?: number) => number;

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
    return { varied, typical: quantile(varied ? dearer : prices, 0.5) };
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
  const { varied, typical } = found;
  const part = (title: string) => {
    const item = itemIn(title, parts);
    return item === null ? null : { kind: "part" as const, item };
  };
  if (!varied) return { typical, varied, kindOf: (title) => part(title) ?? { kind: "same" } };

  return { typical, varied, kindOf: twoKinds(search, priced(well), typical, part) };
}

/**
 * Two kinds the titles don't name ("ps5": consoles and games). A cheap one is a bargain if it's one of the
 * dearer, and no deal if it isn't, so this says how likely it is: from how many of the results are, how it's
 * worded, and how near its price is to each kind's.
 */
function twoKinds(
  search: SearchReading,
  results: readonly PeerListing[],
  typical: number,
  part: (title: string) => { kind: "part"; item: string } | null,
): PeerPrices["kindOf"] {
  const from = CHEAP * typical;
  // One seller's many, all titled the same, count once.
  const titles = new Map<string, Sorted>();
  for (const { title, price } of results)
    if (!titles.has(title))
      titles.set(title, {
        price: price as number,
        words: kindWords(search, title),
        likely: (price as number) >= from ? 1 : 0,
      });
  // At first the prices alone say which kind each is. But then the cheap whole ones teach that what the item
  // is called ("tilt-head") is said of the cheaper kind, so what that gives for each is learned from again.
  const byPrice = readKinds([...titles.values()], typical);
  if (!byPrice) return () => ({ kind: "same", likely: 1 });
  for (const t of titles.values()) t.likely = shareOf(byPrice(t.words, t.price, t.likely));
  const odds = readKinds([...titles.values()], typical) ?? byPrice;
  return (title, price) => {
    const own = titles.get(title);
    const likely = shareOf(odds(own?.words ?? kindWords(search, title), price, own?.likely));
    if (price === null || price >= from || likely >= UNLIKELY) return { kind: "same", likely };
    return { ...(part(title) ?? { kind: "cheaper" as const }), likely };
  };
}

const shareOf = (odds: number) => 1 / (1 + Math.exp(-odds));

/**
 * What these teach of the two kinds, or null when there's hardly one of either. Given how likely it was said to
 * be (`own`), one of them has no say in its own odds.
 */
function readKinds(titles: readonly Sorted[], typical: number): Odds | null {
  const all: Counts = [0, 0];
  const count = new Map<string, { in: Counts; titles: number }>();
  for (const { words, likely } of titles) {
    all[0] += likely;
    all[1] += 1 - likely;
    for (const w of words) {
      const n = count.get(w) ?? { in: [0, 0], titles: 0 };
      n.in[0] += likely;
      n.in[1] += 1 - likely;
      n.titles++;
      count.set(w, n);
    }
  }
  if (Math.min(...all) < 1) return null;
  const share: Counts = [all[0] / titles.length, all[1] / titles.length];
  // What the cheaper kind usually costs.
  let usual = typical;
  let below = 0;
  for (const t of titles.toSorted((a, b) => a.price - b.price)) {
    below += 1 - t.likely;
    usual = t.price;
    if (below >= all[1] / 2) break;
  }
  // Words no other title has: games have names of their own, consoles hardly.
  const alone: Counts = [PRIOR_TITLES, PRIOR_TITLES];
  for (const { words, likely } of titles)
    for (const w of words)
      if (count.get(w)?.titles === 1) {
        alone[0] += likely;
        alone[1] += 1 - likely;
      }
  const aloneIn: Counts = [alone[0] / all[0], alone[1] / all[1]];

  return (words, price, own) => {
    const mine: Counts = own === undefined ? [0, 0] : [own, 1 - own];
    /** How common a word is in one kind's titles. */
    const among = (n: Counts, kind: 0 | 1) =>
      (Math.max(0, n[kind] - mine[kind]) + PRIOR_TITLES * share[kind]) / share[kind];
    let odds = Math.log(all[0] / all[1]) + aloneIn[1] - aloneIn[0];
    let unknown = 0;
    for (const w of words) {
      const n = count.get(w);
      if (n && n.titles > (own === undefined ? 0 : 1))
        odds += Math.log(among(n.in, 0) / among(n.in, 1));
      else unknown++;
    }
    odds += Math.min(unknown, MOST_UNKNOWN) * Math.log(aloneIn[0] / aloneIn[1]);
    if (price === null) return odds;
    const nearer = Math.abs(Math.log(price / usual)) - Math.abs(Math.log(price / typical));
    return odds + nearer * (nearer < 0 ? PRICED_CHEAPER : PRICED_DEARER);
  };
}
