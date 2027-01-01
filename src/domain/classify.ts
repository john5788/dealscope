// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifying a listing against the catalog (design §7.3): which specific product it is, or which
// few it could be ("one of these"), its product line, a confidence and flags. Deterministic over
// the stored title and description, so a catalog change can simply re-run it.
//   1. A part number or barcode in the title, the description or eBay's MPN field: exactly that
//      product.
//   2. Otherwise by name: products in a line the title names, scored by how many of their own
//      words the title has. One clearly ahead is the product; several close are candidates. A
//      product is out when the title contradicts it: another size, a sibling's part number, or a
//      sibling's edition word right after the line ("Fenix 8 Pro" isn't the plain Fenix 8).
//   3. Accessories by how they're phrased ("… for Garmin Fenix 8"), never by product words.
import {
  ENDS_IN_UNIT,
  FILLER_WORDS,
  findPhrase,
  gluedWord,
  isUnitToken,
  isUsableAlias,
  joinDecimals,
  LISTING_WORDS,
  normalizeMpns,
  titleTokens,
  trimFiller,
  unitOf,
  versionOf,
  versionsIn,
} from "./normalize.ts";
import {
  FOR_REACH,
  forWordAt,
  isBoxOnly,
  isWantedAd,
  namedAfterFor,
  singular,
  unitCount,
  withoutPricesOrAges,
} from "./text.ts";

/**
 * The version of the classification rules (this file and the text normalization it uses) and of the
 * condition signals read with them (conditions.ts). Bump it whenever a change would sort a listing
 * differently or read its condition differently: at startup, listings classified under older rules
 * are classified again, so an upgrade applies new rules without a manual re-check.
 */
export const CLASSIFY_RULES = 32;

/** A product's line: "Milwaukee M18", "Garmin Fenix 8". Key: normalized brand and line words. */
export interface ProductLine {
  key: string;
  name: string;
}

/** A specific product (design §7.2): one item you could buy new by its part number. */
export interface CatalogModel {
  id: number;
  key: string;
  /** Normalized brand words ("milwaukee"). */
  brand: string;
  line: ProductLine | null;
  displayName: string;
  status: "provisional" | "established";
  /** Normalized phrases sellers use for it. */
  aliases: readonly string[];
}

export interface Catalog {
  version: number;
  /** Live products only: rejected and merged-away ones are left out. */
  models: readonly CatalogModel[];
  /** Normalized part numbers and barcodes → product id. */
  codes: ReadonlyMap<string, number>;
}

interface IndexedProduct {
  model: CatalogModel;
  /** The line's words, which a title must have for the product to count by name. */
  lineTokens: string[];
  /** The product's own words beyond its line: what tells it from its siblings. */
  words: string[];
  /** Its name and each name sellers use, as words without the brand: a product without a line
   * is in a title when every word of one of them is. */
  phrases: string[][];
  /** Every number its name states ("6.0" in "XC6.0", "51" in "51mm"), siblings' shared ones too. */
  numbers: Set<number>;
  /** The numbers its name states as bare whole words ("2" in "2 pack"): a bare number says them. */
  plain: Set<number>;
  /** Every size its name states ("51mm", "6ah"), shared ones too: a title can contradict them. */
  sizes: string[];
  /** Every decimal its name states ("6.0" in "XC6.0"): a title's "5.0" contradicts it. */
  decimals: Set<number>;
  /** Every word that tells some product in its line apart: a title word from here the product
   * doesn't have counts against it. */
  vocabulary: ReadonlySet<string>;
  /** Its generation, the short number right after its line in its name ("4" in "Alpha a7 IV"). */
  generation: string | null;
  /** Its part numbers by shape ("999-99999-99"): a title stating another of a shape it has is
   * a sibling ("010-02904-00" isn't "010-02904-20"). */
  codeShapes: ReadonlyMap<string, readonly string[]>;
  /** Its line's editions: the word right after the line in its products' names ("pro" in "Fenix
   * 8 Pro 51mm", "solar" in "Fenix 8 51mm Solar"). */
  editions: ReadonlySet<string>;
  /** Its own edition, when its name has one of its line's right after the line and fewer than
   * half its siblings have that word ("pro", "solar"): a title must say it. */
  edition: string | null;
  /**
   * The sizes and capacities that stand for it when a title leaves its edition out: those its
   * line comes in several of ("3.0" beside a sibling's "5.0", not the 12V they all are), and that
   * no sibling without an edition has ("51mm" of a "Fenix 8 Pro 51mm" is the plain one's too).
   */
  telling: ReadonlySet<number>;
  /** Its siblings' own editions ("xc"): a title with one anywhere isn't just leaving this one's out. */
  otherOwn: ReadonlySet<string>;
  /** Seller names of its own with a model word in them ("cp3.0"): a title with one means it. */
  modelNames: string[][];
  /** Words most of its line is described with ("redlithium"): no title says another edition by one. */
  usual: ReadonlySet<string>;
  /**
   * The sizes and capacities its line comes in several of ("3.0" beside a sibling's "5.0"), in
   * its own generation: a title that gives none of them can't say it's this one. For the only
   * product of its line, see loneMeasures.
   */
  varies: ReadonlySet<number>;
  /**
   * For a kit whose line has the items on their own too: what a title says it's the kit by,
   * besides "kit" (see kitSigns). When its line has no item on its own, only "kit" says it: what
   * its name has besides may be the items'. Null for anything else.
   */
  kit: { words: ReadonlySet<string>; units: ReadonlySet<string> } | null;
  /**
   * What its line's kits are told from the items on their own by ("charger", "starter"), which no
   * item's name has: a title that calls something a "Charger Kit" isn't of one item.
   */
  kitWords: ReadonlySet<string>;
  /** Every word of its names, the brand's and the line's too; and of all its brand's products'. */
  named: ReadonlySet<string>;
  brandNamed: ReadonlySet<string>;
  /** For a kit, how many its names say are in it: 2 for a "Dual XC5.0 Kit", else 1. */
  contents: number;
  /** For a kit, that a sibling of the same sizes says how many are in it: a title's count says which. */
  counted: boolean;
  /** How many it is: 2 when its name says "2-Pack", else 1. */
  pack: number;
  /** The units its line's names write decimals with: "4.0Ah" says the "XC4.0" where they're "ah". */
  decimalUnits: ReadonlySet<string>;
  /** Its own part numbers, and the shapes of its line's, as digits only ("99999999"). */
  codes: ReadonlySet<string>;
  lineShapes: ReadonlySet<string>;
  /** Its part numbers without the letters they end in, and those shapes. */
  stems: ReadonlySet<string>;
  stemShapes: ReadonlySet<string>;
}

/** Several things sold as one product: general English, as "pack" is, not product words. */
const KIT_WORDS: ReadonlySet<string> = new Set(["kit", "bundle", "combo"]);

/** Whether a name or a title says it's a kit. */
export const saysKit = (tokens: readonly string[]) =>
  tokens.some((t) => KIT_WORDS.has(canonical(t)));

/** A part number's digits alone, as "9": "48-11-2462B" is written like the 48-11-2460. */
const digitShape = (code: string) => "9".repeat(code.replace(/\D/g, "").length);

/** A part number's shape: its letters and digits as "A" and "9". */
function codeShape(code: string): string {
  return code.replace(/[A-Z]/g, "A").replace(/\d/g, "9");
}

/** A part number without the letters it ends in: a variant's suffix, which sellers leave off. */
const codeStem = (code: string) => code.replace(/(?<=\d)[A-Z]+$/, "");

/** A generation number: "4" in "a7 IV", "2" in "Fenix 8 Pro 2"; not a size or a year. */
const GENERATION = /^\d{1,2}$/;

/**
 * Where a line's name is in a title. Sellers often drop a line's leading words ("Alpha" in "Sony
 * Alpha a7"), so when its model number has letters ("a7", "m18") the title only needs it from
 * there; "fenix 8" needs both words, since a bare "8" says nothing. Other makers use the same
 * codes ("Yamaha R6"), so a title that leaves words out must have the `brand` or one of the words:
 * "Canon R6", "EOS mirrorless R6". A product's own name needs neither.
 */
function findLine(
  tokens: readonly string[],
  line: readonly string[],
  brand: string | null = null,
): { start: number; end: number } | null {
  const full = findPhrase(tokens, line);
  if (full) return full;
  const core = line.findIndex((t) => /[a-z]/.test(t) && /\d/.test(t));
  if (core <= 0) return null;
  if (
    brand !== null &&
    !line.slice(0, core).some((w) => tokens.includes(w)) &&
    !findPhrase(tokens, brand.split(" ").filter(Boolean))
  )
    return null;
  return findPhrase(tokens, line.slice(core));
}

