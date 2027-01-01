// SPDX-License-Identifier: AGPL-3.0-or-later
// Facebook Marketplace (design §6.2, §6.3; reference notes §2; live probe 2026-12-12).
// Anonymous GraphQL search: fetch a public Marketplace page for the lsd token, then POST the
// search with doc_id (kept in config; it changes now and then). Pages are cursor-based; the
// token rides along in our cursor, so later pages don't refetch it.
import { load } from "cheerio/slim";
import { z } from "zod";
import { milesToKm } from "../domain/location.ts";
import { conditionFromTitle, parsePrice } from "../domain/text.ts";
import { withoutQuery } from "./http.ts";
import {
  type Availability,
  type ListingDetails,
  type ListingRef,
  type RawListing,
  type Source,
  SourceBlocked,
  type SourceContext,
  SourceError,
  SourceNotConfigured,
  type SourcePage,
  type SourceQuery,
} from "./types.ts";

const GRAPHQL_URL = "https://www.facebook.com/api/graphql/";
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  "Accept-Language": "en-US,en;q=0.9",
};
const MAX_COUNT = 24;
const NO_UPPER_BOUND = 214748364700; // cents; effectively no cap

export const facebookSettings = z
  .object({
    localOnly: z.boolean().default(true).meta({
      label: "Local pickup only",
      description: "Any includes items that ship.",
      applies: "site",
      offLabel: "Any",
    }),
    listedWithinDays: z
      .union([z.literal(1), z.literal(7), z.literal(30), z.null()])
      .default(null)
      .meta({ label: "Listed within (days)", applies: "site" }),
  })
  .strict();

export type FacebookSettings = z.infer<typeof facebookSettings>;

interface Cursor {
  lsd: string;
  referer: string;
  after?: string;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

function decodeCursor(s: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Partial<Cursor>;
    if (typeof c.lsd === "string" && typeof c.referer === "string") {
      return {
        lsd: c.lsd,
        referer: c.referer,
        ...(typeof c.after === "string" ? { after: c.after } : {}),
      };
    }
  } catch {
    // fall through
  }
  throw new SourceError("facebook: malformed cursor");
}

const TOKEN_PATTERNS = [
  /"LSD",\[\],\{"token":"([^"]+)"/,
  /name="lsd"\s+value="([^"]+)"/,
  /"lsd"\s*:\s*"([^"]+)"/,
];

export function extractToken(html: string): string | null {
  for (const re of TOKEN_PATTERNS) {
    const m = re.exec(html);
    if (m?.[1]) return m[1];
  }
  return null;
}

function isLoginWall(url: string, html: string): boolean {
  return (
    /\/login(\/|\.php|\?|$)/.test(new URL(url).pathname + new URL(url).search) ||
    /id="login_form"/.test(html)
  );
}

async function fetchToken(text: string, ctx: SourceContext): Promise<Cursor> {
  const urls = [
    `https://www.facebook.com/marketplace/search/?query=${encodeURIComponent(text)}`,
    "https://www.facebook.com/marketplace/",
  ];
  let last = "";
  for (const url of urls) {
    const res = await ctx.http.request({ url, headers: HEADERS });
    if (isLoginWall(res.url, res.text))
      throw new SourceBlocked(`facebook: login wall at ${withoutQuery(res.url)}`);
    last = `HTTP ${res.status} from ${withoutQuery(res.url)}`;
    if (res.status !== 200) continue;
    const lsd = extractToken(res.text);
    if (lsd) return { lsd, referer: res.url };
  }
  throw new SourceError(`facebook: no search token on the public page (${last})`);
}

function conditionParam(q: SourceQuery<FacebookSettings>): string | null {
  if (q.condition === "new") return "new";
  if (q.condition === "used") return "used_like_new,used_good,used_fair";
  return null;
}

export function searchForm(
  q: SourceQuery<FacebookSettings>,
  cursor: Cursor,
  docId: string,
): string {
  const loc = q.location;
  if (!loc) throw new SourceNotConfigured("facebook: set a search location");
  const variables: Record<string, unknown> = {
    count: Math.max(1, Math.min(q.limit, MAX_COUNT)),
    params: {
      bqf: { callsite: "COMMERCE_MKTPLACE_WWW", query: q.text },
      browse_request_params: {
        commerce_enable_local_pickup: true,
        commerce_enable_shipping: !q.settings.localOnly,
        commerce_search_and_rp_available: true,
        commerce_search_and_rp_condition: conditionParam(q),
        commerce_search_and_rp_ctime_days:
          q.settings.listedWithinDays === null ? null : String(q.settings.listedWithinDays),
        filter_location_latitude: loc.lat,
        filter_location_longitude: loc.lon,
        filter_price_lower_bound: q.priceMin !== undefined ? Math.floor(q.priceMin * 100) : 0,
        filter_price_upper_bound:
          q.priceMax !== undefined ? Math.ceil(q.priceMax * 100) : NO_UPPER_BOUND,
        filter_radius_km: Math.round(milesToKm(loc.radiusMiles)),
      },
      custom_request_params: { surface: "SEARCH" },
    },
  };
  if (cursor.after) variables.cursor = cursor.after;
  return new URLSearchParams({
    av: "0",
    __user: "0",
    __a: "1",
    __req: "1",
    __comet_req: "15",
    lsd: cursor.lsd,
    jazoest: "21000",
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: "CometMarketplaceSearchContentContainerQuery",
    variables: JSON.stringify(variables),
    server_timestamps: "true",
    doc_id: docId,
  }).toString();
}

