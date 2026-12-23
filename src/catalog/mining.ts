// SPDX-License-Identifier: AGPL-3.0-or-later
// Catalog mining (design §7.2): statistical voting over a sample of eBay's structured listings.
// Pure: the sample comes in, proposed models come out. Prices and support counts are used here,
// in memory, and never returned for storage except `support`, which the caller must not persist
// (design §7.7).
import type { AxisOrigin } from "../domain/classify.ts";
import {
  FILLER_WORDS,
  findPhrase,
  isUnitToken,
  isUsableAlias,
  normalizeMpns,
  titleTokens,
  trimFiller,
  unitOf,
} from "../domain/normalize.ts";
import { clusterAxis, median } from "./clusters.ts";

export interface SampleItem {
  title: string;
  price: number | null;
  condition: string;
  categoryId: string | null;
  categoryPath: string | null;
  mpn: string | null;
  /** eBay item specifics; empty when the sample didn't fetch this item's details. */
  aspects: Record<string, string>;
}

export interface MiningOptions {
  /** Listings a model needs in the sample (design §7.2; build plan open question 8). */
  minSupport: number;
  /** Listings a value needs before it counts; fewer is noise. */
  minValueCount: number;
}

export const MINING_DEFAULTS: MiningOptions = { minSupport: 3, minValueCount: 3 };

export type { AxisOrigin };

export interface MinedModel {
  key: string;
  brand: string;
  family: string;
  model: string;
  series: string | null;
  displayName: string;
  /** Normalized phrases that name this model in titles. The first is the canonical one. */
  aliases: string[];
  axes: { axis: string; value: string; origin: AxisOrigin }[];
  mpns: { mpn: string; axes: Record<string, string> }[];
  /** Listings that voted for it in this sample. In memory only: never store it (design §7.7). */
  support: number;
}

export interface MiningResult {
  models: MinedModel[];
  productCategories: string[];
  /** Words learned from accessory categories' titles. */
  accessoryWords: string[];
  excluded: { offCategory: number; accessory: number };
}

/** Aspects that identify the item rather than describe a variant of it. */
const IDENTITY_ASPECTS = new Set([
  "brand",
  "model",
  "mpn",
  "manufacturer part number",
  "upc",
  "ean",
  "isbn",
  "gtin",
]);
const FUNCTION_WORDS = FILLER_WORDS;
/** Words about condition, which never names a product or a configuration (design §7.6). */
const CONDITION_WORDS = new Set([
  "broken",
  "condition",
  "count",
  "cracked",
  "damaged",
  "excellent",
  "good",
  "great",
  "like",
  "lightly",
  "low",
  "mint",
  "new",
  "open",
  "owned",
  "parts",
  "pre",
  "preowned",
  "refurbished",
  "sealed",
  "shutter",
  "tested",
  "used",
  "working",
  "works",
  // Bundled extras are condition signals (design §7.6), not variants.
  "extra",
  "included",
  "includes",
  "spare",
  // ...and so is the packaging.
  "authentic",
  "box",
  "boxed",
  "charger",
  "genuine",
  "manual",
  "oem",
  "original",
]);
const ACCESSORY_LEAF = /accessor|parts|band|strap|case|cover|batter|charger|cable|protector/i;
const AGREEMENT = 0.8;
/** Looks, not identity: colors never make an axis, and their words never name a variant. */
const COSMETIC_ASPECT = /colou?r|finish|pattern|theme/i;
/** Package measurements, not variants. */
const MEASUREMENT_ASPECT = /^item (weight|height|width|length|depth)$|dimensions/i;
/**
 * eBay's generic item-specific fields: they describe the kind of product, the package or the
 * listing, never which variant it is. Field names, not products.
 */
const GENERIC_ASPECT =
  /^(type|department|features?|sport activity|body area|sensors?|power source|indoor outdoor|language|measurement (provided|system)|battery life|(compatible |for )?operating systems?|fcc id|(manufacturer )?warranty|country.*|region.*|unit (type|quantity)|number of items.*|set includes|connectivity|.*included|california prop.*|custom bundle|bundle description|modified item|non domestic product|product line|series|year manufactured|release year|mpn|upc|ean|isbn|gtin)$/;
