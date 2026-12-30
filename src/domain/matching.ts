// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants (design §7.1, §7.3): a listing's facts seen by one user, the match level for a want, and
// the queries a want runs. A want targets specific products, or a whole product line.

import { type AttributeValue, type ClaimFact, resolveAttribute } from "./claims.ts";
import type { CatalogModel } from "./classify.ts";
import { titleTokens } from "./normalize.ts";
import { matchesTitle, parseQuery } from "./query-syntax.ts";
import { normalizeText } from "./text.ts";

export type MatchLevel = "match" | "likely" | "mismatch";

export interface Match {
  level: MatchLevel;
  reasons: string[];
  /** A later version of what's wanted: listed after the other likely ones. */
  later?: boolean;
}

/** A want's listings in order: matches, likely ones, later versions, then mismatches. */
export const matchOrder = (m: { level: string | null; later?: boolean | undefined }): number =>
  m.level === "mismatch" ? 3 : m.level === "likely" ? (m.later ? 2 : 1) : 0;

export interface WantSpec {
  /** The products it wants. Empty for a line want, or a temporary want. */
  productIds: readonly number[];
  /** A whole product line ("any Fenix 8"), by key; or null. */
  line: string | null;
  /** Search-operator text; on a temporary want every plain word is required too. */
  textFilter: string | null;
}

/** A temporary want: no products and no line, so it matches on its text filter alone. */
export const isTemporary = (w: WantSpec) => w.productIds.length === 0 && w.line === null;

/** Everything shared about one listing that matching needs. */
export interface ListingFacts {
  listingId: number;
  title: string;
  /** The rules' classification; null if it hasn't been classified. */
  classification: {
    modelId: number | null;
    candidates: readonly number[];
    line: string | null;
    flags: readonly string[];
  } | null;
  /** Every claim on the listing, from everyone. */
  claims: readonly ClaimFact[];
  /** Condition signal names on the listing. */
  signals: readonly string[];
}

/** One user's view of a listing: their own claims win, disputes read as unknown. */
export interface ListingView {
  listingId: number;
  title: string;
  /** The product, when it's clear in this view. */
  modelId: number | null;
  /** "One of these", when the product isn't clear. */
  candidates: number[];
  line: string | null;
  /** "model" when the product is disputed in this view. */
  disputed: string[];
  flags: string[];
  signals: string[];
  attributes: Record<string, AttributeValue>;
}

/**
 * @param modelStatus a live product's status, or null when it isn't in the catalog.
 * @param resolveModel follows merges, so a claim naming a merged-away product lands on the one it
 *   became.
 * @param lineOf a live product's line key.
 */
export function viewFor(
  f: ListingFacts,
  userId: number,
  modelStatus: (id: number) => "provisional" | "established" | null,
  resolveModel: (id: number) => number | null = (id) => id,
  lineOf: (id: number) => string | null = () => null,
): ListingView {
  const c = f.classification;
  const claims = f.claims.filter((cl) => cl.attr === "model");
  const rulesModel = c?.modelId ?? null;
  const modelAttr = resolveAttribute({
    claims,
    rules: rulesModel === null ? null : String(rulesModel),
    userId,
  });
  // "none": someone said it's the wrong product, so no catalog product at all.
  const wrongProduct = modelAttr.value === "none";
  const claimed = modelAttr.value === null || wrongProduct ? null : Number(modelAttr.value);
  const modelId = claimed !== null && Number.isInteger(claimed) ? resolveModel(claimed) : null;
  // The rules' candidates count only while nothing decided the product.
  const undecided = modelId === null && !wrongProduct;
  const candidates = undecided
    ? [
        ...new Set(
          (c?.candidates ?? [])
            .map((id) => resolveModel(id))
            .filter((id): id is number => id !== null),
        ),
      ]
    : [];

  const flags = new Set<string>(
    (c?.flags ?? []).filter((fl) => modelAttr.from === "rules" || fl !== "ambiguous"),
  );
  if (candidates.length === 0) flags.delete("ambiguous");
  // Someone said which product it is: it's for sale after all.
  if (modelId !== null) flags.delete("wanted_ad");
  flags.delete("provisional");
  if (wrongProduct) flags.add("not_a_product");
  if (modelId !== null && modelStatus(modelId) === "provisional") flags.add("provisional");

  return {
    listingId: f.listingId,
    title: f.title,
    modelId,
    candidates,
    line: (modelId !== null ? lineOf(modelId) : null) ?? c?.line ?? null,
    disputed: modelAttr.disputed ? ["model"] : [],
    flags: [...flags].sort(),
    signals: [...new Set(f.signals)].sort(),
    attributes: { model: modelAttr },
  };
}