/** The generation right after a line in a title, if any. */
function generationAfter(tokens: readonly string[], span: { end: number }): string | null {
  const next = tokens[span.end];
  return next !== undefined && GENERATION.test(next) ? next : null;
}

/**
 * The title gives a version after a model number of the product's that none of its names have: "R6
 * Mark II" isn't the R6, nor "QuietComfort 35 Series II" the QuietComfort 35,
 * whether or not the catalog knows the later one. A want keeps such a listing as
 * a likely one, after the others (saysLaterVersion), since titleRulesOut doesn't turn it down.
 */
function laterVersion(
  tokens: readonly string[],
  versions: ReadonlySet<string>,
  p: IndexedProduct,
): boolean {
  if (versions.size === 0 || p.generation) return false;
  return tokens.some((t, i) => {
    const next = versionOf(tokens[tokens[i + 1] === "series" ? i + 2 : i + 1] ?? "");
    return /\d/.test(t) && versions.has(next) && p.named.has(t) && !p.named.has(next);
  });
}

/**
 * The same word, however a seller abbreviates or pluralizes it: "pk", "pcs" and "packs" are
 * "pack"; "batteries" is "battery". General English, not product words.
 */
/** A word in the one form titles and names are compared in: "batteries" → "battery", "2pk" pieces → "pack". */
export function canonical(word: string): string {
  if (/^(pk|pks|pck|pcs|pc|pieces|packs)$/.test(word)) return "pack";
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && /[^s]s$/.test(word) && !/\d/.test(word)) return word.slice(0, -1);
  return word;
}

/** The numbers in a word: "6.0" in "xc6.0", "51" in "51mm"; none in "m18" (a model name). */
function numbersOf(word: string): number[] {
  const n = /^[a-z]*(\d+(?:\.\d+)?)[a-z]*$/.exec(word);
  if (!n) return [];
  return /^[a-z]+\d+$/.test(word) ? [] : [Number(n[1])];
}

export interface CatalogIndex {
  catalog: Catalog;
  byId: Map<number, CatalogModel>;
  products: IndexedProduct[];
  /** Lines, longest name first, for a listing whose product isn't known. */
  lines: { key: string; tokens: string[] }[];
  /** Lines' first words ("fenix" for Fenix 7 and Fenix 8): a range sellers name things "for". */
  families: Set<string>;
  /** Brand words of the catalog's products ("garmin", "sony"). */
  brands: Set<string>;
  /** Lines' model numbers, also written onto the word before: "15" and "iphone15", "m18". */
  numbers: Set<string>;
}

export type ClassificationFlag = "provisional" | "ambiguous" | "accessory" | "wanted_ad";

export interface Classification {
  /** The product, when one is clear. */
  modelId: number | null;
  /** "One of these": the products it could be, when the title doesn't say which. */
  candidates: number[];
  /** The product line, when known (from the product, or shared by every candidate). */
  line: string | null;
  confidence: number;
  flags: ClassificationFlag[];
  /** What identified it: a part number, or the line's name in the title. */
  matched: string | null;
}

/** Words that describe a listing, never a product, and words that name nothing on their own. */
const NOT_PRODUCT_WORDS: ReadonlySet<string> = new Set([...FILLER_WORDS, ...LISTING_WORDS]);

/** Decimal numbers in words: 6 in "6.0", "xc6.0" and "6.0ah"; not 6 in "6ah". */
function decimalsOf(words: readonly string[]): number[] {
  return words.flatMap((w) => {
    const m = /(\d+\.\d+)/.exec(w);
    return m ? [Number(m[1])] : [];
  });
}

/** A score this much behind the best is "one of these" rather than out. */
const CLOSE = 0.25;
/** A product's words must be at least this much in a title to count at all. */
const MIN_SCORE = 0.25;
const MAX_CANDIDATES = 4;

/**
 * Whether a code read from free text looks like a part number: three or more digits ("48-11-1865",
 * "010-02904-20"), or a hyphen or slash in how it was written ("ILCE-7M4/B"), and not a size.
 * Plain words ("AMOLED", "Body") and model names ("a7 IV", "Fenix 8") aren't.
 */
function looksLikePartNumber(raw: string, code: string): boolean {
  const digits = code.replace(/\D/g, "").length;
  if (digits === 0 || ENDS_IN_UNIT.test(code)) return false;
  return digits >= 3 || (/[-/]/.test(raw) && code.length >= 5);
}

/** Normalized part numbers and barcodes in a title or text: raw words, alone or two or three together. */
export function codesIn(text: string | null | undefined): string[] {
  if (!text) return [];
  const words = text.split(/\s+/).filter(Boolean).slice(0, 400);
  const out = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 3 && i + n <= words.length; n++) {
      const raw = words.slice(i, i + n);
      // Joined words must each look like a piece of one code: "48 11 1865", not "Fenix 8 47mm".
      if (n > 1 && raw.some((w) => !/^[A-Za-z]{0,3}\d+[A-Za-z]{0,2}[-/]?$/.test(w))) continue;
      const w = raw.join(" ");
      for (const c of normalizeMpns(w)) if (looksLikePartNumber(w, c)) out.add(c);
      const digits = w.replace(/[^0-9]/g, "");
      if (n === 1 && /^\d{12,14}$/.test(digits)) out.add(gtinKey(digits));
    }
  }
  return [...out];
}

/**
 * Part numbers written with a dash in a title ("3453-20", "48-59-2401") that aren't the product's
 * own: the listing is a kit or bundle with another item ("Impact Driver 3453-20 w/ CP2.0
 * Battery"), or another item. A seller's prefix on the product's own ("MLW48-11-2420") is its own.
 * Short ones ("1/2-20") and year ranges ("2024-2025") aren't part numbers. Comparable prices use it:
 * leaving out a real listing costs one price, letting in a kit inflates the estimate.
 */
export function otherDashedCodes(title: string, own: ReadonlySet<string>): string[] {
  const words = title.match(/[A-Za-z0-9]*\d-\d[A-Za-z0-9-]*/g) ?? [];
  return words
    .filter((w) => !/^(?:19|20)\d\d-(?:19|20)\d\d$/.test(w))
    .flatMap((w) => codesIn(w))
    .filter((c) => c.length >= 6 && ![...own].some((o) => c.includes(o)));
}

/** A barcode without its leading zeros: UPC-A, EAN-13 and GTIN-14 of one item compare equal. */
export function gtinKey(digits: string): string {
  return `G${digits.replace(/^0+/, "")}`;
}