/** What a unit measures, for naming axes found only in titles. */
const UNIT_DIMENSION: Record<string, string> = {
  mm: "size",
  cm: "size",
  in: "size",
  gb: "storage",
  tb: "storage",
  mb: "storage",
  mp: "resolution",
  mah: "battery",
  oz: "weight",
  lb: "weight",
};
/** Price ratios that count as "the price moves with it". */
const MOVES = { identity: 1.2, field: 1.1, unit: 1.05, word: 1.08 };
/** A word right after the model in at least this share of titles is part of its name. */
const ADJACENT = 0.9;
/**
 * A title word is a variant only if its listings' prices sit consistently apart from the rest:
 * in at least this share of (with, without) pairs, one side is the dearer (a rank test that
 * small samples can't pass by luck as easily as a difference of medians).
 */
const CONSISTENT = 0.75;

interface Item extends SampleItem {
  tokens: string[];
  brand: string[];
  /** The Model field as a phrase, cleaned of brand, units and variant words. */
  modelPhrase: string[] | null;
  rawModel: string | null;
  mpns: string[];
}

const key = (tokens: readonly string[]) => tokens.join(" ");
const split = (phrase: string) => (phrase ? phrase.split(" ") : []);

function aspect(item: SampleItem, name: string): string | null {
  for (const [k, v] of Object.entries(item.aspects)) {
    if (k.toLowerCase() === name) return v;
  }
  return null;
}

function mostCommon<T>(xs: readonly T[]): T | undefined {
  const counts = new Map<T, number>();
  let best: T | undefined;
  let bestN = 0;
  for (const x of xs) {
    const n = (counts.get(x) ?? 0) + 1;
    counts.set(x, n);
    if (n > bestN) {
      best = x;
      bestN = n;
    }
  }
  return best;
}

function startsWith(xs: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= xs.length && prefix.every((t, i) => xs[i] === t);
}

function priced(items: readonly Item[]): Item[] {
  const ok = items.filter((i) => i.price !== null && i.condition !== "for_parts");
  const used = ok.filter((i) => i.condition === "used");
  return used.length >= 8 ? used : ok;
}

function modelPhraseOf(item: SampleItem, brand: readonly string[]): string[] | null {
  const raw = aspect(item, "model");
  if (!raw) return null;
  let toks = titleTokens(raw);
  if (brand.length && startsWith(toks, brand)) toks = toks.slice(brand.length);
  // Leading words before a lettered model code: "eos r6" → "r6", "alpha a7 2" → "a7 2".
  while (
    toks.length > 1 &&
    /^[a-z]+$/.test(toks[0] as string) &&
    /^[a-z]+\d/.test(toks[1] as string)
  )
    toks = toks.slice(1);
  if (toks.length === 0) return null;
  // Trailing sizes and variant values that other item specifics already describe:
  // "fenix 8 51mm" → "fenix 8", "fenix 8 amoled" (Display: AMOLED) → "fenix 8". Aspects that
  // restate the model itself (a "Series" naming the family) are not variant values.
  const first = toks[0] as string;
  const variantWords = new Set<string>();
  for (const [name, value] of Object.entries(item.aspects)) {
    if (IDENTITY_ASPECTS.has(name.toLowerCase())) continue;
    const vt = titleTokens(value);
    if (!vt.includes(first)) for (const t of vt) variantWords.add(t);
  }
  while (toks.length > 1) {
    const last = toks.at(-1) as string;
    if (!isUnitToken(last) && !variantWords.has(last)) break;
    toks = toks.slice(0, -1);
  }
  return toks;
}