/** The live products a want covers: its products, plus every product in its line. */
export function scopeModels(want: WantSpec, models: readonly CatalogModel[]): Set<number> {
  const live = new Set(models.map((m) => m.id));
  const out = new Set(want.productIds.filter((id) => live.has(id)));
  if (want.line) for (const m of models) if (m.line?.key === want.line) out.add(m.id);
  return out;
}

/**
 * The lines a want covers: its line, and its products' lines. A listing whose product isn't known
 * is only worth a look when its title names one of these.
 */
export function scopeLines(want: WantSpec, models: readonly CatalogModel[]): Set<string> {
  const out = new Set<string>(want.line ? [want.line] : []);
  const ids = new Set(want.productIds);
  for (const m of models) if (ids.has(m.id) && m.line) out.add(m.line.key);
  return out;
}

function textFilterPasses(filter: string, title: string, everyWord: boolean): boolean {
  let q: ReturnType<typeof parseQuery>;
  try {
    q = parseQuery(filter);
  } catch {
    // Exclusions alone ("-titanium") are a fine filter, though not a fine search.
    try {
      q = { ...parseQuery(`x ${filter}`), text: "" };
    } catch {
      return false;
    }
  }
  if (!matchesTitle(q, title)) return false;
  if (!everyWord) return true;
  const t = normalizeText(title);
  return normalizeText(q.text)
    .split(" ")
    .filter(Boolean)
    .every((w) => t.includes(w));
}

export function matchLevel(
  want: WantSpec,
  view: ListingView,
  scope: ReadonlySet<number>,
  lines: ReadonlySet<string>,
  /**
   * Whether the listing's title rules a product out (classify's titleRulesOut): another size,
   * edition or part number. Without it, a listing of unknown product in a wanted line is likely.
   */
  ruledOut: (productId: number) => boolean = () => false,
  /** Each wanted product's line, for the products in the listing's line. */
  lineOf: (productId: number) => string | null = () => null,
  /** Whether the listing's title gives a later version than a product's (saysLaterVersion). */
  later: (productId: number) => boolean = () => false,
): Match {
  if (view.flags.includes("wanted_ad"))
    return { level: "mismatch", reasons: ["a wanted ad: someone buying, not selling"] };
  if (isTemporary(want)) {
    return want.textFilter && textFilterPasses(want.textFilter, view.title, true)
      ? { level: "likely", reasons: ["matched on text only"] }
      : { level: "mismatch", reasons: ["the text doesn't match"] };
  }
  if (view.flags.includes("accessory")) return { level: "mismatch", reasons: ["an accessory"] };
  if (view.flags.includes("not_a_product"))
    return { level: "mismatch", reasons: ["said to be no catalog product"] };
  if (view.modelId !== null && !scope.has(view.modelId))
    return { level: "mismatch", reasons: ["a different product"] };
  const wanted = view.candidates.filter((id) => scope.has(id));
  if (view.modelId === null && view.candidates.length > 0 && wanted.length === 0)
    return { level: "mismatch", reasons: ["a different product"] };
  // Nothing known about the product: a search's stray results (another line, or nothing the
  // catalog knows) aren't worth a look. Only a title naming one of the want's lines is.
  const unknown =
    view.modelId === null && view.candidates.length === 0 && !view.disputed.includes("model");
  if (unknown && !(view.line && lines.has(view.line)))
    return {
      level: "mismatch",
      reasons: [view.line ? "another product line" : "doesn't name the product or its line"],
    };
  if (want.textFilter && !textFilterPasses(want.textFilter, view.title, false))
    return { level: "mismatch", reasons: ["the text filter excludes it"] };
  // The product isn't known, but the title rules out every product the want names in its line
  // ("4.0" when the 3.0 is wanted). A line want takes any product in the line, so not for those.
  if (unknown && want.line === null && view.line) {
    const inLine = [...scope].filter((id) => lineOf(id) === view.line);
    if (inLine.length > 0 && inLine.every((id) => ruledOut(id)))
      return {
        level: "mismatch",
        reasons: ["the title rules out the wanted products (another size, edition or part number)"],
      };
  }

  // "R6 Mark II" when the R6 is wanted: worth a look, after every listing that may be the R6.
  const inWanted = [...scope].filter((id) => lineOf(id) === view.line);
  if (unknown && want.line === null && inWanted.length > 0 && inWanted.every((id) => later(id)))
    return { level: "likely", reasons: ["a later version of the product"], later: true };

  const doubts: string[] = [];
  if (view.modelId === null) {
    if (view.disputed.includes("model")) doubts.push("which product it is is disputed");
    else if (view.candidates.length === 0) doubts.push("the product isn't known");
    // A line want takes any product in the line, so "one of these" in it is still a match.
    else if (wanted.length < view.candidates.length || want.line === null)
      doubts.push(`could be one of ${view.candidates.length} products`);
  }
  if (view.flags.includes("provisional")) doubts.push("the product is still being learned");
  if (view.signals.includes("for_parts")) doubts.push("for parts");
  return doubts.length ? { level: "likely", reasons: doubts } : { level: "match", reasons: [] };
}