export function parseGraphqlBody(text: string): Record<string, unknown> {
  const body = text.replace(/^\s*for \(;;\);/, "").trim();
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(body);
  } catch {
    // Streamed responses put one JSON object per line; the first carries the results.
    try {
      data = JSON.parse(body.split("\n")[0] ?? "");
    } catch {
      throw new SourceError("facebook: search response is not JSON");
    }
  }
  if (data.error !== undefined) {
    const summary = data.errorSummary ?? data.errorDescription ?? data.error;
    throw new SourceError(`facebook: search failed: ${String(summary)}`, {
      code: data.error,
      summary: data.errorSummary,
      description: data.errorDescription,
    });
  }
  if (!data.data && Array.isArray(data.errors)) {
    const first = data.errors[0] as { message?: unknown } | undefined;
    throw new SourceError(`facebook: search failed: ${String(first?.message ?? "unknown error")}`, {
      errors: data.errors.slice(0, 3),
    });
  }
  return data;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

function priceOf(p: Json | undefined, item: Json): number | null {
  const cents = str(p?.amount_with_offset_in_currency) ?? str(p?.amount);
  if (cents !== undefined && /^\d+$/.test(cents)) return Number(cents) / 100;
  const formatted = str(p?.formatted_amount);
  if (formatted && /^free$/i.test(formatted)) return 0;
  return parsePrice(formatted ?? item.price ?? null);
}

function locationOf(item: Json): string | null {
  const loc = obj(item.location);
  const rev = obj(loc?.reverse_geocode);
  const city = str(rev?.city);
  const state = str(rev?.state);
  if (city && state) return `${city}, ${state}`;
  return (
    str(obj(rev?.city_page)?.display_name) ?? str(obj(loc?.city_page)?.display_name) ?? city ?? null
  );
}

function deliveryOf(item: Json): ("local" | "shipping")[] | undefined {
  const types = Array.isArray(item.delivery_types) ? item.delivery_types.map(String) : [];
  const out = new Set<"local" | "shipping">();
  for (const t of types) out.add(t === "SHIPPING" ? "shipping" : "local");
  if (item.is_shipping_offered === true) out.add("shipping");
  if (out.size === 0) return undefined;
  return (["local", "shipping"] as const).filter((d) => out.has(d));
}

