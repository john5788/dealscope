// SPDX-License-Identifier: AGPL-3.0-or-later
// eBay through the official Browse API (design §6.2, §7.7, §8; reference notes §5).
// Production keys only: sandbox keys are refused. Never store seller data: summaries are built
// from a whitelist, so seller fields never reach listings, raw JSON, comps or catalog samples.
// Also provides asking-price comps and catalog samples (item specifics, MPN, category).
import { load } from "cheerio/slim";
import { z } from "zod";
import { EBAY_MARKETPLACE_LABELS, EBAY_MARKETPLACES } from "../domain/ebay-marketplaces.ts";
import { parsePrice } from "../domain/text.ts";
import {
  type Availability,
  type ConditionFilter,
  type ListingCondition,
  type ListingDetails,
  type ListingRef,
  type RawListing,
  type Source,
  SourceBudgetExhausted,
  type SourceContext,
  SourceError,
  SourceNotConfigured,
  type SourcePage,
  type SourceQuery,
} from "./types.ts";

const API = "https://api.ebay.com";
const MAX_LIMIT = 200;

export const ebaySettings = z
  .object({
    marketplaces: z.array(z.enum(EBAY_MARKETPLACES)).min(1).default(["EBAY_US"]).meta({
      label: "eBay sites",
      applies: "site",
      description: "Each extra site is another request per run.",
      choiceLabels: EBAY_MARKETPLACE_LABELS,
    }),
    sort: z
      .enum(["best_match", "price", "newlyListed", "endingSoonest"])
      .default("best_match")
      .meta({
        label: "Sort",
        applies: "site",
        choiceLabels: {
          best_match: "Best match",
          price: "Lowest price first",
          newlyListed: "Newly listed",
          endingSoonest: "Ending soonest",
        },
      }),
    // All three by default; that leaves out only classified ads.
    buyingOptions: z
      .array(z.enum(["FIXED_PRICE", "BEST_OFFER", "AUCTION"]))
      .default(["FIXED_PRICE", "BEST_OFFER", "AUCTION"])
      .meta({
        label: "Buying options",
        applies: "site",
        choiceLabels: { FIXED_PRICE: "Buy It Now", BEST_OFFER: "Best Offer", AUCTION: "Auction" },
      }),
    itemLocationCountry: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .nullable()
      .default("US")
      .meta({ label: "Item location country", applies: "site" }),
    freeShippingOnly: z
      .boolean()
      .default(false)
      .meta({ label: "Free shipping only", applies: "site", offLabel: "Any" }),
    maxShipping: z
      .number()
      .min(0)
      .nullable()
      .default(null)
      .meta({ label: "Maximum shipping cost", applies: "site" }),
    localPickup: z
      .boolean()
      .default(false)
      .meta({ label: "Local pickup within my radius", applies: "site", offLabel: "Any" }),
    returnsAccepted: z
      .boolean()
      .default(false)
      .meta({ label: "Returns accepted", applies: "site", offLabel: "Any" }),
    categoryIds: z.array(z.string().regex(/^\d+$/)).default([]).meta({
      label: "eBay category ids",
      description: "The number in a category page's address, e.g. 178893 for Smart Watches.",
      applies: "site",
      perSearch: true,
    }),
    shipToMyZip: z
      .boolean()
      .default(true)
      .meta({ label: "Calculate shipping to my ZIP", applies: "site" }),
  })
  .strict();

export type EbaySettings = z.infer<typeof ebaySettings>;

// ---------------------------------------------------------------- app token

const tokens = new Map<string, { token: string; expiresAt: number }>();

/** For tests: forget cached app tokens. */
export function resetEbayTokenCache(): void {
  tokens.clear();
}

function keys(ctx: SourceContext) {
  const k = ctx.env.ebay;
  if (!k?.clientId || !k.clientSecret)
    throw new SourceNotConfigured("ebay: production API keys are not set");
  if (isSandboxKey(k.clientId))
    throw new SourceNotConfigured("ebay: sandbox keys are not supported");
  return k;
}

function isSandboxKey(clientId: string): boolean {
  return /-SBX-/i.test(clientId);
}

/** Token requests going now: requests sent at once share one. */
const tokenRequests = new Map<string, Promise<string>>();

