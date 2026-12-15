// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants (design §7.1, §7.3): a listing's facts seen by one user, the match level for a want, and
// the queries a want runs.

import { type AttributeValue, type ClaimFact, resolveAttribute } from "./claims.ts";
import type { CatalogModel } from "./classify.ts";
import { titleTokens } from "./normalize.ts";
import { matchesTitle, parseQuery } from "./query-syntax.ts";
import { normalizeText } from "./text.ts";

export type MatchLevel = "match" | "likely" | "mismatch";
export type WantScope = "model" | "series" | "family";

export interface WantSpec {
  /** Null for a temporary want, which matches on its text filter alone. */
  modelId: number | null;
  scope: WantScope;
  /** Axis → value, e.g. {"case size": "51mm", "lens": "sapphire"}. */
  constraints: Record<string, string>;
  /** Search-operator text; on a temporary want every plain word is required too. */
  textFilter: string | null;
}

/** Everything shared about one listing that matching needs. */
export interface ListingFacts {
  listingId: number;
  title: string;
  /** The rules' classification; null if it hasn't been classified. */
  classification: {
    modelId: number | null;
    family: string | null;
    axes: Record<string, string>;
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
  modelId: number | null;
  family: string | null;
  axes: Record<string, string>;
  /** "model" or axis names that are disputed in this view. */
  disputed: string[];
  flags: string[];
  signals: string[];
  attributes: Record<string, AttributeValue>;
}

/**
 * @param modelStatus a live model's status, or null when it isn't in the catalog. Pass a resolver
 *   that follows merges, so a claim naming a merged-away model lands on the model it became.
 */
export function viewFor(
  f: ListingFacts,
  userId: number,
  modelStatus: (id: number) => "provisional" | "established" | null,
  resolveModel: (id: number) => number | null = (id) => id,
): ListingView {
  const c = f.classification;
  const byAttr = new Map<string, ClaimFact[]>();
  for (const cl of f.claims) byAttr.set(cl.attr, [...(byAttr.get(cl.attr) ?? []), cl]);

  const attributes: Record<string, AttributeValue> = {};
  const rulesModel = c?.modelId ?? null;
  const modelAttr = resolveAttribute({
    claims: byAttr.get("model") ?? [],
    rules: rulesModel === null ? null : String(rulesModel),
    userId,
  });
  attributes.model = modelAttr;
  // "none": someone said it's the wrong product, so no catalog model at all.
  const wrongProduct = modelAttr.value === "none";
  const claimed = modelAttr.value === null || wrongProduct ? null : Number(modelAttr.value);
  const modelId = claimed !== null && Number.isInteger(claimed) ? resolveModel(claimed) : null;

  const axes: Record<string, string> = {};
  const disputed: string[] = modelAttr.disputed ? ["model"] : [];
  const axisNames = new Set([...Object.keys(c?.axes ?? {}), ...byAttr.keys()]);
  axisNames.delete("model");
  for (const axis of [...axisNames].sort()) {
    const a = resolveAttribute({
      claims: byAttr.get(axis) ?? [],
      rules: c?.axes[axis] ?? null,
      userId,
    });
    attributes[axis] = a;
    if (a.value !== null) axes[axis] = a.value;
    if (a.disputed) disputed.push(axis);
  }

  // The rules' doubts about their own model don't apply once a claim has decided it.
  const flags = new Set<string>(
    (c?.flags ?? []).filter(
      (fl) =>
        modelAttr.from === "rules" ||
        !(fl === "uncertain" || fl === "ambiguous" || fl === "mpn_conflict"),
    ),
  );
  flags.delete("provisional");
  if (wrongProduct) flags.add("wrong_product");
  if (modelId !== null && modelStatus(modelId) === "provisional") flags.add("provisional");

  return {
    listingId: f.listingId,
    title: f.title,
    modelId,
    family: c?.family ?? null,
    axes,
    disputed,
    flags: [...flags].sort(),
    signals: [...new Set(f.signals)].sort(),
    attributes,
  };
}

/** The live models a want covers. Empty for a temporary want. */
export function scopeModels(want: WantSpec, models: readonly CatalogModel[]): Set<number> {
  const base = models.find((m) => m.id === want.modelId);
  if (!base) return new Set();
  const inScope = (m: CatalogModel) => {
    if (want.scope === "model") return m.id === base.id;
    if (m.brand !== base.brand || m.family !== base.family) return false;
    return want.scope === "family" || m.series === base.series;
  };
  return new Set(models.filter(inScope).map((m) => m.id));
}

const norm = (v: string) => titleTokens(v).join(" ");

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
): { level: MatchLevel; reasons: string[] } {
  if (want.modelId === null) {
    return want.textFilter && textFilterPasses(want.textFilter, view.title, true)
      ? { level: "likely", reasons: ["matched on text only"] }
      : { level: "mismatch", reasons: ["the text doesn't match"] };
  }
  if (view.flags.includes("accessory")) return { level: "mismatch", reasons: ["an accessory"] };
  if (view.flags.includes("wrong_product"))
    return { level: "mismatch", reasons: ["said to be the wrong product"] };
  if (view.modelId !== null && !scope.has(view.modelId))
    return { level: "mismatch", reasons: ["a different model"] };
  if (want.textFilter && !textFilterPasses(want.textFilter, view.title, false))
    return { level: "mismatch", reasons: ["the text filter excludes it"] };

  const conflicts: string[] = [];
  const doubts: string[] = [];
  for (const [axis, wanted] of Object.entries(want.constraints)) {
    const have = view.axes[axis];
    if (view.disputed.includes(axis)) doubts.push(`${axis} disputed`);
    else if (have === undefined) doubts.push(`${axis} unknown`);
    else if (norm(have) !== norm(wanted)) conflicts.push(`${axis} is ${have}, not ${wanted}`);
  }
  if (conflicts.length) return { level: "mismatch", reasons: conflicts };

  if (view.modelId === null)
    doubts.unshift(view.disputed.includes("model") ? "model disputed" : "model unknown");
  if (view.flags.includes("uncertain")) doubts.push("the model is uncertain");
  if (view.flags.includes("ambiguous")) doubts.push("the title names two models");
  if (view.flags.includes("provisional")) doubts.push("the model is provisional");
  if (view.signals.includes("for_parts")) doubts.push("for parts");
  return doubts.length ? { level: "likely", reasons: doubts } : { level: "match", reasons: [] };
}

