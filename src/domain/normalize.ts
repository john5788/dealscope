// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic text normalization for the catalog (design §7.2 step 1): case, accents, units and
// generation markers. These are rules that apply to every category, not product lists.

const UNIT_ALIASES: Record<string, string> = {
  mm: "mm",
  cm: "cm",
  inch: "in",
  inches: "in",
  gb: "gb",
  tb: "tb",
  mb: "mb",
  mp: "mp",
  mah: "mah",
  oz: "oz",
  lb: "lb",
  lbs: "lb",
  // Batteries and power tools: "6.0Ah", "18V", "18 volt", "500W".
  ah: "ah",
  v: "v",
  volt: "v",
  volts: "v",
  w: "w",
  watt: "w",
  watts: "w",
  wh: "wh",
};
/** The unit words, longest first, for matching a unit right after a number. */
const UNIT_WORDS = Object.keys(UNIT_ALIASES)
  .sort((a, b) => b.length - a.length)
  .join("|");
const UNIT_TOKEN = /^(\d+(?:\.\d+)?)(mm|cm|in|gb|tb|mb|mp|mah|ah|oz|lb|v|w|wh)$/;

/** Generation numerals. "i" (too common) and "x" (Fenix 6X isn't the tenth) are left out. */
const ROMAN: Record<string, string> = {
  ii: "2",
  iii: "3",
  iv: "4",
  v: "5",
  vi: "6",
  vii: "7",
  viii: "8",
  ix: "9",
};
const ROMAN_BY_LENGTH = Object.keys(ROMAN).sort((a, b) => b.length - a.length);

const hasDigit = (t: string) => /\d/.test(t);

/**
 * Marks that Unicode's plain forms would turn into something else: "RTX™" into "RTXTM", 65″ into two
 * primes, "½" into "1⁄2" with a slash of its own.
 */
export const plainMarks = (text: string) =>
  text
    .replace(/[™℠]/g, " ")
    .replace(/″/g, '"')
    .replace(/′/g, "'")
    .replace(
      /(\d?)([½¼¾⅛⅜⅝⅞])/g,
      (_, whole: string, part: string) =>
        `${whole && `${whole} `}${part.normalize("NFKD").replace("⁄", "/")}`,
    );

const VERSION =
  /(?:\b(?:mark|mk)[\s.-]*([2-9]|[ivx]+)|(?:\b(?!v\b)|(?<=[a-z]\d+\s*)|(?<=\d)(?=[ivx]{2}))([ivx]{1,4})|(?<=[a-z]\d+)m([2-9])|(?<=[a-z]\d+[a-z]?\s*)m(i{2,3}|iv|vi{1,3}))(?![a-z0-9])/g;

/** A numeral as its digit, where a word before it kept it from being read as one: "Series II". */
export const versionOf = (token: string): string => ROMAN[token] ?? token;

/**
 * The later versions a text writes as versions: "2" in "Mark II", "mk 2", "a7 II", "A7M2" and "R6 MII". Titles'
 * words have only the number, which may be a count: "R6 2 batteries". The "V" of "18V" is volts.
 */
export function versionsIn(text: string): Set<string> {
  const said = [...plainMarks(text).normalize("NFKD").toLowerCase().matchAll(VERSION)];
  return new Set(
    said.flatMap((m) => {
      const v = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
      return ROMAN[v] ?? (/^\d$/.test(v) ? v : []);
    }),
  );
}

/** "3.0" → "3", "24.30" → "24.3": one spelling per size. */
const trimZeros = (n: string) => (n.includes(".") ? n.replace(/\.?0+$/, "") : n);

const SPLIT_DECIMAL = new RegExp(`(?<![\\d.])(\\d{1,2})\\. 0(?=\\s?(?:${UNIT_WORDS})\\b)`, "gi");
/** A decimal typed with a space after its point: "6. 0Ah" is "6.0Ah". Nothing measures "0Ah". */
export const joinDecimals = (text: string) => text.replace(SPLIT_DECIMAL, "$1.0");

