// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifying a listing against the catalog (design §7.3): its model (or unknown, with the family
// when that's clear), the axis values it states, a confidence and flags. Deterministic over the
// stored title and description, so a catalog change can simply re-run it.
import { extractConditionSignals } from "./conditions.ts";
import { findPhrase, isUnitToken, normalizeMpns, titleTokens } from "./normalize.ts";
import { ACCESSORY_TERMS } from "./text.ts";

/** Where an axis value was learned: an eBay item specific, title words, or a price cluster. */
export type AxisOrigin = "ebay_field" | "title" | "price_cluster";

export interface CatalogModel {
  id: number;
  key: string;
  brand: string;
  family: string;
  model: string;
  series: string | null;
  displayName: string;
  status: "provisional" | "established";
  aliases: readonly string[];
  axes: readonly { axis: string; value: string }[];
}

export interface Catalog {
  version: number;
  /** Live models only: rejected and merged-away models are left out. */
  models: readonly CatalogModel[];
  mpns: ReadonlyMap<string, { modelId: number; axes: Record<string, string> }>;
}

export interface CatalogIndex {
  catalog: Catalog;
  byId: Map<number, CatalogModel>;
  aliases: { modelId: number; tokens: string[]; length: number }[];
  /** "fenix" → "garmin|fenix", for family-level matches. Ambiguous family words are left out. */
  families: Map<string, string>;
}

export type ClassificationFlag =
  | "uncertain"
  | "provisional"
  | "ambiguous"
  | "accessory"
  | "mpn_conflict"
  | `axis_conflict:${string}`;

export interface Classification {
  modelId: number | null;
  /** "brand|family" when known. */
  family: string | null;
  axes: Record<string, string>;
  confidence: number;
  flags: ClassificationFlag[];
  /** Model-like words right after the matched alias ("2" in "fenix 8 pro 2"). */
  leftover: string[];
  /** The alias that matched, for finding new models in recurring leftovers. */
  matched: string | null;
}

export function indexCatalog(catalog: Catalog): CatalogIndex {
  const byId = new Map(catalog.models.map((m) => [m.id, m]));
  const aliases: CatalogIndex["aliases"] = [];
  const familyOwners = new Map<string, Set<string>>();
  for (const m of catalog.models) {
    for (const a of m.aliases) {
      const tokens = titleTokens(a);
      if (tokens.length) aliases.push({ modelId: m.id, tokens, length: tokens.join("").length });
    }
    if (/^[a-z]{3,}$/.test(m.family)) {
      const owners = familyOwners.get(m.family) ?? new Set();
      owners.add(`${m.brand}|${m.family}`);
      familyOwners.set(m.family, owners);
    }
  }
  aliases.sort((a, b) => b.length - a.length);
  const families = new Map<string, string>();
  for (const [word, owners] of familyOwners) {
    if (owners.size === 1) families.set(word, [...owners][0] as string);
  }
  return { catalog, byId, aliases, families };
}

/** Generic words that name a variant of a model rather than describe one. */
const VARIANT_WORDS = new Set([
  "pro",
  "plus",
  "max",
  "ultra",
  "mini",
  "lite",
  "air",
  "se",
  "xl",
  "s",
  "x",
  "r",
]);

/** Could this word continue a model name? "2", "pro", "2x" yes; "51mm", "2025", "sapphire" no. */
function modelLike(t: string): boolean {
  if (VARIANT_WORDS.has(t)) return true;
  if (/^\d{1,2}$/.test(t)) return true;
  return /^[a-z0-9]{2,6}$/.test(t) && /\d/.test(t) && /[a-z]/.test(t) && !isUnitToken(t);
}

/** After the model, these only mean "accessory" before it ("case for…"), never after ("titanium case"). */
const AMBIGUOUS_AFTER = new Set([
  "case",
  "glass",
  "cover",
  "stand",
  "mount",
  "grip",
  "handle",
  "shield",
]);
const BUNDLE_WORDS = new Set([
  "with",
  "w",
  "plus",
  "and",
  "extra",
  "includes",
  "included",
  "comes",
  "spare",
]);
const PARTS_WORDS = new Set(["part", "parts", "repair"]);
const FOR_WORDS = new Set(["for", "compatible", "fits", "fit"]);