async function appToken(ctx: SourceContext): Promise<string> {
  const k = keys(ctx);
  const cached = tokens.get(k.clientId);
  if (cached && Date.now() < cached.expiresAt) return cached.token;
  let asked = tokenRequests.get(k.clientId);
  if (!asked) {
    asked = newToken(ctx, k).finally(() => tokenRequests.delete(k.clientId));
    tokenRequests.set(k.clientId, asked);
  }
  return asked;
}

async function newToken(ctx: SourceContext, k: ReturnType<typeof keys>): Promise<string> {
  const res = await ctx.http.request({
    url: `${API}/identity/v1/oauth2/token`,
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${k.clientId}:${k.clientSecret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      scope: "https://api.ebay.com/oauth/api_scope",
    }).toString(),
  });
  if (res.status === 400 || res.status === 401) {
    throw new SourceNotConfigured(`ebay: the API keys were rejected (HTTP ${res.status})`);
  }
  if (res.status !== 200) throw new SourceError(`ebay: token request returned HTTP ${res.status}`);
  const body = JSON.parse(res.text) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new SourceError("ebay: token response had no access_token");
  const lifetime = Math.max((body.expires_in ?? 7200) - 300, 60);
  tokens.set(k.clientId, { token: body.access_token, expiresAt: Date.now() + lifetime * 1000 });
  return body.access_token;
}

/** The owner's cap on eBay sites (design §6.3): only allowed ones are searched, at least one. */
export function limitMarketplaces(allowed: readonly string[]) {
  return (o: EbaySettings): { options: EbaySettings; notes: string[] } => {
    const kept = o.marketplaces.filter((m) => allowed.includes(m));
    if (kept.length === o.marketplaces.length) return { options: o, notes: [] };
    const fallback = EBAY_MARKETPLACES.filter((m) => allowed.includes(m)).slice(0, 1);
    return {
      options: { ...o, marketplaces: kept.length ? kept : fallback },
      notes: ["some eBay sites aren't allowed by the owner and were left out"],
    };
  };
}

async function apiGet(
  ctx: SourceContext,
  marketplace: string,
  url: string,
  extraHeaders: Record<string, string> = {},
) {
  const token = await appToken(ctx);
  const res = await ctx.http.request({
    url,
    headers: {
      Authorization: `Bearer ${token}`,
      "X-EBAY-C-MARKETPLACE-ID": marketplace,
      Accept: "application/json",
      ...extraHeaders,
    },
    returns429: true,
  });
  if (res.status !== 429) return res;
  const until = await limitResetsAt(ctx, token);
  if (!until) throw apiError(res, "request");
  ctx.usedUpUntil?.(until);
  throw new SourceBudgetExhausted(`ebay: ${EBAY_USED_UP}; it resets at ${until}`);
}

/** Whoever used it: the limit is the API keys', shared with anything else that uses them. */
const EBAY_USED_UP = "eBay's daily limit for these API keys is used up";
/** When eBay doesn't say how its limit stands, it's asked again after this long. */
const ASK_AGAIN_MS = 3600_000;

/**
 * After a 429: when the Browse API's daily limit resets, or null when some is left and it was only
 * a burst. eBay's Analytics API says (it doesn't count against that limit).
 */
async function limitResetsAt(ctx: SourceContext, token: string): Promise<string | null> {
  const unknown = new Date(Date.now() + ASK_AGAIN_MS).toISOString();
  try {
    const res = await ctx.http.request({
      url: `${API}/developer/analytics/v1_beta/rate_limit/?api_name=browse&api_context=buy`,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      returns429: true,
    });
    if (res.status !== 200) return unknown;
    const list = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => obj(x) ?? {});
    const rates = list(obj(JSON.parse(res.text))?.rateLimits)
      .flatMap((api) => list(api.resources))
      .filter((r) => r.name === "buy.browse")
      .flatMap((r) => list(r.rates));
    if (rates.length === 0) return unknown;
    const out = rates.filter((r) => Number(r.remaining) <= 0);
    if (out.length === 0) return null;
    const resets = Math.max(...out.map((r) => Date.parse(String(r.reset))));
    return resets > Date.now() ? new Date(resets).toISOString() : unknown;
  } catch {
    return unknown;
  }
}

function apiError(res: { status: number; text: string }, what: string): SourceError {
  let message = "";
  try {
    message =
      (JSON.parse(res.text) as { errors?: { message?: string }[] }).errors?.[0]?.message ?? "";
  } catch {
    // not JSON
  }
  return new SourceError(
    `ebay: ${what} returned HTTP ${res.status}${message ? `: ${message}` : ""}`,
  );
}

