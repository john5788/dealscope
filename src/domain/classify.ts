// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifying a listing against the catalog (design §7.3): which specific product it is, or which
// few it could be ("one of these"), its product line, a confidence and flags. Deterministic over
// the stored title and description, so a catalog change can simply re-run it.
//   1. A part number or barcode in the title, the description or eBay's MPN field: exactly that
//      product.
//   2. Otherwise by name: products in a line the title names, scored by how many of their own
//      words the title has. One clearly ahead is the product; several close are candidates.
//   3. Accessories by how they're phrased ("… for Garmin Fenix 8"), never by product words.
import {
  FILLER_WORDS,
  findPhrase,
  isUnitToken,
  isUsableAlias,
  normalizeMpns,
  titleTokens,
  trimFiller,
  unitOf,
} from "./normalize.ts";
import { FOR_REACH, forWordAt } from "./text.ts";

/**
 * The version of the classification rules (this file and the text normalization it uses). Bump it
 * whenever a change would sort a listing differently: at startup, listings classified under older
 * rules are classified again, so an upgrade applies new rules without a manual re-check.
 */
export const CLASSIFY_RULES = 3;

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
  /** Every size its name states ("51mm", "6ah"), shared ones too: a title can contradict them. */
  sizes: string[];
  /** Every decimal its name states ("6.0" in "XC6.0"): a title's "5.0" contradicts it. */
  decimals: Set<number>;
  /** Every word that tells some product in its line apart: a title word from here the product
   * doesn't have counts against it. */
  vocabulary: ReadonlySet<string>;
  /** Its generation, the short number right after its line in its name ("4" in "Alpha a7 IV"). */
  generation: string | null;
}

/** A generation number: "4" in "a7 IV", "2" in "Fenix 8 Pro 2"; not a size or a year. */
const GENERATION = /^\d{1,2}$/;

/**
 * Where a line's name is in a title. Sellers often drop a line's leading words ("Alpha" in "Sony
 * Alpha a7"), so when its model number has letters ("a7", "m18") the title only needs it from
 * there; "fenix 8" needs both words, since a bare "8" says nothing.
 */
function findLine(
  tokens: readonly string[],
  line: readonly string[],
): { start: number; end: number } | null {
  const full = findPhrase(tokens, line);
  if (full) return full;
  const core = line.findIndex((t) => /[a-z]/.test(t) && /\d/.test(t));
  return core > 0 ? findPhrase(tokens, line.slice(core)) : null;
}

/** The generation right after a line in a title, if any. */
function generationAfter(tokens: readonly string[], span: { end: number }): string | null {
  const next = tokens[span.end];
  return next !== undefined && GENERATION.test(next) ? next : null;
}

/**
 * The same word, however a seller abbreviates or pluralizes it: "pk", "pcs" and "packs" are
 * "pack"; "batteries" is "battery". General English, not product words.
 */
function canonical(word: string): string {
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
}

export type ClassificationFlag = "provisional" | "ambiguous" | "accessory";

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

/** Words that describe a listing, never a product: condition, packaging, sales talk. */
const NOT_PRODUCT_WORDS = new Set([
  ...FILLER_WORDS,
  "new",
  "used",
  "brand",
  "sealed",
  "open",
  "box",
  "boxed",
  "nib",
  "nwt",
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
  "shipping",
  "fast",
  "read",
  "description",
  "lot",
]);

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

/** A size or range, not a part number: "47MM", "61MP", "2870MM" (from "28-70mm"). */
const MEASURE_CODE = /\d(MM|CM|IN|MP|GB|TB|MB|MAH|AH|V|W|WH|OZ|LB|K)$/;

/**
 * Whether a code read from free text looks like a part number: three or more digits ("48-11-1865",
 * "010-02904-20"), or a hyphen or slash in how it was written ("ILCE-7M4/B"), and not a size.
 * Plain words ("AMOLED", "Body") and model names ("a7 IV", "Fenix 8") aren't.
 */