const MAX_QUERIES = 5;

/** A line's name without its brand ("m18", "fenix 8"): what sellers search for. */
export function lineQuery(name: string, brand: string): string {
  const b = new Set(brand.split(" "));
  const words = name.trim().split(/\s+/);
  const rest = words.filter((w, i) => i > 0 || !titleTokens(w).every((t) => b.has(t)));
  return rest.join(" ").toLowerCase();
}

/**
 * A product's search: its line and what sets it apart ("m18 high output xc6.0"), or its name
 * without the brand, kept short. Part numbers get their own query (generateQueries).
 */
export function sellerName(m: CatalogModel): string {
  const line = m.line ? lineQuery(m.line.name, m.brand) : "";
  const extra = m.aliases[0] ?? "";
  if (line && extra) {
    const lineWords = new Set(line.split(" "));
    const add = extra.split(" ").filter((w) => !lineWords.has(w));
    return [line, ...add].join(" ");
  }
  if (line) return line;
  const b = new Set(m.brand.split(" "));
  return m.displayName
    .split(/\s+/)
    .filter((w) => !titleTokens(w).every((t) => b.has(t)))
    .slice(0, 5)
    .join(" ")
    .toLowerCase();
}

/**
 * A whole line's search: its name without the brand ("fenix 8"), unless that leaves a single word
 * ("m18"), which on its own finds all sorts of things; then the brand stays ("milwaukee m18").
 */
function wholeLineQuery(name: string, brand: string): string {
  const q = lineQuery(name, brand);
  return q.includes(" ") ? q : name.trim().toLowerCase();
}

/**
 * The queries a want runs (design §7.3): each wanted product's search, or the line's name, then
 * each product's part number as sellers write it ("48-11-2430": many titles give it and not the
 * name), plus the first search with a line that ends in a number written without spaces ("fenix8
 * 47mm amoled"), as many sellers do. At most five, to stay polite.
 */
export function generateQueries(
  want: WantSpec,
  models: readonly CatalogModel[],
  partNumbers: ReadonlyMap<number, string> = new Map(),
): string[] {
  if (isTemporary(want)) return want.textFilter ? [want.textFilter.trim()] : [];
  const out: { q: string; line: string | null }[] = [];
  if (want.line) {
    const m = models.find((x) => x.line?.key === want.line);
    if (m?.line)
      out.push({
        q: wholeLineQuery(m.line.name, m.brand),
        line: lineQuery(m.line.name, m.brand),
      });
  }
  for (const id of want.productIds) {
    const m = models.find((x) => x.id === id);
    if (m) out.push({ q: sellerName(m), line: m.line ? lineQuery(m.line.name, m.brand) : null });
  }
  for (const id of want.productIds) {
    const pn = partNumbers.get(id);
    if (pn) out.push({ q: pn, line: null });
  }
  const first = out[0];
  let compact: string | null = null;
  // Sellers run a name into its number ("fenix8"), never into a code ("eosr6").
  if (first?.line && /^[a-z ]+ \d+[a-z]?$/.test(first.line) && first.q.startsWith(first.line))
    compact = first.line.replaceAll(" ", "") + first.q.slice(first.line.length);
  else if (first && !first.line)
    compact = first.q.replace(/(?<![a-z0-9])([a-z]{3,}) (\d+[a-z]?)(?![^ ])/, "$1$2");
  const unique = [...new Set(out.map((x) => x.q).filter(Boolean))].slice(
    0,
    compact ? MAX_QUERIES - 1 : MAX_QUERIES,
  );
  return compact && !unique.includes(compact) ? [...unique, compact] : unique;
}
