// SPDX-License-Identifier: AGPL-3.0-or-later
// Effective settings for one source, merged from three layers (design §6.3):
//   1. owner (instance): whether the source is on, and limits
//   2. user defaults (Settings → Sources)
//   3. per search or want overrides (params_json)
// One pure function; each source supplies its own options parser (its Zod schema), and may
// supply a limiter for options the owner caps (e.g. Craigslist regions).
import { z } from "zod";
import type { SearchLocation } from "./location.ts";
import type { Place } from "./places.ts";

export const CONDITION_FILTERS = ["any", "new", "used"] as const;
export type ConditionFilter = (typeof CONDITION_FILTERS)[number];

export const DEFAULT_RADIUS_MILES = 25;
const MIN_RADIUS = 1;
const MAX_RADIUS = 500;

/** A resolved place as stored (design §6.3): never typed in by users as coordinates. */
export const PlaceSchema: z.ZodType<Place> = z
  .object({
    label: z.string().min(1),
    city: z.string(),
    state: z.string(),
    zip: z.string().nullable(),
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  })
  .strict();

const price = z.number().min(0);

/** One settings layer for one source: user defaults, or a search's or want's override. */
export const SourceLayerSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** A different location from home; null clears it. */
    place: PlaceSchema.nullable().optional(),
    radiusMiles: z.number().positive().optional(),
    priceMin: price.optional(),
    priceMax: price.optional(),
    maxPages: z.number().int().min(1).optional(),
    /** The source's own options, merged key by key; the source's schema validates them. */
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type SourceLayer = z.infer<typeof SourceLayerSchema>;

/**
 * user_source_settings.settings_json: a layer whose enabled flag lives in its own column. Your
 * location, radius and pages per run are your settings for every source, so a source's defaults
 * have none; a search can still override them for one source.
 */
export const UserSourceLayerSchema = SourceLayerSchema.omit({
  enabled: true,
  place: true,
  radiusMiles: true,
  maxPages: true,
});

/**
 * searches.params_json and wants.params_json: a price range and condition for every source, plus
 * per-source overrides, which win over the shared values.
 */
export const SearchParamsSchema = z
  .object({
    priceMin: price.optional(),
    priceMax: price.optional(),
    condition: z.enum(CONDITION_FILTERS).optional(),
    sources: z.record(z.string(), SourceLayerSchema).optional(),
  })
  .strict();
export type SearchParams = z.infer<typeof SearchParamsSchema>;

/** The override layer one source gets from a search's params. */
export function overrideFor(params: SearchParams, source: string): SourceLayer {
  const shared: SourceLayer = {};
  if (params.priceMin !== undefined) shared.priceMin = params.priceMin;
  if (params.priceMax !== undefined) shared.priceMax = params.priceMax;
  return { ...shared, ...(params.sources?.[source] ?? {}) };
}

export interface MergeInput<S> {
  owner: { enabled: boolean; maxPages: number };
  home: Place | null;
  homeRadiusMiles: number | null;
  user?: Omit<SourceLayer, "place" | "radiusMiles" | "maxPages"> | undefined;
  /** The user's pages per run for every source. */
  defaultMaxPages?: number | null | undefined;
  /** The search's condition filter, for every source; sources have no condition of their own. */
  condition?: ConditionFilter | undefined;
  override?: SourceLayer | undefined;
  /** The source's settings schema parse: fills defaults, rejects unknown or invalid options. */
  parseOptions: (raw: Record<string, unknown>) => S;
  limitOptions?: (options: S) => { options: S; notes: string[] };
}

export interface EffectiveSourceSettings<S> {
  enabled: boolean;
  location: SearchLocation | null;
  priceMin?: number;
  priceMax?: number;
  condition: ConditionFilter;
  maxPages: number;
  options: S;
  /** Why something differs from what was asked, e.g. a limit the owner set. */
  notes: string[];
}

function pick<K extends keyof SourceLayer>(
  key: K,
  ...layers: (SourceLayer | undefined)[]
): SourceLayer[K] | undefined {
  for (const layer of layers) {
    if (layer && layer[key] !== undefined) return layer[key];
  }
  return undefined;
}

/** Where a source searches from and how far: the search's own place and radius, else your home's. */
export function searchLocation(
  home: Place | null,
  homeRadiusMiles: number | null,
  override: SourceLayer | undefined,
): SearchLocation | null {
  const place = override?.place !== undefined ? override.place : home;
  const requested = override?.radiusMiles ?? homeRadiusMiles ?? DEFAULT_RADIUS_MILES;
  const radiusMiles = Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, requested));
  return place ? { ...place, radiusMiles } : null;
}

export function mergeSourceSettings<S>(input: MergeInput<S>): EffectiveSourceSettings<S> {
  const { owner, user, override } = input;
  const notes: string[] = [];

  const wanted = pick("enabled", override, user) ?? true;
  if (!owner.enabled) notes.push("turned off by the owner");
  const enabled = owner.enabled && wanted;

  const location = searchLocation(input.home, input.homeRadiusMiles, override);

  const askedPages = override?.maxPages ?? input.defaultMaxPages ?? owner.maxPages;
  const maxPages = Math.max(1, Math.min(askedPages, owner.maxPages));
  if (askedPages > owner.maxPages) notes.push(`pages limited to ${owner.maxPages} by the owner`);

  let options = input.parseOptions({ ...(user?.options ?? {}), ...(override?.options ?? {}) });
  if (input.limitOptions) {
    const limited = input.limitOptions(options);
    options = limited.options;
    notes.push(...limited.notes);
  }

  const out: EffectiveSourceSettings<S> = {
    enabled,
    location,
    condition: input.condition ?? "any",
    maxPages,
    options,
    notes,
  };
  const priceMin = pick("priceMin", override, user);
  const priceMax = pick("priceMax", override, user);
  if (priceMin !== undefined) out.priceMin = priceMin;
  if (priceMax !== undefined) out.priceMax = priceMax;
  return out;
}
