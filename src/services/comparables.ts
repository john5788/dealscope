// SPDX-License-Identifier: AGPL-3.0-or-later
// get_comparables (design §8, §9.2): for a listing, a want, or a product. Live eBay
// asking prices are fetched when the 6-hour summary is missing and eBay is set up.
import { getAsking } from "../db/repo/comps.ts";
import { getWant } from "../db/repo/wants.ts";
import { MIN_POINTS } from "../domain/estimate.ts";
import {
  type Comparables,
  type CompCondition,
  comparables,
  listingPricing,
  refreshAsking,
} from "./comps.ts";
import type { Env } from "./env.ts";
import { ServiceError } from "./service-error.ts";
import { wantPricingTargets } from "./wants.ts";

export interface ComparablesTarget {
  listingId?: number | undefined;
  wantId?: number | undefined;
  modelId?: number | undefined;
  condition?: CompCondition | undefined;
}

export interface ComparablesView {
  comparables: Comparables | null;
  /** Only for a listing: the suggested offer and what else bears on its price. */
  offer: { offer: number; reason: string } | null;
  /** Whether live eBay asking prices were fetched for this answer. */
  refreshedAsking: boolean;
  note: string | null;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * Why there's no range yet (design §8.1): what there is, and what it takes. The line fallback uses
 * real sales only, never the other products' asking prices.
 */
function noRangeNote(c: Comparables | null): string | null {
  if (!c || c.range) return null;
  const asks = c.asking?.summary.count ?? 0;
  const sales = c.sales.local + c.sales.reported;
  const line = c.line
    ? ` The ${c.line.name} line's real sales stand in when a product has too few, and there aren't ${MIN_POINTS} of those either.`
    : "";
  return `Not enough data for a price range yet: ${plural(asks, "eBay asking price")} and ${plural(sales, "sale")} of this product, where ${MIN_POINTS} of one kind are needed.${line} Reporting sales adds them.`;
}

export async function comparablesFor(
  env: Env,
  userId: number,
  t: ComparablesTarget,
  opts: { refresh?: boolean } = {},
): Promise<ComparablesView> {
  const given = [t.listingId, t.wantId, t.modelId].filter((x) => x !== undefined).length;
  if (given !== 1) throw new ServiceError("Give one of listingId, wantId, or modelId.");
  const now = () => env.now().toISOString();
  const { db } = env;

  let note: string | null = null;
  const target = (): { modelId: number; condition: CompCondition } | null => {
    if (t.listingId !== undefined) {
      const p = listingPricing(db, userId, t.listingId, now());
      if (!p) throw new ServiceError("No such listing.", "not_found");
      return p.comparables?.target ?? null;
    }
    if (t.wantId !== undefined) {
      const w = getWant(db, userId, t.wantId);
      if (!w) throw new ServiceError("No such want.", "not_found");
      const [only, ...more] = w.productIds;
      if (only === undefined || more.length) {
        note =
          w.productIds.length || w.line
            ? "This want covers several products, so it has no single price. Ask for each product, or for a listing."
            : null;
        return null;
      }
      return { modelId: only, condition: w.condition === "new" ? "new" : "used" };
    }
    return { modelId: t.modelId as number, condition: t.condition ?? "used" };
  };

  const tg = target();
  if (!tg) {
    return {
      comparables: null,
      offer: null,
      refreshedAsking: false,
      note:
        note ??
        "The catalog doesn't know this product yet, or which of several it is, so there's nothing to compare with.",
    };
  }
  let refreshed = false;
  const ebay = env.ebay();
  if (ebay && (opts.refresh || !getAsking(db, tg.modelId, tg.condition, now()))) {
    try {
      await refreshAsking({ db, ebay, now: env.now }, tg);
      refreshed = true;
    } catch {
      // eBay being down leaves the other sources; the answer says asking prices weren't fetched.
    }
  }
  if (t.listingId !== undefined) {
    const p = listingPricing(db, userId, t.listingId, now());
    return {
      comparables: p?.comparables ?? null,
      offer: p?.offer ?? null,
      refreshedAsking: refreshed,
      note: noRangeNote(p?.comparables ?? null),
    };
  }
  const c = comparables(db, userId, tg, now());
  if (!c) throw new ServiceError("Unknown product. Find it with the catalog search.", "not_found");
  return {
    comparables: c,
    offer: null,
    refreshedAsking: refreshed,
    note:
      [ebay ? null : "eBay isn't set up, so there are no live asking prices.", noRangeNote(c)]
        .filter(Boolean)
        .join(" ") || null,
  };
}

/** Most eBay asking-price requests one want's refresh makes: each product is one request. */
export const WANT_ASKING_MAX = 10;

/**
 * Refresh the expired eBay asking prices a want's listings are priced against (design §12): its
 * products, then its matches' products, most listings first, at most WANT_ASKING_MAX at a time.
 * Prices under 6 hours old are kept. Returns how many products were refreshed. Throws when eBay
 * fails, leaving the rest for next time.
 */
export async function refreshWantAsking(env: Env, userId: number, wantId: number): Promise<number> {
  const ebay = env.ebay();
  if (!ebay) return 0;
  let n = 0;
  for (const t of wantPricingTargets(env.db, userId, wantId)) {
    if (n >= WANT_ASKING_MAX) break;
    if (getAsking(env.db, t.modelId, t.condition, env.now().toISOString())) continue;
    await refreshAsking({ db: env.db, ebay, now: env.now }, t);
    n++;
  }
  return n;
}
