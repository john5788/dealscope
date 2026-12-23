// SPDX-License-Identifier: AGPL-3.0-or-later
// Learning specific products from an eBay sample (design §7.2). A product is one item you could buy
// new by its part number: "Milwaukee 48-11-1865 M18 HIGH OUTPUT XC6.0 battery", "Sony a7 IV body".
//   1. Keep listings in the sample's product categories, and not phrased as accessories.
//   2. Group listings that share a part number, a barcode or an eBay product (ePID).
//   3. Pull in listings without details whose title has a group's part number.
//   4. Merge groups that differ only by colour (eBay's Color field, or colour words).
//   5. Keep groups with enough listings, or one with eBay product data and a part number.
//   6. Learn each product's line (eBay's Model field), its name and the phrases that set it apart.
// Nothing about prices is kept (design §7.7).
import { codesIn, gtinKey, phrasedAsAccessory } from "../domain/classify.ts";
import {
  FILLER_WORDS,
  findPhrase,
  isUnitToken,
  isUsableAlias,
  normalizeMpns,
  titleTokens,
} from "../domain/normalize.ts";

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

/** Category leaves that hold accessories and parts rather than products. */
const ACCESSORY_LEAF = /accessor|parts|band|strap|case|cover|charger|cable|protector/i;
/** Fields that are the item's identity, or generic: never what sets a product apart. */
const IDENTITY_ASPECT =
  /^(brand|model|mpn|manufacturer part number|upc|ean|isbn|gtin|type|department|features?|country.*|region.*|.*included|unit (type|quantity)|number of items.*|set includes|california prop.*|custom bundle|bundle description|modified item|non domestic product|product line|series|year manufactured|release year|(manufacturer )?warranty|item (weight|height|width|length|depth)|.*dimensions)$/;