export function mineSample(
  sample: readonly SampleItem[],
  options: Partial<MiningOptions> = {},
): MiningResult {
  const opt = { ...MINING_DEFAULTS, ...options };

  // --- Categories: the plurality category is the product; accessories sit in their own.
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
    if (id === top?.[0] || (n >= 0.25 * (top?.[1] ?? 0) && !ACCESSORY_LEAF.test(leaf))) {
      productCategories.add(id);
    }
  }
  const inCategory = (it: SampleItem) =>
    !it.categoryId || productCategories.size === 0 || productCategories.has(it.categoryId);

  // --- Accessory words: common in the other categories' titles, rare in the product's.
  const offTitles = sample.filter((i) => !inCategory(i)).map((i) => new Set(titleTokens(i.title)));
  const inTitles = sample.filter(inCategory).map((i) => new Set(titleTokens(i.title)));
  const accessoryWords: string[] = [];
  if (offTitles.length > 0) {
    const all = new Set(offTitles.flatMap((s) => [...s]));
    for (const t of all) {
      if (FUNCTION_WORDS.has(t) || /\d/.test(t)) continue;
      const off = offTitles.filter((s) => s.has(t)).length;
      const inside = inTitles.filter((s) => s.has(t)).length;
      if (
        off >= 3 &&
        off / offTitles.length >= 0.3 &&
        inside / Math.max(1, inTitles.length) <= 0.05
      )
        accessoryWords.push(t);
    }
    accessoryWords.sort();
  }
  const accessory = new Set(accessoryWords);

  // --- Sample-wide facts about item specifics: color words, list-valued aspects, and which
  // aspect each word appears in (to name axes found in titles).
  const aspectValues = new Map<string, string[]>();
  for (const it of sample.filter(inCategory)) {
    for (const [name, value] of Object.entries(it.aspects)) {
      const n = key(titleTokens(name));
      if (n) aspectValues.set(n, [...(aspectValues.get(n) ?? []), value]);
    }
  }
  const listAspects = new Set(
    [...aspectValues]
      .filter(([, vs]) => vs.filter((v) => v.includes(",")).length >= 0.3 * vs.length)
      .map(([n]) => n),
  );
  const colorWords = new Set(
    [...aspectValues]
      .filter(([n]) => COSMETIC_ASPECT.test(n))
      .flatMap(([, vs]) => vs.flatMap((v) => titleTokens(v)))
      .filter((t) => /^[a-z]+$/.test(t)),
  );
  const eligibleAspect = (n: string) =>
    !IDENTITY_ASPECTS.has(n) &&
    !GENERIC_ASPECT.test(n) &&
    !COSMETIC_ASPECT.test(n) &&
    !MEASUREMENT_ASPECT.test(n) &&
    !listAspects.has(n);
  const wordAspects = new Map<string, Map<string, number>>();
  for (const [n, vs] of aspectValues) {
    if (!eligibleAspect(n)) continue;
    for (const v of vs) {
      for (const t of new Set(titleTokens(v))) {
        const m = wordAspects.get(t) ?? new Map<string, number>();
        m.set(n, (m.get(n) ?? 0) + 1);
        wordAspects.set(t, m);
      }
    }
  }
  /** The aspect a word most often appears in (at least twice), or null. */
  const aspectNaming = (word: string): string | null => {
    const m = wordAspects.get(word);
    if (!m) return null;
    const best = [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    return best && best[1] >= 2 ? best[0] : null;
  };
  // Category names ("Smart Watches", "GPS & Running Watches") describe kinds of product, never a
  // variant of one.
  const categoryNames = [...catPath.values()]
    .map((path) => (path.split("|").at(-1) ?? "").toLowerCase().replace(/[^a-z]/g, ""))
    .filter(Boolean);
  // So do the values of eBay's "Type" field ("Mirrorless", "Smartwatch").
  const kindWords = new Set(
    (aspectValues.get("type") ?? [])
      .flatMap((v) => titleTokens(v))
      .filter((t) => /^[a-z]+$/.test(t)),
  );
  const categoryWord = (w: string) =>
    kindWords.has(w) || categoryNames.some((c) => c.includes(w) || w.includes(c));
  // Filled once the candidate model names are known: their words are names, never variants.
  const identityWords = new Set<string>();
  const ctx: AxisContext = {
    accessory,
    colorWords,
    eligibleAspect,
    aspectNaming,
    categoryWord,
    identityWords,
  };

  // --- The items that describe products.
  const brandCounts = sample
    .map((i) => aspect(i, "brand"))
    .filter((b): b is string => !!b)
    .map((b) => key(titleTokens(b)));
  const sampleBrand = split(mostCommon(brandCounts) ?? "");
  const items: Item[] = [];
  let offCategory = 0;
  let accessories = 0;
  for (const it of sample) {
    if (!inCategory(it)) {
      offCategory++;
      continue;
    }
    const tokens = titleTokens(it.title);
    if (tokens.some((t) => accessory.has(t))) {
      accessories++;
      continue;
    }
    const brandAspect = aspect(it, "brand");
    const brand = brandAspect ? titleTokens(brandAspect) : sampleBrand;
    items.push({
      ...it,
      tokens,
      brand,
      modelPhrase: modelPhraseOf(it, brand),
      rawModel: aspect(it, "model"),
      mpns: [...new Set([...normalizeMpns(it.mpn), ...normalizeMpns(aspect(it, "mpn"))])],
    });
  }

  // --- Candidate phrases from Model fields: the longest prefix enough listings share. A digit
  // always makes a new model ("a7" → "a7 2"); a word only does when the price moves with it
  // ("fenix 8 pro" does, "fenix 8 watch" doesn't).
  const prefixItems = new Map<string, Item[]>();
  for (const it of items) {
    if (!it.modelPhrase) continue;
    for (let k = 1; k <= it.modelPhrase.length; k++) {
      const p = key(it.modelPhrase.slice(0, k));
      const list = prefixItems.get(p) ?? [];
      list.push(it);
      prefixItems.set(p, list);
    }
  }
  // A word belongs to the name only if titles put it right after the model ("Fenix 8 Pro"), not
  // anywhere ("Fenix 7 Solar Sapphire"), and the price moves with it.
  const adjacentShare = (parent: string, word: string): number => {
    const pt = split(parent);
    let both = 0;
    let next = 0;
    for (const it of items) {
      const at = findPhrase(it.tokens, pt);
      if (!at || !it.tokens.includes(word)) continue;
      both++;
      if (it.tokens[at.end] === word) next++;
    }
    return both === 0 ? 1 : next / both;
  };
  const extensionOk = (parent: string, child: string, last: string): boolean => {
    if (/\d/.test(last)) return true;
    if (adjacentShare(parent, last) < ADJACENT) return false;
    const withIt = priced(prefixItems.get(child) ?? []);
    const childSet = new Set(prefixItems.get(child));
    const others = priced((prefixItems.get(parent) ?? []).filter((i) => !childSet.has(i)));
    if (others.length < opt.minSupport || withIt.length === 0) return true;
    const a = median(withIt.map((i) => i.price as number));
    const b = median(others.map((i) => i.price as number));
    return Math.max(a, b) / Math.min(a, b) >= MOVES.identity;
  };
  const fieldPhrase = new Map<Item, string>();
  for (const it of items) {
    const ph = it.modelPhrase;
    if (!ph) continue;
    let best: string | null = null;
    for (let k = 1; k <= ph.length; k++) {
      const p = key(ph.slice(0, k));
      if ((prefixItems.get(p)?.length ?? 0) < opt.minSupport) break;
      if (k > 1 && !extensionOk(key(ph.slice(0, k - 1)), p, ph[k - 1] as string)) break;
      best = p;
    }
    if (best) fieldPhrase.set(it, best);
  }

  // --- Voting. Each listing votes with its title and its Model field; aliases fold phrases
  // that always mean another model ("ilce 7 2" is the a7 II).
  const candidates = new Set(fieldPhrase.values());
  for (const c of candidates) for (const t of split(c)) if (!/^\d+$/.test(t)) identityWords.add(t);
  const aliasOf = new Map<string, string>();
  const target = (p: string): string => {
    let t = p;
    for (let guard = 0; aliasOf.has(t) && guard < 10; guard++) t = aliasOf.get(t) as string;
    return t;
  };
  type Vote = { model: string | null; from: "title" | "field" | "mpn" | null };
  const titleMatches = (it: Item): { target: string; length: number }[] => {
    const out: { target: string; length: number }[] = [];
    for (const c of candidates) {
      if (findPhrase(it.tokens, split(c)))
        out.push({ target: target(c), length: c.replaceAll(" ", "").length });
    }
    return out;
  };
  const longestUnique = (all: { target: string; length: number }[]): string | null => {
    // A model code with a digit beats a plain word: "sony alpha a7 2" names the a7 II, not "alpha".
    const coded = all.filter((f) => /\d/.test(f.target));
    const found = coded.length ? coded : all;
    const max = Math.max(...found.map((f) => f.length));
    const targets = new Set(found.filter((f) => f.length === max).map((f) => f.target));
    return targets.size === 1 ? ([...targets][0] as string) : null;
  };
  const vote = (it: Item): Vote => {
    const found = titleMatches(it);
    const fp = fieldPhrase.get(it);
    const field = fp ? target(fp) : null;
    if (field) {
      const fieldTokens = split(field);
      const agreeing = found.filter((f) => startsWith(split(f.target), fieldTokens));
      if (agreeing.length) return { model: longestUnique(agreeing), from: "title" };
    }
    if (found.length) return { model: longestUnique(found), from: "title" };
    return field ? { model: field, from: "field" } : { model: null, from: null };
  };

  let votes = new Map<Item, Vote>();
  for (let round = 0; round < 3; round++) {
    votes = new Map(items.map((it) => [it, vote(it)]));
    let folded = false;
    for (const c of candidates) {
      if (aliasOf.has(c)) continue;
      // Listings whose Model field says c mostly voted for one other model.
      const fieldVoters = items.filter((it) => fieldPhrase.get(it) === c);
      const fieldTop =
        fieldVoters.length >= opt.minSupport
          ? mostCommon(fieldVoters.map((it) => votes.get(it)?.model ?? null))
          : undefined;
      const fieldShare =
        fieldTop === undefined
          ? 0
          : fieldVoters.filter((it) => votes.get(it)?.model === fieldTop).length /
            fieldVoters.length;
      // A shorter name that the winner extends is a family name ("fenix"), not an alias.
      if (
        fieldTop &&
        fieldTop !== c &&
        fieldShare >= AGREEMENT &&
        !startsWith(split(fieldTop), split(c))
      ) {
        aliasOf.set(c, fieldTop);
        folded = true;
        continue;
      }
      // Titles that say c nearly always name another model too, which is more common.
      const ct = split(c);
      const withC = items.filter((it) => findPhrase(it.tokens, ct));
      if (withC.length < opt.minSupport) continue;
      for (const other of candidates) {
        const ot = split(other);
        if (other === c || aliasOf.has(other) || startsWith(ot, ct) || startsWith(ct, ot)) continue;
        const both = withC.filter((it) => findPhrase(it.tokens, ot)).length;
        const withOther = items.filter((it) => findPhrase(it.tokens, ot)).length;
        if (both / withC.length >= AGREEMENT && withOther > withC.length) {
          aliasOf.set(c, other);
          folded = true;
          break;
        }
      }
    }
    if (!folded) break;
  }

  // --- MPN anchoring: an MPN belongs to a model when its listings' votes agree. It then decides
  // listings whose titles didn't name a model.
  const mpnItems = new Map<string, Item[]>();
  for (const it of items) {
    for (const m of it.mpns) {
      const list = mpnItems.get(m) ?? [];
      list.push(it);
      mpnItems.set(m, list);
    }
  }
  const mpnModel = new Map<string, string>();
  for (const [mpn, list] of mpnItems) {
    if (list.length < 2) continue;
    const top = mostCommon(list.map((it) => votes.get(it)?.model ?? null));
    if (!top) continue;
    const share = list.filter((it) => votes.get(it)?.model === top).length / list.length;
    if (share >= AGREEMENT) mpnModel.set(mpn, top);
  }
  for (const it of items) {
    const v = votes.get(it);
    if (v?.from === "title") continue;
    const anchored = it.mpns.map((m) => mpnModel.get(m)).find((m) => m !== undefined);
    if (anchored) votes.set(it, { model: anchored, from: "mpn" });
  }

  // --- Models: enough votes, and not just a family name that longer models extend.
  const tally = () => {
    const t = new Map<string, Item[]>();
    for (const it of items) {
      const m = votes.get(it)?.model;
      if (!m) continue;
      const list = t.get(m) ?? [];
      list.push(it);
      t.set(m, list);
    }
    return t;
  };
  let voters = tally();
  const kept = [...voters.keys()].filter((p) => (voters.get(p)?.length ?? 0) >= opt.minSupport);
  // A plain word that longer names start with ("fenix", "alpha" in "alpha 7 2") is a family.
  const longerNames = [...kept, ...[...aliasOf.keys()].filter((a) => kept.includes(target(a)))];
  const familyOnly = kept.filter(
    (p) => !/\d/.test(p) && longerNames.some((q) => q !== p && startsWith(split(q), split(p))),
  );
  for (const it of items) {
    const m = votes.get(it)?.model;
    if (m && familyOnly.includes(m)) votes.set(it, { model: null, from: null });
  }
  voters = tally();

  const models: MinedModel[] = [];
  for (const [phrase, list] of voters) {
    if (list.length < opt.minSupport) continue;
    const tokens = split(phrase);
    const brandTokens = split(mostCommon(list.map((i) => key(i.brand)).filter(Boolean)) ?? "");
    const brand = key(brandTokens) || "unknown";
    const brandDisplay =
      mostCommon(list.map((i) => aspect(i, "brand")).filter((b): b is string => !!b)) ?? "";
    // The sellers' own spelling of exactly this model, minus leading brand or series words:
    // "Canon EOS R6 Mark III" → "R6 Mark III".
    const exact = list
      .map((i) => i.rawModel?.trim())
      .filter((r): r is string => !!r)
      .map((r) => {
        const words = r.split(/\s+/);
        for (let k = 0; k < words.length; k++) {
          const rest = words.slice(k).join(" ");
          if (key(titleTokens(rest)) === phrase) return rest;
        }
        return null;
      })
      .filter((r): r is string => r !== null);
    const shown =
      mostCommon(exact) ?? tokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(" ");
    const displayName = brandDisplay ? `${brandDisplay} ${shown}` : shown;

    // Names without filler at their edges ("for zap 4" is "zap 4"); names that can't identify it
    // in titles ("for", "48 11") are left out.
    const learned = [...aliasOf.keys()]
      .filter((a) => target(a) === phrase)
      .map((a) => key(trimFiller(split(a))))
      .filter((a) => a !== phrase && isUsableAlias(split(a)));
    const aliases = [phrase, ...[...new Set(learned)].sort()];
    const axes = axesFor(list, aliases, brandTokens, ctx, opt);
    const itemAxes = (it: Item) => axisValuesOf(it, axes);
    const mpns: MinedModel["mpns"] = [];
    for (const [mpn, m] of mpnModel) {
      if (m !== phrase) continue;
      const its = (mpnItems.get(mpn) ?? []).filter((it) => votes.get(it)?.model === phrase);
      const agreed: Record<string, string> = {};
      for (const axis of new Set(axes.map((a) => a.axis))) {
        const vals = its.map((it) => itemAxes(it)[axis]).filter((v): v is string => !!v);
        const top = mostCommon(vals);
        if (
          top &&
          vals.length >= 2 &&
          vals.filter((v) => v === top).length / vals.length >= AGREEMENT
        )
          agreed[axis] = top;
      }
      mpns.push({ mpn, axes: agreed });
    }
    mpns.sort((a, b) => a.mpn.localeCompare(b.mpn));

    models.push({
      key: `${brand}|${tokens[0] ?? ""}|${tokens.slice(1).join(" ")}`,
      brand,
      family: tokens[0] ?? "",
      model: tokens.slice(1).join(" "),
      series: tokens[1] ?? null,
      displayName,
      aliases,
      axes,
      mpns,
      support: list.length,
    });
  }
  models.sort((a, b) => a.key.localeCompare(b.key));
  return {
    models,
    productCategories: [...productCategories].sort(),
    accessoryWords,
    excluded: { offCategory, accessory: accessories },
  };
}

