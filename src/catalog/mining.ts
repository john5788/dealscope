// SPDX-License-Identifier: AGPL-3.0-or-later
// Learning specific products from an eBay sample (design §7.2). A product is one item you could buy
// new by its part number: "Milwaukee 48-11-1865 M18 HIGH OUTPUT XC6.0 battery", "Sony a7 IV body".
//   1. Keep listings in the sample's product categories, and not phrased as accessories.
//   2. Group listings that share a part number, a barcode or an eBay product (ePID). A code only one
//      listing in a big group carries is a seller's typo, not the product's.
//   3. Pull in listings, and groups linked only by an ePID, whose titles have a group's part number.
//   4. Merge groups that differ only by colour: same brand and sizes, and no word one's titles use
//      that the other's lack, apart from colours (words listings also put in their Color fields).
//      A 2-pack is another product, whatever its words.
//   5. Keep groups with enough listings, or one with eBay product data and a part number.
//   6. Learn each product's line (eBay's Model field), its name and the phrases that set it apart.
// Nothing about prices is kept (design §7.7).
import { codesIn, gtinKey, phrasedAsAccessory, saysKit } from "../domain/classify.ts";
import {
  FILLER_WORDS,
  findPhrase,
  isUnitToken,
  isUsableAlias,
  LISTING_WORDS,
  normalizeMpns,
  titleTokens,
  unitOf,
} from "../domain/normalize.ts";
import { unitCount, withoutPricesOrAges } from "../domain/text.ts";

export interface SampleItem {
  title: string;
  price: number | null;
  condition: string;
  categoryId: string | null;
  categoryPath: string | null;
  /** The listing's part number (eBay's MPN field). */
  mpn: string | null;
  /** eBay item specifics; empty when the sample didn't fetch this item's details. */
  aspects: Record<string, string>;
  /** The listing's own barcodes (eBay's gtin field). */
  gtins?: readonly string[];
  /** The eBay catalog product the listing is linked to, if any. */
  epid?: string | null;
  /** That product's data, when eBay has it. */
  product?: { title: string | null; mpns: readonly string[]; gtins: readonly string[] } | null;
}

export interface MinedProduct {
  /** A stable key for a new product: its first part number, barcode or ePID, else its name. */
  key: string;
  /** Normalized brand words. */
  brand: string;
  line: { key: string; name: string } | null;
  displayName: string;
  /** Normalized phrases sellers use for it, that set it apart from the others in the sample. */
  aliases: string[];
  /** Normalized part numbers ("48111865") and barcodes ("G45242533381"). */
  codes: string[];
  /** Listings that support it in this sample. In memory only: never store it (design §7.7). */
  support: number;
}

export interface MiningResult {
  products: MinedProduct[];
  productCategories: string[];
  excluded: { offCategory: number; accessory: number };
}

export interface MiningOptions {
  /** Listings a product needs in the sample (open question 1 in specific-products.md). */
  minSupport: number;
}

const DEFAULTS: MiningOptions = { minSupport: 3 };
/** A code on one listing, in a group whose main code is on this many times as many, is a typo. */
const TYPO_RATIO = 3;

/**
 * Category leaves that hold accessories and parts rather than products, by eBay's own taxonomy
 * words ("Watch Accessories", "Camera Parts"), not product words: "Tool Batteries & Chargers"
 * holds batteries.
 */
const ACCESSORY_LEAF = /accessor|parts/i;
/** Looks, not identity: products that differ only here are one product. */
const COSMETIC_ASPECT = /colou?r|finish|pattern|theme/i;
/** A phrase in this share of a product's titles is one of its names… */
const NAME_SHARE = 0.4;
/** …and in at least this many of them: two sellers' wording isn't a name. */
const NAME_TITLES = 3;
/** …unless it's in more than this share of the other products' titles. */
export const SIBLING_SHARE = 0.1;
const MAX_ALIASES = 3;
const MAX_NAME = 80;

interface Item {
  it: SampleItem;
  tokens: string[];
  aspects: Map<string, string>;
  brand: string;
  codes: string[];
}

const norm = (s: string) => titleTokens(s).join(" ");