export function parseResults(
  data: Json,
  q: Pick<SourceQuery<unknown>, "limit" | "priceMin" | "priceMax" | "brands">,
): { listings: RawListing[]; after?: string } {
  const feed = obj(obj(obj(data.data)?.marketplace_search)?.feed_units);
  const edges = Array.isArray(feed?.edges) ? feed.edges : [];
  const seen = new Set<string>();
  const listings: RawListing[] = [];
  for (const edge of edges) {
    if (listings.length >= q.limit) break;
    const node = obj(obj(edge)?.node);
    if (node?.__typename !== "MarketplaceFeedListingStoryObject") continue;
    const item = obj(node.listing);
    if (!item) continue;
    const id = str(item.id);
    const title = str(item.marketplace_listing_title) ?? str(item.title);
    if (!id || !/^\d+$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const price = priceOf(obj(item.listing_price), item);
    if (price !== null) {
      if (q.priceMin !== undefined && price < q.priceMin) continue;
      if (q.priceMax !== undefined && price > q.priceMax) continue;
    }
    const photo = obj(item.primary_listing_photo);
    const listing: RawListing = {
      sourceListingId: id,
      url: `https://www.facebook.com/marketplace/item/${id}/`,
      title,
      price,
      shipping: null,
      currency: "USD",
      imageUrl: str(obj(photo?.image)?.uri) ?? str(photo?.uri) ?? null,
      location: locationOf(item),
      // The search result doesn't say: the title may.
      condition: conditionFromTitle(title, q.brands),
      seller: str(obj(item.marketplace_listing_seller)?.name) ?? null,
      raw: item,
    };
    const original = parsePrice(str(obj(item.strikethrough_price)?.formatted_amount) ?? null);
    if (original !== null) listing.originalPrice = original;
    const category = str(item.marketplace_listing_category_id);
    if (category) listing.category = category;
    const delivery = deliveryOf(item);
    if (delivery) listing.delivery = delivery;
    if (item.is_sold === true) listing.siteStatus = "sold";
    else if (item.is_pending === true) listing.siteStatus = "pending";
    else if (item.is_live === true) listing.siteStatus = "live";
    listings.push(listing);
  }
  const info = obj(feed?.page_info);
  const after = info?.has_next_page === true ? str(info.end_cursor) : undefined;
  return after ? { listings, after } : { listings };
}

/** og:title means live; a bare "Facebook" page means gone (sold and removed, or deleted). */
export function itemPageStatus(status: number, html: string): Availability {
  if (status === 404 || status === 410) return { result: "gone", detail: `HTTP ${status}` };
  if (status !== 200) return { result: "unknown", detail: `HTTP ${status}` };
  const $ = load(html);
  if ($('meta[property="og:title"]').attr("content")?.trim())
    return { result: "live", detail: "item page" };
  if ($("title").first().text().trim() === "Facebook")
    return { result: "gone", detail: "generic page" };
  return { result: "unknown", detail: "unrecognized page" };
}

const itemUrl = (id: string) => `https://www.facebook.com/marketplace/item/${id}/`;

export const facebook: Source<FacebookSettings> = {
  name: "facebook",
  displayName: "Facebook Marketplace",
  local: true,
  capabilities: new Set(["search", "paging", "availability", "details"]),
  settings: facebookSettings,
  // It has refused requests after about 20 in an hour. This leaves one run's for someone who asks.
  // A run asks for a token, then each page.
  pace: { perHour: 15, perRun: (pages) => pages + 1 },
  configured: (env) =>
    env.facebook.docId
      ? { ok: true }
      : { ok: false, reason: "the Facebook search doc_id is not set" },
  ready: (q) =>
    q.location ? { ok: true } : { ok: false, reason: "set your search location in Settings" },

  async search(q: SourceQuery<FacebookSettings>, ctx: SourceContext): Promise<SourcePage> {
    if (!q.location) throw new SourceNotConfigured("facebook: set a search location");
    if (!ctx.env.facebook.docId) throw new SourceNotConfigured("facebook: doc_id is not set");
    const cursor = q.cursor ? decodeCursor(q.cursor) : await fetchToken(q.text, ctx);
    const res = await ctx.http.request({
      url: GRAPHQL_URL,
      method: "POST",
      body: searchForm(q, cursor, ctx.env.facebook.docId),
      headers: {
        ...HEADERS,
        Accept: "*/*",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://www.facebook.com",
        Referer: cursor.referer,
        "x-fb-lsd": cursor.lsd,
      },
    });
    if (res.status !== 200) throw new SourceError(`facebook: search returned HTTP ${res.status}`);
    const { listings, after } = parseResults(parseGraphqlBody(res.text), q);
    return {
      listings,
      nextCursor: after
        ? encodeCursor({ lsd: cursor.lsd, referer: cursor.referer, after })
        : undefined,
    };
  },

  async check(listing: ListingRef, ctx: SourceContext): Promise<Availability> {
    if (!/^\d+$/.test(listing.sourceListingId))
      return { result: "unknown", detail: "not a Facebook id" };
    const res = await ctx.http.request({ url: itemUrl(listing.sourceListingId), headers: HEADERS });
    return itemPageStatus(res.status, res.text);
  },

  detailsLimit:
    "Logged out, Facebook's item page gives only one small photo and the city: no description and no other photos. Dealscope doesn't log in to Facebook; open the listing there for the rest.",

  /** Logged out, the item page gives only the main photo and the city (live probe 2026-12-12). */
  async details(listing: ListingRef, ctx: SourceContext): Promise<ListingDetails | null> {
    if (!/^\d+$/.test(listing.sourceListingId)) return null;
    const res = await ctx.http.request({ url: itemUrl(listing.sourceListingId), headers: HEADERS });
    if (itemPageStatus(res.status, res.text).result !== "live") return null;
    const $ = load(res.text);
    const image = $('meta[property="og:image"]').attr("content")?.trim();
    const blurb = $('meta[property="og:description"]').attr("content") ?? "";
    const place = /, in ([^.]+)\./.exec(blurb)?.[1]?.trim() ?? null;
    return {
      description: null,
      photos: image?.startsWith("https://") ? [image] : [],
      attributes: {},
      postedAt: null,
      location: place,
    };
  },
};