type Axes = MinedModel["axes"];

interface AxisContext {
  accessory: ReadonlySet<string>;
  colorWords: ReadonlySet<string>;
  eligibleAspect: (normalizedName: string) => boolean;
  aspectNaming: (word: string) => string | null;
  categoryWord: (word: string) => boolean;
  identityWords: ReadonlySet<string>;
}

function valuesByAxis(axes: Axes): Map<string, string[]> {
  const byAxis = new Map<string, string[]>();
  for (const a of axes) byAxis.set(a.axis, [...(byAxis.get(a.axis) ?? []), a.value]);
  return byAxis;
}

/** The value of each axis this item states, in its item specifics or its title. */
function axisValuesOf(it: Item, axes: Axes): Record<string, string> {
  const out: Record<string, string> = {};
  const aspectTokens = Object.entries(it.aspects)
    .filter(([n]) => !IDENTITY_ASPECTS.has(n.toLowerCase()))
    .map(([, v]) => titleTokens(v));
  for (const [axis, values] of valuesByAxis(axes)) {
    const said = values.filter(
      (v) => aspectTokens.some((t) => findPhrase(t, split(v))) || findPhrase(it.tokens, split(v)),
    );
    if (said.length === 1) out[axis] = said[0] as string;
  }
  return out;
}