/** Lowercase, accents off, punctuation to spaces (decimal points kept), units joined. */
function baseTokens(text: string): string[] {
  const s = plainMarks(joinDecimals(text))
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    // "8 w/ box" is with its box, not 8 watts.
    .replace(/(\d)\s+w\/o\b/g, "$1 without")
    .replace(/(\d)\s+w\//g, "$1 with ")
    // 13" and 13'' are inches. A quote before a word opens one: 4 "Black Cat".
    .replace(/(\d)(?!\s+(?:"|''|”)[a-z])\s*(?:"|''|”)/g, "$1 inch ")
    // Number formats: "1,000mAh" is a thousand; "7,0 Ah" (a decimal comma) is 7.0 before a unit.
    .replace(/(\d),(\d{3})(?!\d)/g, "$1$2")
    .replace(new RegExp(`(\\d),(\\d{1,2})(?=\\s*(?:${UNIT_WORDS})\\b)`, "g"), "$1.$2")
    // One letter hyphenated onto a number is one model name: "M-18" is "M18".
    .replace(/\b([a-z])-(\d+)\b/g, "$1$2")
    // Lowercased text has no "Q", so it can stand in for a decimal point while punctuation goes.
    .replace(/(\d)\.(\d)/g, "$1Q$2")
    .replace(/[^a-z0-9Q]+/g, " ")
    .replaceAll("Q", ".")
    .trim();
  if (!s) return [];
  const raw = s.split(" ");
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = raw[i] as string;
    const next = raw[i + 1];
    const glued = /^(\d+(?:\.\d+)?)([a-z]+)$/.exec(t);
    // A word run into a size: "solar51mm" is "solar 51mm". Only a word of three or more letters
    // and a unit of two or more, so "x100v" stays a model name.
    const onWord = /^([a-z]{3,})(\d+(?:\.\d+)?)([a-z]{2,})$/.exec(t);
    if (onWord && UNIT_ALIASES[onWord[3] as string]) {
      out.push(onWord[1] as string);
      out.push(`${trimZeros(onWord[2] as string)}${UNIT_ALIASES[onWord[3] as string]}`);
    } else if (glued && UNIT_ALIASES[glued[2] as string]) {
      out.push(`${trimZeros(glued[1] as string)}${UNIT_ALIASES[glued[2] as string]}`);
    } else if (/^\d+(?:\.\d+)?$/.test(t) && next !== undefined && UNIT_ALIASES[next]) {
      out.push(`${trimZeros(t)}${UNIT_ALIASES[next]}`);
      i++;
    } else {
      out.push(t);
    }
  }
  return out;
}

/**
 * "a7ii" → ["a7", "2"], "a7m2" → ["a7", "2"], "x100v" → ["x100", "5"]; otherwise null. A number
 * alone needs two letters of numeral: "35ii" → ["35", "2"], while "5v" is volts.
 */
function splitGlued(t: string): [string, string] | null {
  const m = /^([a-z]*\d+[a-z]?)m(\d)$/.exec(t) ?? /^([a-z]+\d+[a-z]?)m(i{2,3}|iv|vi{1,3})$/.exec(t);
  if (m && !UNIT_TOKEN.test(t)) return [m[1] as string, versionOf(m[2] as string)];
  for (const r of ROMAN_BY_LENGTH) {
    if (t.length > r.length && t.endsWith(r)) {
      const prefix = t.slice(0, -r.length);
      if (/^[a-z]+\d+[a-z]?$/.test(prefix) || (r.length > 1 && /^\d+$/.test(prefix)))
        return [prefix, ROMAN[r] as string];
    }
  }
  const mk = /^(?:mark|mk)(\d|ii|iii|iv|v|vi|vii|viii|ix)$/.exec(t);
  if (mk) return ["", ROMAN[mk[1] as string] ?? (mk[1] as string)];
  return null;
}

/** Normalized tokens of a title or phrase. */
export function titleTokens(text: string): string[] {
  const out: string[] = [];
  const base = baseTokens(text);
  for (let i = 0; i < base.length; i++) {
    const t = base[i] as string;
    const prev = out.at(-1);
    // "Mark II", "mk 2": the marker word goes, the numeral becomes a digit.
    if ((t === "mark" || t === "mk") && prev !== undefined && hasDigit(prev)) {
      const n = base[i + 1];
      if (n !== undefined && (ROMAN[n] || /^\d$/.test(n))) {
        out.push(ROMAN[n] ?? n);
        i++;
        continue;
      }
    }
    // A standalone numeral right after a model token: "a7 II".
    if (ROMAN[t] && prev !== undefined && hasDigit(prev) && !UNIT_TOKEN.test(prev)) {
      out.push(ROMAN[t] as string);
      continue;
    }
    // "R6 MII": the numeral on its marker's first letter. After a model number with letters only:
    // a "Switch 2 Mii" is a figure.
    if (
      /^m(?:i{2,3}|iv|vi{1,3})$/.test(t) &&
      prev !== undefined &&
      /^[a-z]+\d+[a-z]?$/.test(prev)
    ) {
      out.push(versionOf(t.slice(1)));
      continue;
    }
    const glued = splitGlued(t);
    if (glued) {
      if (glued[0]) out.push(glued[0]);
      out.push(glued[1]);
      continue;
    }
    out.push(t);
  }
  return out;
}

/**
 * A model number with the next word written onto it: "15pro" is "15" and "pro", "s24ultra" is "s24"
 * and "ultra", "hero12black" is "hero", "12" and "black". Only a word of three or more letters:
 * "15e", "3080ti" and "x100vi" are other models. titleTokens has read the numerals ("a7iii").
 */
export function gluedWord(
  token: string,
): { code: string; name: string; number: string; next: string } | null {
  const m = /^(([a-z]*)(\d+))([a-z]{3,})$/.exec(token);
  return m && { code: m[1] ?? "", name: m[2] ?? "", number: m[3] ?? "", next: m[4] ?? "" };
}

export function normalizeTitle(text: string): string {
  return titleTokens(text).join(" ");
}

/** A number with a unit, like "51mm". */
export function unitOf(token: string): { number: number; unit: string } | null {
  const m = UNIT_TOKEN.exec(token);
  return m ? { number: Number(m[1]), unit: m[2] as string } : null;
}

export function isUnitToken(token: string): boolean {
  return UNIT_TOKEN.test(token);
}

/**
 * The first run of title tokens that spells the phrase, ignoring spacing: "fenix8" and
 * "fenix 8" both spell "fenix 8". Never matches part of a token ("fenix 85" isn't "fenix 8").
 */
export function findPhrase(
  title: readonly string[],
  phrase: readonly string[],
  from = 0,
): { start: number; end: number } | null {
  const target = phrase.join("");
  if (!target) return null;
  for (let i = from; i < title.length; i++) {
    let acc = "";
    for (let j = i; j < title.length; j++) {
      acc += title[j];
      if (acc === target) return { start: i, end: j + 1 };
      if (!target.startsWith(acc)) break;
    }
  }
  return null;
}

const JUNK_MPN =
  /^(n\/?a|none|unknown|not applicable|does not apply|unbranded|see description|varies.*|other)$/i;

/**
 * A count, not a part number: "2PACK", "2-Pack", "4 Pack", "2PK", "2PCS", "X2", "2X", "PACKOF2",
 * "SETOF3", "2COUNT". Sellers put these in the part-number field and in titles; as codes they'd
 * tie every 2-pack, of any product, to one another.
 */
const QUANTITY =
  /^(\d{1,3}(PACKS?|PKS?|PCS?|PIECES?|COUNT|CT|SETS?|X)|X\d{1,3}|(PACK|SET|LOT)OF\d{1,3})$/;

/**
 * Two or more model names side by side, not a part number: "M18/M12", "S22 S23". As a code it
 * would file every title naming both under one product.
 */
const MODEL_NAMES = /^[a-z]{1,2}\d{1,2}(?:[\s/&+]+[a-z]{1,2}\d{1,2})+$/i;

/**
 * Manufacturer part numbers as opaque codes: uppercase, punctuation and color suffixes ("/B")
 * stripped, double values split. Placeholders, phrases, words without a digit ("Black") and
 * barcodes are dropped.
 */
export function normalizeMpns(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[,;]|\s\/\s|\s+or\s+/i)) {
    const p = part.trim();
    if (!p || JUNK_MPN.test(p)) continue;
    // Two or more plain words is a phrase, not a code.
    if (/^[a-z]+(\s+[a-z]+)+$/i.test(p)) continue;
    // A word alone is a colour or a description: every listing with "Black" there would be one product.
    if (!/\d/.test(p) || MODEL_NAMES.test(p)) continue;
    const code = p
      .replace(/\/[a-z]{1,2}$/i, "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (code.length < 4 || /^\d{12,13}$/.test(code) || QUANTITY.test(code)) continue;
    // One code repeated or several run together ("ILCE7M4KBILCE7M4KB…"): no real part number is
    // this long.
    if (code.length > 20) continue;
    // A model name, not a part number: "Fenix 8" → FENIX8, "iPhone 15 Pro" → IPHONE15PRO.
    if (/^[A-Z]{3,}\d{1,2}[A-Z]{0,4}$/.test(code)) continue;
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

/**
 * How sellers write a part number, from texts that mention it: the most common spelling of the
 * stored code ("48-11-2430" for 48112430, "ILCE-7M4" for ILCE7M4), up to three words joined
 * ("48 11 2430"). Null when no text has it.
 */
export function spellingOf(
  code: string,
  texts: readonly string[],
): { text: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const text of texts) {
    const words = text
      .split(/\s+/)
      .map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
      .filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      for (let n = 1; n <= 3 && i + n <= words.length; n++) {
        const raw = words.slice(i, i + n).join(" ");
        if (normalizeMpns(raw).includes(code)) counts.set(raw, (counts.get(raw) ?? 0) + 1);
      }
    }
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return best ? { text: best[0], count: best[1] } : null;
}

/**
 * Words that describe a listing, never a product: condition, packaging, sales talk. Kept out of
 * products' names and words, in catalog learning and in classifying.
 */
export const LISTING_WORDS: ReadonlySet<string> = new Set([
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

/** A code ending in a unit is a size, not a part number: "47MM", "61MP", "2870MM" ("28-70mm"). */
export const ENDS_IN_UNIT = new RegExp(
  `\\d(${[...new Set(Object.values(UNIT_ALIASES))].sort((a, b) => b.length - a.length).join("|")}|k)$`,
  "i",
);

/** Words that never name anything on their own ("for", "the", "with"). */
export const FILLER_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "by",
  "for",
  "from",
  "in",
  "of",
  "on",
  "only",
  "or",
  "the",
  "to",
  "w",
  "with",
]);

/**
 * A learned name without filler at its edges: "for zap 4" is "zap 4". A name starting with "for"
 * would hide that "Battery for Zap 4" is an accessory: the product's name would begin at "for".
 */
export function trimFiller(tokens: readonly string[]): string[] {
  let a = 0;
  let b = tokens.length;
  while (a < b && FILLER_WORDS.has(tokens[a] as string)) a++;
  while (b > a && FILLER_WORDS.has(tokens[b - 1] as string)) b--;
  return tokens.slice(a, b);
}

/** Digits a numbers-only name needs to be a real part number ("48 11 1865"), not a prefix ("48 11"). */
const PART_NUMBER_DIGITS = 6;

/**
 * Whether a learned name can identify a product in titles. Not when it's only filler words: eBay
 * sellers write "For Milwaukee M18" in an item's Model field, and "for" as a name matches every
 * title that says "for". Nor numbers too short to be a part number.
 */
export function isUsableAlias(tokens: readonly string[]): boolean {
  const meaningful = tokens.filter((t) => !FILLER_WORDS.has(t));
  if (meaningful.length === 0) return false;
  if (meaningful.every((t) => /^\d+$/.test(t)))
    return meaningful.join("").length >= PART_NUMBER_DIGITS;
  if (meaningful.length === 1 && !/\d/.test(meaningful[0] as string)) return false;
  return true;
}
