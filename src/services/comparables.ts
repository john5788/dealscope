// SPDX-License-Identifier: AGPL-3.0-or-later
// get_comparables (design §8, §9.2): for a listing, a want, or a product. When a product's live
// market has too few listings, an eBay search adds asking prices (kept 6 hours, while that market
// stays the same).
import { loadCatalog } from "../db/repo/catalog.ts";
import { getUserSettings, getUserSourceLayers } from "../db/repo/settings.ts";
import { getWant, listWants } from "../db/repo/wants.ts";
import { part } from "../db/timing.ts";
import { MIN_POINTS } from "../domain/estimate.ts";
import { failureFields, SourceBudgetExhausted } from "../sources/types.ts";
import {
  type Comparables,
  type CompCondition,
  type CompsTarget,
  comparables,
  listingPricing,
  needsEbayAsking,
  pricesKey,
  pricingData,
  pricingTargets,
  refreshAsking,
} from "./comps.ts";
import type { Env } from "./env.ts";
import { viewsFor } from "./listing-facts.ts";
import { remember } from "./remember.ts";
import { ServiceError } from "./service-error.ts";
import { budgetMessage } from "./usage.ts";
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
  return `Not enough data for a price range yet: ${plural(asks, "asking price")} and ${plural(sales, "sale")} of this product, where ${MIN_POINTS} of one kind are needed.${line} Reporting sales adds them.`;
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
      const flags = viewsFor(db, userId, [t.listingId], loadCatalog(db)).get(t.listingId)?.flags;
      if (flags?.includes("not_a_product"))
        note =
          "This listing is said to be no catalog product (a claim), so there's nothing to compare it with.";
      else if (flags?.includes("accessory"))
        note =
          "This listing reads as an accessory: the product it's for says nothing about its own price.";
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
  // Only when the live market has too few listings: then an eBay search adds to them.
  const needed = needsEbayAsking(pricingData(db, now()), tg, {
    evenIfCached: opts.refresh === true,
  });
  if (ebay && needed !== null) {
    try {
      await fetchShared(env, ebay, userId, tg);
      refreshed = true;
    } catch (err) {
      // eBay being down leaves the other sources; the answer says asking prices weren't fetched.
      logAskingFailure(env, err);
    }
  }
  // Why its prices are missing, when eBay's limit or this Dealscope's budget for it is used up.
  const usedUp =
    ebay && needed !== null && !refreshed ? budgetMessage(env.budget("ebay"), "eBay") : null;
  if (t.listingId !== undefined) {
    const p = listingPricing(db, userId, t.listingId, now());
    return {
      comparables: p?.comparables ?? null,
      offer: p?.offer ?? null,
      refreshedAsking: refreshed,
      note: [usedUp, noRangeNote(p?.comparables ?? null)].filter(Boolean).join(" ") || null,
    };
  }
  const c = comparables(db, userId, tg, now());
  if (!c) throw new ServiceError("Unknown product. Find it with the catalog search.", "not_found");
  return {
    comparables: c,
    offer: null,
    refreshedAsking: refreshed,
    note:
      [
        ebay
          ? null
          : "eBay isn't set up, so only the live listings Dealscope found give asking prices.",
        usedUp,
        noRangeNote(c),
      ]
        .filter(Boolean)
        .join(" ") || null,
  };
}

/** Once per pause, like a run's failure; a used-up limit is logged where eBay says so. */
function logAskingFailure(env: Env, err: unknown): void {
  if (!(err instanceof SourceBudgetExhausted))
    env.log?.warn("ebay failed fetching asking prices", failureFields("ebay", err));
}

/** Most eBay asking-price requests one view or one want's refresh makes: one per product. */
export const ASKING_FETCH_MAX = 10;
/** After eBay fails (down, or the request budget used up), views stop asking for this long. */
const RETRY_AFTER_MS = 10 * 60_000;
/**
 * A product eBay had nothing to add for isn't asked about again for this long, like a summary, or
 * until its live market changes: the listings eBay had may be the ones that have left it.
 */