const MAX_QUERIES = 5;

/** The name as sellers write it: the display name without the brand, lowercased. */
export function sellerName(m: CatalogModel): string {
  const shown = m.displayName.trim();
  const words = shown.split(/\s+/);
  const brandWords = m.brand.split(" ").length;
  const brandPart = norm(words.slice(0, brandWords).join(" "));
  const rest = brandPart === m.brand ? words.slice(brandWords) : words;
  return rest.join(" ").toLowerCase() || `${m.family} ${m.model}`.trim();
}

/**
 * The queries a want runs (design §7.3): the model's name, the name with each constraint value,
 * and the name without spaces. At most five, to stay polite.
 */
export function generateQueries(want: WantSpec, models: readonly CatalogModel[]): string[] {
  if (want.modelId === null) return want.textFilter ? [want.textFilter.trim()] : [];
  const m = models.find((x) => x.id === want.modelId);
  if (!m) return [];
  const base =
    want.scope === "model"
      ? sellerName(m)
      : want.scope === "series"
        ? `${m.family} ${m.series ?? ""}`.trim()
        : m.family;
  const out = [base];
  if (want.scope !== "family") {
    for (const value of Object.values(want.constraints)) out.push(`${base} ${value}`);
  }
  if (base.includes(" ")) out.push(base.replaceAll(" ", ""));
  const unique = [...new Set(out)];
  if (unique.length <= MAX_QUERIES) return unique;
  // Keep the spacing variant; drop the later constraint queries.
  const compact = base.includes(" ") ? [base.replaceAll(" ", "")] : [];
  return [
    ...unique.filter((q) => !compact.includes(q)).slice(0, MAX_QUERIES - compact.length),
    ...compact,
  ];
}
