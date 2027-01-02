// SPDX-License-Identifier: AGPL-3.0-or-later
// get_comparables (design §8, §9.2): for a listing, a want, or a product. When a product's live
// market has too few listings, an eBay search adds asking prices (kept 6 hours, while that market
// stays the same).
import { loadCatalog } from "../db/repo/catalog.ts";
import { getUserSettings, getUserSourceLayers } from "../db/repo/settings.ts";
import { getWant, listWants } from "../db/repo/wants.ts";
import { part, unmeasured } from "../db/timing.ts";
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
  type SearchedAsking,
  saveAsking,
  searchAsking,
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
  const needs = needsEbayAsking(pricingData(db, now()), tg, {
    evenIfCached: opts.refresh === true,
  });
  // Prices that are only getting old are replaced behind the answer, unless a refresh was asked for.
  const needed = needs === "now" || (needs !== null && opts.refresh === true);
  if (ebay && needed) {
    try {
      // In use as soon as it's in, even when it was asked for along with others.
      saveAsking(db, [await startAsking(env, ebay, userId, [tg]).asked(tg)], now());
      refreshed = true;
    } catch {
      // eBay being down leaves the other sources; the answer says asking prices weren't fetched.
    }
  } else if (ebay && needs === "behind" && askable(env)) startAsking(env, ebay, userId, [tg]);
  // Why its prices are missing, when eBay's limit or this Dealscope's budget for it is used up.
  const usedUp = ebay && needed && !refreshed ? budgetMessage(env.budget("ebay"), "eBay") : null;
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
interface FetchState {
  /** Products eBay is being asked about, or will be next. */
  inFlight: Map<string, Asking>;
  /** Products whose prices are on their way, and for how many refreshes. */
  loading: Map<string, number>;
  failedAt: number | null;
}
interface Asking {
  /** What eBay answered. */
  asked: Promise<SearchedAsking | null>;
  /** Once it's in use, with the others asked for at the same time; never rejects. */
  saved: Promise<unknown>;
}
const fetchStates = new WeakMap<object, FetchState>();
function fetchState(db: object): FetchState {
  let s = fetchStates.get(db);
  if (!s) {
    s = { inFlight: new Map(), loading: new Map(), failedAt: null };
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

/** Products whose prices are fetched at the same time (eBay answers 3 requests at once). */
const ASKING_AT_ONCE = 3;

/**
 * Ask eBay for these products' prices, a few at a time, and put them all to use together once the last
 * is in, so what they change is ranked again once. A product already being asked about isn't asked
 * about twice: views and get_comparables at once share one search. After a failure the rest aren't
 * asked, and what came before it is used.
 */
function startAsking(
  env: Env,
  ebay: NonNullable<ReturnType<Env["ebay"]>>,
  userId: number,
  targets: readonly CompsTarget[],
): { asked: (t: CompsTarget) => Promise<SearchedAsking | null>; saved: Promise<number> } {
  const st = fetchState(env.db);
  const zip = shippingZip(env, userId);
  const keys = targets.map(pricesKey);
  const shared = keys.flatMap((k) => st.inFlight.get(k)?.saved ?? []);
  const own = targets
    .filter((t) => !st.inFlight.has(pricesKey(t)))
    .map((t) => ({ t, k: pricesKey(t), ...Promise.withResolvers<SearchedAsking | null>() }));
  for (const k of keys) st.loading.set(k, (st.loading.get(k) ?? 0) + 1);
  const got: (SearchedAsking | null)[] = [];
  const todo = [...own];
  const next = async (): Promise<void> => {
    for (let a = todo.shift(); a; a = todo.shift()) {
      try {
        const found = await searchAsking({ db: env.db, ebay, now: env.now, zip }, a.t);
        got.push(found);
        a.resolve(found);
      } catch (err) {
        logAskingFailure(env, err);
        st.failedAt = env.now().getTime();
        for (const x of [a, ...todo.splice(0)]) x.reject(err);
      }
    }
  };
  const work = async (): Promise<number> => {
    try {
      await Promise.all([...shared, ...Array.from({ length: ASKING_AT_ONCE }, next)]);
      if (got.length) saveAsking(env.db, got, env.now().toISOString());
    } finally {
      for (const { k } of own) st.inFlight.delete(k);
      for (const k of keys) {
        const others = (st.loading.get(k) ?? 1) - 1;
        if (others > 0) st.loading.set(k, others);
        else st.loading.delete(k);
      }
    }
    return got.length + shared.length;
  };
  // Registered before the work starts: it can end at once.
  const saved = Promise.resolve().then(work);
  const quiet = saved.catch((err: unknown) =>
    env.log?.warn("putting eBay's asking prices to use failed", { error: String(err) }),
  );
  for (const { k, promise } of own) {
    promise.catch(() => {});
    st.inFlight.set(k, { asked: promise, saved: quiet });
  }
  return { asked: async (t) => (await st.inFlight.get(pricesKey(t))?.asked) ?? null, saved };
}

/** The products whose eBay asking prices are being fetched now (pricesKey). */
export const loadingPrices = (env: Env): ReadonlySet<string> =>
  new Set(fetchState(env.db).loading.keys());

/** Once the prices being fetched now are in use, or failed. */
export const askingDone = (env: Env): Promise<unknown> =>
  Promise.all([...fetchState(env.db).inFlight.values()].map((a) => a.saved));

/** eBay, unless it failed a moment ago: then views go without for a while. */
function askable(env: Env): ReturnType<Env["ebay"]> {
  const { failedAt } = fetchState(env.db);
  if (failedAt !== null && env.now().getTime() - failedAt < RETRY_AFTER_MS) return null;
  return env.ebay();
}

/** Which products a view needs eBay asked about: before it's shown, and behind it. */
interface AskingPlan {
  now: CompsTarget[];
  behind: CompsTarget[];
}

/** That, for these targets (most listings first), kept like the ranking beside it. */
function needing(
  env: Env,
  key: readonly unknown[],
  targets: (now: string) => readonly CompsTarget[],
  renewMs = 0,
): AskingPlan {
  const now = env.now().toISOString();
  const work = () => ({ value: planAsking(env, targets(now)), size: 1 });
  return remember(env.db, ["asking", ...key], now, work, { renewMs });
}

/**
 * At most ASKING_FETCH_MAX searches a view. It waits only for products with no eBay prices at all, and
 * only for the ones most of its listings are: one more product with two listings isn't worth a wait
 * each time it's looked at.
 */
function planAsking(env: Env, targets: readonly CompsTarget[]): AskingPlan {
  const d = pricingData(env.db, env.now().toISOString());
  const needs = targets
    .map((t, i) => ({ t, needs: needsEbayAsking(d, t), i }))
    .filter((x) => x.needs);
  const first = needs.filter((x) => x.needs === "now" && x.i < ASKING_FETCH_MAX);
  const rest = needs.filter((x) => !first.includes(x)).slice(0, ASKING_FETCH_MAX - first.length);
  return { now: first.map((x) => x.t), behind: rest.map((x) => x.t) };
}

/** How long an assistant's call waits for eBay's asking prices; the rest arrive behind it. */
export const ASKING_WAIT_MS = 1_500;

export interface AskingRefresh {
  /** Products fetched before it was done. */
  fetched: number;
  /** More are on their way, behind the answer. */
  behind: boolean;
}

/** Wait for a refresh, or only so long for it; it goes on either way. True when more prices come. */
export async function waitForAsking(
  refresh: Promise<AskingRefresh>,
  ms: number | null = null,
): Promise<boolean> {
  if (ms === null) return (await refresh).behind;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((r) => {
    timer = setTimeout(() => r(true), ms);
  });
  try {
    return await part("waiting", () => Promise.race([refresh.then((r) => r.behind), late]));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch the eBay asking prices a view is missing (design §8.2, §12): when results are shown, after a
 * want's scheduled runs, and in find_deals. What eBay answered is used for 6 hours, since its license
 * allows no longer (§7.7), and added to the product's live listings as they are. After 5 hours it's
 * fetched again behind the answer, so a view doesn't have to wait for it an hour later. At most
 * ASKING_FETCH_MAX products. After a failure nothing is fetched for 10 minutes, and the comparables
 * say there are no asking prices.
 */
async function refreshAskingFor(
  env: Env,
  userId: number,
  plan: AskingPlan,
  opts: { all?: boolean } = {},
): Promise<AskingRefresh> {
  const ebay = plan.now.length || plan.behind.length ? askable(env) : null;
  if (!ebay) return { fetched: 0, behind: false };
  // The plan is kept for a while, and a search that found nothing doesn't end it.
  const still = (ts: readonly CompsTarget[]) => {
    const d = pricingData(env.db, env.now().toISOString());
    return ts.filter((t) => needsEbayAsking(d, t) !== null);
  };
  const now = still(plan.now);
  const fetched = now.length
    ? await part("waiting", () => startAsking(env, ebay, userId, now).saved)
    : 0;
  // Looked at again: another view may have fetched some meanwhile.
  const behind = still(plan.behind);
  if (!behind.length || !askable(env)) return { fetched, behind: false };
  const rest = unmeasured(() => startAsking(env, ebay, userId, behind).saved);
  if (opts.all) return { fetched: fetched + (await rest), behind: false };
  rest.catch(() => {});
  return { fetched, behind: true };
}

/** Refresh the expired asking prices a want's listings are priced against (design §12). */
export async function refreshWantAsking(
  env: Env,
  userId: number,
  wantId: number,
): Promise<AskingRefresh> {
  const targets = wantPricingTargets(env.db, userId, wantId, env.now().toISOString());
  return refreshAskingFor(env, userId, planAsking(env, targets));
}

/** Before showing these listings: fetch the asking prices their products are missing. */
export async function refreshAskingForListings(
  env: Env,
  userId: number,
  listingIds: readonly number[],
): Promise<AskingRefresh> {
  if (!askable(env)) return { fetched: 0, behind: false };
  const plan = needing(env, ["listings", userId, listingIds], (now) =>
    pricingTargets(env.db, userId, listingIds, now),
  );
  return refreshAskingFor(env, userId, plan);
}

/** What your active wants' matches need eBay asked about, kept for the next call (renewMs: remember.ts). */
export function planWantsAsking(env: Env, userId: number, renewMs = 0): AskingPlan {
  const wanted = (now: string) => {
    const all = new Map<string, CompsTarget>();
    for (const w of listWants(env.db, userId).filter((x) => x.status === "active")) {
      for (const t of wantPricingTargets(env.db, userId, w.id, now)) {
        const k = pricesKey(t);
        if (!all.has(k)) all.set(k, t);
      }
    }
    return [...all.values()];
  };
  return needing(env, ["wants", userId], wanted, renewMs);
}

/**
 * Before showing your active wants' matches (context, find_deals): their missing asking prices. With
 * all, it waits for the ones fetched behind too.
 */
export async function refreshAskingForWants(
  env: Env,
  userId: number,
  opts: { all?: boolean } = {},
): Promise<AskingRefresh> {
  if (!askable(env)) return { fetched: 0, behind: false };
  return refreshAskingFor(env, userId, planWantsAsking(env, userId), opts);
}