const EMPTY_FOR_MS = 6 * 3600_000;

interface FetchState {
  inFlight: Map<string, ReturnType<typeof refreshAsking>>;
  empty: Map<string, { until: number; market: string }>;
  /** Products a refresh is fetching now or will next, and for how many refreshes. */
  loading: Map<string, number>;
  failedAt: number | null;
}
const fetchStates = new WeakMap<object, FetchState>();
function fetchState(db: object): FetchState {
  let s = fetchStates.get(db);
  if (!s) {
    s = { inFlight: new Map(), empty: new Map(), loading: new Map(), failedAt: null };
    fetchStates.set(db, s);
  }
  return s;
}

/**
 * The ZIP eBay works out a price's shipping to: this user's home, as in their searches, or null
 * when they have none or turned that off. A listing they judge has its shipping to them counted, so
 * the prices it's judged against must too.
 */
function shippingZip(env: Env, userId: number): string | null {
  const yours = getUserSourceLayers(env.db, userId).get("ebay")?.options;
  if (yours?.shipToMyZip === false) return null;
  return getUserSettings(env.db, userId).home?.zip ?? null;
}

/**
 * Fetch a product's asking prices, sharing a fetch already under way for it: views and
 * get_comparables asking at once make one eBay request, not one each.
 */
function fetchShared(
  env: Env,
  ebay: NonNullable<ReturnType<Env["ebay"]>>,
  userId: number,
  t: CompsTarget,
): ReturnType<typeof refreshAsking> {
  const st = fetchState(env.db);
  const k = pricesKey(t);
  let p = st.inFlight.get(k);
  if (!p) {
    const zip = shippingZip(env, userId);
    p = refreshAsking({ db: env.db, ebay, now: env.now, zip }, t).finally(() =>
      st.inFlight.delete(k),
    );
    st.inFlight.set(k, p);
  }
  return p;
}

/** Products whose prices are fetched at the same time (eBay answers 3 requests at once). */
const ASKING_AT_ONCE = 3;

/** The products whose eBay asking prices are being fetched now (pricesKey). */
export const loadingPrices = (env: Env): ReadonlySet<string> =>
  new Set(fetchState(env.db).loading.keys());

/** eBay, unless it failed a moment ago: then views go without for a while. */
function askable(env: Env): ReturnType<Env["ebay"]> {
  const { failedAt } = fetchState(env.db);
  if (failedAt !== null && env.now().getTime() - failedAt < RETRY_AFTER_MS) return null;
  return env.ebay();
}

/** Those of the targets that need an eBay search now, kept like the ranking beside it. */
function needing(
  env: Env,
  key: readonly unknown[],
  targets: (now: string) => readonly CompsTarget[],
): CompsTarget[] {
  const now = env.now().toISOString();
  return remember(env.db, ["asking", ...key], now, () => {
    const d = pricingData(env.db, now);
    const value = targets(now).filter((t) => needsEbayAsking(d, t) !== null);
    return { value, size: 1 };
  });
}

/** How long an assistant's call waits for eBay's asking prices; the rest arrive behind it. */
export const ASKING_WAIT_MS = 1_500;