function looksLikePartNumber(raw: string, code: string): boolean {
  const digits = code.replace(/\D/g, "").length;
  if (digits === 0 || MEASURE_CODE.test(code)) return false;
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

/** A barcode without its leading zeros: UPC-A, EAN-13 and GTIN-14 of one item compare equal. */
export function gtinKey(digits: string): string {
  return `G${digits.replace(/^0+/, "")}`;
}

export function indexCatalog(catalog: Catalog): CatalogIndex {
  const byId = new Map(catalog.models.map((m) => [m.id, m]));
  const brands = new Set(catalog.models.flatMap((m) => m.brand.split(" ").filter(Boolean)));
  const products: IndexedProduct[] = [];
  const lineTokens = new Map<string, string[]>();
  for (const m of catalog.models) {
    const lt = m.line ? lineWords(m.line, m.brand) : [];
    if (m.line && lt.length) lineTokens.set(m.line.key, lt);
    const own = new Set<string>();
    const phrases: string[][] = [];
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
    }
    const numbers = new Set([...own].flatMap(numbersOf));
    const sizes = [...own].filter((w) => isUnitToken(w));
    const decimals = new Set(decimalsOf([...own]));
    const nameTokens = titleTokens(m.displayName);
    const at = lt.length ? findLine(nameTokens, lt) : null;
    const generation = at ? generationAfter(nameTokens, at) : null;
    products.push({
      model: m,
      lineTokens: lt,
      words: [...own],
      phrases,
      numbers,
      sizes,
      decimals,
      generation,
      vocabulary: new Set(own),
    });
  }
  // Words every product in a line shares ("gps watch") don't tell them apart. What's left, across
  // the line, is the vocabulary that does.
  const byLine = new Map<string, IndexedProduct[]>();
  for (const p of products)
    if (p.model.line) byLine.set(p.model.line.key, [...(byLine.get(p.model.line.key) ?? []), p]);
  for (const siblings of byLine.values()) {
    if (siblings.length < 2) continue;
    const df = new Map<string, number>();
    for (const p of siblings) for (const w of p.words) df.set(w, (df.get(w) ?? 0) + 1);
    for (const p of siblings) p.words = p.words.filter((w) => (df.get(w) ?? 0) < siblings.length);
    const vocabulary = new Set(siblings.flatMap((p) => p.words));
    for (const p of siblings) p.vocabulary = vocabulary;
  }
  const lines = [...lineTokens.entries()]
    .map(([key, tokens]) => ({ key, tokens }))
    .sort((a, b) => b.tokens.join("").length - a.tokens.join("").length);
  const families = new Set<string>();
  for (const l of lines) {
    const first = l.tokens[0];
    if (first && /^[a-z]{3,}$/.test(first)) families.add(first);
  }
  return { catalog, byId, products, lines, families, brands };
}

/** A line's own words: its name without the brand ("m18", "fenix 8"). */
function lineWords(line: ProductLine, brand: string): string[] {
  const b = new Set(brand.split(" "));
  return trimFiller(titleTokens(line.name).filter((t) => !b.has(t)));
}

/**
 * Whether the title has this product word: the word itself, or its number alone ("6.0" for "6ah"
 * or "xc6.0", since titles often leave the unit or the prefix off).
 */