export function indexCatalog(catalog: Catalog): CatalogIndex {
  const byId = new Map(catalog.models.map((m) => [m.id, m]));
  const codeShapes = new Map<number, Map<string, string[]>>();
  for (const [code, id] of catalog.codes) {
    // Barcodes and short codes say too little about a sibling's: only part numbers count.
    if (code.startsWith("G") || code.length < 6) continue;
    const shapes = codeShapes.get(id) ?? new Map<string, string[]>();
    shapes.set(codeShape(code), [...(shapes.get(codeShape(code)) ?? []), code]);
    codeShapes.set(id, shapes);
  }
  const brands = new Set(catalog.models.flatMap((m) => m.brand.split(" ").filter(Boolean)));
  const products: IndexedProduct[] = [];
  const brandNamed = new Map<string, Set<string>>();
  const lineTokens = new Map<string, string[]>();
  for (const m of catalog.models) {
    const lt = m.line ? lineWords(m.line, m.brand) : [];
    if (m.line && lt.length) lineTokens.set(m.line.key, lt);
    const own = new Set<string>();
    const phrases: string[][] = [];
    let nameWords = false;
    for (const phrase of [m.displayName, ...m.aliases]) {
      const tokens = trimFiller(titleTokens(phrase));
      if (phrase !== m.displayName && !isUsableAlias(tokens)) continue;
      const words: string[] = [];
      for (const t of tokens) {
        if (NOT_PRODUCT_WORDS.has(t) || brands.has(t) || lt.includes(t)) continue;
        // Pieces of part numbers ("48", "1865"): part numbers are matched as codes.
        if (/^\d{2,}$/.test(t)) continue;
        own.add(canonical(t));
        words.push(canonical(t));
      }
      if (words.length) phrases.push(words);
      if (words.length && phrase === m.displayName) nameWords = true;
    }
    const numbers = new Set([...own].flatMap(numbersOf));
    const plain = new Set([...own].filter((w) => /^\d+$/.test(w)).map(Number));
    const sizes = [...own].filter((w) => isUnitToken(w));
    // "6.0 Ah" is the word "6ah", so the name's decimals come from its text too.
    const decimals = new Set([...decimalsOf([...own]), ...writtenDecimals(m.displayName)]);
    const nameTokens = titleTokens(m.displayName);
    const at = lt.length ? findLine(nameTokens, lt) : null;
    const generation = at ? generationAfter(nameTokens, at) : null;
    const codes = [...(codeShapes.get(m.id)?.values() ?? [])].flat();
    const stems = new Set(codes.map(codeStem));
    const named = new Set([m.displayName, ...m.aliases].flatMap(titleTokens).map(canonical));
    for (const w of m.brand.split(" ")) named.add(canonical(w));
    const ofBrand = brandNamed.get(m.brand) ?? new Set<string>();
    for (const w of named) ofBrand.add(w);
    brandNamed.set(m.brand, ofBrand);
    products.push({
      model: m,
      lineTokens: lt,
      words: [...own],
      phrases,
      numbers,
      plain,
      sizes,
      decimals,
      generation,
      vocabulary: new Set(own),
      codeShapes: codeShapes.get(m.id) ?? new Map(),
      editions: new Set(),
      edition: null,
      telling: new Set(),
      otherOwn: new Set(),
      modelNames: phrases
        .slice(nameWords ? 1 : 0)
        .filter((ph) => ph.some((w) => /[a-z]/.test(w) && /\d/.test(w) && !isUnitToken(w))),
      usual: new Set(),
      varies: new Set(),
      kit: null,
      kitWords: new Set(),
      named,
      brandNamed: ofBrand,
      contents: Math.max(...[m.displayName, ...m.aliases].map((n) => contentsOf(n, named))),
      counted: false,
      pack: unitCount(m.displayName),
      decimalUnits: new Set(),
      codes: new Set(codes),
      lineShapes: new Set(),
      stems,
      stemShapes: new Set([...stems].map(codeShape)),
    });
  }
  // Words every product in a line shares ("gps watch") don't tell them apart. What's left, across
  // the line, is the vocabulary that does.
  const byLine = new Map<string, IndexedProduct[]>();
  for (const p of products)
    if (p.model.line) byLine.set(p.model.line.key, [...(byLine.get(p.model.line.key) ?? []), p]);
  for (const siblings of byLine.values()) {
    const decimalUnits = new Set(
      siblings.flatMap((p) =>
        p.sizes.flatMap((w) => {
          const u = unitOf(w);
          return u && p.decimals.has(u.number) ? [u.unit] : [];
        }),
      ),
    );
    const lineShapes = new Set(siblings.flatMap((p) => [...p.codes].map(digitShape)));
    for (const p of siblings) {
      p.decimalUnits = decimalUnits;
      p.lineShapes = lineShapes;
    }
    if (siblings.length < 2) continue;
    const df = new Map<string, number>();
    for (const p of siblings) for (const w of p.words) df.set(w, (df.get(w) ?? 0) + 1);
    // A kit's name lists what's in it, not what each thing is ("XC6.0 Starter Kit" says nothing of
    // "Lithium-Ion"), so what most single items say is judged among themselves: learning two kits
    // mustn't make "lithium" the word that sets one battery apart.
    const singles = siblings.filter((p) => !saysKit(p.words));
    const peersOf = (p: IndexedProduct) =>
      singles.length > 1 && singles.includes(p) ? singles : siblings;
    for (const p of siblings)
      if (!singles.includes(p))
        p.kit = singles.length ? kitSigns(p, singles) : { words: new Set(), units: new Set() };
    const kitWords = new Set(siblings.flatMap((p) => [...(p.kit?.words ?? [])]));
    const size = (p: IndexedProduct) => [...p.decimals].sort().join(" ");
    for (const p of siblings) {
      p.kitWords = kitWords;
      p.counted =
        p.kit !== null && siblings.some((x) => x.kit && x.contents > 1 && size(x) === size(p));
    }
    for (const p of siblings) p.words = p.words.filter((w) => (df.get(w) ?? 0) < siblings.length);
    const vocabulary = new Set(siblings.flatMap((p) => p.words));
    const editions = new Set<string>();
    // The words after the line in the single items' names: a kit's ("Charger Bag Kit") name what's
    // in it, so a title with one isn't another edition of a single item.
    const singleEditions = new Set<string>();
    for (const p of siblings) {
      const tokens = titleTokens(p.model.displayName);
      const span = findLine(tokens, p.lineTokens);
      const w = span ? editionAfter(tokens, span, brands, vocabulary) : null;
      if (w && vocabulary.has(w) && p.words.includes(w)) {
        editions.add(w);
        if (singles.includes(p)) singleEditions.add(w);
        // A word most of the line has ("redlithium") is its usual one, which sellers leave out.
        const peers = peersOf(p);
        if (peers.filter((x) => x.words.includes(w)).length * 2 < peers.length) p.edition = w;
      }
    }
    // An edition most of the line's items say, together or apart ("REDLITHIUM", "Red Lithium"), is
    // how sellers describe any of them: it doesn't say which one a title means.
    const counted = singles.length > 1 ? singles : siblings;
    const usual = new Set(
      [...editions].filter(
        (w) => counted.filter((x) => writes(x, w, [...vocabulary])).length * 2 >= counted.length,
      ),
    );
    for (const p of siblings) {
      p.vocabulary = vocabulary;
      p.editions = singles.includes(p) ? singleEditions : editions;
      p.usual = usual;
      p.varies = variesOf(p, siblings);
      if (!p.edition) continue;
      p.telling = tellingOf(p, peersOf(p));
      // Not one that is part of a word of its own: "red" says nothing against "REDLITHIUM".
      p.otherOwn = new Set(
        peersOf(p).flatMap((x) =>
          x.edition && !usual.has(x.edition) && !p.words.some((w) => w.startsWith(x.edition ?? ""))
            ? [x.edition]
            : [],
        ),
      );
    }
  }
  for (const siblings of byLine.values()) {
    const [only] = siblings;
    if (!only || siblings.length > 1) continue;
    if (saysKit(only.words)) only.kit = { words: new Set(), units: new Set() };
    only.varies = loneMeasures(only, products);
  }
  const lines = [...lineTokens.entries()]
    .map(([key, tokens]) => ({ key, tokens }))
    .sort((a, b) => b.tokens.join("").length - a.tokens.join("").length);
  const families = new Set<string>();
  for (const l of lines) {
    const first = l.tokens[0];
    if (first && /^[a-z]{3,}$/.test(first)) families.add(first);
  }
  const numbers = new Set(
    lines.flatMap((l) =>
      l.tokens.flatMap((t, i) => (/\d/.test(t) ? [t, `${l.tokens[i - 1] ?? ""}${t}`] : [])),
    ),
  );
  return { catalog, byId, products, lines, families, brands, numbers };
}

/** A title's words, with a word written onto a line's model number apart: "15pro" is "15 pro". */
function wordsOfTitle(title: string, index: CatalogIndex): string[] {
  return titleTokens(title).flatMap((t) => {
    const g = gluedWord(t);
    return g && index.numbers.has(g.code) ? [g.code, g.next] : [t];
  });
}

/** The sizes and capacities a product's name states, each with its unit; decimals have "." for one. */
function measuresOf(p: IndexedProduct): { number: number; unit: string }[] {
  const sizes = p.sizes.map(unitOf).filter((u) => u !== null);
  return [...sizes, ...[...p.decimals].map((number) => ({ number, unit: "." }))];
}

/** See IndexedProduct.varies. */
function variesOf(p: IndexedProduct, siblings: readonly IndexedProduct[]): Set<number> {
  const others = siblings
    .filter((x) => x !== p && x.generation === p.generation)
    .flatMap(measuresOf);
  return new Set(
    measuresOf(p)
      .filter((m) => others.some((n) => n.unit === m.unit && n.number !== m.number))
      .map((m) => m.number),
  );
}

/**
 * The sizes and capacities a title must give one of to be the only product known in its line.
 * Nothing tells its words from those of everything in the line ("18V Lithium-Ion" is any M18
 * tool's), so they're the kinds that vary in the brand's other lines (the M12s come in 2.0 to 6.0,
 * so an M18 may), and for a kit all it states but the line's own number (the "18V" of an M18). Not
 * otherwise: "Canon EOS R10 Mirrorless Camera" is one, whether or not it says "24.2MP".
 */
function loneMeasures(p: IndexedProduct, products: readonly IndexedProduct[]): Set<number> {
  const line = new Set(p.lineTokens.map((t) => Number(/\d+(?:\.\d+)?/.exec(t)?.[0])));
  const vary = new Set(
    products
      .filter((x) => x.model.brand === p.model.brand)
      .flatMap((x) => measuresOf(x).filter((m) => x.varies.has(m.number)))
      .map((m) => m.unit),
  );
  return new Set(
    measuresOf(p)
      .filter((m) => !line.has(m.number) && (p.kit !== null || vary.has(m.unit)))
      .map((m) => m.number),
  );
}

/** See IndexedProduct.telling. */
function tellingOf(p: IndexedProduct, siblings: readonly IndexedProduct[]): Set<number> {
  const plain = new Set(
    siblings
      .filter((x) => x !== p && !x.edition)
      .flatMap(measuresOf)
      .map((m) => m.number),
  );
  return new Set([...variesOf(p, siblings)].filter((n) => !plain.has(n)));
}