/** Wait for a refresh, or only so long for it; it goes on either way. True when it isn't done. */
export async function waitForAsking(
  refresh: Promise<number>,
  ms: number | null = null,
): Promise<boolean> {
  if (ms === null) {
    await refresh;
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((r) => {
    timer = setTimeout(() => r(true), ms);
  });
  try {
    return await part("waiting", () => Promise.race([refresh.then(() => false), late]));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch the eBay asking prices these targets are missing (design §8.2, §12): when results are
 * shown, after a want's scheduled runs, and in find_deals. Prices under 6 hours old are kept,
 * since eBay's license allows no older (§7.7), while the product's live listings are the ones they
 * were added to. At most ASKING_FETCH_MAX requests, in the order given (most listings first). Two
 * views at once share one request per product; a product eBay has nothing for isn't asked about
 * again for 6 hours, unless its live listings change; after a failure, nothing is fetched for 10
 * minutes, and the comparables say there are no asking prices. Returns how many were fetched.
 */
export async function refreshExpiredAsking(
  env: Env,
  userId: number,
  targets: readonly CompsTarget[],
): Promise<number> {
  const ebay = targets.length ? askable(env) : null;
  if (!ebay) return 0;
  const st = fetchState(env.db);
  const nowMs = () => env.now().getTime();
  // Read again only after a fetch, when a run may have written meanwhile.
  let d = pricingData(env.db, env.now().toISOString());
  /** The live market it needs eBay's prices for, or null when it doesn't or eBay had none. */
  const needs = (t: CompsTarget): string | null => {
    const market = needsEbayAsking(d, t);
    const empty = st.empty.get(pricesKey(t));
    return empty && empty.until > nowMs() && empty.market === market ? null : market;
  };
  const todo = targets.filter((t) => needs(t) !== null).slice(0, ASKING_FETCH_MAX);
  const left = new Set(todo.map(pricesKey));
  for (const k of left) st.loading.set(k, (st.loading.get(k) ?? 0) + 1);
  const loaded = (k: string) => {
    if (!left.delete(k)) return;
    const others = (st.loading.get(k) ?? 1) - 1;
    if (others > 0) st.loading.set(k, others);
    else st.loading.delete(k);
  };
  let n = 0;
  let failed = false;
  const fetchNext = async (): Promise<void> => {
    for (let t = todo.shift(); t && !failed; t = todo.shift()) {
      const k = pricesKey(t);
      const market = needs(t);
      if (market !== null) {
        try {
          const got = await part("waiting", () => fetchShared(env, ebay, userId, t as CompsTarget));
          if (got) st.empty.delete(k);
          else st.empty.set(k, { until: nowMs() + EMPTY_FOR_MS, market });
          d = pricingData(env.db, env.now().toISOString());
          n++;
        } catch (err) {
          logAskingFailure(env, err);
          st.failedAt = nowMs();
          failed = true;
        }
      }
      loaded(k);
    }
  };
  try {
    await Promise.all(Array.from({ length: ASKING_AT_ONCE }, fetchNext));
  } finally {
    for (const k of [...left]) loaded(k);
  }
  return n;
}

/** Refresh the expired asking prices a want's listings are priced against (design §12). */
export async function refreshWantAsking(env: Env, userId: number, wantId: number): Promise<number> {
  return refreshExpiredAsking(
    env,
    userId,
    wantPricingTargets(env.db, userId, wantId, env.now().toISOString()),
  );
}

/** Before showing these listings: fetch the asking prices their products are missing. */
export async function refreshAskingForListings(
  env: Env,
  userId: number,
  listingIds: readonly number[],
): Promise<number> {
  if (!askable(env)) return 0;
  const targets = needing(env, ["listings", userId, listingIds], (now) =>
    pricingTargets(env.db, userId, listingIds, now),
  );
  return refreshExpiredAsking(env, userId, targets);
}

/** Before showing your active wants' matches (context, find_deals): their missing asking prices. */
export async function refreshAskingForWants(env: Env, userId: number): Promise<number> {
  if (!askable(env)) return 0;
  const targets = needing(env, ["wants", userId], (now) => {
    const all = new Map<string, CompsTarget>();
    for (const w of listWants(env.db, userId).filter((x) => x.status === "active")) {
      for (const t of wantPricingTargets(env.db, userId, w.id, now)) {
        const k = pricesKey(t);
        if (!all.has(k)) all.set(k, t);
      }
    }
    return [...all.values()];
  });
  return refreshExpiredAsking(env, userId, targets);
}
