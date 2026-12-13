// SPDX-License-Identifier: AGPL-3.0-or-later
// Effective settings for one source, merged from three layers (design §6.3):
//   1. owner (instance): whether the source is on, and limits
//   2. user defaults (Settings → Sources)
//   3. per search or want overrides (params_json)
// One pure function; each source supplies its own options parser (its Zod schema), and may
// supply a limiter for options the owner caps (e.g. Craigslist regions).
import type { SearchLocation } from "./location.ts";
import type { Place } from "./places.ts";

export type ConditionFilter = "any" | "new" | "used";

export const DEFAULT_RADIUS_MILES = 25;
const MIN_RADIUS = 1;
const MAX_RADIUS = 500;

export interface SourceLayer {
  enabled?: boolean;
  /** A different location from home; null clears it. */
  place?: Place | null;
  radiusMiles?: number;
  priceMin?: number;
  priceMax?: number;
  condition?: ConditionFilter;
  maxPages?: number;
  /** The source's own options, merged key by key. */
  options?: Record<string, unknown>;
}

export interface MergeInput<S> {
  owner: { enabled: boolean; maxPages: number };
  home: Place | null;
  homeRadiusMiles: number | null;
  user?: SourceLayer | undefined;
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

export function mergeSourceSettings<S>(input: MergeInput<S>): EffectiveSourceSettings<S> {
  const { owner, user, override } = input;
  const notes: string[] = [];

  const wanted = pick("enabled", override, user) ?? true;
  if (!owner.enabled) notes.push("turned off by the owner");
  const enabled = owner.enabled && wanted;

  const place =
    override?.place !== undefined
      ? override.place
      : user?.place !== undefined
        ? user.place
        : input.home;
  const requested =
    pick("radiusMiles", override, user) ?? input.homeRadiusMiles ?? DEFAULT_RADIUS_MILES;
  const radiusMiles = Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, requested));
  const location = place ? { ...place, radiusMiles } : null;

  const askedPages = pick("maxPages", override, user) ?? owner.maxPages;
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
    condition: pick("condition", override, user) ?? "any",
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