// ---------------------------------------------------------------- mapping

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const amount = (v: unknown): number | null => parsePrice(obj(v)?.value ?? null);

/**
 * eBay's condition ids for a search. New is new; everything else is used: open box, new with
 * defects, refurbished, pre-owned grades, and for parts.
 */
const NEW_ID = 1000;
const USED_IDS = [
  1500, 1750, 2000, 2010, 2020, 2030, 2500, 2750, 2990, 3000, 3010, 4000, 5000, 6000, 7000,
];

/**
 * Certified, excellent, very good and good refurbished, and seller refurbished. The other ids below
 * 3000 are used: 2750 is "Like New", or "Graded" for a card or coin, and 2990 "Pre-owned -
 * Excellent".
 */
const REFURBISHED_IDS: ReadonlySet<number> = new Set([2000, 2010, 2020, 2030, 2500]);

export function conditionFrom(conditionId: unknown, text: unknown): ListingCondition {
  const id = Number(conditionId);
  if (id === 1000) return "new";
  if (id === 1500 || id === 1750) return "open_box";
  if (REFURBISHED_IDS.has(id)) return "refurbished";
  if (id >= 2000 && id < 7000) return "used";
  if (id === 7000) return "for_parts";
  const t = String(text ?? "").toLowerCase();
  if (t.includes("certified") || t.includes("refurb")) return "refurbished";
  if (t.includes("open")) return "open_box";
  if (t.includes("parts")) return "for_parts";
  if (t.includes("used") || t.includes("pre-owned") || t.includes("like new")) return "used";
  if (t.includes("new")) return "new";
  return "unknown";
}

function locationOf(v: unknown): string | null {
  const l = obj(v);
  const city = str(l?.city);
  const state = str(l?.stateOrProvince);
  return city && state ? `${city}, ${state}` : null;
}

function shippingOf(item: Json): number | null {
  const options = Array.isArray(item.shippingOptions) ? item.shippingOptions : [];
  return amount(obj(options[0])?.shippingCost);
}

/** Only these fields are kept from an item summary: nothing about the seller. */
function safeRaw(item: Json): Json {
  const l = obj(item.itemLocation);
  return {
    itemId: item.itemId,
    legacyItemId: item.legacyItemId,
    title: item.title,
    price: item.price,
    condition: item.condition,
    conditionId: item.conditionId,
    buyingOptions: item.buyingOptions,
    currentBidPrice: item.currentBidPrice,
    bidCount: item.bidCount,
    categories: item.categories,
    shippingOptions: item.shippingOptions,
    itemLocation: l
      ? { city: l.city, stateOrProvince: l.stateOrProvince, country: l.country }
      : undefined,
    itemCreationDate: item.itemCreationDate,
    itemEndDate: item.itemEndDate,
  };
}

/**
 * A listing's address without what eBay adds about the search that found it, which is most of its
 * length. `var` stays: it picks the size or color, in a listing that has several.
 */
function listingUrl(given: string | undefined): string | null {
  if (!given?.startsWith("https://") || !URL.canParse(given)) return null;
  const u = new URL(given);
  const variation = u.searchParams.get("var");
  return `${u.origin}${u.pathname}${variation ? `?var=${encodeURIComponent(variation)}` : ""}`;
}

function toListing(item: Json): RawListing | null {
  const id = str(item.itemId);
  const title = str(item.title);
  const url = listingUrl(str(item.itemWebUrl));
  if (!id || !title || !url) return null;
  const image = str(obj(item.image)?.imageUrl);
  const listing: RawListing = {
    sourceListingId: id,
    url,
    title,
    // An auction without Buy It Now may give only its current bid.
    price: amount(item.price) ?? amount(item.currentBidPrice),
    shipping: shippingOf(item),
    currency: str(obj(item.price)?.currency) ?? "USD",
    imageUrl: image?.startsWith("https://") ? image : null,
    location: locationOf(item.itemLocation),
    condition: conditionFrom(item.conditionId, item.condition),
    seller: null, // never stored for eBay (design §7.7)
    delivery: ["shipping"],
    raw: safeRaw(item),
  };
  const category = str(
    obj(Array.isArray(item.categories) ? item.categories[0] : undefined)?.categoryId,
  );
  if (category) listing.category = category;
  return listing;
}

