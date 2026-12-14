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
};
const UNIT_TOKEN = /^(\d+(?:\.\d+)?)(mm|cm|in|gb|tb|mb|mp|mah|oz|lb)$/;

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

/** "3.0" → "3", "24.30" → "24.3": one spelling per size. */
const trimZeros = (n: string) => (n.includes(".") ? n.replace(/\.?0+$/, "") : n);

/** Lowercase, accents off, punctuation to spaces (decimal points kept), units joined. */
function baseTokens(text: string): string[] {
  const s = text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    // 13" and 13'' are inches.
    .replace(/(\d)\s*(?:"|''|”|″)/g, "$1 inch ")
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
    if (glued && UNIT_ALIASES[glued[2] as string]) {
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

/** "a7ii" → ["a7", "2"], "a7m2" → ["a7", "2"], "x100v" → ["x100", "5"]; otherwise null. */
function splitGlued(t: string): [string, string] | null {
  const m = /^([a-z]*\d+[a-z]?)m(\d)$/.exec(t);
  if (m && !UNIT_TOKEN.test(t)) return [m[1] as string, m[2] as string];
  for (const r of ROMAN_BY_LENGTH) {
    if (t.length > r.length && t.endsWith(r)) {
      const prefix = t.slice(0, -r.length);
      if (/^[a-z]+\d+[a-z]?$/.test(prefix)) return [prefix, ROMAN[r] as string];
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
 * Manufacturer part numbers as opaque codes: uppercase, punctuation and color suffixes ("/B")
 * stripped, double values split. Placeholders, phrases and barcodes are dropped.
 */
export function normalizeMpns(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[,;]|\s\/\s|\s+or\s+/i)) {
    const p = part.trim();
    if (!p || JUNK_MPN.test(p)) continue;
    // Two or more plain words is a phrase, not a code.
    if (/^[a-z]+(\s+[a-z]+)+$/i.test(p)) continue;
    const code = p
      .replace(/\/[a-z]{1,2}$/i, "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (code.length < 4 || /^\d{12,13}$/.test(code)) continue;
    if (!out.includes(code)) out.push(code);
  }
  return out;
}