function mostCommon<T>(values: readonly T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** An item's part numbers and barcodes, normalized. */
function itemCodes(it: SampleItem, aspects: Map<string, string>): string[] {
  const out = new Set<string>();
  const mpns = [
    it.mpn,
    aspects.get("mpn"),
    aspects.get("manufacturer part number"),
    ...(it.product?.mpns ?? []),
  ];
  for (const m of mpns) for (const c of normalizeMpns(m)) out.add(c);
  const gtins = [
    ...(it.gtins ?? []),
    ...(it.product?.gtins ?? []),
    aspects.get("upc"),
    aspects.get("ean"),
    aspects.get("gtin"),
  ];
  for (const g of gtins) {
    const d = (g ?? "").replace(/[^0-9]/g, "");
    if (/^\d{12,14}$/.test(d)) out.add(gtinKey(d));
  }
  return [...out];
}

/** Union-find over item indexes. */
class Groups {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    let r = i;
    while (this.parent[r] !== r) r = this.parent[r] as number;
    while (this.parent[i] !== r) {
      const next = this.parent[i] as number;
      this.parent[i] = r;
      i = next;
    }
    return r;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

export function mineSample(
  sample: readonly SampleItem[],
  options: Partial<MiningOptions> = {},
): MiningResult {
  const opt = { ...DEFAULTS, ...options };

  // --- 1. Product categories, as eBay files them; accessories by phrasing.
  const catCount = new Map<string, number>();
  const catPath = new Map<string, string>();
  for (const it of sample) {
    if (!it.categoryId) continue;
    catCount.set(it.categoryId, (catCount.get(it.categoryId) ?? 0) + 1);
    if (it.categoryPath) catPath.set(it.categoryId, it.categoryPath);
  }
  const top = [...catCount.entries()].sort((a, b) => b[1] - a[1])[0];
  const productCategories = new Set<string>();
  for (const [id, n] of catCount) {
    const leaf = catPath.get(id)?.split("|").at(-1) ?? "";
    if (id === top?.[0] || (n >= 0.25 * (top?.[1] ?? 0) && !ACCESSORY_LEAF.test(leaf)))
      productCategories.add(id);
  }
  const inCategory = (it: SampleItem) =>
    !it.categoryId || productCategories.size === 0 || productCategories.has(it.categoryId);

  const brandWords = new Set<string>();
  for (const it of sample) {
    const b = it.aspects.Brand ?? it.aspects.brand;
    if (b) for (const t of titleTokens(b)) brandWords.add(t);
  }
  let offCategory = 0;
  let accessory = 0;
  const items: Item[] = [];
  for (const it of sample) {
    if (!inCategory(it)) {
      offCategory++;
      continue;
    }
    const tokens = titleTokens(it.title);
    if (phrasedAsAccessory(titleTokens(withoutPricesOrAges(it.title)), brandWords)) {
      accessory++;
      continue;
    }
    const aspects = new Map(
      Object.entries(it.aspects).map(([k, v]) => [k.trim().toLowerCase(), v.trim()]),
    );
    items.push({
      it,
      tokens,
      aspects,
      brand: norm(aspects.get("brand") ?? ""),
      codes: itemCodes(it, aspects),
    });
  }

  // How each brand is written, sample-wide: one seller's "garmin" doesn't name a line.
  const spellings = new Map<string, string[]>();
  for (const it of sample) {
    const raw = (it.aspects.Brand ?? it.aspects.brand ?? "").trim();
    if (raw) spellings.set(norm(raw), [...(spellings.get(norm(raw)) ?? []), raw]);
  }
  const brandShown = (brand: string) => mostCommon(spellings.get(brand) ?? []) ?? "";
  // Listings without details have no Brand field: a sample brand their title names stands in.
  const knownBrands = [...spellings.keys()]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  for (const x of items)
    if (!x.brand) x.brand = knownBrands.find((b) => findPhrase(x.tokens, b.split(" "))) ?? "";

  // A "part number" that just spells the model ("Fenix 8" → FENIX8, "A04809") isn't one; a Model
  // field that is itself a part number, written like one ("010-03199-10"), is.
  for (const x of items) {
    const raw = x.aspects.get("model") ?? "";
    if (/[-/]/.test(raw) && codesIn(raw).length > 0) continue;
    const model = (x.aspects.get("model") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const brandModel = `${(x.aspects.get("brand") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "")}${model}`;
    x.codes = x.codes.filter((c) => c !== model && c !== brandModel);
  }
  // A listing whose part numbers are two different products ("010-03198-00, 010-02904-10": a
  // Pro and a plain watch) can't say which it is: none of its codes count.
  for (const x of items) {
    const parts = x.codes.filter((c) => !/^G\d+$/.test(c));
    if (parts.some((a) => parts.some((b) => a !== b && !a.startsWith(b) && !b.startsWith(a))))
      x.codes = [];
  }
  // A code or ePID that links listings with three or more different part numbers is a family,
  // not one product: eBay products like "Fenix 8 … 43mm 47mm 51mm", or a model name typed as an MPN.
  const partNumbers = new Map<string, Set<string>>();
  for (const x of items) {
    const ids = [...x.codes, ...(x.it.epid ? [`E${x.it.epid}`] : [])];
    const mpns = x.codes.filter((c) => !c.startsWith("G"));
    for (const id of ids) {
      const set = partNumbers.get(id) ?? new Set<string>();
      for (const m of mpns) if (m !== id) set.add(m);
      partNumbers.set(id, set);
    }
  }
  const tooBroad = (id: string) => (partNumbers.get(id)?.size ?? 0) >= 3;
  // An eBay product or barcode that links two part numbers, each on two or more listings and
  // neither a variant of the other ("ILCE7M4" and "ILCE7M4B" are), lumps two products together:
  // sellers attach the wrong edition's eBay product. It doesn't link groups; their part numbers do.
  const onListings = new Map<string, number>();
  for (const x of items)
    for (const c of new Set(x.codes))
      if (!c.startsWith("G")) onListings.set(c, (onListings.get(c) ?? 0) + 1);
  const lumps = (id: string) => {
    if (!/^[EG]\d+$/.test(id)) return false;
    const strong = [...(partNumbers.get(id) ?? [])].filter((m) => (onListings.get(m) ?? 0) >= 2);
    return strong.some((a) => strong.some((b) => a !== b && !a.startsWith(b) && !b.startsWith(a)));
  };

  // --- 2. Group by shared part number, barcode or ePID.
  const groups = new Groups(items.length);
  const owner = new Map<string, number>();
  items.forEach((x, i) => {
    const ids = [...x.codes, ...(x.it.epid ? [`E${x.it.epid}`] : [])].filter(
      (id) => !tooBroad(id) && !lumps(id),
    );
    for (const id of ids) {
      const o = owner.get(id);
      if (o === undefined) owner.set(id, i);
      else groups.union(o, i);
    }
  });

  // A code only one listing in its group carries, while the group's main code has three times as
  // many, is a seller's typo: a 47mm part number typed on a 51mm watch that has the 51mm's barcode.
  const perGroup = new Map<number, Map<string, number>>();
  items.forEach((x, i) => {
    const counts = perGroup.get(groups.find(i)) ?? new Map<string, number>();
    for (const c of x.codes) counts.set(c, (counts.get(c) ?? 0) + 1);
    perGroup.set(groups.find(i), counts);
  });
  const typos = new Set<string>();
  for (const counts of perGroup.values()) {
    const most = Math.max(0, ...counts.values());
    for (const [c, n] of counts) if (n < 2 && n * TYPO_RATIO <= most) typos.add(c);
  }

  // --- 3. Listings without codes join a group whose part number their title has.
  const codeOwner = new Map<string, number>();
  items.forEach((x, i) => {
    for (const c of x.codes) if (!typos.has(c)) codeOwner.set(c, i);
  });
  const ownerIn = (title: string) => {
    for (const c of codesIn(title)) {
      const o = codeOwner.get(c);
      if (o !== undefined) return o;
    }
    return undefined;
  };
  items.forEach((x, i) => {
    if (x.codes.length || x.it.epid) return;
    const o = ownerIn(x.it.title);
    if (o !== undefined) groups.union(o, i);
  });
  // A group without a part number of its own joins the group whose part number its titles carry:
  // one linked only by an eBay product ID (no details fetched) on any title's say, one with just a
  // barcode when most of its titles agree.
  const size = new Map<number, number>();
  const hasCode = new Set<number>();
  const hasPart = new Set<number>();
  items.forEach((x, i) => {
    const r = groups.find(i);
    size.set(r, (size.get(r) ?? 0) + 1);
    if (x.codes.length) hasCode.add(r);
    if (x.codes.some((c) => !c.startsWith("G") && !typos.has(c))) hasPart.add(r);
  });
  const votes = new Map<number, number[]>();
  items.forEach((x, i) => {
    const r = groups.find(i);
    if (hasPart.has(r)) return;
    const o = ownerIn(x.it.title);
    if (o !== undefined && groups.find(o) !== r)
      votes.set(r, [...(votes.get(r) ?? []), groups.find(o)]);
  });
  for (const [r, owners] of votes) {
    const top = mostCommon(owners) as number;
    const n = owners.filter((o) => o === top).length;
    if (!hasCode.has(r) || n * 2 >= (size.get(r) ?? 0)) groups.union(top, r);
  }

  // A group needs at least one listing with a part number, barcode or ePID; a listing on its own
  // with none of those isn't a product.
  const byRoot = new Map<number, Item[]>();
  items.forEach((x, i) => {
    const r = groups.find(i);
    byRoot.set(r, [...(byRoot.get(r) ?? []), x]);
  });
  for (const [r, g] of byRoot) if (!g.some((x) => x.codes.length || x.it.epid)) byRoot.delete(r);

  // --- 4. Merge groups that differ only by colour.
  const colourWords = colourWordsOf(items);
  const clusters = [...byRoot.values()].map((g) => describe(g, typos));
  // Each new group is compared with every group already merged, not with the merged whole: one
  // seller's confused title mustn't let the next group in.
  const merged: Cluster[] = [];
  const parts = new Map<Cluster, Cluster[]>();
  for (const c of clusters) {
    const same = merged.find((m) =>
      (parts.get(m) ?? [m]).every((p) => sameButColour(p, c, colourWords)),
    );
    if (same) {
      parts.set(same, [...(parts.get(same) ?? []), { ...c }]);
      same.items.push(...c.items);
      for (const code of c.codes) if (!same.codes.includes(code)) same.codes.push(code);
      same.productTitles.push(...c.productTitles);
      same.rows.push(...c.rows);
    } else {
      merged.push(c);
      parts.set(c, [{ ...c, items: [...c.items], codes: [...c.codes], rows: [...c.rows] }]);
    }
  }

  // --- 5. Enough support.
  const kept = merged.filter(
    (c) =>
      c.items.length >= opt.minSupport ||
      (c.productTitles.length > 0 && c.codes.some((code) => !code.startsWith("G"))),
  );

  // Part numbers most of a product's titles carry, for products eBay links without details.
  for (const c of kept) {
    const counts = new Map<string, number>();
    for (const x of c.items)
      for (const code of codesIn(x.it.title)) counts.set(code, (counts.get(code) ?? 0) + 1);
    for (const [code, n] of counts)
      if (n * 2 >= c.items.length && !tooBroad(code) && !c.codes.includes(code)) c.codes.push(code);
  }

  // --- 6. Line, name and distinguishing phrases.
  const brandOf = (c: Cluster) => mostCommon(c.items.map((x) => x.brand).filter(Boolean)) ?? "";
  const lines = new Map<Cluster, MinedProduct["line"]>();
  for (const c of kept) lines.set(c, lineOf(c, brandOf(c), brandShown(brandOf(c))));
  // One name per line: the one most of its products give.
  const lineNames = new Map<string, string[]>();
  for (const l of lines.values())
    if (l) lineNames.set(l.key, [...(lineNames.get(l.key) ?? []), l.name]);
  for (const [c, l] of lines)
    if (l) lines.set(c, { key: l.key, name: mostCommon(lineNames.get(l.key) ?? []) ?? l.name });
  // A product without a Model field takes a line its brand's products have, when its titles name it.
  // So does one whose line no other product has, from an odd Model field ("A04809"), when its
  // titles name a shared one; but not when eBay's product title names its own line: then the
  // seller's title is what's wrong ("Fenix 8" on a listing whose part number is a Fenix 6X Pro).
  const holders = new Map<string, number>();
  for (const l of lines.values()) if (l) holders.set(l.key, (holders.get(l.key) ?? 0) + 1);
  const known = () => [
    ...new Map([...lines.values()].filter((l) => l).map((l) => [l?.key, l])).values(),
  ];
  const shared = known().filter((l) => (holders.get(l?.key ?? "") ?? 0) > 1);
  // Those with a line of their own first: an odd one corrected here ("DCB203-2") isn't lent on.
  for (const c of [...kept].sort((a, b) => Number(!lines.get(a)) - Number(!lines.get(b)))) {
    const own = lines.get(c);
    if (own && (holders.get(own.key) ?? 0) > 1) continue;
    const ownWords = own ? (own.key.split("|")[1] ?? "").split(" ") : [];
    if (own && c.productTitles.some((t) => findPhrase(titleTokens(t), ownWords))) continue;
    const pool = own ? shared : known();
    const brand = brandOf(c);
    const fits = pool
      .filter((l): l is NonNullable<typeof l> => !!l && l.key !== own?.key)
      .filter((l) => l.key.startsWith(`${brand}|`))
      .filter((l) => {
        const words = (l.key.split("|")[1] ?? "").split(" ");
        return c.items.filter((x) => findPhrase(x.tokens, words)).length * 2 >= c.items.length;
      })
      .sort((a, b) => b.key.length - a.key.length);
    if (fits[0]) lines.set(c, fits[0]);
  }
  const filler = fillerWords(kept);
  const products: MinedProduct[] = [];
  for (const c of kept) {
    const brand = brandOf(c);
    const line = lines.get(c) ?? null;
    const displayName = nameOf(c, colourWords, filler, brandShown(brand));
    const rest = kept.filter((o) => o !== c);
    const titlesOf = (cs: readonly Cluster[]) => cs.flatMap((o) => o.items.map((x) => x.tokens));
    const aliases = distinctive(
      c.items.map((x) => x.tokens),
      titlesOf(rest),
      // A kit's or a 2-pack's titles name the item in it ("XC4.0 Starter Kit"), so they don't make
      // that model name any less the item's own.
      titlesOf(c.set ? rest : rest.filter((o) => !o.set)),
      colourWords,
      filler,
      brand,
      line,
    );
    const first = c.codes.find((x) => !x.startsWith("G")) ?? c.codes[0];
    const epid = mostCommon(c.items.map((x) => x.it.epid).filter((e): e is string => !!e));
    products.push({
      key: first ? `code:${first}` : epid ? `epid:${epid}` : `name:${brand}|${norm(displayName)}`,
      brand,
      line,
      displayName,
      aliases,
      codes: [...c.codes].sort(),
      support: c.items.length,
    });
  }
  products.sort((a, b) => b.support - a.support || a.key.localeCompare(b.key));
  return {
    products,
    productCategories: [...productCategories].sort(),
    excluded: { offCategory, accessory },
  };
}

interface Cluster {
  items: Item[];
  codes: string[];
  productTitles: string[];
  brand: string;
  /** Sizes most of its titles give ("51mm", "6ah"), sorted and joined. */
  sizes: string;
  /** Each title's words without part numbers: what the colour merge compares. */
  rows: Set<string>[];
  /** How many it is, as at least half its titles say: 2 for a "2-Pack". */
  pack: number;
  /** A pack, or what at least half its titles call a kit. */
  set: boolean;
}

/** How many of the product at least half these titles say it is; 1 when they don't agree. */
function packOf(titles: readonly string[]): number {
  const counts = titles.map((t) => unitCount(t));
  const top = mostCommon(counts) ?? 1;
  return counts.filter((n) => n === top).length * 2 >= counts.length ? top : 1;
}

function describe(items: Item[], typos: ReadonlySet<string>): Cluster {
  const codes = [...new Set(items.flatMap((x) => x.codes))].filter((c) => !typos.has(c));
  const productTitles = items
    .map((x) => x.it.product?.title ?? null)
    .filter((t): t is string => !!t);
  const units = new Map<string, number>();
  for (const x of items)
    for (const t of new Set(x.tokens)) if (isUnitToken(t)) units.set(t, (units.get(t) ?? 0) + 1);
  const sizes = [...units]
    .filter(([, n]) => n * 2 >= items.length)
    .map(([t]) => t)
    .sort()
    .join(" ");
  const rows = items.map(
    (x) =>
      new Set(
        x.it.title
          .split(/\s+/)
          .filter((w) => codesIn(w).length === 0)
          .flatMap((w) => titleTokens(w)),
      ),
  );
  const pack = packOf(items.map((x) => x.it.title));
  return {
    items,
    codes,
    productTitles,
    pack,
    set: pack > 1 || items.filter((x) => saysKit(x.tokens)).length * 2 >= items.length,
    brand: mostCommon(items.map((x) => x.brand).filter(Boolean)) ?? "",
    sizes,
    rows,
  };
}

/** A word right before a colour this share of the time is part of the colour's name. */
const MODIFIER_SHARE = 0.8;

/**
 * Colour words (design §7.2): a title word most listings also give in their colour fields when they
 * use it ("orange", "gray"; not "sapphire", which one seller put in Color), and a word that nearly
 * always comes right before one ("spark" orange, "slate" gray; not "sapphire" in "Sapphire Red").
 */
function colourWordsOf(items: readonly Item[]): Set<string> {
  const inTitle = new Map<string, number>();
  const inBoth = new Map<string, number>();
  for (const x of items) {
    const colour = new Set(
      [...x.aspects].filter(([k]) => COSMETIC_ASPECT.test(k)).flatMap(([, v]) => titleTokens(v)),
    );
    if (colour.size === 0) continue;
    for (const w of new Set(x.tokens)) {
      inTitle.set(w, (inTitle.get(w) ?? 0) + 1);
      if (colour.has(w)) inBoth.set(w, (inBoth.get(w) ?? 0) + 1);
    }
  }
  const words = new Set(
    [...inBoth].filter(([w, n]) => n * 2 >= (inTitle.get(w) ?? 0)).map(([w]) => w),
  );
  const before = new Map<string, { n: number; k: number }>();
  for (const x of items)
    x.tokens.forEach((t, i) => {
      if (words.has(t) || /\d/.test(t)) return;
      const e = before.get(t) ?? { n: 0, k: 0 };
      e.n++;
      if (words.has(x.tokens[i + 1] ?? "")) e.k++;
      before.set(t, e);
    });
  for (const [w, e] of before) if (e.k >= MODIFIER_SHARE * e.n) words.add(w);
  return words;
}

/** A word in this share of a product's titles is part of what it is… */
const CORE_SHARE = 0.8;
/** …and a product whose titles mostly lack it (under this share) is something else. */
const ABSENT_SHARE = 0.2;
/** A word in this share of one's titles and in none of the other's is a difference too… */
const NOTABLE_SHARE = 0.4;
/** …when at least this many of its titles use it: one seller's word isn't a difference. */
const NOTABLE_TITLES = 2;

/**
 * Same product but for colour (design §7.2): same brand, sizes and count, and nothing in one's
 * titles that the other's lack: no word nearly all of one's titles use that few of the other's do,
 * and none in 40% of one's (two titles at least) that none of the other's has. Colours, the brand,
 * listing words and part numbers don't count. "Sapphire", "Pro" or "Solar" keeps two apart; "Spark
 * Orange" vs "Carbon Gray" doesn't.
 */
function sameButColour(a: Cluster, b: Cluster, colourWords: ReadonlySet<string>): boolean {
  if (!a.brand || a.brand !== b.brand || a.sizes !== b.sizes || a.pack !== b.pack) return false;
  return covers(a, b, colourWords) && covers(b, a, colourWords);
}

function covers(a: Cluster, b: Cluster, colourWords: ReadonlySet<string>): boolean {
  const share = (c: Cluster, w: string) => c.rows.filter((r) => r.has(w)).length / c.rows.length;
  const skip = new Set(a.brand.split(" "));
  const words = new Set(a.rows.flatMap((r) => [...r]));
  for (const w of words) {
    if (skip.has(w) || colourWords.has(w) || LISTING_WORDS.has(w) || FILLER_WORDS.has(w)) continue;
    if (isUnitToken(w)) continue;
    const mine = share(a, w);
    const theirs = share(b, w);
    if (mine >= CORE_SHARE && theirs < ABSENT_SHARE) return false;
    if (mine >= NOTABLE_SHARE && theirs === 0 && mine * a.rows.length >= NOTABLE_TITLES)
      return false;
  }
  return true;
}

/** A word in between these shares of a product's titles is neither its own nor absent from it… */
const SPREAD_LOW = 0.15;
const SPREAD_HIGH = 0.6;

/**
 * Words sellers sprinkle over every product ("gps", "smartwatch", "watch"): in between, neither in
 * nearly all of a product's titles nor in almost none, for half the products with 3 or more titles
 * (two at least). Words that tell products apart ("pro", "solar", "high output") are all or
 * nothing. Seller names made of filler aren't names: one seller's "Multisport GPS Smartwatch".
 */
function fillerWords(clusters: readonly Cluster[]): Set<string> {
  const big = clusters.filter((c) => c.rows.length >= 3);
  // Those who write "XC4.0" say "XC" as much as those who write "XC 4.0".
  const rows = new Map(
    big.map((c) => [
      c,
      c.rows.map((r) => new Set([...r].flatMap((w) => [w, MODEL_NAME.exec(w)?.[1] ?? w]))),
    ]),
  );
  const words = new Set([...rows.values()].flat().flatMap((r) => [...r]));
  const out = new Set<string>();
  for (const w of words) {
    if (/\d/.test(w)) continue;
    const between = big.filter((c) => {
      const share = (rows.get(c) ?? []).filter((r) => r.has(w)).length / c.rows.length;
      return share > SPREAD_LOW && share < SPREAD_HIGH;
    }).length;
    if (between >= 2 && between * 2 >= big.length) out.add(w);
  }
  return out;
}

/** A model number, and the short generation numbers that may follow it ("a7 4", "fenix 8"). */
const SHORT_NUMBER = /^\d{1,2}[a-z]?$/;

/**
 * The product's line, from the Model field its listings share: its start, up to and including its
 * first model number and any generation number right after it ("M18", "Fenix 8", "Alpha a7 IV"),
 * without the brand or part numbers. "M18 REDLITHIUM HIGH OUTPUT XC6.0" and "48-11-1865 M18" are
 * both the line "M18".
 */
function lineOf(c: Cluster, brand: string, brandShown: string): MinedProduct["line"] {
  const brandSet = new Set(brand.split(" "));
  const isCode = (w: string) =>
    normalizeMpns(w).some((code) => c.codes.includes(code)) ||
    codesIn(w).some((code) => c.codes.includes(code));
  const lines: { tokens: string[]; shown: string }[] = [];
  for (const x of c.items) {
    const raw = x.aspects.get("model");
    if (!raw) continue;
    // Words that are part numbers go first ("48-11-1865 M18" → "M18").
    const words = raw.split(/\s+/).filter((w) => w && !isCode(w));
    const tokens: string[] = [];
    const from: string[] = [];
    for (const w of words) {
      const t = titleTokens(w).filter((y) => !brandSet.has(y));
      for (const y of t) {
        tokens.push(y);
        from.push(w);
      }
    }
    const cut = lineCut(tokens);
    if (cut === 0) continue;
    const kept = tokens.slice(0, cut);
    if (!isUsableAlias(kept) || /^\d+$/.test(kept.join(""))) continue;
    lines.push({ tokens: kept, shown: [...new Set(from.slice(0, cut))].join(" ") });
  }
  const key = mostCommon(lines.map((l) => l.tokens.join(" ")));
  if (!key) return null;
  const shown =
    mostCommon(lines.filter((l) => l.tokens.join(" ") === key).map((l) => l.shown)) ?? key;
  return {
    key: `${brand}|${key}`,
    name: `${brandShown ? `${brandShown} ` : ""}${shown}`.trim(),
  };
}

/** How many tokens of a Model field make the line: through its first model number and the generation after it. */
function lineCut(tokens: readonly string[]): number {
  const first = tokens.findIndex((t, i) => i < 4 && /\d/.test(t) && !isUnitToken(t));
  if (first < 0) return tokens.length ? 1 : 0;
  let end = first + 1;
  while (end < tokens.length && SHORT_NUMBER.test(tokens[end] as string)) end++;
  return end;
}

/** The sizes and decimals a title gives: 12 and 6 in "12V XC6.0", 51 in "51mm". */
function measuredIn(title: string): number[] {
  return titleTokens(title).flatMap((t) => {
    const n = unitOf(t)?.number ?? /\d+\.\d+/.exec(t)?.[0];
    return n === undefined ? [] : [Number(n)];
  });
}

/** Whether a title gives each of these numbers, in any word: "M12" gives the 12 of "12V". */
function gives(title: string, numbers: readonly number[]): boolean {
  const own = new Set(
    titleTokens(title).flatMap((t) => (t.match(/\d+(?:\.\d+)?/g) ?? []).map(Number)),
  );
  return numbers.every((n) => own.has(n));
}

/**
 * eBay's product title when there is one, else the most common listing title; tidied. Either must
 * give the sizes and model names at least half the listings give, and how many it is: eBay calls the XC6.0 just
 * "48-11-2460 12V Battery", a name that fits every 12V battery, and its 2-pack the same as the one.
 */
function nameOf(
  c: Cluster,
  colourWords: ReadonlySet<string>,
  filler: ReadonlySet<string>,
  brandShown: string,
): string {
  // Not a title that names another product's part number: a seller's mislabelled listing.
  const titles = c.items.map((x) => x.it.title);
  const own = titles.filter((t) => codesIn(t).every((code) => c.codes.includes(code)));
  const counts = new Map<number, number>();
  for (const t of titles)
    for (const n of new Set(measuredIn(t))) counts.set(n, (counts.get(n) ?? 0) + 1);
  const usual = [...counts].filter(([, k]) => k * 2 >= titles.length).map(([n]) => n);
  // A model name too: eBay calls the XC4.0 "M12 REDLITHIUM 4.0 Battery". A kit is named as a kit.
  const rows = titles.map(titleTokens);
  const models =
    c.set && c.pack === 1
      ? []
      : modelNames(rows).filter(
          (w) => rows.filter((t) => saysModel(t, w)).length * 2 >= rows.length,
        );
  const full = (ts: readonly string[]) =>
    ts.filter(
      (t) =>
        gives(t, usual) &&
        (c.pack === 1 || unitCount(t) === c.pack) &&
        models.every((w) => saysModel(titleTokens(t), w)),
    );
  const catalogued = mostCommon(full(c.productTitles));
  const source =
    catalogued ??
    mostCommon(full(own)) ??
    mostCommon(c.productTitles) ??
    mostCommon(own.length ? own : titles) ??
    "";
  // A seller's title carries their filler ("Multisport GPS Watch"); eBay's product title doesn't.
  const drop = catalogued ? colourWords : new Set([...colourWords, ...filler]);
  const kept = source
    .replace(/\s+/g, " ")
    .split(" ")
    .filter((w) => {
      const t = titleTokens(w);
      if (t.length === 0) return /[a-z0-9]/i.test(w);
      return !t.every((x) => LISTING_WORDS.has(x) || drop.has(x));
    });
  let name = kept
    .join(" ")
    .replace(/[\s\-–,/|!]+$/g, "")
    .replace(/\(\s*\)/g, "")
    // A bracket whose other half went with a dropped word: "(Adventure Watch)" → "Adventure".
    .replace(/\(([^()]*)$/, "$1")
    .replace(/^([^()]*)\)/, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  // The brand once, first: "Milwaukee 2 Pack Milwaukee M18 …" reads as "Milwaukee 2 Pack M18 …".
  if (brandShown) {
    const b = norm(brandShown);
    const words = name.split(" ");
    const rest = words.filter((w, i) => i === 0 || norm(w) !== b);
    name = norm(rest[0] ?? "") === b ? rest.join(" ") : `${brandShown} ${rest.join(" ")}`;
  }
  if (name.length > MAX_NAME) name = `${name.slice(0, MAX_NAME).replace(/\s+\S*$/, "")}`;
  return name;
}

/** A model name with its size in it: "xc4.0", "cp2.5". */
export const MODEL_NAME = /^([a-z]+)\d+\.\d+$/;

/** Whether a product's name says it's a kit or a pack: several things, named by what's in them. */
export const isSet = (name: string) => saysKit(titleTokens(name)) || unitCount(name) > 1;

/** The model names more than one of these titles writes run together. */
function modelNames(titles: readonly string[][]): string[] {
  const written = titles.flatMap((t) => [...new Set(t)].filter((w) => MODEL_NAME.test(w)));
  return [...new Set(written.filter((w, i) => written.indexOf(w) !== i))];
}

/** Whether a title says a model name, run together or apart ("XC4.0", "XC Extended 4.0Ah"). */
const saysModel = (tokens: readonly string[], name: string) =>
  tokens.includes(name) || tokens.includes(MODEL_NAME.exec(name)?.[1] ?? name);

/**
 * Phrases common in this product's titles and rare in the others': what tells it apart ("high
 * output xc6.0", "2 pk"). Up to three, a model name first ("xc4.0", which "XC 4.0" writes too),
 * then the longest, none inside another; never only filler, listing words, colours, the brand or
 * the line.
 */
function distinctive(
  own: readonly string[][],
  others: readonly string[][],
  /** The others' titles a model name must be rare in: not those of sets with this product in them. */
  modelOthers: readonly string[][],
  colourWords: ReadonlySet<string>,
  filler: ReadonlySet<string>,
  brand: string,
  line: MinedProduct["line"],
): string[] {
  if (own.length < 2) return [];
  const skip = new Set([
    ...brand.split(" "),
    ...(line ? (line.key.split("|")[1]?.split(" ") ?? []) : []),
  ]);
  const models = new Set(modelNames(own));
  const counts = new Map<string, number>();
  for (const t of own) {
    const seen = new Set<string>();
    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i + n <= t.length; i++) {
        const words = t.slice(i, i + n);
        if (n === 2 && models.has(words.join(""))) {
          seen.add(words.join(""));
          continue;
        }
        if (FILLER_WORDS.has(words[0] as string) || FILLER_WORDS.has(words[n - 1] as string))
          continue;
        if (words.every((w) => LISTING_WORDS.has(w) || colourWords.has(w) || skip.has(w))) continue;
        // Part numbers are matched as codes, not as phrases.
        if (words.some((w) => /^\d{2,}$/.test(w))) continue;
        if (words.some((w) => filler.has(w))) continue;
        seen.add(words.join(" "));
      }
    }
    for (const p of seen) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  // In the others' titles as words in any order, so "amoled 51mm sapphire" isn't a Solar watch's
  // name just because the AMOLED watches' titles say "51mm amoled sapphire".
  const otherSets = others.map((r) => new Set(r));
  const shareInOthers = (phrase: string) => {
    if (models.has(phrase))
      return modelOthers.length
        ? modelOthers.filter((r) => findPhrase(r, [phrase])).length / modelOthers.length
        : 0;
    const words = phrase.split(" ");
    return otherSets.length
      ? otherSets.filter((r) => words.every((w) => r.has(w))).length / otherSets.length
      : 0;
  };
  const picked: string[] = [];
  const ranked = [...counts.entries()]
    .filter(
      ([p, n]) => n >= NAME_TITLES && n / own.length >= NAME_SHARE && isUsableAlias(p.split(" ")),
    )
    .filter(([p]) => shareInOthers(p) <= SIBLING_SHARE)
    .sort(
      (a, b) =>
        Number(models.has(b[0])) - Number(models.has(a[0])) ||
        b[0].split(" ").length - a[0].split(" ").length ||
        b[1] - a[1] ||
        a[0].localeCompare(b[0]),
    );
  for (const [p] of ranked) {
    if (picked.some((q) => q.includes(p) || p.includes(q))) continue;
    picked.push(p);
    if (picked.length >= MAX_ALIASES) break;
  }
  return picked;
}