function hasWord(title: readonly string[], numbers: ReadonlySet<number>, word: string): boolean {
  if (title.includes(word) || title.some((t) => canonical(t) === word)) return true;
  const n = /^[a-z]*(\d+(?:\.\d+)?)[a-z]*$/.exec(word);
  return n !== null && /[a-z]/.test(word) && numbers.has(Number(n[1]));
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

/** The title states a size or a capacity the product doesn't have: "47mm" for a 51mm, "5.0" for 6.0. */
function contradicted(title: readonly string[], p: IndexedProduct): boolean {
  if (p.sizes.some((w) => contradicts(title, w))) return true;
  return p.decimals.size > 0 && decimalsOf(title).some((d) => !p.decimals.has(d));
}

/** How much of the product's own words the title has. */
function score(title: readonly string[], numbers: ReadonlySet<number>, p: IndexedProduct): number {
  if (p.words.length === 0) return 1;
  return p.words.filter((w) => hasWord(title, numbers, w)).length / p.words.length;
}

/**
 * Title words that tell a sibling apart but aren't this product's: "2 pack" in a title counts
 * against the single battery, "body" against the kit. A number counts as the product's when its
 * words state it ("6.0" for "xc6.0").
 */
function against(title: readonly string[], p: IndexedProduct): number {
  let n = 0;
  for (const t of new Set(title)) {
    const w = canonical(t);
    if (!p.vocabulary.has(w) || p.words.includes(w)) continue;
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
  },
  index: CatalogIndex,
): Classification {
  const tokens = titleTokens(listing.title);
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
  for (const c of codes) {
    const id = index.catalog.codes.get(c);
    if (id !== undefined && index.byId.has(id)) {
      modelId = id;
      confidence = 0.95;
      matched = c;
      break;
    }
  }

  // 2. Otherwise by name, within the lines the title names.
  if (modelId === null) {
    const numbers = new Set(tokens.filter((t) => /^\d+(?:\.\d+)?$/.test(t)).map((t) => Number(t)));
    let scored: { p: IndexedProduct; score: number; against: number; at: number }[] = [];
    for (const p of index.products) {
      let at = -1;
      if (p.lineTokens.length) {
        const span = findLine(tokens, p.lineTokens);
        if (!span) continue;
        // "a7 III" isn't the a7 IV.
        const gen = generationAfter(tokens, span);
        if (p.generation && gen && gen !== p.generation) continue;
        at = span.start;
      }
      if (contradicted(tokens, p)) continue;
      // Without a line, one of its names must be there, every word of it.
      const s = p.lineTokens.length
        ? score(tokens, numbers, p)
        : p.phrases.some((ph) => ph.every((w) => hasWord(tokens, numbers, w)))
          ? 1
          : 0;
      if (p.lineTokens.length === 0 && s < 1) continue;
      if (s < MIN_SCORE) continue;
      scored.push({ p, score: s, against: against(tokens, p), at });
    }
    // The products the title says least against, then the ones it says most for.
    const fewest = Math.min(...scored.map((x) => x.against));
    scored = scored.filter((x) => x.against === fewest);
    scored.sort((a, b) => b.score - a.score || a.p.model.id - b.p.model.id);
    // Nothing tells them apart, but the title names their line: the products whose numbers agree
    // with the title's ("6.0" in "Milwaukee M18 6.0 battery") are the candidates.
    if (scored.length === 0 && numbers.size) {
      for (const p of index.products) {
        if (!p.lineTokens.length) continue;
        const span = findLine(tokens, p.lineTokens);
        if (!span) continue;
        const gen = generationAfter(tokens, span);
        if (p.generation && gen && gen !== p.generation) continue;
        if (contradicted(tokens, p)) continue;
        if (
          [...numbers].every((n) => p.numbers.has(n) || p.lineTokens.some((t) => t === String(n)))
        )
          scored.push({ p, score: MIN_SCORE, against: 0, at: span.start });
      }
    }
    const best = scored[0];
    if (best) {
      const close = scored.filter((x) => best.score - x.score < CLOSE).slice(0, MAX_CANDIDATES);
      if (close.length === 1) {
        modelId = best.p.model.id;
        confidence = 0.5 + 0.4 * best.score;
      } else {
        candidates = close.map((x) => x.p.model.id);
        flags.add("ambiguous");
        confidence = 0.4;
      }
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
      const span = findLine(tokens, l.tokens);
      if (span) {
        line = l.key;
        product ??= { start: span.start };
        break;
      }
    }
  }
  if (model && !product) product = productStart(tokens, model);

  if (isAccessory(tokens, product ?? forProduct(tokens, index))) flags.add("accessory");

  return {
    modelId,
    candidates,
    line,
    confidence,
    flags: [...flags].sort(),
    matched,
  };
}

/** Where a product's name starts in a title: its line, else its own name. */
function productStart(tokens: readonly string[], m: CatalogModel): { start: number } | null {
  const brand = new Set(m.brand.split(" "));
  const words = trimFiller(titleTokens(m.line?.name ?? m.displayName).filter((t) => !brand.has(t)));
  const span = findPhrase(tokens, words);
  return span ? { start: span.start } : null;
}

/** A short model number: "8", "7x", "r6", "15", "a7r"; not "51mm" or "2024". */
const SHORT_MODEL = /^[a-z]?\d{1,2}[a-z]?$/;
/** Three or more in a row list what an item fits: "Fenix 8/7/6/5", "7X 6X 5X", "R5/R6/R7". */
const FITS_SEVERAL = 3;

function fitsSeveral(tokens: readonly string[]): boolean {
  let run = 0;
  for (const t of tokens) {
    run = SHORT_MODEL.test(t) ? run + 1 : 0;
    if (run >= FITS_SEVERAL) return true;
  }
  return false;
}

/**
 * Accessories are judged by how listings are phrased, never by product words: a list of accessory
 * words can't know every kind of product, and misreads a product described with its parts ("…
 * Smartwatch - Black Silicone Band"). An accessory names the product it's for after "for",
 * "compatible" or "fits" ("Silicone Band for Garmin Fenix 8"), starts with "For", or lists the
 * models it fits ("Garmin Fenix 8/7/6/5 Charger Dock").
 */
function isAccessory(tokens: readonly string[], product: { start: number } | null): boolean {
  if (forWordAt(tokens, 0)) return true;
  if (fitsSeveral(tokens)) return true;
  if (!product) return false;
  for (let i = 1; i < product.start; i++) if (forWordAt(tokens, i)) return true;
  return false;
}

/**
 * Whether a title is phrased as an accessory, without a catalog: it starts with "For", lists the
 * models it fits, or says "for" followed by a known brand or a model number. Catalog learning uses
 * it to keep screen protectors and bands, which eBay often files with the product, out of products.
 */
export function phrasedAsAccessory(
  tokens: readonly string[],
  brands: ReadonlySet<string>,
): boolean {
  if (forWordAt(tokens, 0) || fitsSeveral(tokens)) return true;
  for (let i = 1; i < tokens.length; i++) {
    if (!forWordAt(tokens, i)) continue;
    if (tokens.slice(i + 1, i + 1 + FOR_REACH).some((t) => /\d/.test(t) || brands.has(t)))
      return true;
  }
  return false;
}

/**
 * Where the product's name is when the catalog didn't place it, after "for": the first word with
 * a digit ("… Protector For Garmin Fenix 8"), or a brand or line the catalog knows within the
 * next few words ("band for fenix, epix"). Without that phrasing there's nothing to judge: "Fenix
 * 8, perfect for hiking" names nothing after "for".
 */
function forProduct(tokens: readonly string[], index: CatalogIndex): { start: number } | null {
  const forAt = tokens.findIndex((_, i) => i > 0 && forWordAt(tokens, i));
  if (forAt < 0) return null;
  const numbered = tokens.findIndex((t, j) => j > forAt && /\d/.test(t));
  if (numbered >= 0) return { start: numbered };
  const known = tokens.findIndex(
    (t, j) => j > forAt && j <= forAt + FOR_REACH && (index.families.has(t) || index.brands.has(t)),
  );
  return known >= 0 ? { start: known } : null;
}