function htmlToText(html: string): string {
  const spaced = html.replace(/<\/(p|div|li|h[1-6]|tr)>|<br\s*\/?>/gi, " ");
  const $ = load(spaced);
  // A store's template carries its styling along, which reads as text.
  $("style, script, noscript, template").remove();
  return $.root().text().replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- search

interface SearchArgs {
  /** The eBay site to search. */
  marketplace: string;
  text: string;
  condition: ConditionFilter;
  priceMin?: number | undefined;
  priceMax?: number | undefined;
  settings: EbaySettings;
  zip: string | null;
  radiusMiles: number | null;
  limit: number;
  offset: number;
}

export function searchUrl(a: SearchArgs): string {
  const s = a.settings;
  const filters: string[] = [];
  if (a.priceMin !== undefined || a.priceMax !== undefined) {
    const lo = a.priceMin !== undefined ? a.priceMin.toFixed(2) : "";
    const hi = a.priceMax !== undefined ? a.priceMax.toFixed(2) : "";
    filters.push(`price:[${lo}..${hi}]`, "priceCurrency:USD");
  }
  if (a.condition === "new") filters.push(`conditionIds:{${NEW_ID}}`);
  if (a.condition === "used") filters.push(`conditionIds:{${USED_IDS.join("|")}}`);
  if (s.buyingOptions.length) filters.push(`buyingOptions:{${s.buyingOptions.join("|")}}`);
  if (s.itemLocationCountry) filters.push(`itemLocationCountry:${s.itemLocationCountry}`);
  if (s.freeShippingOnly) filters.push("maxDeliveryCost:0");
  else if (s.maxShipping !== null) filters.push(`maxDeliveryCost:${s.maxShipping}`);
  if (s.localPickup) {
    if (!a.zip || a.radiusMiles === null) {
      throw new SourceNotConfigured("ebay: local pickup needs a location with a ZIP");
    }
    filters.push(
      "pickupCountry:US",
      `pickupPostalCode:${a.zip}`,
      `pickupRadius:${Math.round(a.radiusMiles)}`,
      "pickupRadiusUnit:mi",
    );
  }
  if (s.returnsAccepted) filters.push("returnsAccepted:true");
  const p = new URLSearchParams({
    q: a.text,
    limit: String(Math.max(1, Math.min(a.limit, MAX_LIMIT))),
    offset: String(a.offset),
  });
  if (s.sort !== "best_match") p.set("sort", s.sort);
  if (s.categoryIds.length) p.set("category_ids", s.categoryIds.join(","));
  if (filters.length) p.set("filter", filters.join(","));
  return `${API}/buy/browse/v1/item_summary/search?${p}`;
}

async function runSearch(
  a: SearchArgs,
  ctx: SourceContext,
): Promise<{ items: Json[]; next: boolean; offset: number; limit: number }> {
  const headers: Record<string, string> = {};
  if (a.settings.shipToMyZip && a.zip) {
    headers["X-EBAY-C-ENDUSERCTX"] =
      `contextualLocation=${encodeURIComponent(`country=US,zip=${a.zip}`)}`;
  }
  const res = await apiGet(ctx, a.marketplace, searchUrl(a), headers);
  if (res.status !== 200) throw apiError(res, "search");
  const body = JSON.parse(res.text) as Json;
  const items = (Array.isArray(body.itemSummaries) ? body.itemSummaries : []).map(
    (x) => obj(x) ?? {},
  );
  const offset = Number(body.offset ?? a.offset);
  const limit = Number(body.limit ?? a.limit);
  return { items, next: typeof body.next === "string" && body.next !== "", offset, limit };
}

// ---------------------------------------------------------------- item

/** An item may live on any site the owner allows, so try each until one has it. */
async function getItem(id: string, ctx: SourceContext): Promise<Json | null> {
  for (const marketplace of keys(ctx).marketplaceIds) {
    const res = await apiGet(
      ctx,
      marketplace,
      `${API}/buy/browse/v1/item/${encodeURIComponent(id)}?fieldgroups=PRODUCT`,
    );
    if (res.status === 404) continue;
    if (res.status !== 200) throw apiError(res, "item");
    return obj(JSON.parse(res.text)) ?? null;
  }
  return null;
}

/** Comps and catalog samples use the owner's first allowed site. */
function defaultMarketplace(ctx: SourceContext): string {
  return keys(ctx).marketplaceIds[0] ?? "EBAY_US";
}

/** The eBay catalog product in an item's details (fieldgroups=PRODUCT), if it has any data. */
function productOf(item: Json | null): CatalogItem["product"] {
  const p = item ? obj(item.product) : null;
  if (!p) return null;
  const list = (v: unknown) =>
    (Array.isArray(v) ? v : []).map((x) => str(x)).filter((x): x is string => !!x);
  const out = { title: str(p.title) ?? null, mpns: list(p.mpns), gtins: list(p.gtins) };
  return out.title || out.mpns.length || out.gtins.length ? out : null;
}

function aspectsOf(item: Json): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of Array.isArray(item.localizedAspects) ? item.localizedAspects : []) {
    const name = str(obj(a)?.name);
    const value = str(obj(a)?.value);
    if (name && value) out[name] = value;
  }
  return out;
}