/**
 * Whether a product's name has the word, or writes it in two ("Red Lithium" for "redlithium") or
 * run together with another of the line's ("REDLITHIUM" for "red").
 */
function writes(p: IndexedProduct, word: string, vocabulary: readonly string[]): boolean {
  if (p.words.includes(word) || joinedOf(word, p.words)) return true;
  return p.words.some((w) => joinedOf(w, vocabulary)?.includes(word));
}

/**
 * What a title says a product is the kit by, besides "kit": a word none of the line's single items
 * has ("charger"), or a size of a kind none of them comes in (the "28-70mm" of a camera's lens
 * kit). Not a size they come in too: a "6.0Ah" battery isn't the kit with one in it.
 */
function kitSigns(
  p: IndexedProduct,
  singles: readonly IndexedProduct[],
): NonNullable<IndexedProduct["kit"]> {
  const words = new Set(singles.flatMap((x) => x.words));
  const units = new Set(singles.flatMap((x) => x.sizes).map((w) => unitOf(w)?.unit));
  return {
    words: new Set(p.words.filter((w) => /^[a-z]{3,}$/.test(w) && !words.has(w))),
    units: new Set(
      p.sizes.flatMap((w) => {
        const unit = unitOf(w)?.unit;
        return unit && !units.has(unit) ? [w] : [];
      }),
    ),
  };
}

/**
 * The title doesn't say it's a kit, for a product that is one while its line has the items singly;
 * or how many it is, for a 2-pack.
 */
function notTheSet(title: string, tokens: readonly string[], p: IndexedProduct): boolean {
  if (p.pack > 1 && unitCount(title, p.model.brand) !== p.pack) return true;
  const kit = p.kit;
  if (!kit || saysKit(tokens)) return false;
  return !tokens.some((t) => kit.words.has(canonical(t)) || kit.units.has(t));
}

/**
 * The title gives a part number written unlike any of the line's ("Flood Light 2367-20 + XC4.0
 * Battery + Charger"): another item, sold with this one or as part of it.
 */
function withAnotherItem(title: string, p: IndexedProduct): boolean {
  if (p.codes.size === 0) return false;
  return otherDashedCodes(title, p.codes).some(
    (c) => !p.lineShapes.has(digitShape(c)) && ![...p.codes].some((own) => own.startsWith(c)),
  );
}

/**
 * What joins another item to the one a title names: "with charger", "w/ 2 lenses", "+ bag", "&
 * case", past its size or model ("w/ 2.0Ah Battery", "with 24-105mm lens").
 */
const JOINED =
  /(?:\b(?:with|plus|and)\b|\bw\/|(?<=\s)\+|\+(?=\S)|&)\s*(?:(?:an?|the|one|two|extra|\(?\d[\d.,-]*\)?\s*(?:[a-z]{1,3}\b)?|[a-z]{1,4}\d[\d.]*)\s+)*([a-z]{3,})/gi;
/** What any item comes with, not another item: "with box and papers". */
const COMES_WITH =
  /^(?:original|box(?:es)?|packaging|tags?|papers?|paperwork|manuals?|instructions?|receipts?|warranty|free|shipping)$/;

/**
 * The title is of a kit with something else in it, for a product that isn't one: "XC5.0 Battery
 * with Charger Starter Kit" isn't the battery, whether or not the kit is known. Both must be said:
 * many things are called a kit ("Model Kit"), and most come with something ("camera with strap").
 * Not when the product's own name says it's a kit or names what comes with it. A kit "with" the
 * product is no more it than one with something else ("Impact Driver Kit w/ 2.0Ah Battery"), nor is
 * one called after another item ("Hammer Drill Driver Kit 2.0").
 */
function inAKit(title: string, tokens: readonly string[], p: IndexedProduct): boolean {
  if (!saysKit(tokens)) return false;
  if (p.kit || p.phrases.some(saysKit)) return anothersKit(tokens, p, p.brandNamed);
  const kit = title.search(/\bkits?\b/i);
  const own = new Set(titleTokens(`${p.model.brand} ${p.model.displayName}`).map(canonical));
  // A name that says what comes with it ("Camera with 24-105mm Lens") is a kit with that.
  const single = joins(p.model.displayName).length === 0;
  return (
    joins(title).some((j) => !own.has(j.word) || (single && kit >= 0 && j.at > kit)) ||
    namesAKit(title, tokens, p) ||
    anothersKit(tokens, p, p.named)
  );
}

function joins(text: string): { at: number; word: string }[] {
  return [...text.matchAll(JOINED)]
    .map((m) => ({ at: m.index, word: canonical((m[1] as string).toLowerCase()) }))
    .filter((j) => !(COMES_WITH.test(j.word) || KIT_WORDS.has(j.word) || /^[ivx]+$/.test(j.word)));
}

/** What sort of kit, not what's in it: "Starter Kit", "Model Kit". General English. */
const SORT_OF_KIT = /^(?:starter|value|complete|full|model|building|construction|craft|hobby|diy)$/;

/**
 * The words right before "kit", nearest first, without the brand and the line: what a title calls the
 * kit, "charger" and "battery" of a "Battery & Charger Kit".
 */
function kitName(tokens: readonly string[], p: IndexedProduct): string[] {
  const at = tokens.findIndex((t) => canonical(t) === "kit");
  const line = new Set([...p.model.brand.split(" "), ...p.lineTokens, ...KIT_WORDS]);
  return tokens
    .slice(0, Math.max(0, at))
    .filter((t) => /^[a-z]{3,}$/.test(t) && !NOT_PRODUCT_WORDS.has(t) && !line.has(t))
    .map(canonical)
    .reverse()
    .slice(0, 3);
}

/** The item before what joins it to another: "charger" in "Charger 48-59-2401 + 2.0Ah Battery". */
const JOINED_TO =
  /(?<![a-z])([a-z]{3,})\s*(?:(?<=\s)[^\s\d]*\d\S*\s+)*(?:\b(?:with|plus|and)\b|\bw\/|\+|&)/gi;