/** Looks, not identity: products that differ only here are one product. */
const COSMETIC_ASPECT = /colou?r|finish|pattern|theme/i;
/** Words that describe a listing, never a product: kept out of names. */
const LISTING_WORDS = new Set([
  "new",
  "brand",
  "sealed",
  "nib",
  "nwt",
  "nwob",
  "used",
  "open",
  "box",
  "boxed",
  "genuine",
  "authentic",
  "original",
  "oem",
  "good",
  "great",
  "excellent",
  "mint",
  "condition",
  "tested",
  "working",
  "works",
  "free",
  "fast",
  "shipping",
  "ship",
  "read",
  "description",
  "pre",
  "owned",
  "preowned",
  "refurbished",
  "lot",
]);
/** A phrase in this share of a product's titles is one of its names… */
const NAME_SHARE = 0.4;
/** …unless it's in more than this share of the other products' titles. */
const SIBLING_SHARE = 0.1;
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
    if (phrasedAsAccessory(tokens, brandWords)) {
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

  // A "part number" that just spells the model ("Fenix 8" → FENIX8) isn't one.
  for (const x of items) {
    const model = (x.aspects.get("model") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const brandModel = `${(x.aspects.get("brand") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "")}${model}`;
    x.codes = x.codes.filter((c) => c !== model && c !== brandModel);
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

  // --- 2. Group by shared part number, barcode or ePID.
  const groups = new Groups(items.length);
  const owner = new Map<string, number>();
  items.forEach((x, i) => {
    const ids = [...x.codes, ...(x.it.epid ? [`E${x.it.epid}`] : [])].filter((id) => !tooBroad(id));
    for (const id of ids) {
      const o = owner.get(id);
      if (o === undefined) owner.set(id, i);
      else groups.union(o, i);
    }
  });

  // --- 3. Listings without codes join a group whose part number their title has.
  const codeOwner = new Map<string, number>();
  items.forEach((x, i) => {
    for (const c of x.codes) codeOwner.set(c, i);
  });
  items.forEach((x, i) => {
    if (x.codes.length || x.it.epid) return;
    for (const c of codesIn(x.it.title)) {
      const o = codeOwner.get(c);
      if (o !== undefined) {
        groups.union(o, i);
        break;
      }
    }
  });

  // A group needs at least one listing with a part number, barcode or ePID; a listing on its own
  // with none of those isn't a product.
  const byRoot = new Map<number, Item[]>();
  items.forEach((x, i) => {
    const r = groups.find(i);
    byRoot.set(r, [...(byRoot.get(r) ?? []), x]);
  });
  for (const [r, g] of byRoot) if (!g.some((x) => x.codes.length || x.it.epid)) byRoot.delete(r);

  // Colour words, from eBay's colour fields across the sample: kept out of names and signatures.
  const colourWords = new Set<string>();
  for (const x of items)
    for (const [k, v] of x.aspects)
      if (COSMETIC_ASPECT.test(k)) for (const t of titleTokens(v)) colourWords.add(t);

  // --- 4. Merge groups that differ only by colour.
  const clusters = [...byRoot.values()].map((g) => describe(g, colourWords));
  const merged: Cluster[] = [];
  for (const c of clusters) {
    const same = merged.find((m) => sameButColour(m, c));
    if (same) {
      same.items.push(...c.items);
      for (const code of c.codes) if (!same.codes.includes(code)) same.codes.push(code);
      same.productTitles.push(...c.productTitles);
    } else merged.push(c);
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
  for (const c of kept) {
    const shown =
      mostCommon(c.items.map((x) => x.aspects.get("brand") ?? "").filter(Boolean)) ?? "";
    lines.set(c, lineOf(c, brandOf(c), shown));
  }
  // A product without a Model field takes a line its brand's products have, when its titles name it.
  const known = [...new Map([...lines.values()].filter((l) => l).map((l) => [l?.key, l])).values()];
  for (const c of kept) {
    if (lines.get(c)) continue;
    const brand = brandOf(c);
    const fits = known
      .filter((l): l is NonNullable<typeof l> => !!l && l.key.startsWith(`${brand}|`))
      .filter((l) => {
        const words = (l.key.split("|")[1] ?? "").split(" ");
        return c.items.filter((x) => findPhrase(x.tokens, words)).length * 2 >= c.items.length;
      })
      .sort((a, b) => b.key.length - a.key.length);
    if (fits[0]) lines.set(c, fits[0]);
  }
  const products: MinedProduct[] = [];
  for (const c of kept) {
    const brand = brandOf(c);
    const brandShown =
      mostCommon(c.items.map((x) => x.aspects.get("brand") ?? "").filter(Boolean)) ?? "";
    const line = lines.get(c) ?? null;
    const displayName = nameOf(c, colourWords, brandShown);
    const others = kept.filter((o) => o !== c).flatMap((o) => o.items.map((x) => x.tokens));
    const aliases = distinctive(
      c.items.map((x) => x.tokens),
      others,
      colourWords,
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
  /** Brand, Model field and the identity fields' values, plus measured title words: without colour. */
  signature: string;
}

function describe(items: Item[], colourWords: ReadonlySet<string>): Cluster {
  const codes = [...new Set(items.flatMap((x) => x.codes))];
  const productTitles = items
    .map((x) => x.it.product?.title ?? null)
    .filter((t): t is string => !!t);
  const fields = new Map<string, string[]>();
  for (const x of items)
    for (const [k, v] of x.aspects) {
      if (IDENTITY_ASPECT.test(k) || COSMETIC_ASPECT.test(k)) continue;
      fields.set(k, [...(fields.get(k) ?? []), norm(v)]);
    }
  const parts: string[] = [];
  for (const [k, vs] of [...fields.entries()].sort((a, b) => a[0].localeCompare(b[0])))
    parts.push(`${k}=${mostCommon(vs)}`);
  // Sizes in titles ("51mm", "6ah"), in at least half of them.
  const units = new Map<string, number>();
  for (const x of items)
    for (const t of new Set(x.tokens)) if (isUnitToken(t)) units.set(t, (units.get(t) ?? 0) + 1);
  const sizes = [...units]
    .filter(([, n]) => n * 2 >= items.length)
    .map(([t]) => t)
    .sort();
  const brand = mostCommon(items.map((x) => x.brand)) ?? "";
  // The Model field without brand words or sizes: sellers write "Fenix 8", "Garmin Fenix 8" and
  // "Fenix 8 47mm" for one product, and sizes are compared on their own.
  const brandTokens = new Set(brand.split(" "));
  const modelOf = (x: Item) =>
    titleTokens(x.aspects.get("model") ?? "")
      .filter((t) => !brandTokens.has(t) && !isUnitToken(t))
      .join(" ");
  const model = mostCommon(items.map(modelOf)) ?? "";
  const named = productTitles.length
    ? titleTokens(mostCommon(productTitles) ?? "")
        .filter((t) => !colourWords.has(t))
        .join(" ")
    : "";
  return {
    items,
    codes,
    productTitles,
    signature:
      parts.length + sizes.length > 0 ? JSON.stringify([brand, model, parts, sizes, named]) : "",
  };
}

/** Same product but for colour: same brand, Model field, identity fields and sizes. */
function sameButColour(a: Cluster, b: Cluster): boolean {
  return a.signature !== "" && a.signature === b.signature;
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

/** eBay's product title when there is one, else the most common listing title; tidied. */
function nameOf(c: Cluster, colourWords: ReadonlySet<string>, brandShown: string): string {
  const source = mostCommon(c.productTitles) ?? mostCommon(c.items.map((x) => x.it.title)) ?? "";
  const kept = source
    .replace(/\s+/g, " ")
    .split(" ")
    .filter((w) => {
      const t = titleTokens(w);
      if (t.length === 0) return /[a-z0-9]/i.test(w);
      return !t.every((x) => LISTING_WORDS.has(x) || colourWords.has(x));
    });
  let name = kept
    .join(" ")
    .replace(/[\s\-–,/|!]+$/g, "")
    .replace(/\(\s*\)/g, "")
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

/**
 * Phrases common in this product's titles and rare in the others': what tells it apart ("high
 * output xc6.0", "2 pk"). Up to three, longest first, none inside another; never only filler,
 * listing words, colours, the brand or the line.
 */
function distinctive(
  own: readonly string[][],
  others: readonly string[][],
  colourWords: ReadonlySet<string>,
  brand: string,
  line: MinedProduct["line"],
): string[] {
  if (own.length < 2) return [];
  const skip = new Set([
    ...brand.split(" "),
    ...(line ? (line.key.split("|")[1]?.split(" ") ?? []) : []),
  ]);
  const counts = new Map<string, number>();
  for (const t of own) {
    const seen = new Set<string>();
    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i + n <= t.length; i++) {
        const words = t.slice(i, i + n);
        if (FILLER_WORDS.has(words[0] as string) || FILLER_WORDS.has(words[n - 1] as string))
          continue;
        if (words.every((w) => LISTING_WORDS.has(w) || colourWords.has(w) || skip.has(w))) continue;
        // Part numbers are matched as codes, not as phrases.
        if (words.some((w) => /^\d{2,}$/.test(w))) continue;
        seen.add(words.join(" "));
      }
    }
    for (const p of seen) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const shareIn = (rows: readonly string[][], phrase: string) => {
    const words = phrase.split(" ");
    return rows.length ? rows.filter((r) => findPhrase(r, words)).length / rows.length : 0;
  };
  const picked: string[] = [];
  const ranked = [...counts.entries()]
    .filter(([p, n]) => n / own.length >= NAME_SHARE && isUsableAlias(p.split(" ")))
    .filter(([p]) => shareIn(others, p) <= SIBLING_SHARE)
    .sort(
      (a, b) =>
        b[0].split(" ").length - a[0].split(" ").length || b[1] - a[1] || a[0].localeCompare(b[0]),
    );
  for (const [p] of ranked) {
    if (picked.some((q) => q.includes(p) || p.includes(q))) continue;
    picked.push(p);
    if (picked.length >= MAX_ALIASES) break;
  }
  return picked;
}