const medianPrice = (its: readonly Item[]) => {
  const ps = priced(its).map((i) => i.price as number);
  return ps.length ? median(ps) : null;
};

/** Do these listings mostly state one value of an axis already found? Then a word they share is
 * just a stand-in for that value. */
function standsInForFound(its: readonly Item[], found: Axes): boolean {
  for (const [axis, values] of valuesByAxis(found)) {
    const known = its.map(
      (it) => axisValuesOf(it, [...found.filter((a) => a.axis === axis)])[axis],
    );
    const stated = known.filter((v): v is string => !!v);
    if (stated.length < 0.5 * its.length) continue;
    const top = mostCommon(stated);
    if (
      values.length > 1 &&
      top &&
      stated.filter((v) => v === top).length >= AGREEMENT * stated.length
    ) {
      return true;
    }
  }
  return false;
}

/** The share of (a, b) price pairs where a is dearer (ties count half). */
function dearerShare(a: readonly Item[], b: readonly Item[]): number {
  const pa = priced(a).map((i) => i.price as number);
  const pb = priced(b).map((i) => i.price as number);
  if (pa.length === 0 || pb.length === 0) return 0.5;
  let wins = 0;
  for (const x of pa) for (const y of pb) wins += x > y ? 1 : x === y ? 0.5 : 0;
  return wins / (pa.length * pb.length);
}