/** Two part numbers joined, of two items: "48-59-2401 + 48-11-2420". */
const TWO_NUMBERS =
  /(\d{2,}(?:-\d{2,})+)[a-z]?\)?\s*(?:\b(?:with|plus|and)\b|\bw\/|\+|&)\s*\(?(?=(\d{2,}(?:-\d{2,})+))/gi;

/**
 * The title calls it a kit of something the line's kits have and its single items don't: "Battery
 * (48-11-2420) & Charger Kit" isn't the battery, even by its own part number. Not when it's called a
 * kit of the product itself: that's what a "Drill Driver Kit with Charger" is sold as. Unless it
 * names the other item first: "Charger + 48-11-2420 Battery Kit", "48-59-2401 & 48-11-2420 Kit".
 * "Drill Kit with 2 Batteries & Charger" names the drill first.
 */
function namesAKit(title: string, tokens: readonly string[], p: IndexedProduct): boolean {
  if (p.kit || p.phrases.some(saysKit)) return false;
  const own = (code = "") => p.codes.has(code.replaceAll("-", ""));
  if ([...title.matchAll(TWO_NUMBERS)].some((m) => !own(m[1]) && own(m[2]))) return true;
  const line = new Set([...p.model.brand.split(" "), ...p.lineTokens, ...p.usual]);
  const names = (w: string) => /^[a-z]{3,}$/.test(w) && p.named.has(w) && !line.has(w);
  for (const m of title.matchAll(JOINED_TO)) {
    const w = canonical((m[1] as string).toLowerCase());
    if (titleTokens(title.slice(0, m.index)).some((t) => names(canonical(t)))) break;
    if (p.kitWords.has(w) && !p.named.has(w) && !COMES_WITH.test(w)) return true;
  }
  for (const w of kitName(tokens, p)) {
    if (p.named.has(w)) return false;
    if (p.kitWords.has(w)) return true;
  }
  return false;
}

/**
 * The title gives another item's part number, written unlike the product's, and doesn't call the kit
 * after the product: "Inflator 2848-20 Kit … Battery Charger 48-59-1852B" isn't the 48-59-1852B.
 */
function inAnothersKit(title: string, tokens: readonly string[], p: IndexedProduct): boolean {
  const own = new Set([...p.codes].map(digitShape));
  if (own.size === 0 || kitName(tokens, p).some((w) => p.named.has(w))) return false;
  return otherDashedCodes(title, p.codes).some((c) => !own.has(digitShape(c)));
}

/** The title is of a kit of something else: none of the words right before "kit" are in `named`. */
function anothersKit(
  tokens: readonly string[],
  p: IndexedProduct,
  named: ReadonlySet<string>,
): boolean {
  const words = kitName(tokens, p);
  if (words.length === 0 || SORT_OF_KIT.test(words[0] as string)) return false;
  return !words.some((w) => named.has(w) || p.usual.has(w) || joinedOf(w, [...named]));
}

/** Two of something, for what a kit has in it: "Dual XC5.0", "2 Batteries", "Two 5.0Ah Batteries", "2-Pack". */
function contentsOf(text: string, named: ReadonlySet<string>): number {
  if (/\b(?:dual|twin|double)\b/i.test(text)) return 2;
  // "2 Batteries", "2-Battery": a number, maybe a size, and a thing the product's names have.
  for (const m of joinDecimals(text).matchAll(
    /(?<![\w.])(\d|two|three|four)[\s-]+(?:[a-z]{0,4}\d+(?:\.\d+)?\s*[a-z]{0,2}\s+)?([a-z]{4,})/gi,
  )) {
    const n = NUMBERS[(m[1] as string).toLowerCase()] ?? Number(m[1]);
    if (n > 1 && named.has(canonical((m[2] as string).toLowerCase()))) return n;
  }
  return unitCount(text);
}
const NUMBERS: Record<string, number> = { two: 2, three: 3, four: 4 };

/**
 * A title of a kit with two of its item in, for a kit that doesn't say so while a sibling of the same
 * size does: "XC5.0 Kit 2 Batteries + Charger" is the "Dual XC5.0 Kit". Without such a sibling
 * it may well be this one, whose name just leaves the count out.
 */
function otherContents(title: string, p: IndexedProduct): boolean {
  return p.counted && p.contents === 1 && contentsOf(title, p.brandNamed) > 1;
}

/** A line's own words: its name without the brand ("m18", "fenix 8"). */
function lineWords(line: ProductLine, brand: string): string[] {
  const b = new Set(brand.split(" "));
  return trimFiller(titleTokens(line.name).filter((t) => !b.has(t)));
}

/**
 * The numbers a title states: every number on its own ("3" in "3/8 in.", "6.0"); the decimals as
 * the seller wrote them, units and all ("6.0" in "6.0Ah", "1.5" in 1.5"), which can contradict a
 * product's; the bare decimals, on their own or in a word ("3.0", "cp3.0"); and the numbers with
 * a unit ("3ah", "2in"). A whole number alone is often a fraction or a count ("3/8", "3-Tool",
 * "3 Pack"), never a capacity or a size.
 */
interface TitleNumbers {
  all: ReadonlySet<number>;
  decimals: ReadonlySet<number>;
  bareDecimals: ReadonlySet<number>;
  /** Each number with a unit, as "3|ah". */
  withUnit: ReadonlySet<string>;
}

/** The decimals a text gives as written, units and all: 6 in "6.0Ah", whose word is "6ah". */
function writtenDecimals(text: string): number[] {
  return [...joinDecimals(text).matchAll(/\d+\.\d+/g)].map((m) => Number(m[0]));
}

function titleNumbers(text: string, tokens: readonly string[]): TitleNumbers {
  // Tokens write "6.0Ah" as "6ah", so the decimals come from the text too.
  const decimals = new Set([...decimalsOf(tokens), ...writtenDecimals(text)]);
  return {
    all: new Set(tokens.filter((t) => /^\d+(?:\.\d+)?$/.test(t)).map((t) => Number(t))),
    decimals,
    bareDecimals: new Set(decimalsOf(tokens.filter((t) => !isUnitToken(t)))),
    withUnit: new Set(
      tokens.flatMap((t) => {
        const u = unitOf(t);
        return u ? [`${u.number}|${u.unit}`] : [];
      }),
    ),
  };
}

/**
 * Whether the title states one of the product's measured numbers ("3.0" in "CP3.0", "3" in
 * "3.0Ah"): as a bare decimal ("3.0"), or with a unit the product states it in ("3Ah" when its
 * name says "3.0Ah"). Never with another unit: a 3" cut-off tool isn't the 3.0Ah battery.
 */
function statesMeasured(numbers: TitleNumbers, p: IndexedProduct, n: number): boolean {
  if (numbers.bareDecimals.has(n)) return true;
  // "XC4.0" is a "4.0Ah" where its line's names write decimals so.
  if (p.decimals.has(n) && [...p.decimalUnits].some((u) => numbers.withUnit.has(`${n}|${u}`)))
    return true;
  return p.sizes.some((w) => {
    const u = unitOf(w);
    return u !== null && u.number === n && numbers.withUnit.has(`${n}|${u.unit}`);
  });
}

/** The smallest whole number a title may give a size as, without its unit: "Fenix 8 51", not "2 pack". */
const BARE_SIZE = 10;

/**
 * Whether the title gives a size or capacity that varies in the product's line, or none does.
 * Without one, words of description decide it ("Lithium-Ion Battery" fits every battery of the
 * line, and its tools), so it can't be said which product it is.
 */
function givesVarying(numbers: TitleNumbers, p: IndexedProduct): boolean {
  if (p.varies.size === 0) return true;
  return [...p.varies].some(
    (n) =>
      numbers.decimals.has(n) ||
      statesMeasured(numbers, p, n) ||
      (n >= BARE_SIZE && numbers.all.has(n)),
  );
}

/**
 * Whether a title's number stands for one the product's name states: a bare number ("2 pack")
 * by any number, a measured one ("CP3.0", "3.0Ah", "51mm") only as statesMeasured allows.
 */
function agrees(numbers: TitleNumbers, p: IndexedProduct, n: number): boolean {
  return p.plain.has(n) ? numbers.all.has(n) : statesMeasured(numbers, p, n);
}

/**
 * Whether the title has this product word: the word itself, or its number alone ("6.0" for "6ah"
 * or "xc6.0", since titles often leave the unit or the prefix off). The number must be measured
 * in a way the product is: "3/8 in.", "3-Tool" and 3" don't say "CP3.0" or "3.0Ah".
 */
function hasWord(
  title: readonly string[],
  numbers: TitleNumbers,
  p: IndexedProduct,
  word: string,
): boolean {
  if (title.includes(word) || title.some((t) => canonical(t) === word)) return true;
  const n = /^[a-z]*(\d+(?:\.\d+)?)[a-z]*$/.exec(word);
  return n !== null && /[a-z]/.test(word) && statesMeasured(numbers, p, Number(n[1]));
}

/** A measured product word the title contradicts: "47mm" in the title for a 51mm product. */
function contradicts(title: readonly string[], word: string): boolean {
  const u = unitOf(word);
  if (!u) return false;
  return title.some((t) => {
    const v = unitOf(t);
    return v !== null && v.unit === u.unit && v.number !== u.number;
  });
}

/** A word without a decimal run onto it: "xc" in "xc6.0", as sellers also write "XC 6.0". */
const withoutDecimal = (word: string) => word.replace(/^([a-z]+)\d+\.\d+$/, "$1");

/**
 * The title has a sibling's word for the same number and not the product's own: "CP3.0" for the
 * "XC3.0". Only words the line's products are named by, so a seller's own shorthand says nothing.
 */
function otherSeries(title: readonly string[], p: IndexedProduct): boolean {
  const numbered = /^[a-z]+(\d+\.\d+)$/;
  const mine = p.words.filter((w) => numbered.test(w));
  if (mine.length === 0 || mine.some((w) => title.includes(w))) return false;
  return title.some((t) => {
    const n = p.vocabulary.has(t) ? numbered.exec(t)?.[1] : undefined;
    return n !== undefined && mine.some((w) => numbered.exec(w)?.[1] === n);
  });
}

/** The title states a size or a capacity the product doesn't have: "47mm" for a 51mm, "5.0" for 6.0. */
function contradicted(title: readonly string[], numbers: TitleNumbers, p: IndexedProduct): boolean {
  if (p.sizes.some((w) => contradicts(title, w)) || otherSeries(title, p)) return true;
  return p.decimals.size > 0 && [...numbers.decimals].some((d) => !p.decimals.has(d));
}

/**
 * For a want: the title states another size or capacity, and not the product's own alongside it.
 * "4.0" or "6.0Ah" rules out the 3.0; "4.0 3.0 2.0 and 1.5 batteries" offers it among others.
 * Judged size by size: a "12V" every sibling shares says nothing for the "3.0Ah".
 */
function statesNoneOf(title: readonly string[], numbers: TitleNumbers, p: IndexedProduct): boolean {
  const sizeOut = p.sizes.some((w) => contradicts(title, w) && !title.includes(w));
  const decimalOut =
    p.decimals.size > 0 &&
    [...numbers.decimals].some((d) => !p.decimals.has(d)) &&
    ![...numbers.decimals].some((d) => p.decimals.has(d));
  return sizeOut || decimalOut;
}

/** The title states a size or capacity that tells this product from its siblings: "CP3.0", "3.0Ah". */
function statesOwnMeasure(title: readonly string[], p: IndexedProduct): boolean {
  // Its own word for it ("cp3.0"), not the number alone: "XC3.0 48-11-2402" is another battery
  // of the same capacity, "CP3.0 & CP1.5 … charger 48-59-2401" a lot with the one wanted.
  return p.words.some(
    (w) =>
      /\d/.test(w) &&
      /[a-z]/.test(w) &&
      !isUnitToken(w) &&
      p.vocabulary.has(w) &&
      title.includes(w),
  );
}

/**
 * The listing states a part number of a shape the product's have, and none of them: a sibling
 * ("010-02904-00" or "010-03198-00" for the 010-02904-20). Only what the seller says it is, the
 * title and the part-number field, not the description, which may list others it fits.
 */
function otherCode(stated: readonly string[], p: IndexedProduct): boolean {
  const byShape = new Map<string, string[]>();
  for (const c of stated) {
    if (!p.codeShapes.has(codeShape(c))) continue;
    byShape.set(codeShape(c), [...(byShape.get(codeShape(c)) ?? []), c]);
  }
  for (const [shape, codes] of byShape) {
    const own = p.codeShapes.get(shape) ?? [];
    if (!codes.some((c) => own.includes(c))) return true;
  }
  // One written like the product's but for a letter at the end is another product's when its digits
  // differ too: "48-59-1812" isn't the 48-59-1852B, "48-59-1852" may be.
  const like = stated.map(codeStem).filter((s) => p.stemShapes.has(codeShape(s)));
  return like.length > 0 && !like.some((s) => p.stems.has(s));
}

/**
 * The first word after a line that could be an edition ("pro" in "Fenix 8 Pro", "solar" in
 * "Fenix 8 47mm Solar"): past sizes, a generation, listing words, brands, the unit after a bare
 * number ("3.0 amp"), and any word `keep` turns down.
 */
function editionAfter(
  tokens: readonly string[],
  span: { end: number },
  brands: ReadonlySet<string>,
  vocabulary: ReadonlySet<string>,
  keep: (word: string) => boolean = () => true,
): string | null {
  for (let i = span.end; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (isUnitToken(t) || /^\d+(?:\.\d+)?$/.test(t) || NOT_PRODUCT_WORDS.has(t) || brands.has(t))
      continue;
    // Not the unit of a bare number ("3.0 amp"), unless it's a word that tells the line's products
    // apart ("4.0 REDLITHIUM").
    const afterNumber = i > span.end && /^\d+(?:\.\d+)?$/.test(tokens[i - 1] as string);
    if (afterNumber && !/\d/.test(t) && !vocabulary.has(canonical(t))) continue;
    if (!keep(canonical(t))) continue;
    return canonical(t);
  }
  return null;
}

/**
 * The title says the product's own edition somewhere ("multi sport" for "multisport", or run
 * together with another of its words; "XC High Output 5.0 Ah" for "XC5.0"), or has a seller name of
 * its own ("CP3.0" for a "REDLITHIUM 3.0", whether or not it says "REDLITHIUM"), or it has none.
 */
function saysEdition(tokens: readonly string[], numbers: TitleNumbers, p: IndexedProduct): boolean {
  const e = p.edition;
  if (!e) return true;
  const title = new Set(spelledAs(tokens, p).map(canonical));
  // "XC Extended Capacity … 4.0Ah" says "XC4.0", in two places.
  const says = (w: string) => {
    const n = /^[a-z]+(\d+\.\d+)$/.exec(w)?.[1];
    return n !== undefined && title.has(withoutDecimal(w)) && statesMeasured(numbers, p, Number(n));
  };
  if (says(e) || p.modelNames.some((name) => name.every((w) => title.has(w) || says(w))))
    return true;
  return tokens.some(
    (t, i) =>
      canonical(t) === e ||
      withoutDecimal(t) === e ||
      canonical(t + (tokens[i + 1] ?? "")) === e ||
      // "REDLITHIUM" says the "Lithium" of a product named "… Lithium-Ion Battery Red".
      (joinedOf(canonical(t), p.words)?.includes(e) ?? false),
  );
}

/**
 * The title names a sibling's edition right after the line, one this product's name doesn't
 * have: "Fenix 8 Pro" or "Fenix 8 47mm Solar" for the plain Fenix 8 47mm. Only a word a sibling's
 * name has in that place: later words ("… Sapphire Titanium") and feature words ("Fenix 8 GPS")
 * are often description, which a sibling's name having doesn't make another product.
 */
function otherEdition(
  tokens: readonly string[],
  numbers: TitleNumbers,
  span: { end: number },
  p: IndexedProduct,
  brands: ReadonlySet<string>,
): boolean {
  const next = editionAfter(tokens, span, brands, p.vocabulary);
  // "XC3.0" says a sibling's "XC" as "XC 3.0" does.
  const w = next && !p.editions.has(next) ? withoutDecimal(next) : next;
  if (!w || !p.editions.has(w) || p.words.includes(w)) return false;
  // "REDLITHIUM XC6.0" for the "XC 6.0": the line's usual word, on a size that only this edition
  // comes in. Not "Pro 128GB" for a plain 128GB: most of the line is a Pro, one of them that size.
  if (p.usual.has(w) && statesTelling(tokens, numbers, p)) return false;
  // Its own words run together: "REDLITHIUM" for a product named "… Lithium-Ion Battery Red".
  if (joinedOf(w, p.words)) return false;
  // "XC 6.0" for a product named "XC6.0".
  return !p.words.some((x) => x.startsWith(w) && /^\d/.test(x.slice(w.length)));
}

/**
 * The title never says the product's own edition, and the first word after the line that tells
 * siblings apart is another: "Fenix 8 AMOLED 51mm", "Fenix 8 Sapphire 51mm" and "Fenix 8 GPS
 * AMOLED Sapphire" for the "Fenix 8 Pro 51mm AMOLED Sapphire", whether or not a sibling's name
 * starts "Fenix 8 Sapphire".
 */
function leavesOutEdition(
  tokens: readonly string[],
  numbers: TitleNumbers,
  span: { end: number },
  p: IndexedProduct,
  brands: ReadonlySet<string>,
): boolean {
  return (
    !saysEdition(tokens, numbers, p) &&
    editionAfter(tokens, span, brands, p.vocabulary, (x) => p.vocabulary.has(x)) !== null
  );
}

/**
 * The title states a size or capacity that stands for the product without its edition (see
 * IndexedProduct.telling), and names no sibling's edition: "M12 battery 3.0" may be the "M12
 * REDLITHIUM 3.0", when no plain M12 is a 3.0. Leaving a word out isn't saying otherwise; "M12
 * Lithium-Ion XC 3.0" is.
 */
function statesTelling(
  tokens: readonly string[],
  numbers: TitleNumbers,
  p: IndexedProduct,
): boolean {
  if (![...p.telling].some((n) => statesMeasured(numbers, p, n))) return false;
  return !tokens.some((t) => p.otherOwn.has(t) || p.otherOwn.has(withoutDecimal(t)));
}

/** The product's own words the title has. */
function wordsIn(title: readonly string[], numbers: TitleNumbers, p: IndexedProduct): string[] {
  const spelled = spelledAs(title, p);
  return p.words.filter((w) => hasWord(spelled, numbers, p, w));
}

/**
 * Two of the product's words a title word runs together ("redlithium" for its "red" and
 * "lithium"), in either order: sellers and catalogue titles write such words both ways.
 */
function joinedOf(t: string, words: readonly string[]): [string, string] | null {
  for (const a of words) {
    if (a.length < 2 || !t.startsWith(a)) continue;
    const b = t.slice(a.length);
    if (b.length >= 2 && words.includes(b)) return [a, b];
  }
  return null;
}

/**
 * The title's words, plus the product's words it writes another way: run together ("REDLITHIUM"
 * for "Red Lithium") or apart ("Red Lithium" for "REDLITHIUM").
 */
function spelledAs(title: readonly string[], p: IndexedProduct): string[] {
  const out = [...title];
  for (const t of title) {
    out.push(...(joinedOf(t, p.words) ?? []));
    // "XC6.0" says the "XC" of a name that writes them apart.
    if (p.words.includes(withoutDecimal(t))) out.push(withoutDecimal(t));
  }
  for (let i = 0; i + 1 < title.length; i++) {
    const both = `${title[i]}${title[i + 1]}`;
    if (p.words.includes(both)) out.push(both);
  }
  return out;
}

/**
 * Title words that tell a sibling apart but aren't this product's: "2 pack" in a title counts
 * against the single battery, "body" against the kit. A number counts as the product's when its
 * words state it ("6.0" for "xc6.0").
 */
function against(title: readonly string[], p: IndexedProduct, next: string | null): number {
  // A word that is the product's own written another way says nothing against it.
  const apart = new Set<string>();
  for (let i = 0; i + 1 < title.length; i++)
    if (p.words.includes(`${title[i]}${title[i + 1]}`))
      apart.add(title[i] as string).add(title[i + 1] as string);
  let n = 0;
  for (const t of new Set(title)) {
    // "XC3.0" says "XC" when the line's names write them apart.
    const word = canonical(t);
    const w = p.vocabulary.has(word) ? word : withoutDecimal(word);
    if (!p.vocabulary.has(w) || p.words.includes(w)) continue;
    // The line's usual word, where an edition goes, says nothing against one named by its own.
    if (p.edition && w === next && p.usual.has(w)) continue;
    if (apart.has(t) || joinedOf(w, p.words)) continue;
    const nums = numbersOf(w);
    if (nums.length && nums.every((x) => p.numbers.has(x))) continue;
    n++;
  }
  return n;
}

export function classify(
  listing: {
    title: string;
    description: string | null;
    mpn: string | null;
    condition: string | null;
    /** On a classifieds site, whose ads may be from someone buying: its price (null when none). */
    classified?: { price: number | null } | undefined;
  },
  index: CatalogIndex,
): Classification {
  // Someone buying ("We buy iPhones", "WANTED: M12 batteries") sells no product, and names no price.
  if (listing.classified && isWantedAd(listing.title, listing.classified.price)) {
    return {
      modelId: null,
      candidates: [],
      line: null,
      confidence: 0,
      flags: ["wanted_ad"],
      matched: null,
    };
  }
  const tokens = wordsOfTitle(withoutPricesOrAges(listing.title), index);
  const flags = new Set<ClassificationFlag>();
  let modelId: number | null = null;
  let candidates: number[] = [];
  let confidence = 0;
  let matched: string | null = null;
  let product: { start: number } | null = null;

  // 1. A part number or barcode identifies the product exactly.
  const codes = [
    ...normalizeMpns(listing.mpn),
    ...codesIn(listing.title),
    ...codesIn(listing.description),
  ];
  // Unless the title is of a kit with it in: "Battery (48-11-2420) & Charger Kit", or "Inflator
  // 2848-20 Kit … Battery Charger 48-59-1852B", with another item's number too.
  const kit = saysKit(tokens);
  const ofAKit = (id: number) => {
    const p = index.products.find((x) => x.model.id === id);
    return (
      p !== undefined &&
      (namesAKit(listing.title, tokens, p) || inAnothersKit(listing.title, tokens, p))
    );
  };
  for (const c of codes) {
    const id = index.catalog.codes.get(c);
    if (id !== undefined && index.byId.has(id) && !(kit && ofAKit(id))) {
      modelId = id;
      confidence = 0.95;
      matched = c;
      break;
    }
  }

  // 2. Otherwise by name, within the lines the title names.
  if (modelId === null) {
    const stated = [...normalizeMpns(listing.mpn), ...codesIn(listing.title)].filter(
      (c) => !c.startsWith("G"),
    );
    const numbers = titleNumbers(listing.title, tokens);
    const versions = versionsIn(listing.title);
    let scored: {
      p: IndexedProduct;
      score: number;
      has: readonly string[];
      against: number;
      at: number;
      /** The title leaves out its edition or that it's a kit, or names another item: not surely it. */
      unsaid: boolean;
      /** It's a kit or a pack and the title doesn't say so, or the title is of a kit with it in. */
      loose: boolean;
    }[] = [];
    for (const p of index.products) {
      if (laterVersion(tokens, versions, p)) continue;
      let at = -1;
      let unsaid = false;
      let next: string | null = null;
      if (p.lineTokens.length) {
        const span = findLine(tokens, p.lineTokens, p.model.brand);
        if (!span) continue;
        // "a7 III" isn't the a7 IV.
        const gen = generationAfter(tokens, span);
        if (p.generation && gen && gen !== p.generation) continue;
        if (otherEdition(tokens, numbers, span, p, index.brands)) continue;
        unsaid = leavesOutEdition(tokens, numbers, span, p, index.brands);
        if (unsaid && !statesTelling(tokens, numbers, p)) continue;
        next = editionAfter(tokens, span, index.brands, p.vocabulary);
        at = span.start;
      }
      if (contradicted(tokens, numbers, p) || otherCode(stated, p)) continue;
      if (kit && otherContents(listing.title, p)) continue;
      // How much of its own words the title has. Without a line, one of its names must be there,
      // every word of it.
      const has = wordsIn(tokens, numbers, p);
      const s = p.lineTokens.length
        ? p.words.length
          ? has.length / p.words.length
          : 1
        : p.phrases.some((ph) => ph.every((w) => hasWord(tokens, numbers, p, w)))
          ? 1
          : 0;
      if (p.lineTokens.length === 0 && s < 1) continue;
      if (s === 0) continue;
      const loose = notTheSet(listing.title, tokens, p) || inAKit(listing.title, tokens, p);
      unsaid ||= loose || withAnotherItem(listing.title, p);
      scored.push({ p, score: s, has, against: against(tokens, p, next), at, unsaid, loose });
    }
    // A battery whose capacity the title gives settles it over the kit with one in it, and a kit the
    // title says over the battery in it.
    if (
      scored.some(
        (x) =>
          !x.unsaid && x.score >= MIN_SCORE && x.p.varies.size > 0 && givesVarying(numbers, x.p),
      )
    )
      scored = scored.filter((x) => !x.loose);
    // One whose own edition or seller name the title says settles it over those it doesn't.
    if (scored.some((x) => x.p.edition && !x.unsaid && x.score >= MIN_SCORE))
      scored = scored.filter((x) => !x.unsaid);
    // The products the title says least against, then the ones it says most for.
    const under = scored.filter((x) => x.score < MIN_SCORE);
    scored = scored.filter((x) => x.score >= MIN_SCORE);
    const fewest = Math.min(...scored.map((x) => x.against));
    scored = scored.filter((x) => x.against === fewest);
    scored.sort((a, b) => b.score - a.score || a.p.model.id - b.p.model.id);
    // One under the minimum can't win, but it's still a rival when the title has every word for it
    // that it has for the leader: "Fenix 8 Sapphire" says as much for a sibling with a longer name
    // ("… 47mm Sapphire AMOLED GPS Smartwatch Titanium") as for a shorter one. Not when it's other
    // words ("Interchangeable Lens Camera Body" is the body, whatever "lens" says for the kit), or
    // when the title leaves out its edition ("Fenix 8 Sapphire" isn't the "Fenix 8 Pro … Sapphire").
    const leader = scored[0];
    if (leader) {
      for (const x of under)
        if (
          x.against <= fewest &&
          leader.has.every((w) => x.has.includes(w)) &&
          saysEdition(tokens, numbers, x.p)
        )
          scored.push(x);
      scored.sort((a, b) => b.score - a.score || a.p.model.id - b.p.model.id);
    }
    // Nothing tells them apart, but the title names their line: the products whose numbers agree
    // with the title's ("6.0" in "Milwaukee M18 6.0 battery") are the candidates.
    if (scored.length === 0 && numbers.all.size) {
      for (const p of index.products) {
        if (!p.lineTokens.length || laterVersion(tokens, versions, p)) continue;
        const span = findLine(tokens, p.lineTokens, p.model.brand);
        if (!span) continue;
        const gen = generationAfter(tokens, span);
        if (p.generation && gen && gen !== p.generation) continue;
        if (otherEdition(tokens, numbers, span, p, index.brands)) continue;
        if (leavesOutEdition(tokens, numbers, span, p, index.brands)) continue;
        if (contradicted(tokens, numbers, p) || otherCode(stated, p)) continue;
        if (
          [...numbers.all].every(
            (n) =>
              (p.numbers.has(n) && agrees(numbers, p, n)) ||
              p.lineTokens.some((t) => t === String(n)),
          )
        ) {
          const loose = notTheSet(listing.title, tokens, p) || inAKit(listing.title, tokens, p);
          scored.push({
            p,
            score: MIN_SCORE,
            has: [],
            against: 0,
            at: span.start,
            unsaid: loose || withAnotherItem(listing.title, p),
            loose,
          });
        }
      }
    }
    const best = scored[0];
    if (best) {
      const close = scored.filter((x) => best.score - x.score < CLOSE).slice(0, MAX_CANDIDATES);
      if (close.every((x) => x.loose)) {
        // Kits and packs alone, and the title says neither: the item on its own, not learned yet.
        // Or items on their own alone, and the title is of a kit with one: the kit isn't learned yet.
      } else if (close.length === 1 && (best.unsaid || !givesVarying(numbers, best.p))) {
        // "Fenix 8 51mm" when only a Pro comes in 51mm so far: maybe it, maybe one not learned yet.
        // "M12 Lithium-Ion Battery" when they come in 2.0 to 6.0: any of them, or a tool.
      } else if (close.length === 1) {
        modelId = best.p.model.id;
        confidence = 0.5 + 0.4 * best.score;
      } else {
        candidates = close.map((x) => x.p.model.id);
        flags.add("ambiguous");
        confidence = 0.4;
      }
      if (modelId !== null || candidates.length)
        matched = best.p.model.line?.name ?? best.p.model.displayName;
      if (best.at >= 0) product = { start: best.at };
    }
  }

  const model = modelId === null ? undefined : index.byId.get(modelId);
  if (model?.status === "provisional") {
    flags.add("provisional");
    confidence = Math.min(confidence, 0.7);
  }

  // The line: the product's, or one every candidate shares, or one the title names.
  let line: string | null = model?.line?.key ?? null;
  if (!line && candidates.length) {
    const lines = new Set(candidates.map((id) => index.byId.get(id)?.line?.key ?? null));
    if (lines.size === 1) line = [...lines][0] ?? null;
  }
  if (!line) {
    for (const l of index.lines) {
      const span = findLine(tokens, l.tokens, l.key.split("|")[0]);
      if (span) {
        line = l.key;
        product ??= { start: span.start };
        break;
      }
    }
  }
  if (model && !product) product = productStart(tokens, model);

  if (isAccessory(tokens, product ?? forProduct(tokens, index))) flags.add("accessory");
  if (isBoxOnly(listing.title)) flags.add("accessory");
  // Its brand is named only as what it's for: "M12 3.0Ah Battery for Milwaukee 48-11-2411" is
  // another maker's, whatever part numbers it stands in for.
  if (line && forTheBrand(tokens, line.split("|")[0] ?? "")) flags.add("accessory");
  // Only the line is known, and the title says what it's for: "2X M12 USB Power Source for
  // Milwaukee 12V Battery" is an accessory, as catalog learning reads it. A product of the line
  // ("M12 3.0Ah Battery Pack for M12 tools") has its words before "for", so it never gets here.
  if (modelId === null && candidates.length === 0 && line && forTheLine(tokens, line, index))
    flags.add("accessory");

  return {
    modelId,
    candidates,
    line,
    confidence,
    flags: [...flags].sort(),
    matched,
  };
}

/**
 * Whether a listing's title rules a product out, much as step 2 of classify() does: it names the
 * product's line but another generation or edition, states sizes or capacities and none is the
 * product's, or a part number of its shape that isn't its own. A want uses it for listings whose
 * exact product isn't known ("Milwaukee M12 battery 4.0" isn't the M12 3.0 wanted; a lot of
 * "4.0 3.0 2.0" batteries may be). Unlike classify(), a title offering several sizes keeps them.
 */
export function titleRulesOut(
  listing: { title: string; mpn: string | null },
  productId: number,
  index: CatalogIndex,
): boolean {
  const p = index.products.find((x) => x.model.id === productId);
  if (!p) return false;
  const tokens = wordsOfTitle(listing.title, index);
  const numbers = titleNumbers(listing.title, tokens);
  if (p.lineTokens.length) {
    const span = findLine(tokens, p.lineTokens, p.model.brand);
    if (span) {
      const gen = generationAfter(tokens, span);
      if (p.generation && gen && gen !== p.generation) return true;
      if (otherEdition(tokens, numbers, span, p, index.brands)) return true;
      if (
        leavesOutEdition(tokens, numbers, span, p, index.brands) &&
        !statesTelling(tokens, numbers, p)
      )
        return true;
    }
  }
  const stated = [...normalizeMpns(listing.mpn), ...codesIn(listing.title)].filter(
    (c) => !c.startsWith("G"),
  );
  // A lot may name another item's part number (a charger's) beside the product's own capacity.
  if (otherSeries(tokens, p)) return true;
  return statesNoneOf(tokens, numbers, p) || (otherCode(stated, p) && !statesOwnMeasure(tokens, p));
}

/** Whether a title gives a later version of a product than its names do: "R6 Mark II" for the R6. */
export function saysLaterVersion(title: string, productId: number, index: CatalogIndex): boolean {
  const p = index.products.find((x) => x.model.id === productId);
  return !!p && laterVersion(wordsOfTitle(title, index), versionsIn(title), p);
}

/** Where a product's name starts in a title: its line, else its own name. */
function productStart(tokens: readonly string[], m: CatalogModel): { start: number } | null {
  const brand = new Set(m.brand.split(" "));
  const words = trimFiller(titleTokens(m.line?.name ?? m.displayName).filter((t) => !brand.has(t)));
  const span = findPhrase(tokens, words);
  return span ? { start: span.start } : null;
}

/**
 * Accessories are judged by how listings are phrased, never by product words: a list of accessory
 * words can't know every kind of product, and misreads a product described with its parts ("…
 * Smartwatch - Black Silicone Band"). An accessory names the product it's for after "for",
 * "compatible" or "fits" ("Silicone Band for Garmin Fenix 8"), or starts with "For" and names one
 * ("For Dyson V11 Filter"; not "For the Gods! Board Game"). Anything
 * phrased otherwise ("Garmin Fenix 8/7/6/5 Charger Dock") is left for people and the assistant
 * to prune: guessing from how numbers line up also caught real products ("Sony a7 IV a7IV",
 * "Milwaukee M18 48-11-1865").
 */
function isAccessory(tokens: readonly string[], product: { start: number } | null): boolean {
  if (!product) return false;
  for (let i = 0; i < product.start; i++) if (forWordAt(tokens, i)) return true;
  return false;
}

/** Fewer products of a brand than this don't say what it makes. */
const OWN_MIN_PRODUCTS = 3;

/**
 * The kinds of thing the catalog knows a search's brand for: "battery" in "milwaukee m18 battery", when
 * at least half the catalog's Milwaukee products are batteries. There, one "for Milwaukee" is a copy.
 * What a product comes "with" isn't what it is: "Fenix 8 with Black Band".
 */
export function ownThings(query: string, catalog: Catalog): ReadonlySet<string> {
  const q = titleTokens(query);
  const brands = new Set(
    catalog.models
      .filter(
        (m) =>
          findPhrase(q, m.brand.split(" ").filter(Boolean)) !== null ||
          titleTokens(m.line?.name ?? "").some((w) => /^[a-z]+\d/.test(w) && q.includes(w)),
      )
      .map((m) => m.brand),
  );
  const out = new Set<string>();
  for (const brand of brands) {
    const names = catalog.models
      .filter((m) => m.brand === brand)
      .map((m) =>
        titleTokens(m.displayName.replace(/\b(?:with|w\/|for)(?!\w).*$/i, "")).map(singular),
      );
    if (names.length < OWN_MIN_PRODUCTS) continue;
    for (const w of q.map(singular))
      if (/^[a-z]{3,}$/.test(w) && names.filter((n) => n.includes(w)).length * 2 >= names.length)
        out.add(w);
  }
  return out;
}

/** The title names the brand first right after a "for". */
function forTheBrand(tokens: readonly string[], brand: string): boolean {
  const at = findPhrase(tokens, brand.split(" ").filter(Boolean))?.start ?? -1;
  for (let i = Math.max(0, at - FOR_REACH); i < at; i++) if (forWordAt(tokens, i)) return true;
  return false;
}

/** The title says it's "for" a brand, a family or the line itself ("for Milwaukee 12V", "for M12"). */
function forTheLine(tokens: readonly string[], line: string, index: CatalogIndex): boolean {
  const own = new Set(index.lines.find((l) => l.key === line)?.tokens ?? []);
  for (let i = 0; i < tokens.length; i++) {
    if (!forWordAt(tokens, i)) continue;
    const after = tokens.slice(i + 1, i + 1 + FOR_REACH);
    if (after.some((t) => index.brands.has(t) || index.families.has(t) || own.has(t))) return true;
  }
  return false;
}

/**
 * Whether a title is phrased as an accessory, without a catalog: it starts with "For", or says
 * "for" followed by a known brand or a model number. Catalog learning uses
 * it to keep screen protectors and bands, which eBay often files with the product, out of products.
 */
export function phrasedAsAccessory(
  tokens: readonly string[],
  brands: ReadonlySet<string>,
): boolean {
  return forWordAt(tokens, 0) || namedAfterFor(tokens, (t) => brands.has(t)) >= 0;
}

/**
 * Where the product's name is when the catalog didn't place it, right after "for": a model number
 * ("… Protector For Garmin Fenix 8"), or a brand or line the catalog knows ("band for fenix,
 * epix"). Without that phrasing there's nothing to judge: "Fenix 8, perfect for hiking" names
 * nothing after "for".
 */
function forProduct(tokens: readonly string[], index: CatalogIndex): { start: number } | null {
  const at = namedAfterFor(tokens, (t) => index.families.has(t) || index.brands.has(t));
  return at >= 0 ? { start: at } : null;
}