// ---------------------------------------------------------------- comps and catalog samples

export interface AskingComp {
  /** eBay's item id: the same listing found by two searches counts once. */
  itemId: string | null;
  title: string;
  price: number;
  shipping: number | null;
  condition: ListingCondition;
  listedAt: string | null;
  categoryId: string | null;
}

export interface CatalogItem {
  itemId: string;
  title: string;
  price: number | null;
  condition: ListingCondition;
  categoryId: string | null;
  categoryPath: string | null;
  mpn: string | null;
  aspects: Record<string, string>;
  /** The listing's barcodes (item details only). */
  gtins: string[];
  /** The eBay catalog product it's linked to, if any. */
  epid: string | null;
  /** That product's title and identifiers, when eBay has them (item details only). */
  product: { title: string | null; mpns: string[]; gtins: string[] } | null;
}

const COMPS_SETTINGS: EbaySettings = ebaySettings.parse({ buyingOptions: ["FIXED_PRICE"] });

export interface EbaySource extends Source<EbaySettings> {
  /**
   * Live asking prices (buy-it-now), for the asking-price comparable (design §8). Not sold prices.
   * Without a ZIP, eBay gives no shipping cost for the many listings that work it out by distance.
   */
  comps(
    q: {
      text: string;
      condition: ConditionFilter;
      limit: number;
      categoryIds?: string[];
      zip?: string | null;
    },
    ctx: SourceContext,
  ): Promise<AskingComp[]>;
  /** Item summaries plus item specifics for the first `details` items, for catalog mining (design §7.2). */
  catalogSample(
    q: { text: string; items: number; details: number; categoryIds?: string[] },
    ctx: SourceContext,
  ): Promise<CatalogItem[]>;
}