/** Do the groups' median prices differ by at least the ratio? */
function priceMoves(groups: readonly (readonly Item[])[], ratio: number): boolean {
  const ms = groups.map(medianPrice).filter((m): m is number => m !== null);
  return ms.length >= 2 && Math.max(...ms) / Math.min(...ms) >= ratio;
}

/**
 * Axes of one model (design §7.2 steps 4 and 5): values that recur in at least minValueCount
 * listings and move the price. They come from item specifics, sizes in titles, words in titles,
 * and finally price clusters (body vs kit).
 */
function axesFor(
  list: readonly Item[],
  aliases: readonly string[],
  brand: readonly string[],
  ctx: AxisContext,
  opt: MiningOptions,
): Axes {
  const out: Axes = [];
  const taken = new Set<string>();
  const add = (axis: string, values: string[], origin: AxisOrigin) => {
    for (const value of [...values].sort()) {
      out.push({ axis, value, origin });
      taken.add(value);
    }
  };
  /** Group items by the one value they state, from their aspect or else their title. */
  const assign = (values: readonly string[], fromAspect: (it: Item) => string | null) => {
    const groups = new Map<string, Item[]>(values.map((v) => [v, []]));
    for (const it of list) {
      let v = fromAspect(it);
      if (v === null || !groups.has(v)) {
        const said = values.filter((x) => findPhrase(it.tokens, split(x)));
        v = said.length === 1 ? (said[0] as string) : null;
      }
      if (v !== null) groups.get(v)?.push(it);
    }
    return [...groups].filter(([, its]) => its.length >= opt.minValueCount);
  };

  // 1. Item specifics. Each listing's value is reduced to the words titles use ("Sapphire
  // Crystal" → "sapphire", "51 mm" → "51mm"). Aspects holding sizes in one unit are one axis.
  const aspectNames = new Map<string, string[]>();
  for (const it of list) {
    for (const n of Object.keys(it.aspects)) {
      const a = key(titleTokens(n));
      if (a && ctx.eligibleAspect(a))
        aspectNames.set(a, [...new Set([...(aspectNames.get(a) ?? []), n])]);
    }
  }
  const reducedOf = new Map<string, Map<string, string>>(); // axis → raw value → reduced value
  const counts = new Map<string, number>();
  for (const [axis, raws] of aspectNames) {
    const groups = new Map<string, Item[]>();
    for (const it of list) {
      const v = raws.map((r) => it.aspects[r]).find((x) => x !== undefined);
      if (v) groups.set(v, [...(groups.get(v) ?? []), it]);
    }
    const reduced = new Map<string, string>();
    for (const [raw, its] of groups) {
      // Package dimensions ("51 x 51 x 15 mm") describe the box, not a variant.
      if (/\d\s*x\s*\d/i.test(raw)) {
        groups.delete(raw);
        continue;
      }
      // In a field, a bare "in" after a number is inches ("3 in" is "3in").
      const vt = titleTokens(raw.replace(/(\d)\s*(in|inch|inches)\b/gi, "$1inch"));
      const share = (t: string[]) =>
        its.filter((it) => findPhrase(it.tokens, t)).length / its.length;
      let value = key(vt);
      if (vt.length > 1 && share(vt) < 0.5) {
        const best = vt
          .map((t) => ({ t, s: share([t]) }))
          .sort((a, b) => b.s - a.s || a.t.localeCompare(b.t))[0];
        if (best && best.s >= 0.5) value = best.t;
      }
      if (value) reduced.set(raw, value);
    }
    reducedOf.set(axis, reduced);
    counts.set(
      axis,
      [...groups.values()].reduce((a, b) => a + b.length, 0),
    );
  }
  const unitOfAxis = (axis: string): string | null => {
    const units = new Set(
      [...(reducedOf.get(axis)?.values() ?? [])].map((v) => unitOf(v)?.unit ?? null),
    );
    return units.size === 1 && !units.has(null) ? ([...units][0] as string) : null;
  };
  const merged = new Map<string, string[]>(); // axis name → aspect axes merged into it
  for (const axis of [...aspectNames.keys()].sort(
    (a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0),
  )) {
    const u = unitOfAxis(axis);
    const into = u ? [...merged.keys()].find((m) => unitOfAxis(m) === u) : undefined;
    if (into) merged.get(into)?.push(axis);
    else merged.set(axis, [axis]);
  }
  for (const [axis, parts] of [...merged].sort((a, b) => a[0].localeCompare(b[0]))) {
    const rawToValue = new Map<string, string>();
    for (const p of parts) for (const [raw, v] of reducedOf.get(p) ?? []) rawToValue.set(raw, v);
    const rawNames = parts.flatMap((p) => aspectNames.get(p) ?? []);
    const values = [...new Set(rawToValue.values())].filter(
      (v) => !ctx.colorWords.has(v) && !brand.includes(v),
    );
    const groups = assign(values, (it) => {
      const raw = rawNames.map((r) => it.aspects[r]).find((x) => x !== undefined);
      return raw === undefined ? null : (rawToValue.get(raw) ?? null);
    });
    if (groups.length < 2) continue;
    const ratio = unitOfAxis(parts[0] as string) ? MOVES.unit : MOVES.field;
    if (
      !priceMoves(
        groups.map(([, its]) => its),
        ratio,
      )
    )
      continue;
    add(
      axis,
      groups.map(([v]) => v),
      "ebay_field",
    );
  }

  // 2. Sizes in titles, for units no item specific covered.
  const coveredUnits = new Set(
    out.map((a) => unitOf(a.value)?.unit).filter((u): u is string => !!u),
  );
  const unitValues = new Map<string, Set<string>>();
  for (const it of list) {
    for (const t of it.tokens) {
      const u = unitOf(t)?.unit;
      if (u && !coveredUnits.has(u)) unitValues.set(u, new Set([...(unitValues.get(u) ?? []), t]));
    }
  }
  for (const [u, vals] of unitValues) {
    const groups = assign([...vals], () => null);
    const name = UNIT_DIMENSION[u] ?? u;
    if (groups.length < 2 || out.some((a) => a.axis === name)) continue;
    if (
      !priceMoves(
        groups.map(([, its]) => its),
        MOVES.unit,
      )
    )
      continue;
    add(
      name,
      groups.map(([v]) => v),
      "title",
    );
  }

  const exclude = new Set<string>([
    ...FUNCTION_WORDS,
    ...CONDITION_WORDS,
    ...ctx.accessory,
    ...ctx.colorWords,
    ...brand,
    ...aliases.flatMap(split),
    ...ctx.identityWords,
  ]);

  // 3. Hidden axes from price clusters: body vs kit.
  if (!out.some((a) => a.axis === "configuration")) {
    const found = clusterAxis({
      items: priced(list).map((i) => ({ price: i.price as number, tokens: i.tokens })),
      exclude: new Set([...exclude, ...taken]),
      minValueCount: opt.minValueCount,
    });
    const values = [found?.low, found?.high].filter((v): v is string => !!v);
    if (values.length) add("configuration", values, "price_cluster");
  }

  // 4. Words in titles that recur and move the price ("sapphire", "amoled", "solar"). Words
  // named by the same item specific share an axis; a word no item specific names is its own.
  // A word that only travels with a value already found ("mirrorless" with "body") adds nothing.
  const wordItems = new Map<string, Item[]>();
  for (const it of list) {
    for (const t of new Set(it.tokens)) {
      if (
        t.length < 3 ||
        !/^[a-z]+$/.test(t) ||
        exclude.has(t) ||
        taken.has(t) ||
        ctx.categoryWord(t)
      )
        continue;
      wordItems.set(t, [...(wordItems.get(t) ?? []), it]);
    }
  }
  const named = new Map<string, string[]>();
  const minWord = Math.max(opt.minValueCount, 4, Math.ceil(0.1 * list.length));
  for (const [word, its] of wordItems) {
    if (its.length < minWord || its.length > 0.85 * list.length) continue;
    const without = list.filter((it) => !its.includes(it));
    if (priced(without).length < opt.minValueCount || priced(its).length < opt.minValueCount)
      continue;
    if (!priceMoves([its, without], MOVES.word)) continue;
    const share = dearerShare(its, without);
    if (share < CONSISTENT && share > 1 - CONSISTENT) continue;
    if (standsInForFound(its, out)) continue;
    const name = ctx.aspectNaming(word) ?? word;
    if (out.some((a) => a.axis === name)) continue;
    named.set(name, [...(named.get(name) ?? []), word]);
  }
  for (const [name, words] of [...named].sort((a, b) => a[0].localeCompare(b[0]))) {
    add(name, words, "title");
  }

  return out;
}
