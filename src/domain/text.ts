// SPDX-License-Identifier: AGPL-3.0-or-later
// Price parsing and generic text helpers (reference notes §7). Pure, no I/O.

/** Lowercase, strip accents, turn anything but a-z and 0-9 into spaces, collapse spaces. */
export function normalizeText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function tokens(text: string): string[] {
  const n = normalizeText(text);
  return n ? n.split(" ") : [];
}

const DOLLAR_AMOUNT = /\$\s*(\d+(?:\.\d{1,2})?)/;
const BARE_AMOUNT = /(\d+(?:\.\d{1,2})?)/;

/**
 * A price from a number or text. Text: commas removed, a $-prefixed amount wins, otherwise the
 * first number. Negative, missing or non-numeric gives null.
 */
export function parsePrice(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  const text = String(value).replaceAll(",", "");
  const m = DOLLAR_AMOUNT.exec(text) ?? BARE_AMOUNT.exec(text);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** Ratcliff/Obershelp similarity: 2 × matched characters ÷ total characters. */
function sequenceRatio(a: string, b: string): number {
  const total = a.length + b.length;
  if (total === 0) return 1;
  const matched = (x: string, y: string): number => {
    if (!x || !y) return 0;
    // Longest common substring.
    let best = 0;
    let bx = 0;
    let by = 0;
    const prev = new Array<number>(y.length + 1).fill(0);
    for (let i = 1; i <= x.length; i++) {
      let diag = 0;
      for (let j = 1; j <= y.length; j++) {
        const up = prev[j] ?? 0;
        const v = x[i - 1] === y[j - 1] ? diag + 1 : 0;
        diag = up;
        prev[j] = v;
        if (v > best) {
          best = v;
          bx = i - v;
          by = j - v;
        }
      }
    }
    if (best === 0) return 0;
    return (
      best +
      matched(x.slice(0, bx), y.slice(0, by)) +
      matched(x.slice(bx + best), y.slice(by + best))
    );
  };
  return (2 * matched(a, b)) / total;
}

/** The larger of token overlap (shared ÷ query tokens) and 0.8 × sequence similarity. */
export function titleSimilarity(query: string, title: string): number {
  const q = normalizeText(query);
  const t = normalizeText(title);
  if (!q || !t) return 0;
  const qTokens = new Set(q.split(" "));
  const tTokens = new Set(t.split(" "));
  let shared = 0;
  for (const tok of qTokens) if (tTokens.has(tok)) shared++;
  return Math.max(shared / qTokens.size, sequenceRatio(q, t) * 0.8);
}

/**
 * Words that mark a listing as an accessory or part. Generic, not product lists.
 * "kit" and "lens" are deliberately absent: a camera kit is the product (design §7.2).
 */
export const ACCESSORY_TERMS: ReadonlySet<string> = new Set([
  "accessory",
  "accessories",
  "adapter",
  "band",
  "bands",
  "cable",
  "case",
  "charger",
  "charging",
  "clip",
  "connector",
  "cord",
  "cover",
  "earpad",
  "earpads",
  "filter",
  "filters",
  "film",
  "films",
  "glass",
  "grip",
  "handle",
  "hinge",
  "kickstand",
  "magnetic",
  "mount",
  "pads",
  "part",
  "parts",
  "protector",
  "repair",
  "replacement",
  "shade",
  "shield",
  "skin",
  "sleeve",
  "stand",
  "strap",
  "straps",
  "sunshade",
  "tripod",
  "viewfinder",
]);

/**
 * True when the title looks like an accessory for the queried product rather than the product:
 * it has an accessory word, and either the query doesn't ask for that word, or the title says
 * what it's for ("compatible with …", or "for" followed by a word from the query).
 */
export function isAccessoryMismatch(query: string, title: string): boolean {
  const qTokens = new Set(tokens(query));
  const tTokens = tokens(title);
  const hits = tTokens.filter((t) => ACCESSORY_TERMS.has(t));
  if (hits.length === 0) return false;
  if (hits.some((h) => !qTokens.has(h))) return true;
  const normalized = tTokens.join(" ");
  if (normalized.includes("compatible with")) return true;
  const forAt = tTokens.indexOf("for");
  return (
    forAt >= 0 && tTokens.slice(forAt + 1).some((t) => qTokens.has(t) && !ACCESSORY_TERMS.has(t))
  );
}

/** Model tokens: query tokens of two or more characters that contain a digit ("4p", "1000xm5"). */
export function modelTokens(query: string): string[] {
  return tokens(query).filter((t) => t.length >= 2 && /\d/.test(t));
}

/** "fenix8" is "fenix 8": a model number written onto a name of three or more letters. */
function splitNumbered(tok: string): string[] {
  const m = /^([a-z]{3,})(\d+[a-z]?)$/.exec(tok);
  return m ? [m[1] as string, m[2] as string] : [tok];
}

/** A model number following a name: "5", "7s", "5x", "10"; not a year or a long part number. */
const SHORT_NUMBER = /^\d{1,2}[a-z]?$/;

/** How a title differs from the model a query names, if it does. */
export type ModelMismatch =
  /** The title doesn't name the product line the model number belongs to: "Instinct 2s" or "eTrex 20" for "fenix 8". */
  | { kind: "name"; name: string }
  /** The right product line, another model number: "Fenix 5" for "fenix 8", "Pocket 4" for "pocket 4p". */
  | { kind: "number" };

/**
 * How the title is a different model than the query names, or null.
 *   - The word right before a model number ("fenix" in "fenix 8") is its product line: a title
 *     without it is a different product. Only a word of three or more letters counts ("wh" in
 *     "wh 1000xm5" doesn't). Queries without a model number ("garmin watch") never mismatch.
 *   - A model token of two or more characters ("4p", "1000xm5") must appear in the title.
 *   - A lone digit ("fenix 8") is a model number only next to its name, so the title conflicts
 *     when it gives that name another number ("Fenix 5", "Fenix 7s") and never this one. A title
 *     with the name and no number ("Garmin Fenix") isn't a conflict: it may be the right one.
 */
export function modelMismatch(query: string, title: string): ModelMismatch | null {
  const t = tokens(title).flatMap(splitNumbered);
  const tSet = new Set(t);
  const q = tokens(query).flatMap(splitNumbered);
  for (let i = 0; i < q.length; i++) {
    const tok = q[i] as string;
    if (!/\d/.test(tok)) continue;
    const name = q[i - 1];
    const named = name !== undefined && /^[a-z]{3,}$/.test(name);
    if (named && !tSet.has(name)) return { kind: "name", name };
    if (tok.length >= 2) {
      if (!tSet.has(tok)) return { kind: "number" };
      continue;
    }
    if (!named) continue;
    let other = false;
    let same = false;
    for (let j = 0; j < t.length - 1; j++) {
      if (t[j] !== name) continue;
      const next = t[j + 1] as string;
      if (next === tok) same = true;
      else if (SHORT_NUMBER.test(next)) other = true;
    }
    if (other && !same) return { kind: "number" };
  }
  return null;
}

/** True when the title is a different model than the query names (see modelMismatch). */
export function isModelTokenMismatch(query: string, title: string): boolean {
  return modelMismatch(query, title) !== null;
}
