// SPDX-License-Identifier: AGPL-3.0-or-later
// Price parsing and generic text helpers (reference notes §7). Pure, no I/O.

import {
  FILLER_WORDS,
  findPhrase,
  gluedWord,
  LISTING_WORDS,
  plainMarks,
  titleTokens,
  unitOf,
} from "./normalize.ts";

/** Lowercase, strip accents, turn anything but a-z and 0-9 into spaces, collapse spaces. */
export function normalizeText(text: string): string {
  return plainMarks(text)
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

/** The share of the query's words that a title has. */
export function wordsShared(query: string, title: string): number {
  const q = normalizeText(query).replace(GENERATION, "$1$2");
  const t = normalizeText(title).replace(GENERATION, "$1$2");
  if (!q || !t) return 0;
  const qTokens = new Set(q.split(" "));
  const tTokens = new Set(
    t.split(" ").flatMap((w) => [w, ...unglued(w, qTokens), String(numeral(w))]),
  );
  let shared = 0;
  const things = new Set([...tTokens].filter((w) => A_WORD.test(w)).map(singular));
  for (const tok of qTokens)
    if (tTokens.has(tok) || (A_WORD.test(tok) && things.has(singular(tok)))) shared++;
  return shared / qTokens.size;
}

/** The larger of word overlap (wordsShared) and 0.8 × sequence similarity. */
export function titleSimilarity(query: string, title: string): number {
  const q = normalizeText(query).replace(GENERATION, "$1$2");
  const t = normalizeText(title).replace(GENERATION, "$1$2");
  if (!q || !t) return 0;
  return Math.max(wordsShared(query, title), sequenceRatio(q, t) * 0.8);
}

const A_WORD = /^[a-z]{3,}$/;

/** A generation, as a number: "4th Generation", "2nd Gen", "Gen 2". */
const GENERATION =
  /\b(\d{1,2})(?:st|nd|rd|th) gen(?:eration)?\b|\bgen(?:eration)? (\d{1,2})(?![\w.])/g;

/** A Roman numeral's number up to 39, or 0: "vii" is 7. */
function numeral(word: string): number {
  const m = /^(x{0,3})(ix|iv|v?i{0,3})$/.exec(word);
  if (!m || word === "") return 0;
  const ones = ["", "i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"].indexOf(m[2] as string);
  return (m[1] as string).length * 10 + ones;
}

/**
 * Words with the numerals after one of `names` as numbers: "Final Fantasy VII", "Rocky I/II/III". An
 * "I" or "X" on its own is one only when that number was `asked` for: "Air Jordan X Off-White", "iPhone
 * I'm selling".
 */
function byNumeral(
  words: readonly string[],
  names: ReadonlySet<string>,
  asked: ReadonlySet<string>,
): string[] {
  const t = [...words];
  for (let i = 0; i < t.length; i++) {
    if (!names.has(t[i] as string)) continue;
    let end = i + 1;
    while (numeral(t[end] ?? "") > 0) end++;
    const said = t.slice(i + 1, end).map((w) => String(numeral(w)));
    const alone = said.length === 1 && /^[ix]$/.test(t[i + 1] as string);
    if (!alone || asked.has(said[0] as string)) t.splice(i + 1, said.length, ...said);
  }
  return t;
}

const A_DECIMAL = /^\d+\.\d+$/;
const AN_ORDINAL = /^(\d{1,2})(?:st|nd|rd|th)$/;
const A_GENERATION = /^gen(?:eration)?s?$/;
/** After an ordinal, what isn't a generation: "20th Anniversary", "3rd Party", "1st Edition". */
const NOT_A_GENERATION = /^(?:anniversary|birthday|century|edition|hand|party|place)$/;

/**
 * Words with a generation after a name as its number: "AirPods 4th Generation" is the AirPods 4, and
 * "Paperwhite 12th/11th Gen" the 12 and the 11. Only after one of `names`, when given, or after its
 * year or size ("Paperwhite 2022 11th Gen", "iPad 10.2 9th Gen"): in "Surface Pro 7 i7 11th Gen"
 * it's the processor's. "9th Gen iPad" has it first, unless more of the name follows ("3rd Gen iPad
 * Pro").
 */
function byGeneration(words: readonly string[], names?: ReadonlySet<string>): string[] {
  const t = [...words];
  const isTheName = (w = "") => (names ? names.has(w) : A_WORD.test(w));
  for (let i = 0; i < t.length; i++) {
    const first = AN_ORDINAL.exec(t[i] as string);
    if (first && A_GENERATION.test(t[i + 1] ?? "")) {
      const at = t.findIndex((w, j) => j > i + 1 && !(A_WORD.test(w) && !isTheName(w)));
      const near = at > 0 && at <= i + 3 && isTheName(t[at]) && !/^[a-z]/.test(t[at + 1] ?? "");
      if (near) t.splice(i, at - i + 1, ...t.slice(i + 2, at + 1), first[1] as string);
    }
    if (!isTheName(t[i])) continue;
    let from = i + 1;
    while (
      from < i + 3 &&
      (isYear(t[from]) || unitOf(t[from] ?? "") || A_DECIMAL.test(t[from] ?? ""))
    )
      from++;
    const apart = t.slice(i + 1, from);
    const numbers: string[] = [];
    let end = from;
    for (; AN_ORDINAL.test(t[end] ?? "") || (numbers.length > 0 && t[end] === "and"); end++) {
      const n = AN_ORDINAL.exec(t[end] as string);
      if (n) numbers.push(n[1] as string);
    }
    const said = A_GENERATION.test(t[end] ?? "");
    if (numbers.length > 0 && (said || apart.length === 0)) {
      if (NOT_A_GENERATION.test(t[end] ?? "")) continue;
      t.splice(i + 1, end + (said ? 1 : 0) - i - 1, ...numbers, ...apart);
    } else if (said && /^\d{1,2}$/.test(t[end + 1] ?? "")) {
      t.splice(i + 1, end + 1 - i, t[end + 1] as string, ...apart);
    }
  }
  return t;
}

/** Words that only say a number follows, each with how else it's written: "Vol. 2" is "Volume 2". */
const NUMBERING: readonly (readonly string[])[] = [
  ["part", "parts", "pt", "pts"],
  ["volume", "volumes", "vol", "vols"],
  ["season", "seasons"],
  ["series"],
  ["episode", "episodes", "ep", "eps"],
  ["chapter", "chapters", "ch"],
  ["issue", "issues"],
  ["number", "numbers", "no", "num"],
];
const numberingOf = (word = "") => NUMBERING.find((words) => words.includes(word));

/**
 * A title's words with the query's word for a number in it: in "kill bill volume 2", "Kill Bill Vol. 2"
 * and "Kill Bill 2" both read "kill bill volume 2". Left out, the words before it must be the query's:
 * "Apple Watch 9" is the "apple watch series 9", not "Galaxy Watch 9".
 */
function byNumbering(query: readonly string[], title: readonly string[]): string[] {
  let t = [...title];
  const numbered = (w = "") => /^\d{1,3}$/.test(w) || (numeral(w) > 0 && !/^[ix]$/.test(w));
  for (let i = 1; i < query.length; i++) {
    const word = query[i - 1] as string;
    const words = numberingOf(word);
    if (!words || !/^\d{1,3}$/.test(query[i] as string)) continue;
    t = t.map((w, j) => (words.includes(w) && numbered(t[j + 1]) ? word : w));
    if (t.some((w, j) => w === word && numbered(t[j + 1]))) continue;
    const [first = "", second = ""] = query.slice(Math.max(0, i - 3), i - 1).slice(-2);
    const name = second === "" ? [first] : FILLER_WORDS.has(first) ? [second] : [first, second];
    if (name[0] === "") continue;
    t = t.flatMap((w, j) =>
      j >= name.length && numbered(w) && name.every((x, k) => t[j - name.length + k] === x)
        ? [word, w]
        : [w],
    );
  }
  return t;
}

const NUMBERS = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const ORDINALS = [
  ...["", "first", "second", "third", "fourth", "fifth", "sixth"],
  ...["seventh", "eighth", "ninth", "tenth"],
];

/** After a number, what comes in a set: "2 Disc", "4 Pack". */
const A_PIECE = /^(?:packs?|pk|pcs?|pieces?|dis[ck]s?)$/;
/** What several of something are sold as: "2 DVD Set", "6-Film Collection". */
const A_SET = /^(?:sets?|packs?|collection|bundle|lot|box|marathon)$/;
/** A plural after a number is what it counts: "5 Games", "3 Batteries", "2 Day"; not "15 Plus", "7 Crisis". */
const COUNTED =
  /^(?:[a-z]{3,}[^isu]s|days?|hours?|hrs?|weeks?|months?|years?|yrs?|pack|pk|pc|piece)$/;
/** Between two numbers of a list: "1 and 2", "Second or Third". */
const JOINS = /^(?:and|or)$/;
/** Whether the number at t[i] says how many come in a set: "2 Disc Special Edition", "2 DVD Set". */
const countsPieces = (t: readonly string[], i: number) =>
  A_PIECE.test(t[i + 1] ?? "") || (A_WORD.test(t[i + 1] ?? "") && A_SET.test(t[i + 2] ?? ""));

/**
 * The numbers a title gives with a word for one, `word`: 1 and 2 in "Vol. 1 & 2", 2 in "The Complete
 * Second Season (4 DVDs)" and in "Volume Two". What only counts discs isn't one: "Volume 1  2-Disc".
 * `t` has "and" for what joins two: "&", "1-2".
 */
function numbersOf(t: readonly string[], word: string): Set<number> {
  const out = new Set<number>();
  const words = numberingOf(word) ?? [word];
  const number = (w = "") =>
    /^\d{1,3}$/.test(w) ? Number(w) : Math.max(0, NUMBERS.indexOf(w), numeral(w));
  const ordinal = (w = "") => Number(AN_ORDINAL.exec(w)?.[1] ?? Math.max(0, ORDINALS.indexOf(w)));
  t.forEach((w, at) => {
    if (!words.includes(w)) return;
    // "Second & Third Season", "Second 2nd 2 Season".
    const before: number[] = [];
    let first = false;
    for (let i = at - 1; i >= 0; i--) {
      const n = ordinal(t[i]) || number(t[i]);
      if (n === 0 && !JOINS.test(t[i] as string)) break;
      if (ordinal(t[i])) first = true;
      if (n > 0) before.push(n);
    }
    if (first) {
      for (const n of before) out.add(n);
      return;
    }
    const list: number[] = [];
    for (let i = at + 1; number(t[i]) > 0 || JOINS.test(t[i] ?? ""); i++) {
      if (JOINS.test(t[i] as string)) continue;
      const counts = countsPieces(t, i) || COUNTED.test(t[i + 1] ?? "");
      if (list.length === 1 && !JOINS.test(t[i - 1] as string) && counts) break;
      list.push(number(t[i]));
    }
    for (const n of list) out.add(n);
  });
  return out;
}

/** "Cases" and "case", "batteries" and "battery" are the same thing. */
export const singular = (word: string) =>
  word.replace(/(?<=..(?:ch|sh|x))es$|(?<=..)s$/, "").replace(/(?<=..)(?:ie|y)$/, "i");

/** Model tokens: query tokens of two or more characters that contain a digit ("4p", "1000xm5"). */
export function modelTokens(query: string): string[] {
  return tokens(query).filter((t) => t.length >= 2 && /\d/.test(t));
}

/** "fenix8" is "fenix 8": a model number written onto a name of three or more letters. */
function splitNumbered(tok: string): string[] {
  const m = /^([a-z]{3,})(\d+[a-z]?)$/.exec(tok);
  return m ? [m[1] as string, m[2] as string] : [tok];
}

/**
 * A title's word as the query writes its model number: for "iphone 15", "15pro" is "15 pro" and
 * "14pro" is "14 pro"; for "gopro hero 12", "hero12black" is "hero 12 black".
 */
function unglued(word: string, query: ReadonlySet<string>): string[] {
  const g = gluedWord(word);
  if (!g) return [word];
  const shapes = new Set([...query].map(shapeOf));
  if (shapes.has(shapeOf(g.code))) return [g.code, g.next];
  return query.has(g.name) && shapes.has("#") ? [g.name, g.number, g.next] : [word];
}

/** A model number following a name: "5", "7s", "5x", "10"; not a year or a long part number. */
const SHORT_NUMBER = /^\d{1,2}[a-z]?$/;

/** How a title differs from the model a query names, if it does. */
export type ModelMismatch =
  /** The title doesn't name the product line the model number belongs to: "Instinct 2s" or "eTrex 20" for "fenix 8". */
  | { kind: "name"; name: string }
  /** The right product line, another model number: "Fenix 5" for "fenix 8", "Pocket 4" for "pocket 4p". */
  | { kind: "number" }
  /** Another size than the query's: "47mm" for "51mm". A title that gives no size isn't this. */
  | { kind: "size"; size: string; other: string };

/** What the title leaves out of what the query names: it may be the right one, or may not. */
export interface Unstated {
  /** A model number ("m18", or the "8" of "fenix 8") the title doesn't give. */
  model: boolean;
  /** A size ("6ah", "51mm") the title doesn't give. */
  size: boolean;
}

/** How a title compares with the model a query names: a conflict, or what it leaves out. */
export interface ModelCheck {
  mismatch: ModelMismatch | null;
  unstated: Unstated;
  /** The one searched word the title leaves out, when all the rest says it's the one (see leftOut). */
  missing?: string;
}

/** "m18" → "m#", "1000xm5" → "#xm#": codes of one shape differ only in their numbers. */
const shapeOf = (tok: string) => tok.replace(/\d+(?:\.\d+)?/g, "#");

/**
 * A model code in one word or hyphenated: "WH-1000XM5" is "wh", "1000", "xm5"; "DCD771C2" is "dcd",
 * "771", "c2"; "UN55TU7000" is "un", "55", "tu7000".
 */
interface ModelCode {
  letters: string;
  number: string;
  /** What follows the number: a generation ("xm5"), a kit ("c2"), a colour ("b"). */
  version: string;
  raw: string;
}
const plainCodes = (text: string) =>
  plainMarks(text)
    .normalize("NFKD")
    .replace(/\p{Pd}/gu, "-")
    .toLowerCase();

/**
 * The model codes a text gives: of three or more digits, or of two and a version with more of them.
 * A year ("civic-2015") or a size ("c100w") isn't one. "WH 1000XM5" is one too: one or two letters,
 * then a number with a version.
 */
function modelCodes(text: string): ModelCode[] {
  const t = plainCodes(text);
  return [
    ...t.matchAll(
      /(?<![a-z0-9])([a-z]+(?:-[a-z]+)*)-?(\d{3,}|\d\d(?=[a-z]+\d))([a-z0-9]*)(?![a-z0-9])/g,
    ),
    ...t.matchAll(/(?<![a-z0-9-])([a-z]{1,2}) +(\d{3,})([a-z]+\d[a-z0-9]*)(?![a-z0-9])/g),
  ]
    .map((m) => ({
      letters: (m[1] as string).replaceAll("-", ""),
      number: m[2] as string,
      version: m[3] as string,
      raw: m[0],
    }))
    .filter(
      (c) =>
        !FILLER_WORDS.has(c.letters) &&
        !unitOf(c.number + c.version) &&
        !(c.version === "" && isYear(c.number)),
    );
}

/** Its version with any numbers: "xm\d+" for "xm5". */
const versionShape = (code: ModelCode) => code.version.replace(/\d+/g, "\\d+");

/** From three letters, a code's letters are a maker's prefix ("dcd"): what follows its number is a version. */
const PREFIX = 3;

/**
 * Whether a title gives the code searched for: "same", "other" when it gives another one instead,
 * or null when it gives neither. However it's written: "WH1000XM5" is the "WH-1000XM5". A code with
 * more after it is the same model in another colour or kit ("WH-1000XM5SA", "DCD771C2" for
 * "dcd771"), but one of one or two letters and a number alone is a name: "X100F" isn't the "x100".
 * Another number after the same letters ("DCD794" for "dcd771c2"), other letters before the same
 * number ("WF-1000XM5") or another generation ("WH-1000XM6") is another model.
 */
function codeInTitle(code: ModelCode, whole: string): "same" | "other" | null {
  // A version written apart, when the one searched for has its own number: "WH-1000 XM5", "DCD771
  // C2", "(DCD771) C2".
  const title = /^[a-z]+\d/.test(code.version)
    ? plainCodes(whole).replace(
        new RegExp(
          `(?<=(?<![a-z0-9])[a-z]+-?\\d{3,})[^a-z0-9]{1,3}(?=${versionShape(code)}(?![a-z0-9]))`,
          "g",
        ),
        "",
      )
    : whole;
  const t = plainCodes(title);
  const words = new Set(t.split(/[^a-z0-9]+/));
  const apart = [
    ...t.matchAll(
      new RegExp(`(?<![a-z0-9])${code.letters} +(\\d{3,})([a-z0-9]*)(?![a-z0-9])`, "g"),
    ),
  ]
    .map((m) => ({ letters: code.letters, number: m[1] as string, version: m[2] as string }))
    .filter((c) => !unitOf(c.number + c.version) && !(c.version === "" && isYear(c.number)));
  // A maker's prefix with a digit in front is its region: "5KSM150PSER" is the "KSM150".
  const regional =
    code.letters.length < PREFIX
      ? []
      : [
          ...t.matchAll(
            new RegExp(`(?<![a-z0-9])\\d${code.letters}-?(\\d{2,})([a-z0-9]*)(?![a-z0-9])`, "g"),
          ),
        ].map((m) => ({ letters: code.letters, number: m[1] as string, version: m[2] as string }));
  const theirs = [...modelCodes(title), ...apart, ...regional];
  const own = theirs.filter((c) => c.number === code.number && c.letters.endsWith(code.letters));
  const versioned = code.letters.length >= PREFIX || /\d/.test(code.version);
  if (
    own.some(
      (c) =>
        c.version === code.version ||
        (versioned &&
          c.version.startsWith(code.version) &&
          /^[a-z]/.test(c.version.slice(code.version.length))),
    ) ||
    (words.has(code.letters) && words.has(code.number + code.version))
  )
    return "same";
  // Its version with other numbers: "xm6" for "xm5", "c2pua" for "c3". Not "u1" for "u".
  const generation = new RegExp(`^${versionShape(code)}`);
  if (own.length)
    return /\d/.test(code.version) && own.every((c) => generation.test(c.version)) ? "other" : null;
  return theirs.some(
    (c) =>
      (c.letters === code.letters && c.number !== code.number) ||
      (c.number === code.number &&
        c.version === code.version &&
        c.letters.length === code.letters.length),
  )
    ? "other"
    : null;
}

/** A word's size, also on one or two letters: "50mm" and "RF50mm". Not "x100v", whose unit is a letter. */
const sizeOf = (word: string) =>
  unitOf(word) ?? unitOf(word.replace(/^[a-z]{1,2}(?=\d+(?:\.\d+)?[a-z]{2,}$)/, ""));

/**
 * Whether a word is a size of this number. Screens are sold by whole inches: 14.2" is a 14", 54.6" a
 * 55". From ten: a 4.5" grinder isn't a 5".
 */
function isSize(word: string, n: number): boolean {
  const u = sizeOf(word);
  if (!u) return false;
  if (u.number === n) return true;
  const whole = u.unit === "in" && Number.isInteger(n) && n >= 10;
  return whole && (Math.floor(u.number) === n || Math.round(u.number) === n);
}

/** Sizes that share the last one's unit: 128, 256 and 512GB in "128/256/512GB". Not half an inch: '1/2"'. */
function slashedSizes(title: string): { number: number; unit: string }[] {
  const list =
    /(?<![\w./-])(\d+(?:\.\d+)?(?: ?\/ ?\d+(?:\.\d+)?)+)[ -]?([a-z]{2,6}|"|''|”)(?![a-z0-9])/g;
  return [...plainCodes(title).matchAll(list)].flatMap((m) => {
    const numbers = (m[1] as string).split("/").map(Number);
    const unit = unitOf(titleTokens(`${numbers.at(-1)}${m[2]}`)[0] ?? "")?.unit;
    if (!unit || (unit === "in" && fractionsIn(m[1] as string).length > 0)) return [];
    return numbers.map((number) => ({ number, unit }));
  });
}

/** A fraction, as tools and fittings are sized: "1/2", "3/8", '4-1/2"'. */
interface Fraction {
  whole: number;
  /** Whether the whole is joined to it: "1-1/4". In "M18 2 1/2" it may be another number. */
  joined: boolean;
  part: string;
  value: number;
  raw: string;
}
/** The fractions in a text: over a power of two and in lowest terms. "9/10", "24/7" and "8/16GB" aren't. */
function fractionsIn(text: string): Fraction[] {
  const found = plainCodes(text)
    // 1/4"/3/8"/1/2" lists three.
    .replace(/(?<=\d ?)(?:"|''|”|in(?:ch)?) ?\/ ?(?=\d)/g, " , ")
    .matchAll(/(?<![\w./:])(?:(\d{1,2})[ -]+)?(\d{1,2})([/:])(\d{1,2})(?!\d|[/:.]\d)/g);
  return [...found].flatMap((m) => {
    const [whole, over, under] = [Number(m[1] ?? 0), Number(m[2]), Number(m[4])];
    if (![2, 4, 8, 16, 32, 64].includes(under) || over >= under || over % 2 === 0) return [];
    const joined = /^\d+ ?-/.test(m[0]);
    return { whole, joined, part: `${over}/${under}`, value: whole + over / under, raw: m[0] };
  });
}

/** A size as clothes and shoes have it, in a search: "size 10", "sz 9.5". */
const SIZE_ASKED = /(?<![\w-])(?:size|sz)[ :]*(\d{1,2}(?:\.5)?)(?![\w./"'-]| ?(?:in|inch|mm|cm)\b)/;
/** What a title says before one: "Size 10", "Sz: US 10", "Men's 10", "Size Women's 8.5". */
const SIZE_LABEL =
  "(?<![a-z0-9])(?:sizes?|sz|us|men'?s?|women'?s?|youth|kid'?s?)(?:[ :.#(/-]+(?:sizes?|sz|us|men'?s?|women'?s?|youth|kid'?s?))*[ :.#(/-]*";

/**
 * Whether a title gives that size: "same", "11" when it's in another one, null when it doesn't say.
 * "Men's Size US 7-12" and "Size 9, 10, 11" have a 10. One said without a word for it counts only when
 * no size has one: "Nike Dunk Low Panda 10".
 */
function clothingSize(title: string, size: number): "same" | { other: string } | null {
  const text = plainCodes(title).replace(/[’‘]/g, "'");
  // "10M", "10W" and "10mens" too, but no other unit: "Size 10mm".
  const number = "\\d{1,2}(?:\\.5)?";
  const end = "(?![\\w%]|\\.\\d)";
  const who = "(?:mens?|womens?|us|[mwd])?";
  const one = `(${number})(?:([ckyt])|${who})${end}`;
  const more = `((?:(?: ?[-/,&] ?| to | and | or | )${number}${who}${end})*)`;
  const said = [...text.matchAll(new RegExp(`${SIZE_LABEL}${one}${more}`, "g"))];
  const has = (first: string, rest = "") => {
    const list = [first, ...(rest.match(/\d+(?:\.5)?/g) ?? [])].map(Number);
    if (list.includes(size)) return true;
    const [low = 0, high = 0] = list;
    return /^ ?(?:-|to) ?\d/.test(rest.replace(/^ to/, "to")) && low < size && size < high;
  };
  if (said.length === 0) {
    const range = [
      ...text.matchAll(/(?<![\w./-])(\d{1,2}(?:\.5)?)( ?- ?\d{1,2}(?:\.5)?)(?![\w./-])/g),
    ];
    if (range.some((m) => has(m[1] as string, m[2]))) return "same";
    return titleTokens(title).includes(String(size)) ? "same" : null;
  }
  // A child's "10C" is another size than a 10.
  if (said.some((m) => !m[2] && has(m[1] as string, m[3]))) return "same";
  const [first] = said;
  return { other: `${first?.[1]}${(first?.[2] ?? "").toUpperCase()}` };
}

/** A search without the size of clothes in it: "nike dunk low" of "nike dunk low size 10". */
const withoutSize = (query: string) => query.replace(new RegExp(SIZE_ASKED.source, "gi"), " ");

/** Nor its fractions, which say nothing of what an item is for: "impact wrench" of "1/2 impact wrench". */
const withoutMeasures = (query: string) =>
  fractionsIn(query).reduce((q, f) => q.replace(f.raw, " "), withoutSize(plainCodes(query)));

/**
 * How a title compares with the sizes a search gives as a fraction ("1/2 impact wrench") or as clothes
 * have them ("nike dunk size 10"), and the search without them.
 */
function checkMeasures(
  query: string,
  title: string,
): { rest: string; mismatch: ModelMismatch | null; unstated: boolean } {
  let rest = plainCodes(query);
  let mismatch: ModelMismatch | null = null;
  let unstated = false;
  const asked = fractionsIn(query);
  const theirs = asked.length > 0 ? fractionsIn(title) : [];
  const inInches = asked.length > 0 ? titleTokens(title).map(unitOf) : [];
  for (const f of asked) {
    rest = rest.replace(f.raw, " x ");
    const same = (x: Fraction) =>
      x.part === f.part && (x.whole === f.whole || (f.whole === 0 && !x.joined));
    if (theirs.some(same)) continue;
    if (inInches.some((u) => u?.unit === "in" && u.number === f.value)) continue;
    const other = theirs.find((x) => !asked.some((a) => a.value === x.value));
    const name = (x: Fraction) => (x.whole > 0 ? `${x.whole} ${x.part}` : x.part);
    if (other) mismatch ??= { kind: "size", size: name(f), other: name(other) };
    else unstated = true;
  }
  const size = SIZE_ASKED.exec(rest);
  if (size) {
    rest = withoutSize(rest);
    const said = clothingSize(title, Number(size[1]));
    if (said === null) unstated = true;
    else if (said !== "same")
      mismatch ??= { kind: "size", size: size[1] as string, other: said.other };
  }
  return { rest, mismatch, unstated };
}

/** "13-16", "32 to 75". A dash with spaces around it separates: "iPhone 4 - 16GB". */
const TO = "(?:-|\\s+(?:to|thru|through)\\s+)";
/**
 * Whether a title gives a range with this number in it: "iPhone 13-16 Case" for "iphone 15", "Galaxy
 * S21-S25" for "galaxy s24". Not "PlayStation 4 - 10 Games", nor a part number's "48-59-2401".
 */
function modelRange(title: string, name: string | undefined, tok: string): boolean {
  const [, letters = "", number = ""] = /^([a-z]{0,2})(\d{1,3})$/.exec(tok) ?? [];
  if (!number || (letters === "" && !name)) return false;
  const [first, second] = letters ? [letters, letters] : [`${name}s? *`, `(?:${name} *)?`];
  const range = new RegExp(
    `(?<![\\w-])${first}(\\d{1,3})${TO}${second}(\\d{1,3})(?![\\w%]|[-.]\\d)`,
    "g",
  );
  // "Episodes IV-VI" too.
  const text = plainCodes(title).replace(/\b([ivx]+)-([ivx]+)\b/g, (said, a: string, b: string) =>
    numeral(a) && numeral(b) ? `${numeral(a)}-${numeral(b)}` : said,
  );
  return [...text.matchAll(range)].some(
    (m) => Number(m[1]) < Number(number) && Number(number) < Number(m[2]),
  );
}

/** Whether a title gives a range of years with this one in it: "2005-2018", "05-15" and "2014-17" for 2015. */
function yearRange(title: string, year: number): boolean {
  const full = (y: string) =>
    y.length === 4 ? Number(y) : Number(y) + (Number(y) > 50 ? 1900 : 2000);
  const range = /(?<![\w.-])((?:19|20)?\d\d) ?(?:-|to|thru|through) ?((?:19|20)?\d\d)(?![\w.-])/g;
  return [...plainCodes(title).matchAll(range)].some(
    (m) => full(m[1] as string) <= year && year <= full(m[2] as string),
  );
}

/** And one of sizes, in inches: '32" to 75" TV mount' and '30- 70"' for a 65". A 24-70mm lens isn't a 50mm. */
function sizeRange(title: string, size: { number: number; unit: string }): boolean {
  if (size.unit !== "in") return false;
  const inches = "(?:\"|''|[- ]?in(?:ch(?:es)?)?\\b\\.?)";
  // With spaces around its dash only from ten: "Pack of 2 - 75 inch".
  const spaced = "(?<=\\d\\d ?(?:\"|''|in(?:ch)?)?) ?- ?";
  const range = new RegExp(
    `(?<![\\w./-])(\\d{1,3}) ?${inches}?(?:${TO}|${spaced})(\\d{1,3}) ?${inches}`,
    "g",
  );
  return [...plainCodes(title).replace(/”/g, '"').matchAll(range)].some(
    (m) => Number(m[1]) <= size.number && size.number <= Number(m[2]),
  );
}

/**
 * Whether a bare number is one of a list of sizes in inches: the 55 of "for 40 42 55 65 inch TVs", the 14
 * of "for 15 14 13 11 inch MacBook". Sizes go up or down in one; an "iPhone 13 14 15 6.1 inch" lists
 * models. A "35-70mm" lens is a zoom.
 */
function listedInInches(t: readonly string[], at: number): boolean {
  const size = (w = "") => Number(unitOf(w)?.number ?? w);
  const down = size(t[at]) > size(t[at + 1]);
  let i = at;
  while (
    /^\d{2,3}$/.test(t[i] ?? "") &&
    (down ? size(t[i]) > size(t[i + 1]) && size(t[i + 1]) >= 10 : size(t[i]) < size(t[i + 1]))
  )
    i++;
  return i > at && unitOf(t[i] as string)?.unit === "in";
}

/** The title gives this size's number as a decimal: "6.0" or "xc6.0" for "6ah" (units get left off). */
function decimalStates(title: readonly string[], n: number): boolean {
  return title.some((x) => {
    const m = /(\d+\.\d+)$/.exec(x);
    return m !== null && Number(m[1]) === n;
  });
}

/** "93% Battery", "100% genuine": never a model number. */
const A_SHARE = /(?<![\w.])\d+(?:\.\d+)?\s*%/g;
/** How long something on it is, not its size: 'TV Mount with Extra Long 40.9" Extension Arm'. */
const LENGTH_WITH_IT =
  /(\bwith\s+(?:[a-z]+\s+){0,2}?long\s+)\d+(?:\.\d+)?\s*(?:["”″]|''|(?:in|inch|inches|ft|feet|cm|mm)\b)/gi;
/** "256G" as 256GB, where the search has gigabytes. Not "5G", a network. */
const gigabytes = (query: string, title: string) =>
  /\d\s*gb\b/i.test(query) ? title.replace(/(?<![\w.])(\d{2,4})\s?G(?!\w)/gi, "$1GB") : title;

/**
 * How the title compares with the model the query names.
 *   - The word right before a model number ("fenix" in "fenix 8") is its product line: a title
 *     without it is a different product. Only a word of three or more letters counts ("wh" in
 *     "wh 1000xm5" doesn't). Queries without a model number ("garmin watch") never mismatch.
 *     Sellers leave a line's name out when its maker and a code with letters say enough: "Canon R6"
 *     is the "canon eos r6". Only right after one of its `makers` (see makersSearchedFor): "Apple
 *     MacBook Air M4" isn't the "apple ipad m4", nor "Galaxy S4" the "audi s4".
 *   - A model token of two or more characters ("4p", "m18", "1000xm5") conflicts when the title
 *     has a code of the same shape ("m12" for "m18", "1000xm4" for "1000xm5"), the same code with
 *     letters after it ("x100f" for "x100", "a7r" or "a7r3" for "a7"), or, for one that
 *     starts with a number, gives its name another short number ("Pocket 4" for "pocket 4p"). A
 *     title that just doesn't give it leaves it unstated: "Milwaukee 48-11-1865 6Ah" or
 *     "Milwaukee 8.0" for "milwaukee m18".
 *   - A code of letters and several digits ("dcd771c2", "un55tu7000") is compared whole (see codeInTitle).
 *   - A lone digit ("fenix 8") is a model number only next to its name or a model code ("a7 4"
 *     for "a7 IV", "1000x 5" for "1000xm5"): the title conflicts when it gives that another number
 *     ("Fenix 5", "Fenix 7s", "a7 III", "1000XM4"), and leaves it unstated when it gives none
 *     ("Garmin Fenix", "Garmin Fenix E").
 *   - A count isn't a model number: "PlayStation 4 + 5 Games" isn't a "playstation 5" (see
 *     onlyCounts), nor "Rocky IV (2-Disc Set)" a "rocky 2" (see inNumerals). Nor is a price: "$5".
 *   - A size ("51mm") isn't a model number: another size of its unit conflicts ("47mm"); none is
 *     unstated. Its number as a decimal states it ("6.0" or "xc6.0" for "6ah"), and so do the inches
 *     it's rounded from (14.2" for "14 inch"). Nor is a bare
 *     decimal ("3.0"): the same number with a unit ("3.0Ah") or on a code ("CP3.0") states it,
 *     another decimal ("2.0Ah") conflicts.
 */
export function modelCheck(
  query: string,
  given: string,
  makers: ReadonlySet<string> = makersSearchedFor(query, []),
  numbered: ReadonlySet<string> = new Set(),
): ModelCheck {
  const title = gigabytes(
    query,
    given
      .replace(/\$\s*\d[\d,.]*/g, " ")
      .replace(A_SHARE, " ")
      .replace(LENGTH_WITH_IT, "$1 "),
  );
  if (otherPartNumber(query, title))
    return { mismatch: { kind: "number" }, unstated: { model: false, size: false } };
  const measures = checkMeasures(query, title);
  const unstated: Unstated = { model: false, size: measures.unstated };
  if (measures.mismatch) return { mismatch: measures.mismatch, unstated };
  let { rest } = measures;
  for (const code of modelCodes(rest)) {
    // "Forerunner255" is a name and its number, judged below as "forerunner 255".
    if (code.letters.length > PREFIX + 1) continue;
    const found = codeInTitle(code, title);
    if (found === "other") return { mismatch: { kind: "number" }, unstated };
    if (found === null && code.letters.length < PREFIX) continue;
    if (found === null) unstated.model = true;
    // Judged: a word that says nothing stands in for it.
    rest = rest.replace(code.raw, " x ");
  }
  // Nor are the pieces of a part number the title gives, whatever letter it adds: "48-11-1850R".
  const partNumbers = new Set(digitCodes(title));
  for (const raw of dashedCodes(rest))
    if (/\d$/.test(raw) && partNumbers.has(raw.replaceAll("-", "")))
      rest = rest.replace(raw, " x ");
  // The catalog's tokens: sizes written "51 mm", "51MM" or "solar51mm" all read as "51mm".
  const q = byGeneration(titleTokens(rest).flatMap(splitNumbered));
  const asked = new Set(q);
  const names = new Set(q.filter((_, i) => /^\d{1,2}$/.test(q[i + 1] ?? "")));
  const words = titleTokens(title)
    .flatMap((w) => unglued(w, asked))
    .flatMap(splitNumbered);
  const said = byNumbering(q, spelledAs(q, words));
  const t = byGeneration(byNumeral(said, names, asked), names);
  const hyphened = new Set(
    [...title.matchAll(/(?<![\w.-])(\d{1,2})-[a-z]{3,}/gi)].map((m) => m[1] as string),
  );
  const plus = new Set([...title.matchAll(/[&+/,]\s*(\d{1,2})(?!\w)/g)].map((m) => m[1] as string));
  const listed = title.replace(/[&+]|(?<=(?<![\w.])\d{1,2})[-–/](?=\d{1,2}(?![\w.]))/g, " and ");
  const joined = byNumbering(q, spelledAs(q, titleTokens(listed)));
  const tSet = new Set(t);
  const done = (mismatch: ModelMismatch | null): ModelCheck => ({ mismatch, unstated });
  /** What the title puts right after the name, besides this token. */
  const afterName = (name: string, tok: string) => {
    let same = false;
    const others: string[] = [];
    for (let j = 0; j < t.length - 1; j++) {
      if (t[j] !== name) continue;
      const next = t[j + 1] as string;
      if (next === tok) same = true;
      // "Rocky 6-Film Collection" is six films.
      else if (hyphened.has(next) && countsPieces(t, j + 1)) continue;
      else others.push(next);
    }
    return { same, others };
  };
  /** "8 w box" and "5 V" read as watts and volts, but no short model number is written so. */
  const withLetter = (name: string, tok: string) =>
    /^\d{1,2}$/.test(tok) && ["w", "v"].some((unit) => afterName(name, tok + unit).same);
  for (let i = 0; i < q.length; i++) {
    const tok = q[i] as string;
    if (!/\d/.test(tok)) continue;
    const name = q[i - 1];
    const named = name !== undefined && /^[a-z]{3,}$/.test(name);
    const size = unitOf(tok);
    if (named && !tSet.has(name)) {
      const byMaker = t.some((w, j) => w === tok && makers.has(t[j - 1] ?? ""));
      if (byMaker && !size && /[a-z]/.test(tok)) continue;
      return done({ kind: "name", name });
    }
    if (size) {
      if (decimalStates(t, size.number)) continue;
      if (t.some((x) => sizeOf(x)?.unit === size.unit && isSize(x, size.number))) continue;
      if (slashedSizes(title).some((x) => x.unit === size.unit && x.number === size.number))
        continue;
      const listed = (x: string, j: number) => Number(x) === size.number && listedInInches(t, j);
      if (size.unit === "in" && t.some(listed)) continue;
      if (sizeRange(title, size)) continue;
      const other = t.map(sizeOf).find((x) => x?.unit === size.unit);
      if (other) return done({ kind: "size", size: tok, other: `${other.number}${other.unit}` });
      unstated.size = true;
      continue;
    }
    // "Volume 1  2-Disc" is the first, and "The Complete Second Season (4 DVDs)" the second.
    if (named && numberingOf(name) && /^\d{1,3}$/.test(tok)) {
      const theirs = numbersOf(joined, name);
      if (theirs.has(Number(tok)) || modelRange(title, name, tok)) continue;
      if (theirs.size > 0) return done({ kind: "number" });
    }
    // "4runner" is "4 Runner", "15pro" is "15 Pro".
    const counts =
      named &&
      /^\d{1,2}$/.test(tok) &&
      !said.some((w) => !/^[ix]$/.test(w) && numeral(w) === Number(tok)) &&
      (onlyCounts(t, name, tok, hyphened.has(tok), plus.has(tok), numbered) ||
        inNumerals(said, name, Number(tok)));
    if (!counts && (tSet.has(tok) || findPhrase(t, [tok]))) continue;
    if (named && withLetter(name, tok)) continue;
    if (modelRange(title, named ? name : undefined, tok)) continue;
    // A size without its unit: 'MacBook Air 13"' for "macbook air 13" (see withUnits). Not rounded:
    // a 10.2" iPad isn't the "ipad 10".
    if (/^\d{2,}$/.test(tok)) {
      if (["in", "mm", "cm"].some((unit) => tSet.has(tok + unit))) continue;
      if (sizeRange(title, { number: Number(tok), unit: "in" })) continue;
    }
    // A bare decimal ("3.0") is a capacity or a size without its unit, never a model number: the
    // title states it with a unit ("3.0Ah", "3.0 Ah") or on a code ("CP3.0"), or leaves the size out.
    if (/^\d+\.\d+$/.test(tok)) {
      const n = Number(tok);
      if (decimalStates(t, n) || t.some((x) => unitOf(x)?.number === n)) continue;
      // Another decimal in the title is another size: "2.0Ah" for "3.0".
      const other = title.match(/\d+\.\d+/g)?.find((x) => Number(x) !== n);
      if (other) return done({ kind: "size", size: tok, other });
      unstated.size = true;
      continue;
    }
    // A year is no model number, so another number after the name says nothing: "Tacoma 05-15".
    if (isYear(tok)) {
      if (!yearRange(title, Number(tok))) unstated.model = true;
      continue;
    }
    if (tok.length >= 2) {
      // A model that starts with a number ("4p") is told apart by the number after its name
      // ("Pocket 4"); a code that starts with letters ("m18") by a code of its shape ("m12"), not
      // by whatever number follows the word before it ("Milwaukee 48-11-1865", "Milwaukee 8.0").
      // Nor a size after the name ("Milwaukee 18V Battery"), nor by a piece of a part number.
      const piece = new RegExp(`\\b${tok}[-/]\\d`, "i").test(query);
      const next =
        named && /^\d/.test(tok) && !piece
          ? afterName(name, tok).others.filter((x) => !unitOf(x))
          : [];
      const shape = shapeOf(tok);
      // A sibling: the same code with letters after it, and maybe its own number ("x100f" for
      // "x100", "a7r" or "a7r3" for "a7").
      const sibling = (x: string) =>
        x.startsWith(tok) && /^(?!(?:st|nd|rd|th)$)[a-z]+\d*$/.test(x.slice(tok.length));
      // Another number, with letters of its own or not: "R5" and "R5C" for "r6".
      const other = (x: string) =>
        /\d/.test(x) && shapeOf(x).replace(/#[a-z]{1,2}$/, "#") === shape;
      const conflict =
        next.some((x) => SHORT_NUMBER.test(x)) ||
        (shape !== "#" && t.some(other)) ||
        t.some(sibling);
      if (conflict) return done({ kind: "number" });
      unstated.model = true;
      continue;
    }
    // A lone number belongs to the name before it, or to the model code before it: "1000x 5" is
    // how "1000xm5" reads, "a7 4" how "a7 IV" does.
    const anchor = named ? name : name !== undefined && /\d/.test(name) ? name : undefined;
    if (anchor === undefined) continue;
    const after = afterName(anchor, tok);
    if (after.same) continue;
    if (after.others.some((x) => SHORT_NUMBER.test(x) && !unitOf(x)))
      return done({ kind: "number" });
    unstated.model = true;
  }
  return done(null);
}

/** Before a number, how many or how big, never a model: "Buy 2", "Size 11". */
const A_COUNT_OF = /^(?:buy|qty|quantity|sizes?|sz)$/;
/** The same in a title that gives the name another number: "Set of 2", "US 11", "Men's 11". */
const A_COUNT_BESIDE = /^(?:of|us|eu|uk|mens?|womens?|youth|kids|boys|girls)$/;

/**
 * Whether a title numbers a name in Roman numerals and has `number` only elsewhere, where it counts
 * something: "Rocky III / Rocky IV (2 DVD Set)" for "rocky 2". Sellers write a name's numbers one way.
 */
function inNumerals(words: readonly string[], name: string, number: number): boolean {
  const roman = (w = "") => (/^[ix]$/.test(w) ? 0 : numeral(w));
  if (!words.some((w, i) => w === name && roman(words[i + 1]) > 0)) return false;
  if (words.some((w) => roman(w) === number)) return false;
  // Nor right after the name, or in its list after another: "Final Fantasy XVI 16 + 7", not "IV (2 DVD Set)".
  return !words.some((w, i) => {
    if (w !== name) return false;
    for (let j = i + 1; roman(words[j]) > 0 || SHORT_NUMBER.test(words[j] ?? ""); j++)
      if (Number(words[j]) === number && roman(words[j - 1]) === 0) return true;
    return false;
  });
}

/** At least this many words from the name, a number before a plural counts something. */
const COUNT_APART = 4;

/**
 * Whether `number` only counts something in a title, or is something else's: "Mavic Pro 4K Drone Combo 3
 * Batteries" for "mavic 3", "Air Jordan Size 11" for "air jordan 11", and "Grand Theft Auto 6 -
 * PlayStation 5" for "grand theft auto 5", whose results teach that "playstation" has a number of its own
 * (`numbered`, see numberedWords). Near the name a plural's may be the model ("Jordan Retro 4 Shoes"),
 * unless the name has its own: "Mavic 2, 3 Batteries". Then a `hyphened` one ("Rocky 4, 2-Disc Set") and
 * one after "of" or "Men's" ("Air Jordan 1 … Men's 11") count too. So do, far from the name, one after
 * "Men's" in any title ("Air Jordan Legacy Low Black Gold Men's 11") and the last word of one with another
 * number ("Air Jordan 2 High Top Leather Sneakers 11"), unless it's `joined` to what's before it ("+ 11").
 * Many models in a title are often a list ("iPhone 18 Pro Max 17 16 15 Case"), so any other `number` in it
 * may be the model, but not in a list of sizes ("Sizes 9, 10, 11", "Size US 7-12").
 */
function onlyCounts(
  t: readonly string[],
  name: string,
  number: string,
  hyphened: boolean,
  joined: boolean,
  numbered: ReadonlySet<string>,
): boolean {
  const names = t.flatMap((w, i) => (w === name ? [i] : []));
  const isOther = (w = "") => w !== number && SHORT_NUMBER.test(w) && !unitOf(w);
  // "Jordan 2", and "Jordan Retro 2".
  const another = names.some(
    (i) => isOther(t[i + 1]) || (A_WORD.test(t[i + 1] ?? "") && isOther(t[i + 2])),
  );
  const apart = (i: number) => names.every((j) => Math.abs(i - j) >= COUNT_APART);
  /** The word before the numbers that t[i] is among: "sizes" for "Sizes 9, 10, 11". */
  const beforeList = (i: number) => {
    let j = i - 1;
    while (/^\d{1,2}(?:\.5)?$/.test(t[j] ?? "") || JOINS.test(t[j] ?? "")) j--;
    return A_COUNT_BESIDE.test(t[j] ?? "") && A_COUNT_OF.test(t[j - 1] ?? "") ? t[j - 1] : t[j];
  };
  const at = t.flatMap((w, i) => (w === number ? [i] : []));
  return (
    at.length > 0 &&
    at.every((i) => {
      // "Men's" is two words.
      const before = (t[i - 1] === "s" ? t[i - 2] : t[i - 1]) ?? "";
      if (before === name) return false;
      if (A_COUNT_OF.test(beforeList(i) ?? "")) return true;
      // "Rocky 4 2-Disc Set", but "iPhone 13 14 15" is a list.
      if (SHORT_NUMBER.test(before)) return another && hyphened && countsPieces(t, i);
      if (JOINS.test(before) && SHORT_NUMBER.test(t[i - 2] ?? "")) return false;
      if (numberingOf(before)) return false;
      const itsOwn = [...numbered].some((w) => w === before || shortens(before, w));
      if (itsOwn || countsPieces(t, i)) return true;
      if (another && hyphened) return true;
      if (A_COUNT_BESIDE.test(before) && (another || apart(i))) return true;
      const alone = !joined && !JOINS.test(before);
      if (another && alone && i === t.length - 1 && apart(i)) return true;
      return COUNTED.test(t[i + 1] ?? "") && (another || apart(i));
    })
  );
}

/**
 * A title's words with the names before the query's numbers in its spelling: "Quiet Comfort 35" for
 * "quietcomfort 35", "PlayStation 5" for "play station 5", "Monitors" for "monitor 27". A number
 * right before a plural is how many, or whose size: "2 Monitors", "Size 4 Jordans"; not past a
 * dozen ("Dell 27 Monitors").
 */
function spelledAs(query: readonly string[], title: readonly string[]): string[] {
  let t = [...title];
  for (let i = 1; i < query.length; i++) {
    const name = query[i - 1] as string;
    if (!/\d/.test(query[i] as string) || !/^[a-z]{3,}$/.test(name) || t.includes(name)) continue;
    const apart = findPhrase(t, [name]);
    if (apart) t.splice(apart.start, apart.end - apart.start, name);
    else {
      const same = (w = "") => A_WORD.test(w) && singular(w) === singular(name);
      t = t
        .filter(
          (w, j) =>
            !(
              /^\d{1,2}$/.test(w) &&
              Number(w) <= A_DOZEN &&
              same(t[j + 1]) &&
              /s$/.test(t[j + 1] ?? "")
            ),
        )
        .map((w) => (same(w) ? name : w));
    }
    const before = query[i - 2];
    if (before && /^[a-z]+$/.test(before))
      t = t.flatMap((w) => (w === before + name ? [before, name] : [w]));
  }
  return t;
}

/** A name before a number and its short form: "playstation" and "ps" before 5. */
export interface ShortName {
  /** The name's words, as the search or the titles write them. */
  long: readonly string[];
  short: string;
  number: string;
}

/** Fewer titles with a name and its number than this don't teach its short form. */
const SHORT_MIN_TITLES = 5;
/**
 * The share of them that must also give the short form. In 33 live searches it's 47% to 84% for
 * "PS5", "PS4" and "QC35", and at most 5% for anything else.
 */
const SHORT_SHARE = 0.2;

/** "ps" for "playstation", "qc" for "quietcomfort", "gta" for "grandtheftauto": its letters, in order. */
function shortens(short: string, long: string): boolean {
  if (short[0] !== long[0] || short.length * 2 > long.length) return false;
  if (long.startsWith(short) || long.endsWith(short)) return false;
  let at = 0;
  for (const c of long) if (c === short[at]) at++;
  return at === short.length;
}

/** The names of one to three words before t[i], nearest word last, and the short form before or on it. */
function namesAt(
  t: readonly string[],
  i: number,
): { number: string; long: string[][]; short: string[] } {
  const on = /^([a-z]{2,4})(\d{1,4})$/.exec(t[i] as string);
  if (on) return { number: on[2] as string, long: [], short: [on[1] as string] };
  if (!/^\d{1,4}$/.test(t[i] as string)) return { number: "", long: [], short: [] };
  const long: string[][] = [];
  for (let n = 1; n <= 3 && /^[a-z]+$/.test(t[i - n] ?? ""); n++) long.push(t.slice(i - n, i));
  const before = t[i - 1] ?? "";
  return { number: t[i] as string, long, short: /^[a-z]{2,4}$/.test(before) ? [before] : [] };
}

/**
 * The short form sellers use of a name in the search, or the name of a short form in it, as the
 * search's own results teach: titles that say "PlayStation 5" often say "PS5" too. No list of names:
 * the letters must be the name's own, before the same number.
 */
export function shortNameSearched(query: string, titles: Iterable<string>): ShortName | null {
  const words = (text: string) => titleTokens(text).flatMap(splitNumbered);
  const q = words(query);
  const asked = q.map((_, i) => namesAt(q, i)).filter((x) => x.number !== "");
  if (asked.length === 0) return null;
  const isAsked = (number: string, name: string, kind: "long" | "short") =>
    asked.some(
      (x) =>
        x.number === number &&
        (kind === "long" ? x.long.some((l) => l.join("") === name) : x.short.includes(name)),
    );
  const named = new Map<string, number>();
  const both = new Map<string, { n: number; name: ShortName }>();
  /** How often each way of writing a name comes: "playstation", "play station". */
  const written = new Map<string, number>();
  for (const title of titles) {
    const t = words(title);
    const longs = new Map<string, { number: string; words: string[] }>();
    const shorts = new Set<string>();
    for (let i = 0; i < t.length; i++) {
      const at = namesAt(t, i);
      for (const l of at.long)
        longs.set(`${l.join("")} ${at.number}`, { number: at.number, words: l });
      for (const s of at.short) shorts.add(`${s} ${at.number}`);
    }
    for (const [key, l] of longs) {
      named.set(key, (named.get(key) ?? 0) + 1);
      const as = l.words.join(" ");
      written.set(as, (written.get(as) ?? 0) + 1);
      const long = l.words.join("");
      for (const s of shorts) {
        const [short, number] = s.split(" ") as [string, string];
        if (number !== l.number || !shortens(short, long)) continue;
        if (!isAsked(number, long, "long") && !isAsked(number, short, "short")) continue;
        const had = both.get(`${key} ${short}`);
        if (had) {
          had.n++;
          const most = written.get(had.name.long.join(" ")) ?? 0;
          if ((written.get(as) ?? 0) > most) had.name = { ...had.name, long: l.words };
        } else both.set(`${key} ${short}`, { n: 1, name: { long: l.words, short, number } });
      }
    }
  }
  const [best] = [...both]
    .filter(([key, b]) => {
      const of = named.get(key.slice(0, key.lastIndexOf(" "))) ?? 0;
      return of >= SHORT_MIN_TITLES && b.n / of >= SHORT_SHARE;
    })
    .map(([, b]) => b)
    .sort((a, b) => b.n - a.n || a.name.long.length - b.name.long.length);
  if (!best) return null;
  // The search's own spelling of it: "play station" as well as "playstation".
  const own = asked.flatMap((x) => x.long).find((l) => l.join("") === best.name.long.join(""));
  return own ? { ...best.name, long: own } : best.name;
}

const pattern = (words: string, digits: string) =>
  new RegExp(`(?<![a-z0-9])${words}[\\s-]*(${digits})(?![0-9])`, "gi");
/** A name's words, together or apart: "playstation" and "play station". */
const spelled = (name: ShortName) => [...name.long.join("")].join("[\\s-]?");

/**
 * A title with a name it gives in one form in both: "PS5 Slim" reads "PS5 playstation 5 Slim". What
 * follows stays after the full name's number: "QC35 II" is still the second version, and
 * "PlayStation 4 or 5" both. With another number than the one searched for, the full name gets the
 * number of the short one beside it: "Sony PlayStation PS4" is a "playstation 4".
 */
export function withShortName(title: string, name: ShortName | null): string {
  if (!name) return title;
  const { long, short, number } = name;
  const full = `${long.join(" ")} `;
  const longAt = pattern(spelled(name), number);
  const shortAt = pattern(short, number);
  const inShort = title.search(shortAt) >= 0;
  if (title.search(longAt) >= 0) return inShort ? title : title.replace(longAt, `${short}$1 $&`);
  if (inShort) return title.replace(shortAt, `$& ${full}$1`);
  const digits = `\\d{1,${Math.max(2, number.length)}}`;
  const named = title.search(new RegExp(`(?<![a-z0-9])${spelled(name)}(?![a-z0-9])`, "i")) >= 0;
  return named && title.search(pattern(spelled(name), digits)) < 0
    ? title.replace(pattern(short, digits), `$& ${full}$1`)
    : title;
}

/**
 * A search by a name's short form with the full name instead, as the titles are read: in "ps5", a
 * title with neither is a different product, as it is in "playstation 5". So is "playstation ps5".
 */
export function withFullName(query: string, name: ShortName | null): string {
  if (!name) return query;
  const at = pattern(`(?:${spelled(name)}[\\s-]+)?${name.short}`, name.number);
  return query.replace(at, `${name.long.join(" ")} $1`);
}

/** Fewer titles that number both the search's name and another word than this don't teach that it has its own. */
const NUMBERED_MIN_TITLES = 5;
/**
 * The share of the titles with a word that must have a number after it. In 62 live searches it's 89% and up
 * for "PlayStation", and at most 77% for what a number only often follows ("Ryzen", "GTA", "US").
 */
const NUMBERED_SHARE = 0.85;

/**
 * Words besides the search's own that the results give a number of their own: "playstation" in a search for
 * "grand theft auto 5", where titles say "Grand Theft Auto V - PlayStation 5". "Hero" isn't in "gopro 12":
 * no title numbers both.
 */
function numberedWords(query: string, titles: Iterable<string>): ReadonlySet<string> {
  const q = titleTokens(query).flatMap(splitNumbered);
  const names = new Set(q.filter((w, i) => A_WORD.test(w) && /^\d{1,2}$/.test(q[i + 1] ?? "")));
  if (names.size === 0) return new Set();
  const own = new Set(q);
  const has = new Map<string, number>();
  const after = new Map<string, number>();
  const both = new Map<string, number>();
  const add = (to: Map<string, number>, w: string) => to.set(w, (to.get(w) ?? 0) + 1);
  for (const title of titles) {
    const t = byNumeral(titleTokens(title).flatMap(splitNumbered), names, own);
    const number = (i: number) => /^\d{1,2}$/.test(t[i] ?? "");
    const named = t.some((w, i) => names.has(w) && number(i + 1));
    const words = new Set(t.filter((w) => isName(w) && !own.has(w) && !numberingOf(w)));
    for (const w of words) {
      add(has, w);
      if (!t.some((x, i) => x === w && number(i + 1))) continue;
      add(after, w);
      if (named) add(both, w);
    }
  }
  return new Set(
    [...after]
      .filter(([w, n]) => n / (has.get(w) as number) >= NUMBERED_SHARE)
      .filter(([w]) => (both.get(w) ?? 0) >= NUMBERED_MIN_TITLES)
      .map(([w]) => w),
  );
}

/** Fewer titles with a number and its unit than this don't say it's a size. */
const SIZE_MIN_TITLES = 5;
/**
 * How many times more titles must give the number with a unit than alone. In 65 live searches it's
 * over 3 times for sizes ("macbook pro 14", "monitor 27"), and at most 1.3 for a model that a size
 * happens to match (the 27MP of a "gopro hero 12" has a 12MP mode).
 */
const SIZE_SHARE = 2;

/**
 * A search with the unit its results give a size in it: "monitor 27" is "monitor 27in", since most
 * titles say 27". Then a 32" one is another size, as it is in a search that says inches.
 */
export function withUnits(query: string, titles: Iterable<string>): string {
  const q = titleTokens(withoutSize(query));
  const sizes = new Set(
    q.filter((w, i) => i > 0 && /^\d{2,3}$/.test(w) && !/\d/.test(q[i - 1] ?? "")),
  );
  if (sizes.size === 0) return query;
  const alone = new Map<string, number>();
  const inUnit = new Map<string, Map<string, number>>();
  for (const title of titles) {
    const t = titleTokens(title);
    for (const n of sizes) {
      const said = new Set(
        t.map((w, i) => {
          const u = unitOf(w);
          if (w === n) return listedInInches(t, i) ? "in" : "";
          return u?.number === Number(n) ? u.unit : "";
        }),
      );
      said.delete("");
      // "For 32-75 Inch TVs" says that a 65 is in inches too.
      if (sizeRange(title, { number: Number(n), unit: "in" })) said.add("in");
      const units = inUnit.get(n) ?? new Map<string, number>();
      for (const unit of said) units.set(unit, (units.get(unit) ?? 0) + 1);
      if (t.some((w, i) => w === n && !listedInInches(t, i))) alone.set(n, (alone.get(n) ?? 0) + 1);
      inUnit.set(n, units);
    }
  }
  // Not a piece of a part number or a decimal: "48-11-1850", "27.5".
  return query.replace(/(?<![\w.-])\d{2,3}(?![\w.-])/g, (n) => {
    const [best] = [...(inUnit.get(n) ?? [])].sort((a, b) => b[1] - a[1]);
    if (!best || best[1] < SIZE_MIN_TITLES) return n;
    return best[1] >= SIZE_SHARE * (alone.get(n) ?? 0) ? `${n}${best[0]}` : n;
  });
}

/** Fewer titles with a name than this don't say what comes before it. */
const FAMILY_MIN_TITLES = 5;
/**
 * The share of them that must have the maker right before the word. In 87 live searches it's 49% and
 * up for one that's part of the name ("Apple MacBook Pro 14"), and at most 33% for a maker or a word
 * sellers leave out ("DJI Mavic 3", "Air Jordan 4").
 */
const FAMILY_SHARE = 0.4;

/**
 * The word before a name that's part of it: "macbook" in "macbook pro 14", where "pro" alone is also
 * an iPhone's. A maker isn't: sellers leave "DJI" out of "Mavic 3". A word is when the results have a
 * maker before it ("Apple MacBook").
 */
function familySearched(query: string, titles: Iterable<string>): Family | null {
  const q = titleTokens(query).flatMap(splitNumbered);
  const at = q.findIndex((w, i) => i > 1 && /\d/.test(w) && q.slice(i - 2, i).every(isName));
  if (at < 0) return null;
  const [word, name, number] = q.slice(at - 2) as [string, string, string];
  const before = new Map<string, number>();
  let count = 0;
  for (const title of titles) {
    const t = titleTokens(title);
    const i = t.indexOf(word);
    if (i < 0) continue;
    count++;
    const w = t[i - 1] ?? "";
    if (isName(w)) before.set(w, (before.get(w) ?? 0) + 1);
  }
  const most = Math.max(0, ...before.values());
  return count >= FAMILY_MIN_TITLES && most / count >= FAMILY_SHARE ? { word, name, number } : null;
}

/** Whether the name is another model's in a title: "iPhone 18 Pro Max" for "macbook pro 14". */
function otherFamily(family: Family, title: string): boolean {
  const t = titleTokens(title)
    .flatMap((w) => unglued(w, new Set([family.number, family.name])))
    .flatMap(splitNumbered);
  if (findPhrase(t, [family.word]) || t.some((w) => singular(w) === singular(family.word)))
    return false;
  const at = t.flatMap((w, i) => (w === family.name ? [i] : []));
  return (
    at.length > 0 &&
    at.every((i) => t[i + 1] !== family.number && SHORT_NUMBER.test(t[i - 1] ?? ""))
  );
}

/** What a search is for, as its own results' titles teach. */
export interface SearchReading {
  /** As typed, but for x's on a number ("501 xx" for "501xx"). */
  typed: string;
  /** With a short name in it written out: "playstation 5" for "ps5". */
  full: string;
  /** And with the units of its sizes: "monitor 27in" for "monitor 27". */
  sized: string;
  short: ShortName | null;
  makers: ReadonlySet<string>;
  /** A name of two words, the second of which other products have too: "macbook pro". */
  family: Family | null;
  /** Words with a number of their own in the results: "playstation" (see numberedWords). */
  numbered: ReadonlySet<string>;
  /** "Jordan 11s" is more than one Jordan 11, and not a model of its own (see numbersInPlural). */
  plural: boolean;
  /** The maker or line it opens with, which a seller may leave out (see openingSearched). */
  opening: Opening | null;
  /** The size searched for, when the results say it's that of several together (see totalSearched). */
  total: { number: number; unit: string } | null;
}
interface Family {
  word: string;
  name: string;
  number: string;
}

/** Fewer titles that number the search's name than this don't say what an "s" after its number is. */
const PLURAL_MIN_TITLES = 40;
/**
 * The most of them that may have one. In 6 live searches it's 14% to 45% where it's another model ("iPhone
 * 6s", "Fenix 7S", "Note 11S"), a fifth and more of them with a capital S, and at most 1% for "Jordan 11s".
 */
const PLURAL_SHARE = 0.1;
const NUMBER_S = /(?<![\w.])(\d{1,2})s(?!\w)/gi;

/**
 * Whether an "s" after a model number only makes it plural in the search's results: "Jordan 11s" is a pair of
 * the "air jordan 11", and an "iPhone 6s" isn't the "iphone 6". Few titles have it then, and none writes it
 * as a model's name, with a capital S among small letters.
 */
function numbersInPlural(query: string, titles: readonly string[]): boolean {
  const q = titleTokens(query).flatMap(splitNumbered);
  const at = q.findIndex((w, i) => /^\d{1,2}s?$/.test(w) && /^[a-z]{3,}$/.test(q[i - 1] ?? ""));
  const name = q[at - 1];
  if (name === undefined) return false;
  let count = 0;
  let withS = 0;
  for (const title of titles) {
    const t = titleTokens(title).flatMap(splitNumbered);
    const next = t.flatMap((w, i) => (w === name ? [t[i + 1] ?? ""] : []));
    if (!next.some((w) => /^\d{1,2}[a-z]?$/.test(w))) continue;
    count++;
    if (next.some((w) => /^\d{1,2}s$/.test(w))) withS++;
    if (/(?<![\w.])\d{1,2}S(?!\w)/.test(title) && /[a-z]{2}/.test(title)) return false;
  }
  return count >= PLURAL_MIN_TITLES && withS / count <= PLURAL_SHARE;
}

/**
 * X's on a number are no model of their own: "501XX" is the 501, as "501 XX" is. Not in a part number
 * ("48-11-18XX"), nor a single one ("X100x").
 */
const withoutXs = (text: string) => text.replace(/(?<![\w.-])(\d{2,})(x{2,})(?![\w-])/gi, "$1 $2");

export function readSearch(typed: string, titles: Iterable<string>): SearchReading {
  const query = withoutXs(typed);
  const given = [...titles].map(withoutXs);
  const short = shortNameSearched(query, given);
  const plural = numbersInPlural(query, given);
  const named = withFullName(query, short);
  const full = plural ? named.replace(NUMBER_S, "$1") : named;
  const read = given.map((t) => withShortName(t, short));
  return {
    typed: query,
    full,
    sized: withUnits(full, read),
    short,
    makers: makersSearchedFor(full, read),
    family: familySearched(withoutSize(full), read),
    numbered: numberedWords(withoutSize(full), read),
    plural,
    opening: openingSearched(full, read),
    total: totalSearched(full, read),
  };
}

/** How many and how big each, before or after: "2x16GB", "2 x 16GB", "16GB … x2". */
const SEVERAL_OF =
  /(?<![\w.])(\d)\s*x\s*(\d+(?:\.\d+)?\s?[a-z]{1,3})(?!\w)|(?<![\w.])(\d+(?:\.\d+)?\s?[a-z]{1,3})(?!\w)[^,;|]*?(?<!\w)x\s?(\d)(?![\w.])/gi;

/** What several in a title come to together: 32GB for "2x16GB". */
const totalsIn = (title: string) =>
  [...title.matchAll(SEVERAL_OF)].flatMap(([, n1, each1, each2, n2]) => {
    const each = unitOf(titleTokens((each1 ?? each2 ?? "").replace(/\s/g, ""))[0] ?? "");
    return each ? [{ number: Number(n1 ?? n2) * each.number, unit: each.unit }] : [];
  });

/** Titles that say a size and what it's made of: fewer may only be counting ("2x 5Ah"). */
const TOTAL_MIN_TITLES = 3;

/**
 * The size searched for, when titles of the results add it up: "32GB (2x16GB)" in "32gb ddr5 ram". Then "16GB
 * DDR5 x2" has it too. Two phones of 128GB aren't one of 256GB, and no title says so.
 */
function totalSearched(query: string, titles: readonly string[]): SearchReading["total"] {
  const size = titleTokens(query)
    .map(unitOf)
    .find((u) => u !== null);
  if (!size) return null;
  const same = (x: { number: number; unit: string } | null) =>
    x !== null && x.unit === size.unit && x.number === size.number;
  const adding = [...new Set(titles)].filter(
    (t) => titleTokens(t).some((w) => same(unitOf(w))) && totalsIn(t).some(same),
  );
  return adding.length >= TOTAL_MIN_TITLES ? { number: size.number, unit: size.unit } : null;
}

/** What a search opens with: a maker or a line, and the number or size after it ("rtx 4070", "dewalt 20v battery"). */
interface Opening {
  name: string;
  /** As titles' words have it: "4070", "20v". A part number has its digits alone. */
  number: string;
  /** What's after the number in the search: "pro" in "iphone 14 pro". */
  next: string | undefined;
  /** The search's other words, which a title without the name must have. */
  others: readonly string[];
  kind: "part" | "model" | "short" | "size";
  /** What the results' titles say of it after the name and with the number, each in a few at least. */
  known: ReadonlySet<string>;
}

/** A word in fewer titles with the name than this may be anyone's. */
const KNOWN_MIN_TITLES = 3;
/** Past LISTING_WORDS, what says as little of who made it: "like new", "for sale", "$40 OBO", "2 pack". */
const SALES_TALK =
  /^(?:like|very|sale|obo|firm|asking|cheap|deal|price|pickup|packs?|pcs?|pieces?|pairs?|sets?)$/;
const saysNothing = (w: string) =>
  FILLER_WORDS.has(w) || LISTING_WORDS.has(w) || SALES_TALK.test(w);

/** A title's words as a search compares them, with "14pro" apart for "iphone 14 pro". */
const comparedWords = (q: readonly string[], title: string) => {
  const asked = new Set(q);
  return spelledAs(
    q,
    titleTokens(title)
      .flatMap((w) => unglued(w, asked))
      .flatMap(splitNumbered),
  );
};

/**
 * The maker or line that a search opens with, when a seller who leaves it out still says what it is by the
 * number after it. Not the item itself: "monitor 27" and "tent 6 person" say nothing without theirs, nor does
 * a year ("civic 2015"). What a title needs instead depends on the number (see leftOut).
 */
function openingSearched(query: string, titles: Iterable<string>): Opening | null {
  const q = titleTokens(query).flatMap(splitNumbered);
  const [name, after = ""] = q;
  if (!isName(name) || !/\d/.test(after) || isYear(after)) return null;
  const [part] = digitCodes(query);
  const isPart = part?.startsWith(after) ?? false;
  const others = q.slice(1).filter(isName).map(singular);
  const size = unitOf(after) !== null;
  if (size && others.length === 0) return null;
  const number = isPart ? (part as string) : after;
  const count = new Map<string, number>();
  for (const title of titles) {
    const t = comparedWords(q, title);
    const at = t.indexOf(name);
    if (at < 0 || t.slice(Math.max(0, at - FOR_REACH), at).some((w) => FOR_WORDS.has(w))) continue;
    if (isPart ? !digitCodes(title).includes(number) : !t.includes(number)) continue;
    for (const w of new Set(t.slice(at + 1).map(singular))) count.set(w, (count.get(w) ?? 0) + 1);
  }
  return {
    name,
    number,
    next: isPart ? undefined : q[2],
    others,
    kind: isPart ? "part" : size ? "size" : /\d{3}/.test(number) ? "model" : "short",
    known: new Set([...count].filter(([, n]) => n >= KNOWN_MIN_TITLES).map(([w]) => w)),
  };
}

/**
 * The title as it would be with the search's first word, when that's all it leaves out: "4070 12GB Gaming
 * PC" for "rtx 4070", "501 jeans 34x32" for "levis 501 34x32". Every other word of the search must be there.
 * A part number or a model of three digits and more is enough then. A shorter number ("14") must have what
 * the search has after it ("14 Pro"), and a size ("20V") may be any maker's: there, every word must be one the
 * results say of the searched one, so "Meike 50mm Lens" isn't a "canon 50mm lens". So it must, numbers
 * too, in a title without the part number: "M18 5.0 Batteries" for "milwaukee 48-11-1850 battery".
 */
function leftOut(search: SearchReading, title: string): string | null {
  const o = search.opening;
  if (!o) return null;
  const q = titleTokens(search.full).flatMap(splitNumbered);
  const t = comparedWords(q, title);
  const has = new Set(t.map(singular));
  if (t.includes(o.name) || !o.others.every((w) => has.has(w))) return null;
  const own = new Set(q.map(singular));
  const isKnown = (w: string) => own.has(singular(w)) || o.known.has(singular(w));
  const says = t.filter(
    (w) => !saysNothing(w) && (isName(w) || (/\d/.test(w) && /[a-z]/.test(w) && !unitOf(w))),
  );
  const at = o.kind === "part" ? -1 : t.indexOf(o.number);
  const given = o.kind === "part" ? digitCodes(title).includes(o.number) : at >= 0;
  if (!given) {
    if (o.kind !== "part" || o.others.length === 0) return null;
    return t.every((w) => saysNothing(w) || isKnown(w)) ? `${o.name} ${title}` : null;
  }
  if (o.kind === "short" && (o.next === undefined || t[at + 1] !== o.next)) return null;
  if ((o.kind === "short" || o.kind === "size") && !says.every(isKnown)) return null;
  const digits = /^[a-z]*\d+/.exec(o.number)?.[0] ?? o.number;
  const written = new RegExp(
    `(?<![\\w.])${digits.replace(/(?<=[a-z])(?=\d)/, "[\\s-]?")}(?!\\d)`,
    "i",
  );
  return o.kind !== "part" && written.test(title)
    ? title.replace(written, `${o.name} $&`)
    : `${o.name} ${title}`;
}

/** A title as the search's results teach to read it: "PS5" with the full name, "Jordan 11s" as the 11, "16GB x2" with its 32GB. */
export const readTitle = (search: SearchReading, title: string): string => {
  const given = withoutXs(title);
  const read = withShortName(search.plural ? given.replace(NUMBER_S, "$1") : given, search.short);
  const { total } = search;
  const adds =
    total && totalsIn(read).some((x) => x.unit === total.unit && x.number === total.number);
  return adds ? `${read} ${total.number}${total.unit}` : read;
};

/** modelCheck for a title so read (see readTitle), or for one that leaves out only the search's first word. */
export function checkTitle(search: SearchReading, title: string): ModelCheck {
  const check = checkWhole(search, title);
  if (check.mismatch?.kind !== "name" || check.mismatch.name !== search.opening?.name) return check;
  const named = leftOut(search, title);
  const whole = named === null ? null : checkWhole(search, named);
  return whole && !whole.mismatch ? { ...whole, missing: check.mismatch.name } : check;
}

function checkWhole(search: SearchReading, title: string): ModelCheck {
  const { typed, full, sized, makers, family, numbered } = search;
  if (family && otherFamily(family, title))
    return {
      mismatch: { kind: "name", name: family.word },
      unstated: { model: false, size: false },
    };
  // Beside a size, a generation isn't the number: "iPad Pro 3rd Gen" for "ipad pro 11".
  const plain = sized === full ? title : title.replace(/\b\d{1,2}(?:st|nd|rd|th)\b/gi, " ");
  const check = modelCheck(full, plain, makers, numbered);
  if (sized !== full) {
    // A 16" with a "14-core" chip is a 16". "MacBook Pro 14 M3" says 14, though not that it's inches.
    const bySize = modelCheck(sized, title, makers, numbered);
    if (bySize.mismatch || !bySize.unstated.size) return bySize;
    return !check.mismatch && check.unstated.model && !bySize.unstated.model ? bySize : check;
  }
  // "PS4" in a search for "ps5" is another number, which says more than that it lacks "playstation".
  if (check.mismatch?.kind === "name" && typed !== full) {
    const asTyped = modelCheck(typed, title, makers, numbered);
    if (asTyped.mismatch?.kind === "number") return asTyped;
  }
  return check;
}

const isName = (w: string | undefined): w is string =>
  w !== undefined && A_WORD.test(w) && !FILLER_WORDS.has(w);

/** Fewer titles with a line's name in them than this say nothing about who makes it. */
const MAKER_MIN_TITLES = 5;
/**
 * The share of them that must have the maker right before the line's name. In 20 live searches
 * it's 53% and up for a maker, and at most 11% for any word before a name that is one ("bmw x5").
 */
const MAKER_SHARE = 0.4;

/**
 * Who makes what a search names by its line and a code: the search's own words before the line
 * ("canon" in "canon eos r6"), and the word the results' titles mostly have there ("Samsung" in
 * a search for "galaxy s24"). A line that is the maker ("audi s4") has none.
 */
export function makersSearchedFor(query: string, titles: Iterable<string>): ReadonlySet<string> {
  const q = titleTokens(query).flatMap(splitNumbered);
  const at = q.findIndex(
    (w, i) => /\d/.test(w) && /[a-z]/.test(w) && !unitOf(w) && isName(q[i - 1]),
  );
  if (at < 0) return new Set();
  const line = q[at - 1] as string;
  const makers = new Set(q.slice(0, at - 1).filter(isName));
  const before = new Map<string, number>();
  let count = 0;
  for (const title of titles) {
    const t = titleTokens(title);
    const i = t.indexOf(line);
    if (i < 0) continue;
    count++;
    const w = t[i - 1];
    if (isName(w)) before.set(w, (before.get(w) ?? 0) + 1);
  }
  if (count >= MAKER_MIN_TITLES)
    for (const [w, n] of before) if (n / count >= MAKER_SHARE) makers.add(w);
  return makers;
}

/**
 * Part numbers of digits with dashes, and the letter a version of one ends in: "48-11-1850R". A dot
 * ends one ("48-11-1830...", where a title was cut off) unless it's a decimal's.
 */
const dashedCodes = (text: string) =>
  text.match(/(?<![\w.-])\d{2,}(?:-\d{2,})+[a-z]?(?![\w-]|\.\d)/gi) ?? [];

/** Part numbers written in digits alone, without their dashes or last letter: "48-11-1850", "0601912460". */
const digitCodes = (text: string) =>
  [...(text.match(/(?<![\w.])\d{2,}(?:-\d{2,})*(?!\w|\.\d)/g) ?? []), ...dashedCodes(text)]
    .map((c) => c.replace(/\D/g, ""))
    .filter((c) => c.length >= 6);

/**
 * The query gives a part number of digits alone, and the title gives another of its series
 * instead: as long, and starting the same ("48-11-1840" for "48-11-1850"). Another kind of number
 * (a phone number, a barcode) isn't.
 */
function otherPartNumber(query: string, title: string): boolean {
  const theirs = digitCodes(title);
  return digitCodes(query).some(
    (own) =>
      !theirs.includes(own) &&
      theirs.some(
        (c) => c.length === own.length && c.startsWith(own.slice(0, Math.ceil(own.length / 2))),
      ),
  );
}

/** How the title is a different model than the query names, or null (see modelCheck). */
export function modelMismatch(query: string, title: string): ModelMismatch | null {
  return modelCheck(query, title).mismatch;
}

/** True when the title is a different model than the query names (see modelMismatch). */
export function isModelTokenMismatch(query: string, title: string): boolean {
  return modelMismatch(query, title) !== null;
}

// ------------------------------------------------------------------ "for" phrasing (accessories)

/** Words that name what an item is for: "band for …", "compatible with …", "fits …". */
export const FOR_WORDS: ReadonlySet<string> = new Set(["for", "compatible", "fits", "fit"]);
/** "For parts", "for sale", "for men", "for him": not "for a product". */
const NOT_A_PRODUCT: ReadonlySet<string> = new Set(
  (
    "parts part repair sale trade men mens man women womens woman ladies boys girls kids children " +
    "adults teens teenagers age ages aged him her everyone people person persons family families " +
    "riders players guests users"
  ).split(" "),
);
/**
 * Before "fit", how something fits, not what it's for: "slim fit jacket", "wide fit shoes", "quick
 * fit band". "Filter fit Dyson V11" still says what it's for.
 */
const A_FIT: ReadonlySet<string> = new Set(
  (
    "slim regular reg wide narrow classic relaxed modern loose tight snug straight original " +
    "tailored athletic muscle sharp traditional contemporary standard custom comfort comfortable easy ez " +
    "quick sure true perfect good great best stretch flex skinny baggy cropped oversized universal"
  ).split(" "),
);
/** Whose something is, a few words after "for": "for F1 fans", "for Disney lovers". */
const FANS = /^(?:fans?|lovers?|collectors?|enthusiasts?|beginners?)$/;
/** After a number, an age: "for 18+ aged", "for 3 year old", "for 14+ adults". */
const AN_AGE = /^(?:aged?|years?|yrs?|yo|months?|adults?|kids|up|older)$/;
/** Who a thing is for, before more about it: "bike for adult 1000W". */
const WHO = /^(?:adult|teen|teenager|youth|kid|child|toddlers?|baby|babies|infants?|seniors?)$/;
/** After a number, who a thing is for: "table for 6 people", "game for 2-4 players". */
const PEOPLE =
  /^(?:people|persons?|ppl|guests?|players?|riders?|users?|diners?|children|men|women)$/;
/** The most a bare number after "for" counts ("table for 6"); past it, it's more likely a model. */
const A_DOZEN = 12;
/** After a number, how many: "3 Pack". Not "iPhone 15 Pack of 2". */
const A_COUNT = /^(?:packs?|pk|pcs?|pieces?|count|ct)$/;
/** How far after "for" the product's name may start: "band for the new Fenix". */
export const FOR_REACH = 3;

const isYear = (token: string | undefined) => /^(?:19|20)\d\d$/.test(token ?? "");
/** How big something is, not a model: "Fits 34x32", "Fits 34x29.5", "for 8x10 photos". */
const DIMENSIONS = /^\d+(?:\.\d+)?x\d+(?:\.\d+)?$/;
/** "Table by a designer for Ikea, 1990s": when, not a model. */
const A_DECADE = /^(?:(?:19|20)\d|\d)0s$/;

/** Where what follows the "for" at tokens[i] ends: a few words on, past a model's years ("for 2009 2010 Ford F-150"). */
function forReach(tokens: readonly string[], i: number, words = FOR_REACH): number {
  let start = i + 1;
  while (isYear(tokens[start])) start++;
  return Math.min(tokens.length, start + words);
}

/**
 * Where the number right after tokens[i] ends, or -1: "for 6", "for 4-6", "for 6 or 8", "for up to
 * 100", "$50 for all 5". Three numbers in a row are a list of models ("for 6 7 8").
 */
function numberAfter(tokens: readonly string[], i: number): number {
  const small = (t: string | undefined) => /^[1-9]\d{0,2}$/.test(t ?? "");
  let j = i + 1;
  while (/^(?:up|to|about|around|over|under|all)$/.test(tokens[j] ?? "")) j++;
  if (!small(tokens[j])) return -1;
  j++;
  if (/^(?:to|or|and)$/.test(tokens[j] ?? "") && small(tokens[j + 1])) j += 2;
  else if (small(tokens[j])) j++;
  return small(tokens[j]) ? -1 : j;
}

/** Whether tokens[i] is "for" (or "compatible", "fits") naming what an item is for. */
export function forWordAt(tokens: readonly string[], i: number): boolean {
  const next = tokens[i + 1] as string;
  if (!FOR_WORDS.has(tokens[i] as string) || NOT_A_PRODUCT.has(next)) return false;
  // "3 for $10" is a price.
  if (/^\d{1,2}$/.test(tokens[i - 1] ?? "") && /^\d{1,3}$/.test(next ?? "")) return false;
  // "For 6 people", "for 3 to 5 year olds": who it's for, not a product.
  const who = tokens[numberAfter(tokens, i)] ?? "";
  if (AN_AGE.test(who) || PEOPLE.test(who)) return false;
  if (tokens.slice(i + 1, i + 1 + FOR_REACH).some((t) => FANS.test(t))) return false;
  // "Loose fit - no rips": what follows a "no" isn't what it's for.
  return tokens[i] !== "fit" || !(A_FIT.has(tokens[i - 1] as string) || next === "no");
}

/**
 * How to get it: "Available for pickup Tuesday", "for local pickup only", "for free delivery". A "Cover for
 * Pickup Ford F150" is for one.
 */
const A_PICKUP = new RegExp(
  "\\b(?:(?:available|ready|free)\\s+for|for\\s+(?:local|free|curbside|porch|same[- ]day|quick|easy))" +
    "\\s+(?:pick[- ]?up|delivery|shipping)\\b" +
    "|\\bfor\\s+(?:pick[- ]?up|delivery|shipping)(?=\\s*(?:$|[.,;:!-]|(?:only|in|at|from|near|or|and|today|tomorrow|tonight|now|asap|this|by|on|any)\\b))",
  "gi",
);
/** What several cost, without its dollar sign: "$15 each or both for 35". */
const A_BARE_PRICE =
  /\b(?:both|all|everything|each|them|two|three|four|five|asking|selling)\s+for\s+(?:only\s+|just\s+)?\d{1,4}(?=\s*(?:$|[,;!)]|\.(?!\d)|(?:or|obo|firm|cash|total|dollars|bucks)\b))/gi;

/** How many it's for, and no more: "Table and Chairs Set for 4, Dining Table". Not a list: "for 11, 12". */
const SO_MANY = /\bfor\s+(?:[2-9]|1[0-2])\s*(?=[,;|]\s*[a-z])/gi;

/**
 * After a comma, what the item has, not what it's for: "Laptop … Built for AI, 12MP Camera". Only what no
 * product is named by: "for DeWalt, 20V" and "for iPad, 10.2 inch" still say which.
 */
const WHAT_IT_HAS =
  /(?<=\bfor\s+[a-z][a-z ]{0,30}[,;]\s*)\d+(?:\.\d+)?[\s-]?(?:mp|[gtm]b|hz|fps|mah|rpm)\b/gi;

/**
 * A title without what it's sold for, how to get it, or the age or number of people it's for: "Side table
 * $35, two for $59", "King mattress for pickup only" and "Building set for 14+" aren't "for" a product.
 */
export const withoutPricesOrAges = (title: string) =>
  title
    .replace(A_PICKUP, " ")
    .replace(A_BARE_PRICE, " ")
    .replace(/\bfor\s*(?:only\s*)?(?:\$\s*\d[\d,.]*|\d[\d,.]*\s*\$)/gi, " ")
    .replace(/\bfor\s+(?:ages?\s*)?\d{1,2}\s*\+(?!\s*\d)/gi, " ")
    .replace(SO_MANY, " ")
    .replace(WHAT_IT_HAS, " ");

/** A title's words, with "Therma-FIT" and "Slim-Fit" as one: a "fit" so joined never means "made for". */
const forTokens = (title: string) =>
  tokens(withoutPricesOrAges(title).replace(/(?<=[a-z])-fit\b/gi, "fit"));

/**
 * The search's own word that the title says it's for, or null: "Garmin quickfit 26mm band for
 * fenix" in a search for "garmin fenix 8" is for "fenix", so it's an accessory for what was
 * searched. A search word (three or more letters, or a model number) must come within a few words
 * after "for". "Fenix 8, perfect for hiking" isn't: "hiking" wasn't searched. Nor is "For the Gods!
 * Factory Sealed Board Game" in a search for "board game". Nor is a title that names that word before "for" too ("Milwaukee M12 3.0Ah Battery
 * Pack for M12 tools"): the item is the thing itself, said again for what it fits, as the
 * classifier reads it. A "for" word that was itself searched is part of the name ("honda fit"),
 * but "Lamps Fit 2015 Honda Fit", with nothing searched before it, says what they're for. After a
 * bare "fit" in a title that already has a searched word, and after a bare "compatible", only a
 * model number is what it's for: "Nike Therma Fit Jacket" is a jacket, "Dyson V11 Compatible
 * Filter" a filter, "Induction Compatible Cookware Set" cookware. The searched item "for" another
 * of the search's words is the same thing said the other way round: a "Table for dining" in a
 * search for "dining table", or a "Folding Table … for Cards, Games & Dining". With a model number it
 * isn't ("Battery for Milwaukee M12"), and a maker the catalog knows is caught there.
 */
export function forTheSearched(query: string, title: string): string | null {
  return searchedAfterFor(query, title, false);
}

/** `learning` what was searched for reads only what's named before "for", whatever it is. */
function searchedAfterFor(query: string, title: string, learning: boolean): string | null {
  const q = new Set(
    tokens(withoutMeasures(query)).filter(
      (t) => /^[a-z]{3,}$/.test(t) || (/\d/.test(t) && t.length <= 6),
    ),
  );
  const items = new Set([...q].filter((w) => !/\d/.test(w)).map(singular));
  const t = forTokens(title);
  for (let i = learning ? 1 : 0; i < t.length; i++) {
    if (!forWordAt(t, i)) continue;
    const word = t[i] as string;
    const before = new Set(t.slice(0, i));
    const named = [...before].some((w) => q.has(w));
    if (q.has(word) && (word !== "fit" || named)) continue;
    const bare =
      word === "fit" || (word === "compatible" && !/^(?:with|for|to)$/.test(t[i + 1] ?? ""));
    const numbersOnly =
      (bare && (named || word === "compatible")) ||
      (!learning && word === "for" && items.has(itemBefore(t, i)));
    // Further on in a list of uses, when the title has named the item and doesn't again.
    const item = [...before].filter((w) => items.has(singular(w)));
    const uses =
      !learning &&
      word === "for" &&
      item.length > 0 &&
      !t.slice(i + 1).some((w) => item.includes(w));
    const hits = t
      .slice(i + 1, forReach(t, i))
      .filter(
        (w, k) =>
          (q.has(w) || (A_WORD.test(w) && items.has(singular(w)))) &&
          !DIMENSIONS.test(w) &&
          !before.has(w) &&
          !item.some((x) => singular(x) === singular(w)) &&
          (/\d/.test(w) || !(numbersOnly || (uses && k > 1))),
      );
    const hit = hits.find((w) => !isYear(w)) ?? hits[0];
    if (hit) return hit;
  }
  return null;
}

/**
 * Where what a title is "for" is named, without a search: a word `known` to the catalog (a brand,
 * a line) or a model number, within a few words after "for" ("Protector for Garmin Fenix 8"); -1
 * when there's none. A bare "fit" is too weak a sign with only a number after it ("2015 Honda Fit
 * EX 4D", "Dri-fit Academy Pro 24"). A year isn't a model ("An Eye for an Eye 1981"), nor is a decade, but several years
 * right after "for" are a model's years ("spoiler for 2006-2011"). Nor is a count ("3 Pack"), nor
 * an anniversary, or anything after it ("for Disney 100th 43227"); a "10th Gen" is. A small number
 * right after "for" is how many it's for ("Dining Table for 6 with Bench"): after it, only a known
 * name or a code with letters is a model ("seats for 4 M3").
 */
export function namedAfterFor(
  tokens: readonly string[],
  known: (token: string) => boolean,
): number {
  for (let i = 0; i < tokens.length; i++) {
    if (!forWordAt(tokens, i)) continue;
    // "Bike for Adult 1000W": how strong it is, not a model.
    const numbers = tokens[i] !== "fit" && !WHO.test(tokens[i + 1] ?? "");
    if (numbers && isYear(tokens[i + 1]) && isYear(tokens[i + 2])) return i + 1;
    const end = numberAfter(tokens, i);
    const counted = end > 0 && Number(tokens[end - 1]) <= A_DOZEN;
    const at = counted ? end - 1 : i;
    const near = forReach(tokens, at);
    // A brand, a name of two words, then the number: "For DJI Osmo Pocket 4P".
    for (let j = at + 1; j < forReach(tokens, at, FOR_REACH + 1); j++) {
      const t = tokens[j] as string;
      const next = tokens[j + 1] ?? "";
      if (j < near && known(t)) return j;
      if (!numbers || !/\d/.test(t) || isYear(t) || A_DECADE.test(t) || DIMENSIONS.test(t))
        continue;
      if (counted && (!/[a-z]/.test(t) || unitOf(t))) continue;
      // "For Date Night & Romance (2-4 Players)": how many, further on.
      const who = tokens[numberAfter(tokens, j - 1)] ?? "";
      if (AN_AGE.test(who) || PEOPLE.test(who)) break;
      if (/^\d+(?:st|nd|rd|th)$/.test(t) && !/^gen/.test(next)) break;
      if (!(/^\d+$/.test(t) && A_COUNT.test(next) && tokens[j + 2] !== "of")) return j;
    }
  }
  return -1;
}

/** Between the item's name and "for": "headlight kit for", "case 2 pack for", "box only for". */
const NOT_THE_ITEM =
  /\d|^(?:kits?|sets?|packs?|pcs?|pieces?|pairs?|lots?|new|only|replacements?|or)$/;
/** What a listing opens with before it says what the item is: "Genuine OEM For …", "2 Pack For …". */
const OPENING =
  /\d|^(?:sets?|packs?|pcs?|pieces?|pairs?|lots?|of|brand|new|genuine|original|authentic|oem|replacements?|aftermarket|premium|quality|high|top|upgraded?|improved|capacity)$/;
/** A unit's name. Not "amp", which is also an item. */
const A_UNIT =
  /^(?:[vw]|mm|cm|in|ft|oz|lb|qt|gal|[gtm]b|mp|m?ah|wh|nm|rpm|psi|inch(?:es)?|foot|feet|volt|watt|ounce|pound|quart|gallon|liter)s?$/;
/**
 * Whether t[i] only says how big or strong something is: the unit after a number ("1/2 Inch for …", "1000
 * Ft-Lbs"), or what leads up to one ("Up to 740 Ft-Lbs", "63 to 79 Inch").
 */
function isMeasureAt(t: readonly string[], i: number): boolean {
  const word = t[i] ?? "";
  const next = t[i + 1] ?? "";
  if (word === "to") return /^\d/.test(next);
  if (word === "up") return next === "to" && isMeasureAt(t, i + 1);
  return A_UNIT.test(word) && (/\d/.test(t[i - 1] ?? "") || isMeasureAt(t, i - 1));
}
/** What the "for" at t[i] says the item is: "case" in "Case 2 Pack for iPhone 15" and "Case 6.1 Inch for …". */
function itemBefore(t: readonly string[], i: number): string {
  const isItem = (j: number) =>
    !FOR_WORDS.has(t[j] as string) && !NOT_THE_ITEM.test(t[j] as string) && !isMeasureAt(t, j);
  let j = i - 1;
  while (j >= 0 && !isItem(j)) j--;
  return singular(t[j] ?? "");
}
/** Fewer titles than this say nothing about what was searched for. */
const THING_MIN_TITLES = 5;
/**
 * The share of the "for" titles that must name it. In 73 live searches it's 46% and up for most
 * accessories searched for, and at most 33% where the product itself was ("dewalt 20v battery").
 */
const THING_SHARE = 0.4;
/**
 * The share of all the results that must be "for" what was searched to say that what's for it was searched
 * for. In 62 live searches it's 69% and up for a part of a car or a phone ("tail light", "grille",
 * "screen"), and at most 59% for batteries, most of them copies ("makita 18v battery").
 */
const FOR_SHARE = 0.65;
/**
 * And the share of those titles that must name it before "for", of the ones that name it. There it's 43% and
 * up for the part, and at most 19% for what it's for ("toyota", "kitchenaid").
 */
const FOR_THING_SHARE = 0.33;
/**
 * And the share of the titles "for" it that must have one of the search's words right before "for". It's 8%
 * and up for those parts, and none for "bob double stroller", whose results are organizers and trays.
 */
const FOR_NAMED_SHARE = 0.05;

/** The first "for" word that has something before it, or -1. */
const forAfterStart = (t: readonly string[]) => t.findIndex((_, i) => i > 0 && forWordAt(t, i));

/**
 * The search's own words for an item that goes with something else: "case" in a search for "iphone
 * 15 case". The word right before "for" is what an item is ("Clear Case for iPhone 15"), so when
 * the results' titles that are "for" what was searched often have a searched word there, that word
 * is what was searched for. A search for "bob double stroller" brings "Double Stroller Organizer
 * for BOB", an organizer: strollers were searched for, and it's an accessory. A search with its own
 * "for" says it outright, whatever comes back: "case for iphone 15", and "need for speed", where
 * it's how the name starts. One that starts with it ("for honor ps4") is for any of its words.
 * Nothing is learned for a search by part number ("milwaukee 48-11-1850 battery"), which is for that
 * product, nor for what the brand itself makes (`itsOwn`, see ownThings): a battery "for Milwaukee"
 * is a copy. How many of the results name it isn't enough: in 4 live searches for a Milwaukee or
 * DeWalt battery it's 29% to 42%, on both sides of the share.
 *
 * When most of all the results are "for" what was searched, the words right before "for" vary ("Tail Light
 * Assembly for …", "Tail Lights Left & Right Pair for …"), but one of the search's own that's before it says
 * what they are: "tail" and "light" in "toyota tacoma 2015 tail light".
 */
export function thingsSearchedFor(
  query: string,
  titles: Iterable<string>,
  itsOwn: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const asked = tokens(query);
  const at = asked.findIndex(
    (w, i) => i > 0 && i < asked.length - 1 && w === "for" && forWordAt(asked, i),
  );
  const said = at > 0 ? itemBefore(asked, at) : "";
  if (/^[a-z]{3,}$/.test(said)) return new Set([said]);
  const words = new Set(searchWords(query).map(singular));
  if (asked[0] === "for") return words;
  if (digitCodes(query).length > 0) return new Set();
  for (const w of itsOwn) words.delete(w);
  // In "iphone 15 box" a box is what a model comes in, and how others come: "Open Box - Case for iPhone
  // 15" (see offersBox). In "truck tool box" it's the thing.
  const box = asked.findIndex((w) => singular(w) === "box");
  if (
    titleTokens(asked.slice(0, Math.max(0, box)).join(" ")).some((w) => /\d/.test(w) && !unitOf(w))
  )
    words.delete("box");
  const named = new Map<string, number>();
  const before = new Map<string, number>();
  const after = new Map<string, number>();
  const add = (to: Map<string, number>, w: string) => to.set(w, (to.get(w) ?? 0) + 1);
  let count = 0;
  let all = 0;
  let forIt = 0;
  for (const title of titles) {
    all++;
    const t = forTokens(title);
    const singulars = t.map(singular);
    const at = t.findIndex(
      (_, i) =>
        forWordAt(t, i) && singulars.slice(i + 1, forReach(t, i) + 1).some((w) => words.has(w)),
    );
    if (at >= 0) forIt++;
    // Not "2 Pack For …" or "Wholesale For …", which name the item after it.
    if (t.slice(0, Math.max(0, at)).filter((w) => !OPENING.test(w)).length >= 2)
      for (const w of words) {
        if (singulars.slice(0, at).includes(w)) add(before, w);
        else if (singulars.includes(w)) add(after, w);
      }
    if (searchedAfterFor(query, title, true) === null) continue;
    count++;
    const item = itemBefore(t, forAfterStart(t));
    if (words.has(item)) add(named, item);
  }
  if (count < THING_MIN_TITLES) return new Set();
  const things = [...named].filter(([, n]) => n / count >= THING_SHARE).map(([word]) => word);
  const right = [...named.values()].reduce((sum, n) => sum + n, 0);
  if (things.length > 0 || forIt / all < FOR_SHARE || right / count < FOR_NAMED_SHARE)
    return new Set(things);
  const both = new Set(
    [...before]
      .filter(([w, n]) => n >= THING_MIN_TITLES && n / (n + (after.get(w) ?? 0)) >= FOR_THING_SHARE)
      .map(([word]) => word),
  );
  // "Taillights" are "tail lights".
  for (let i = 1; i < asked.length; i++) {
    const [first, second] = [asked[i - 1] as string, asked[i] as string];
    if (both.has(singular(first)) && both.has(singular(second))) both.add(singular(first + second));
  }
  return both;
}

/** A title's words, with "and" for what joins two things ("&", "+") and "or" for other marks between words. */
const joinedTokens = (title: string) =>
  forTokens(
    title
      .replace(/[+&]/g, " and ")
      .replace(/[,;:|/()[\]]|\s\p{Pd}+\s/gu, " or ")
      .replace(/\bw or /gi, " with "),
  );

/** Fewer titles that join two things than this don't say they're sold beside each other. */
const JOINED_MIN_TITLES = 2;

/**
 * What sellers sell beside one of those things, as the results teach: "charger" in a search for a
 * battery. They write "Battery & Charger", and "Charger for …" on its own, where a case is never sold as
 * a "Case & Cover". Not a word they mostly put before the thing, which describes it or says it again:
 * "Strap Band", "Adapter Charger".
 */
export function soldBeside(
  titles: Iterable<string>,
  things: ReadonlySet<string>,
): ReadonlySet<string> {
  if (things.size === 0) return new Set();
  const alone = new Set<string>();
  const joined = new Map<string, number>();
  const before = new Map<string, number>();
  const add = (to: Map<string, number>, w: string) => to.set(w, (to.get(w) ?? 0) + 1);
  for (const title of titles) {
    const t = joinedTokens(title).map(singular);
    const at = forAfterStart(t);
    const item = itemBefore(t, at);
    if (at > 0 && !t.slice(0, at).some((w) => things.has(w))) alone.add(item);
    for (let i = 0; i < t.length; i++) {
      const w = t[i] as string;
      if (things.has(t[i + 1] ?? "")) add(before, w);
      // "Battery (2-Pack) & New Charger" too.
      const skip = (from: number) => {
        let j = from;
        while (t[j] === "or" || OPENING.test(t[j] ?? "")) j++;
        return j;
      };
      let j = skip(i + 1);
      if (t[j] !== "and") continue;
      j = skip(j + 1);
      const other = t[j] ?? "";
      if (things.has(w) !== things.has(other)) add(joined, things.has(w) ? other : w);
    }
  }
  return new Set(
    [...joined]
      .filter(
        ([w, n]) =>
          A_WORD.test(w) && alone.has(w) && n >= JOINED_MIN_TITLES && n > (before.get(w) ?? 0),
      )
      .map(([w]) => w),
  );
}

/** What the words before "for" say in a search's results. */
export interface WordsBeforeFor {
  /**
   * What an item is, right before "for": "sleeve" in "Laptop Sleeve for MacBook Pro 14", "adapter" in "V10
   * Adapter for …". A maker's name isn't one: it only opens titles, and those mostly name the thing after it
   * ("MOSISO for MacBook Pro 14 inch Case").
   */
  items: ReadonlySet<string>;
  /**
   * Which one of the things it is: "right" and "side" in "Tail Light Right Side for …". Most titles with such
   * a word there name the thing there too. Not "charger" in "Battery Charger for …", right after the thing,
   * nor what comes "with" it. None where the thing itself mostly comes right before "for" ("Leather Case for
   * iPad"): a "Leather Stand for iPad Case" is a stand.
   */
  describing: ReadonlySet<string>;
}

/** Fewer titles that describe the thing with a word than this don't show that it does. */
const DESCRIBES_MIN_TITLES = 3;
/** For each title with the word before "for" and no thing there, this many must have both. */
const DESCRIBES_TIMES = 3;
/**
 * And for each with it between the thing and "for" ("Battery Charger for …"), this many. In 20 live searches
 * it's at most 8 for a "charger" or a "cover", and 20 and up for "brake" and "power".
 */
const DESCRIBES_TIMES_APART = 10;

/** What the results' words before "for" say, in a search for these things. */
export function otherItems(titles: Iterable<string>, things: ReadonlySet<string>): WordsBeforeFor {
  const items = new Set<string>();
  const describing = new Set<string>();
  if (things.size === 0) return { items, describing };
  const opening = new Map<string, number>();
  const beside = new Map<string, number>();
  const without = new Map<string, number>();
  const right = new Map<string, number>();
  let count = 0;
  let named = 0;
  const add = (to: Map<string, number>, w: string, n = 1) => to.set(w, (to.get(w) ?? 0) + n);
  for (const title of titles) {
    const t = forTokens(title);
    const at = forAfterStart(t);
    if (at < 0) continue;
    const item = itemBefore(t, at);
    count++;
    if (things.has(item)) named++;
    if (at > 1) items.add(item);
    else add(opening, item, t.some((w) => things.has(singular(w))) ? -1 : 1);
    const joined = joinedTokens(title).map(singular);
    const all = joined.slice(0, forAfterStart(joined));
    const last = all.findLastIndex((w) => !NOT_THE_ITEM.test(w));
    // "Battery & Charger for …" too.
    const beforeLast = all.findLastIndex((w, i) => i < last && !JOINS.test(w));
    if (things.has(all[beforeLast] ?? "")) add(right, all[last] as string);
    const end = all.findIndex((w) => /^(?:with|plu|include)$/.test(w));
    const before = end < 0 ? all : all.slice(0, end);
    const has = before.some((w) => things.has(w));
    for (const w of new Set(before)) if (!things.has(w)) add(has ? beside : without, w);
  }
  for (const [w, n] of opening) if (n >= 0) items.add(w);
  if (named / count >= THING_SHARE) return { items, describing };
  for (const [w, n] of beside) {
    const least = Math.max(
      DESCRIBES_MIN_TITLES,
      DESCRIBES_TIMES * (without.get(w) ?? 0),
      DESCRIBES_TIMES_APART * (right.get(w) ?? 0),
    );
    if (n >= least) describing.add(w);
  }
  return { items, describing };
}

/** The most words after a thing's name that may name what it's for: "Battery Power Adapter Charger". */
const BESIDE_REACH = 3;

/**
 * Whether a title names those things only in the name of one sold beside them: "Battery Charger for …",
 * "Battery LCD Dual Charger for …". It comes right after or last, not in the middle of a list: "Band
 * Bumper Case Strap".
 */
function onlyBeside(
  title: string,
  things: ReadonlySet<string>,
  beside: ReadonlySet<string>,
): boolean {
  const all = joinedTokens(title).map(singular);
  const at = forWordAt(all, 0) ? all.length : forAfterStart(all);
  const t = all.slice(0, Math.max(0, at));
  const named = t.flatMap((w, i) => (things.has(w) ? [i] : []));
  return (
    named.length > 0 &&
    named.every((i) => {
      if (beside.has(t[i + 1] ?? "")) return true;
      let last = i;
      while (isName(t[last + 1])) last++;
      return last <= i + BESIDE_REACH && beside.has(t[last] as string);
    })
  );
}

/** What a search is for, past the numbers: "honor" of "for honor ps4". */
const searchWords = (query: string) =>
  tokens(query).filter((w) => /^[a-z]{3,}$/.test(w) && w !== "for");

/**
 * True when a title offers one of those things: it's named before "for", or anywhere in a title
 * that names nothing before it ("For iPhone 15 Clear Case", "2 Pack For …"). Not "Screws for iPhone
 * 15 case". A search that starts with "for" also means every title with all its words, whatever
 * comes before them: "Ubisoft For Honor PS4" in "for honor ps4", not "Screen protector for iPhone
 * 15" in "for iphone 15 case". Nor is a "Battery Charger for …" the battery, when the results teach
 * that a charger is sold `beside` one (see soldBeside). When they teach what the `words` before it say (see
 * otherItems), a title's only word before "for" that isn't one is a maker's, and the item comes after it:
 * "MOSISO for MacBook Pro 14 inch Case". So it does when all of them only say which one it is, or are said
 * again of what it's for: "Passenger Right Side For Toyota Tacoma Tail Light". More than one of something is
 * always an item: "Screws for iPhone 15 case".
 */
export function offersThing(
  title: string,
  things: ReadonlySet<string>,
  query = "",
  beside: ReadonlySet<string> = new Set(),
  words: WordsBeforeFor | null = null,
): boolean {
  if (things.size === 0) return false;
  const t = forTokens(title);
  if (beside.size > 0 && onlyBeside(title, things, beside)) return false;
  if (tokens(query)[0] === "for") {
    const has = new Set(t.map(singular));
    if (searchWords(query).every((w) => has.has(singular(w)))) return true;
  }
  // "Urban Fit Case for …": how it fits, or its name.
  const says = (i: number) =>
    forWordAt(t, i) && !(t[i] === "fit" && things.has(singular(t[i + 1] ?? "")));
  const at = says(0) ? 0 : t.findIndex((_, i) => i > 0 && says(i));
  const before = t.slice(0, Math.max(0, at));
  if (before.some((w) => things.has(singular(w)))) return true;
  const [first = ""] = before;
  const after = t.slice(at + 1);
  const opens =
    before.every(
      (w) =>
        OPENING.test(w) ||
        (words !== null && (words.describing.has(singular(w)) || after.includes(w))),
    ) ||
    (words !== null && before.length === 1 && singular(first) === first && !words.items.has(first));
  return opens && t.some((w) => things.has(singular(w)));
}

/**
 * Whether a title offers what was searched for, whatever that's for: "Canon EF 50mm Prime Lens for EOS
 * 650" in "canon 50mm lens". All the search's words come before "for", and its last one right before, or
 * with only what the results call it between them (`called`, see productWords): "Impact Wrench 2000Nm
 * Brushless for DeWalt 20V Battery", not "Tile Saw Stand for D24000". A search that ends in a number
 * doesn't say what the item is: "Band Garmin Fenix 8 for Men". One that ends in a size (65in, see
 * withUnits) does, and the title may give its size later: "TV Wall Mount for 42-100 Inch TV".
 */
export function offersTheSearched(
  title: string,
  query: string,
  called: ReadonlySet<string> = new Set(),
): boolean {
  // Its size may be written another way, or come after: '1/2" Impact Wrench for DeWalt 20V Battery'.
  const q = titleTokens(checkMeasures(query, title).rest).filter((w) => w !== "x");
  while (unitOf(q.at(-1) ?? "")) q.pop();
  const t = forTokens(title);
  const at = forAfterStart(t);
  const last = q.at(-1) ?? "";
  if (titleTokens(query).length < 2 || at < 0 || !A_WORD.test(last)) return false;
  if (itemBefore(t, at) !== singular(last)) {
    const all = joinedTokens(title).map(singular);
    const end = forAfterStart(all);
    const from = all.lastIndexOf(singular(last), end);
    const more = moreAbout(all.slice(from + 1, end)).at(-1);
    if (from < 0) {
      // What else the results call it: "32GB DDR5 Memory for AMD" in "32gb ddr5 ram".
      const item = itemBefore(t, at);
      const own = q.some((w) => singular(w) === item);
      if (own || !called.has(item) || !q.slice(1, -1).some((w) => /\d/.test(w))) return false;
      q.pop();
    } else if (more !== undefined && !called.has(more)) return false;
  }
  // forTokens keeps "50 mm" apart; the catalog's tokens join it.
  const before = titleTokens(t.slice(0, at).join(" "));
  const has = new Set(before.map((w) => (A_WORD.test(w) ? singular(w) : w)));
  return q.every((w) => has.has(A_WORD.test(w) ? singular(w) : w));
}

/**
 * Of the words between an item's name and "for", those that may say it's another: not "2 Pack" or "1/2 Inch",
 * nor what's with it.
 */
function moreAbout(between: readonly string[]): string[] {
  const end = between.findIndex((w) => /^(?:with|and)$/.test(w));
  return (end < 0 ? between : between.slice(0, end)).filter(
    // Nor what's left of a unit: "800N.m".
    (w, i) =>
      w.length > 1 &&
      !NOT_THE_ITEM.test(w) &&
      !isMeasureAt(between, i) &&
      !FILLER_WORDS.has(w) &&
      numeral(w) === 0,
  );
}

/** A word in fewer titles of the searched product than this doesn't say what it's called. */
const CALLED_MIN_TITLES = 3;
/**
 * The share of them a word must be in to say what the product is. In live searches for games it's 10% to
 * 32% for most of "Edition", "Remake" and "Game", and at most 4% for what goes with one ("Thumbsticks",
 * "Controller", "Case"). What goes with a device can be as common (a drone's battery, 32%), but that's
 * mostly said to be for the device itself.
 */
const CALLED_SHARE = 0.1;
/** Titles "for" the searched product that name another item with a word: from two, it's not the product's. */
const PARTS_MIN_TITLES = 2;

/** What the results call the searched product, past its name, and what they sell for it. */
export interface ProductWords {
  called: ReadonlySet<string>;
  parts: ReadonlySet<string>;
}

export function productWords(search: SearchReading, titles: Iterable<string>): ProductWords {
  const count = new Map<string, number>();
  const parts = new Map<string, number>();
  const own = new Set(titleTokens(search.full).map(singular));
  let right = 0;
  for (const title of titles) {
    const t = joinedTokens(title).map(singular);
    if (searchedAfterFor(search.full, title, true) !== null) {
      const item = itemBefore(t, forAfterStart(t));
      if (isName(item) && !own.has(item)) parts.set(item, (parts.get(item) ?? 0) + 1);
    }
    const { mismatch, unstated, missing } = checkTitle(search, title);
    if (mismatch || missing || unstated.model) continue;
    right++;
    // What comes "with" it isn't what it is.
    const end = t.findIndex((w) => /^(?:with|and|plu|include)$/.test(w));
    for (const w of new Set(end < 0 ? t : t.slice(0, end))) count.set(w, (count.get(w) ?? 0) + 1);
  }
  const called = new Set(["edition", "version"]);
  for (const [w, n] of count)
    if (n >= Math.max(CALLED_MIN_TITLES, right * CALLED_SHARE))
      if ((parts.get(w) ?? 0) < PARTS_MIN_TITLES) called.add(w);
  return { called, parts: new Set([...parts.keys()].filter((w) => !called.has(w))) };
}

/** The titles with a word that must have it right before "for" for it to be an item's name there. */
const ITEM_SHARE = 0.15;
/** What comes with an item isn't what it is: "Console with Controller", "Mixer + Bowl". */
const COMES_WITH = /^(?:with|and|plu|include)$/;

/** A title's words up to what comes with the item, singular. */
const wordsOfItem = (title: string) => {
  const t = joinedTokens(title).map(singular);
  const end = t.findIndex((w) => COMES_WITH.test(w));
  return end < 0 ? t : t.slice(0, end);
};

/** What the results name right before "for": other things than what was searched, and the searched one. */
export interface ItemsNamed {
  /** "tube", "adapter" and "cover" in "bob duallie stroller". */
  others: ReadonlySet<string>;
  /** "battery" in "dyson v10 battery": the search is for that, not for the vacuum. */
  own: ReadonlySet<string>;
}

/**
 * The items that the results' titles name right before "for", each in two at least: "Inner Tube for BOB Duallie",
 * "Adapter for Graco Car Seats". In other titles too the word says what they are ("BOB Duallie Snack Tray"),
 * unless it mostly stands elsewhere. Whether it's a part of the searched one or another name for it ("Tail Light
 * Assembly for Toyota Tacoma") only the prices can tell (see readPrices). The searched one is also what
 * titles say comes with something else: "Console with Controller" in "ps5 controller".
 */
export function itemsNamed(search: SearchReading, titles: Iterable<string>): ItemsNamed {
  const q = titleTokens(search.full).flatMap(splitNumbered).map(singular);
  // What a search is for comes last, but for its numbers and sizes.
  const names = q.filter(isName);
  const head = names.length > 1 || /\d/.test(q[0] ?? "") ? names.at(-1) : undefined;
  const named = new Map<string, number>();
  /** In these it only says more of the searched one: "Tail Light Left Side for", not "Battery Charger for". */
  const apart = new Map<string, number>();
  const has = new Map<string, number>();
  let own = 0;
  for (const title of new Set(titles)) {
    const t = joinedTokens(title).map(singular);
    for (const w of new Set(wordsOfItem(title))) has.set(w, (has.get(w) ?? 0) + 1);
    const item = itemBefore(t, forAfterStart(t));
    if (item === head && head !== undefined) {
      if (searchedAfterFor(search.full, title, true) !== null) own++;
    } else if (isName(item) && !OPENING.test(item) && !LISTING_WORDS.has(item)) {
      named.set(item, (named.get(item) ?? 0) + 1);
      const at = head === undefined ? -1 : t.indexOf(head);
      if (at >= 0 && at < t.indexOf(item) - 1) apart.set(item, (apart.get(item) ?? 0) + 1);
    }
    const at = t.findIndex((w, i) => w === "with" && !FOR_WORDS.has(t[i - 1] as string));
    if (head === undefined || item === head || at <= 0 || t.slice(0, at).includes(head)) continue;
    if (t.slice(at + 1, at + 1 + FOR_REACH).includes(head)) own++;
  }
  const searched = new Set(q);
  const goesWith = head !== undefined && own >= PARTS_MIN_TITLES;
  const others = [...named].filter(([w, all]) => {
    const n = goesWith ? all - (apart.get(w) ?? 0) : all;
    return (
      !searched.has(w) && n >= PARTS_MIN_TITLES && n / Math.max(n, has.get(w) ?? 0) >= ITEM_SHARE
    );
  });
  return { others: new Set(others.map(([w]) => w)), own: new Set(goesWith ? [head] : []) };
}

/** The one of these items that a title names as what it is, as it writes it, or null: not "Console with Controller". */
export const itemIn = (title: string, items: ReadonlySet<string>): string | null => {
  const at = wordsOfItem(title).findIndex((w) => items.has(w));
  return at < 0 ? null : (joinedTokens(title)[at] as string);
};

/** Whether a title counts them, so it has them and isn't one: "Bike Trailer - 2 Seat", "Mixer 3 Attachments". */
export const countsItem = (title: string, items: ReadonlySet<string>): boolean => {
  const t = wordsOfItem(title);
  return /^\d{1,2}$/.test(t[t.findIndex((w) => items.has(w)) - 1] ?? "");
};

/** A title's words that may say what kind of thing it is: names and codes, without the search's own. */
export function kindWords(search: SearchReading, title: string): Set<string> {
  const searched = new Set(titleTokens(search.full).flatMap(splitNumbered).map(singular));
  return new Set(
    wordsOfItem(title).filter(
      (w) => w.length > 1 && /[a-z]/.test(w) && !FILLER_WORDS.has(w) && !searched.has(w),
    ),
  );
}

/**
 * Whether a title is the product a search names by its number, whatever that's for: "The Last of Us Part
 * II for Playstation 4" in "the last of us part 2". The name comes right before "for", or with only
 * what the results call the product between them ("Final Fantasy 7 Remake for …"): "Black Ops 6
 * Thumbsticks for PlayStation 5" is something else. So is one for the product itself ("DJI Mavic 3
 * Battery for Mavic 3 Drone"). A search may say what it's for too: "black ops 6 ps5".
 */
export function isTheSearched(
  title: string,
  search: SearchReading,
  { called, parts }: ProductWords,
): boolean {
  const t = joinedTokens(title);
  const at = forAfterStart(t);
  if (at < 0 || t[at] !== "for" || forWordAt(t, 0)) return false;
  const before = t.slice(0, at);
  if (before.some((w) => parts.has(singular(w)))) return false;
  const after = t.slice(at + 1, at + 2 + FOR_REACH).flatMap(splitNumbered);
  const q = titleTokens(search.full).flatMap(splitNumbered);
  const numbered = (w: string | undefined) => /^\d{1,3}$/.test(w ?? "");
  // The search whole, or up to a number that what the title is for follows: "black ops 6 | ps5".
  const ends = q.flatMap((w, i) => (i > 0 && numbered(w) ? [i + 1] : []));
  return ends.some((end) => {
    const name = q.slice(0, end);
    const rest = q.slice(end);
    if (!rest.every((w) => after.includes(w))) return false;
    const words = name.filter((w) => isName(w) && !numberingOf(w));
    if (words.length === 0 || words.some((w) => after.includes(w))) return false;
    const has = new Set(before.flatMap(splitNumbered).map(singular));
    if (!words.every((w) => has.has(singular(w)))) return false;
    const { mismatch, unstated } = modelCheck(
      name.join(" "),
      before.join(" "),
      search.makers,
      search.numbered,
    );
    if (mismatch || unstated.model || unstated.size) return false;
    const number = name.at(-1) as string;
    const last = before.findLastIndex(
      (w) =>
        splitNumbered(w).at(-1) === number ||
        String(numeral(w)) === number ||
        AN_ORDINAL.exec(w)?.[1] === number,
    );
    const between = moreAbout(before.slice(last + 1));
    return last >= 0 && (between.length === 0 || called.has(singular(between.at(-1) as string)));
  });
}

/** Words before "box" that say it comes with the item, or how the item is: "in box", "+ box only". */
const WITH_ITS_BOX =
  /(?:\b(?:in|open|with|and|no|includes)|\bw\/?|[&+,])\s*(?:the |its |original |orig )?$/i;

/**
 * Whether a title is of an item's box and nothing else: "iPhone 15 BOX ONLY", "Empty box for …". Not
 * one that has it too: "New in box only used once", "Console with box only, no manual".
 */
export function isBoxOnly(title: string): boolean {
  const said =
    /(?<![a-z])(?:empty (?:[a-z]+ )?box(?:es)?(?![a-z])|box(?:es)? only(?=\s*(?:$|[^\w\s$]|(?:no|not|without)\b)))/gi;
  return [...title.matchAll(said)].some((m) => !WITH_ITS_BOX.test(title.slice(0, m.index)));
}

/** Whether a title offers a box in a search for one: the box alone, or a "Box for iPhone 15". */
export function offersBox(title: string): boolean {
  const t = forTokens(title);
  return isBoxOnly(title) || itemBefore(t, forAfterStart(t)) === "box";
}

const NUMBER_WORDS: Record<string, number> = {
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  ten: 10,
  twelve: 12,
};

/**
 * The condition a title states, for a site that doesn't say (Facebook's and Craigslist's search
 * results): only new is new (the owner's rule). New takes a plain sign: "Brand New", "Sealed",
 * "NIB", "New in box", "(New)", or "NEW" shouted in a title that isn't all capitals. "New" that
 * starts a title is one only before a brand the catalog knows ("New Garmin Fenix 8"): in "New
 * Balance 990" it's part of the name. "Like new", "Open box", "New other" and "New without box" are
 * used.
 */
export function conditionFromTitle(title: string, brands: readonly string[] = []): "new" | "used" {
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  // "Brand new, never used" isn't used.
  const t = plain(title).replace(/(?:^| )(?:never|not)(?: been)? used(?= |$)/g, "");
  if (
    /(?:^| )(?:like|as|almost|nearly|near|practically|basically|virtually)(?: brand)? new(?: |$)|(?:^| )open box(?: |$)|(?:^| )new (?:other|without|open)(?: |$)|(?:^| )(?:nwob|used|refurbished|refurb|parts)(?: |$)/.test(
      t,
    )
  )
    return "used";
  if (
    /(?:^| )(?:brand new|factory new|sealed|nib|bnib|nisb|nwt|new in box|new in package|new with tags)(?: |$)/.test(
      t,
    )
  )
    return "new";
  if (/\(\s*new\s*\)/i.test(title)) return "new";
  // After a count too: "2 New Garmin …".
  const rest = /^ ?(?:\d+ )?new (.*)$/.exec(t)?.[1];
  if (rest && brands.some((b) => `${rest} `.startsWith(`${plain(b).trim()} `))) return "new";
  const shouting = title !== title.toUpperCase() && /(?:^|[^A-Za-z])NEW(?:[^A-Za-z]|$)/.test(title);
  return shouting ? "new" : "used";
}

/**
 * How many units a title says it is: "2 Pack", "2-Pack", "2PK", "4pcs", "Pack of 2", "Set of 3",
 * "Lot of 2", "2x", "x2", "Pair", "Twin Pack", "(2) New …", "2 New Genuine …", "Two New …", the smaller of "2/4 Pack". 1 when it
 * says no count. General English, not
 * product words: a 2-pack priced as one battery would double what one is worth. With the product's
 * brand, a small number right before it is a count too: "2 - Milwaukee M12 …".
 */
export function unitCount(title: string, brand = ""): number {
  const t = title.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  const word =
    /^(two|three|four|five|six|ten|twelve) (?:new|brand|genuine|oem|sealed|original|authentic) /.exec(
      t,
    )?.[1] ??
    // "Two Pack", "three pcs", anywhere in the title.
    /(?:^| )(two|three|four|five|six|ten|twelve) ?(?:pack|packs|pk|pcs|pieces)(?: |$)/.exec(t)?.[1];
  // "2/4 Pack": a listing offering either; its price is for the smaller one.
  const either =
    /(?:^|[^a-z0-9.])(\d{1,2}) ?(?:\/|or) ?(\d{1,2})[ -]?(?:pack|packs|pk|pks|pcs|pc)(?=[^a-z]|$)/.exec(
      title.toLowerCase(),
    );
  const n =
    (either ? String(Math.min(Number(either[1]), Number(either[2]))) : undefined) ??
    // "2 Pack3.5Ah": sellers run the next word on.
    /(?:^| )(\d{1,2}) ?(?:pack|packs|pk|pks|pcs|pc|pieces|count|ct)(?= |\d|$)/.exec(t)?.[1] ??
    // "(2) New Genuine …", "Two (2) NEW …": a count in brackets.
    /\((\d{1,2})\)/.exec(title)?.[1] ??
    // "2 New Genuine …": a count leading the title, before words about the listing.
    /^(\d{1,2}) (?:new|brand|genuine|oem|sealed|original|authentic) /.exec(t)?.[1] ??
    (word ? String(NUMBER_WORDS[word]) : undefined) ??
    (brand && t.trimStart().startsWith(`${brand} `, 2) ? /^ ?([2-9]) /.exec(t)?.[1] : undefined) ??
    /(?:^| )(?:pack|set|lot) of (\d{1,2})(?: |$)/.exec(t)?.[1] ??
    /(?:^| )(\d) ?x(?: |$)/.exec(t)?.[1] ??
    /(?:^| )x ?(\d)(?: |$)/.exec(t)?.[1] ??
    (/(?:^| )(?:pair|twin pack|twinpack)(?: |$)/.test(t) ? "2" : null);
  const count = n === null ? 1 : Number(n);
  return count >= 2 ? count : 1;
}

// ------------------------------------------------------------------ ads that sell nothing

/** Before "we buy", it's a sentence about buying: "Why We Buy", "the things we buy". */
const ABOUT_BUYING =
  "why|what|whatever|things?|stuff|how|when|before|if|where|should|can|could|do|did|that|which|than";
/** "We buy gold", "I'll buy your RV". */
const THEY_BUY = new RegExp(`(?<!\\b(?:${ABOUT_BUYING}) )\\b(?:we|i)(?: ll| will)? buy\\b`);
/** "Want to buy a bike", "looking to buy". Not "you want to buy", "didn't want to buy". */
const TO_BUY =
  /(?<!\b(?:you|they|people|who|t) )\b(?:want(?:ed|ing)?|looking) to (?:buy|purchase)\b/;
/** How such an ad starts, besides "wanted". Not "Buying a Home", a book. */
const OPENS_AS_ONE =
  /^(?:buying\b(?! (?:an?|the|and|or|in|your|guides?|power|selling)\b)|(?:(?:top|fast|instant|quick) )?cash for\b|sell (?:us|me) your\b)/;
/** "WANTED old bikes", "Wanted: old bikes". Not "Wanted DVD", nor "WANTED Dead or Alive". */
const OPENS_WANTED =
  /^[^\p{L}\p{N}]*(?:WANTED(?![\p{L}\p{N}])|[Ww]anted["*]*\s*[:!–—-])(?!\W*(?:[Dd]ead|DEAD|[Pp]oster|POSTER|[Ss]ign|SIGN))/u;
/** "Old beer cans wanted, any condition". Not "Need for Speed Most Wanted", "what you wanted". */
const WANTED =
  /(?<!\b(?:most|the|not|you|we|i|ever|always|never) )\bwanted\b(?! (?:dead|posters?|signs?)\b)/;
/** "Looking for a crib", "ISO crib" (in search of). Not "ISO 9001". */
const OPENS_SEEKING =
  /^[^\p{L}\p{N}]*(?:[Ll]ooking [Ff]or|LOOKING FOR|[Ii]n [Ss]earch [Oo]f|IN SEARCH OF|ISO)(?![\p{L}\p{N}])(?!\s*\d)/u;
/** The same as a label, whatever the price: "Looking for: a crib", "ISO: crib". */
const SEEKING_LABEL = /^\W*(?:looking for|in search of|iso)\s*:/i;
/** Someone selling opens like that too: "Looking for a new home", "Looking for a bike? …". */
const SEEKING_TO_SELL =
  /^\W*(?:looking for|in search of|iso)\b(?:[^.!]*\?|[\s:]*(?:(?:an?|the|my|his|her|its|their|new|good|great|nice|better|loving|forever|serious) )*(?:homes?|owners?|buyers?|trades?|offers?)\b)/i;
/** "iPhone buyer", "Cash buyer". Not "serious buyers only", "buyer pays shipping", "Buyer's Guide". */
const NO_SUCH_BUYER_BEFORE =
  /^(?:serious|real|right|lucky|first|next|one|the|an?|any|no|to|for|by|from|good|new|another|last|each|per|every|free|potential|original|previous|prior|interested|motivated|ready|need|needs|find|same|single|our|my|your|dear|attention|all|other|perfect|only|local|home|time)$/;
const NO_SUCH_BUYER_AFTER =
  /^(?:s|pays?|paid|paying|must|to|will|can|could|is|are|was|has|have|needs?|should|responsible|picks?|pickup|arranges?|beware|protection|guides?|club|only|preferred|welcome|backed|fell|flaked|failed|bailed|cancell?ed|ghosted|never|did|didn|no|not|premium|remorse|gets?|takes?|assumes?|covers?|loads?|hauls?|moves?|removes?)$/;

/**
 * Whether a title on a classifieds site is an ad from someone buying, not selling: "We buy iPads",
 * "iPhone Buyer - Cash", "WANTED: old bikes", "Want to buy a mountain bike". Only by how it's
 * worded. "Wanted" is also what films, games and perfumes are called: with a real price (over $1)
 * it counts only as a heading ("WANTED …", "Wanted: …"), without one anywhere. "Looking for …" also
 * starts a book's name, so it too counts with a real price only as a label. "WTB" counts only as a
 * label ("WTB: iPhone"), since it's also a maker of bike parts.
 */
export function isWantedAd(title: string, price: number | null = null): boolean {
  const words = tokens(title);
  const text = words.join(" ");
  if (THEY_BUY.test(text) || TO_BUY.test(text) || OPENS_AS_ONE.test(text)) return true;
  if (OPENS_WANTED.test(title) || ((price ?? 0) <= 1 && WANTED.test(text))) return true;
  if (
    (SEEKING_LABEL.test(title) || ((price ?? 0) <= 1 && OPENS_SEEKING.test(title))) &&
    !SEEKING_TO_SELL.test(title)
  )
    return true;
  if (/(?:^|[^\w])wtb\s*[:\])]/i.test(title)) return true;
  return words.some((w, i) => {
    if (w !== "buyer" && w !== "buyers") return false;
    const next = words[i + 1] ?? "";
    if (i === 0) return next === "of";
    return !NO_SUCH_BUYER_BEFORE.test(words[i - 1] as string) && !NO_SUCH_BUYER_AFTER.test(next);
  });
}

/** A search with these words is for them ("azzaro wanted"): there, they don't make a wanted ad. */
export function searchesForAds(query: string): boolean {
  return tokens(query).some((w) => /^(?:wanted|buy|buying|buyers?|wtb|looking|iso)$/.test(w));
}

/**
 * Whether a title gives the item away: "FREE: Round Dining Table", "couch free". Not what comes
 * free with it, or a name: "free shipping", "hands-free", "Free People".
 */
export function offeredFree(title: string): boolean {
  return /(?<![-\w])free\b(?![-\s]*(?:ship|shipping|delivery|returns?|gifts?|with|people|standing|spirit)\b)/i.test(
    title,
  );
}