function isAccessory(
  tokens: readonly string[],
  match: { start: number; end: number } | null,
  forParts: boolean,
): boolean {
  const start = match?.start ?? tokens.length;
  const end = match?.end ?? tokens.length;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as string;
    if (i < start && FOR_WORDS.has(t) && match) return true;
    if (!ACCESSORY_TERMS.has(t) || (forParts && PARTS_WORDS.has(t))) continue;
    if (i < start) return true;
    if (i < end || AMBIGUOUS_AFTER.has(t)) continue;
    const before = tokens.slice(Math.max(end, i - 3), i);
    if (!before.some((b) => BUNDLE_WORDS.has(b) || ACCESSORY_TERMS.has(b))) return true;
  }
  return false;
}

/** The values each axis takes in these tokens; an axis with two values is a conflict. */
function axesIn(
  tokens: readonly string[],
  model: CatalogModel,
): { values: Record<string, string>; conflicts: string[] } {
  const found = new Map<string, Set<string>>();
  for (const { axis, value } of model.axes) {
    if (findPhrase(tokens, titleTokens(value))) {
      const s = found.get(axis) ?? new Set();
      s.add(value);
      found.set(axis, s);
    }
  }
  const values: Record<string, string> = {};
  const conflicts: string[] = [];
  for (const [axis, vs] of found) {
    if (vs.size === 1) values[axis] = [...vs][0] as string;
    else conflicts.push(axis);
  }
  return { values, conflicts };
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
  const forParts = extractConditionSignals({
    title: listing.title,
    description: null,
    condition: listing.condition,
  }).some((s) => s.signal === "for_parts");

  // Longest alias wins; two models tying at that length is ambiguous.
  let match: { modelId: number; start: number; end: number; length: number } | null = null;
  let tied = false;
  for (const a of index.aliases) {
    if (match && a.length < match.length) break;
    const at = findPhrase(tokens, a.tokens);
    if (!at) continue;
    if (!match) match = { modelId: a.modelId, ...at, length: a.length };
    else if (a.modelId !== match.modelId) tied = true;
  }

  const mpnHit = normalizeMpns(listing.mpn)
    .map((m) => index.catalog.mpns.get(m))
    .find((m) => m !== undefined && index.byId.has(m.modelId));

  let modelId: number | null = null;
  let confidence = 0;
  let leftover: string[] = [];
  if (match && tied) {
    flags.add("ambiguous");
    confidence = 0.3;
  } else if (match) {
    modelId = match.modelId;
    confidence = 0.9;
    for (let i = match.end; i < tokens.length && modelLike(tokens[i] as string); i++) {
      leftover.push(tokens[i] as string);
    }
    if (leftover.length) {
      flags.add("uncertain");
      confidence = 0.55;
    }
    if (mpnHit) {
      if (mpnHit.modelId === modelId) confidence = Math.min(0.97, confidence + 0.05);
      else {
        flags.add("mpn_conflict");
        confidence = Math.min(confidence, 0.5);
      }
    }
  } else if (mpnHit) {
    modelId = mpnHit.modelId;
    confidence = 0.8;
  }

  const model = modelId === null ? undefined : index.byId.get(modelId);
  let axes: Record<string, string> = {};
  if (model) {
    const fromTitle = axesIn(tokens, model);
    axes = fromTitle.values;
    for (const c of fromTitle.conflicts) flags.add(`axis_conflict:${c}`);
    if (mpnHit && mpnHit.modelId === model.id) {
      for (const [axis, value] of Object.entries(mpnHit.axes)) {
        if (fromTitle.conflicts.includes(axis)) continue;
        if (axes[axis] === undefined) axes[axis] = value;
      }
    }
    if (listing.description) {
      const fromText = axesIn(titleTokens(listing.description), model);
      for (const [axis, value] of Object.entries(fromText.values)) {
        if (axes[axis] === undefined && !fromTitle.conflicts.includes(axis)) axes[axis] = value;
      }
    }
    if (model.status === "provisional") {
      flags.add("provisional");
      confidence = Math.min(confidence, 0.7);
    }
  } else {
    leftover = [];
  }

  let family: string | null = model ? `${model.brand}|${model.family}` : null;
  if (!family) {
    const owners = new Set(
      tokens.map((t) => index.families.get(t)).filter((f): f is string => !!f),
    );
    if (owners.size === 1) family = [...owners][0] as string;
  }

  const span = match && !tied ? match : null;
  if (isAccessory(tokens, span, forParts)) flags.add("accessory");

  const alias = match && !tied ? tokens.slice(match.start, match.end).join(" ") : null;
  return {
    modelId,
    family,
    axes: Object.fromEntries(Object.entries(axes).sort(([a], [b]) => a.localeCompare(b))),
    confidence,
    flags: [...flags].sort(),
    leftover,
    matched: alias,
  };
}