export const ebay: EbaySource = {
  name: "ebay",
  displayName: "eBay",
  dayZone: "America/Los_Angeles",
  capabilities: new Set(["search", "paging", "availability", "details", "comps_asking", "catalog"]),
  settings: ebaySettings,

  configured(env) {
    const k = env.ebay;
    if (!k?.clientId || !k.clientSecret)
      return { ok: false, reason: "production eBay API keys are not set" };
    if (isSandboxKey(k.clientId)) {
      return {
        ok: false,
        reason:
          "these are sandbox keys; Dealscope needs production keys (sandbox returns almost no listings)",
      };
    }
    return { ok: true };
  },

  async search(q: SourceQuery<EbaySettings>, ctx: SourceContext): Promise<SourcePage> {
    keys(ctx);
    // A page is one request; the cursor is "<site index>:<offset>", so a run walks each site's
    // pages in turn, like Craigslist's regions.
    const [siteText = "0", offsetText = "0"] = (q.cursor ?? "0:0").split(":");
    const site = Number(siteText);
    const offset = Number(offsetText);
    const sites = q.settings.marketplaces;
    const marketplace = sites[site];
    if (!Number.isInteger(offset) || offset < 0 || marketplace === undefined)
      throw new SourceError("ebay: malformed cursor");
    const r = await runSearch(
      {
        marketplace,
        text: q.text,
        condition: q.condition,
        priceMin: q.priceMin,
        priceMax: q.priceMax,
        settings: q.settings,
        zip: q.location?.zip ?? null,
        radiusMiles: q.location?.radiusMiles ?? null,
        limit: q.limit,
        offset,
      },
      ctx,
    );
    const listings = r.items.map(toListing).filter((l): l is RawListing => l !== null);
    const nextCursor = r.next
      ? `${site}:${r.offset + r.limit}`
      : site + 1 < sites.length
        ? `${site + 1}:0`
        : undefined;
    return { listings, nextCursor };
  },

  async check(listing: ListingRef, ctx: SourceContext): Promise<Availability> {
    const item = await getItem(listing.sourceListingId, ctx);
    if (!item) return { result: "gone", detail: "item not found" };
    const avail = obj(
      Array.isArray(item.estimatedAvailabilities) ? item.estimatedAvailabilities[0] : undefined,
    );
    if (avail?.estimatedAvailabilityStatus === "OUT_OF_STOCK")
      return { result: "gone", detail: "out of stock" };
    const end = str(item.itemEndDate);
    if (end && Date.parse(end) < Date.now()) return { result: "gone", detail: "listing ended" };
    return { result: "live", detail: "item found" };
  },

  async details(listing: ListingRef, ctx: SourceContext): Promise<ListingDetails | null> {
    const item = await getItem(listing.sourceListingId, ctx);
    if (!item) return null;
    const html = str(item.description);
    const photos = [str(obj(item.image)?.imageUrl)]
      .concat(
        (Array.isArray(item.additionalImages) ? item.additionalImages : []).map((i) =>
          str(obj(i)?.imageUrl),
        ),
      )
      .filter((u): u is string => typeof u === "string" && u.startsWith("https://"));
    return {
      description: html ? htmlToText(html) : (str(item.shortDescription) ?? null),
      photos: [...new Set(photos)],
      attributes: aspectsOf(item),
      postedAt: str(item.itemCreationDate) ?? null,
      location: locationOf(item.itemLocation),
      condition: conditionFrom(item.conditionId, item.condition),
      category: str(item.categoryPath) ?? str(item.categoryId) ?? null,
      mpn: str(item.mpn) ?? null,
    };
  },

  async comps(q, ctx) {
    keys(ctx);
    const r = await runSearch(
      {
        marketplace: defaultMarketplace(ctx),
        text: q.text,
        condition: q.condition,
        settings: { ...COMPS_SETTINGS, categoryIds: q.categoryIds ?? [] },
        zip: q.zip ?? null,
        radiusMiles: null,
        limit: q.limit,
        offset: 0,
      },
      ctx,
    );
    const out: AskingComp[] = [];
    for (const item of r.items) {
      const price = amount(item.price);
      const title = str(item.title);
      if (price === null || !title) continue;
      out.push({
        itemId: str(item.itemId) ?? null,
        title,
        price,
        shipping: shippingOf(item),
        condition: conditionFrom(item.conditionId, item.condition),
        listedAt: str(item.itemCreationDate) ?? null,
        categoryId:
          str(obj(Array.isArray(item.categories) ? item.categories[0] : undefined)?.categoryId) ??
          null,
      });
    }
    return out;
  },

  async catalogSample(q, ctx) {
    keys(ctx);
    const settings = ebaySettings.parse({ categoryIds: q.categoryIds ?? [] });
    const summaries: Json[] = [];
    let offset = 0;
    while (summaries.length < q.items) {
      const r = await runSearch(
        {
          marketplace: defaultMarketplace(ctx),
          text: q.text,
          condition: "any",
          settings,
          zip: null,
          radiusMiles: null,
          limit: q.items - summaries.length,
          offset,
        },
        ctx,
      );
      summaries.push(...r.items);
      if (!r.next || r.items.length === 0) break;
      offset = r.offset + r.limit;
    }
    const out: CatalogItem[] = [];
    for (const [i, s] of summaries.slice(0, q.items).entries()) {
      const id = str(s.itemId);
      const title = str(s.title);
      if (!id || !title) continue;
      const item = i < q.details ? await getItem(id, ctx) : null;
      const summaryCategory = str(
        obj(Array.isArray(s.categories) ? s.categories[0] : undefined)?.categoryId,
      );
      out.push({
        itemId: id,
        title,
        price: amount(s.price),
        condition: conditionFrom(s.conditionId, s.condition),
        categoryId: str(item?.categoryId) ?? summaryCategory ?? null,
        categoryPath: str(item?.categoryPath) ?? null,
        mpn: str(item?.mpn) ?? null,
        aspects: item ? aspectsOf(item) : {},
        gtins: [str(item?.gtin)].filter((g): g is string => !!g),
        epid: str(s.epid) ?? str(item?.epid) ?? null,
        product: productOf(item),
      });
    }
    return out;
  },
};
