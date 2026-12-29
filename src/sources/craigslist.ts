// SPDX-License-Identifier: AGPL-3.0-or-later
// Craigslist (design §6.2, §6.3; reference notes §3; live probe 2026-12-12).
// Search is per region (`www.craigslist.org/search/area/<region>`); each region is one page, so
// the cursor is the index of the next region. Photos come only from the JSON-LD result list.
import { load } from "cheerio/slim";
import { z } from "zod";
import { placeNear } from "../domain/places.ts";
import { conditionFromTitle, parsePrice } from "../domain/text.ts";
import {
  type Availability,
  type ListingCondition,
  type ListingDetails,
  type ListingRef,
  type RawListing,
  type Source,
  type SourceContext,
  SourceError,
  SourceNotConfigured,
  type SourcePage,
  type SourceQuery,
} from "./types.ts";

const BASE = "https://www.craigslist.org";

// Ordinary browser headers; not a workaround for any block.
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const CONDITION_CODES = {
  new: "10",
  like_new: "20",
  excellent: "30",
  good: "40",
  fair: "50",
  salvage: "60",
} as const;
type CraigslistCondition = keyof typeof CONDITION_CODES;

export const craigslistSettings = z
  .object({
    regions: z
      .array(z.string().regex(/^[a-z0-9]+$/, "a Craigslist region hostname, e.g. austin"))
      .default([])
      .meta({ label: "Regions", applies: "site" }),
    withinRadius: z.boolean().default(false).meta({
      label: "Within my radius",
      description: "Uses your ZIP.",
      applies: "site",
      offLabel: "Any",
    }),
    category: z
      .string()
      .regex(/^[a-z]{3}$/)
      .default("sss")
      .meta({
        label: "Category",
        description: "sss is all for sale.",
        applies: "site",
        perSearch: true,
      }),
    seller: z
      .enum(["any", "owner", "dealer"])
      .default("any")
      .meta({ label: "Seller", applies: "site" }),
    titlesOnly: z.boolean().default(true).meta({ label: "Search titles only", applies: "site" }),
    hasPhoto: z
      .boolean()
      .default(true)
      .meta({ label: "Has photos", applies: "site", offLabel: "Any" }),
    postedToday: z
      .boolean()
      .default(false)
      .meta({ label: "Posted today", applies: "site", offLabel: "Any" }),
  })
  .strict();

export type CraigslistSettings = z.infer<typeof craigslistSettings>;

export function searchUrl(region: string, q: SourceQuery<CraigslistSettings>): string {
  const s = q.settings;
  const p = new URLSearchParams({ cat: s.category, query: q.text, sort: "date" });
  if (s.titlesOnly) p.set("srchType", "T");
  if (s.seller !== "any") p.set("purveyor", s.seller);
  if (s.hasPhoto) p.set("hasPic", "1");
  if (s.postedToday) p.set("postedToday", "1");
  if (q.priceMin !== undefined) p.set("min_price", String(Math.floor(q.priceMin)));
  if (q.priceMax !== undefined) p.set("max_price", String(Math.ceil(q.priceMax)));
  if (s.withinRadius && q.location?.zip) {
    p.set("postal", q.location.zip);
    p.set("search_distance", String(Math.round(q.location.radiusMiles)));
  }
  // The search's condition is the only one. New is new; everything else is used.
  const conditions: CraigslistCondition[] =
    q.condition === "new"
      ? ["new"]
      : q.condition === "used"
        ? ["like_new", "excellent", "good", "fair", "salvage"]
        : [];
  for (const c of conditions) p.append("condition", CONDITION_CODES[c]);
  return `${BASE}/search/area/${region}?${p}`;
}

/** What Dealscope reads of a posting in the page's JSON-LD result list. */
interface LdItem {
  /** Its title, as the card has it. */
  name: string;
  image?: unknown;
  offers?: {
    availableAtOrFrom?: {
      address?: { addressLocality?: unknown; addressRegion?: unknown };
      geo?: { latitude?: unknown; longitude?: unknown };
    };
  };
}

/** The page's JSON-LD result list, in page order: most of its postings, not the free ones. */
function ldItems($: ReturnType<typeof load>): LdItem[] {
  let data: unknown;
  try {
    data = JSON.parse($("script#ld_searchpage_results").first().text());
  } catch {
    return [];
  }
  const entries = (data as { itemListElement?: unknown })?.itemListElement;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    const item = (entry as { item?: Omit<LdItem, "name"> & { name?: unknown } })?.item;
    if (!item) return [];
    const name = load(String(item.name ?? ""))
      .text()
      .trim();
    return [{ ...item, name }];
  });
}

/** Title -> queue of first-photo URLs, in page order. */
function ldImages(items: readonly LdItem[]): Map<string, string[]> {
  const images = new Map<string, string[]>();
  for (const { name, image } of items) {
    const first = Array.isArray(image) ? image[0] : image;
    if (!name || typeof first !== "string" || !first.startsWith("https://")) continue;
    const queue = images.get(name) ?? [];
    queue.push(first);
    images.set(name, queue);
  }
  return images;
}

/**
 * Title -> queue of places ("Irvine, CA"), in page order: the cards name the town without its
 * state. Null where an item names none.
 */
function ldPlaces(items: readonly LdItem[]): Map<string, (string | null)[]> {
  const places = new Map<string, (string | null)[]>();
  for (const { name, offers } of items) {
    if (!name) continue;
    const a = offers?.availableAtOrFrom?.address;
    const town = typeof a?.addressLocality === "string" ? a.addressLocality.trim() : "";
    const state = typeof a?.addressRegion === "string" ? a.addressRegion.trim() : "";
    const queue = places.get(name) ?? [];
    queue.push(town && state ? `${town}, ${state}` : null);
    places.set(name, queue);
  }
  return places;
}

/**
 * The middle of the page's postings, to place a town a card names without its state: the free ones
 * and some others aren't in the list. The middle, since a few are posted from far away.
 */
function ldCentre(items: readonly LdItem[]): { lat: number; lon: number } | null {
  const points = items.flatMap(({ offers }) => {
    const lat = Number(offers?.availableAtOrFrom?.geo?.latitude ?? Number.NaN);
    const lon = Number(offers?.availableAtOrFrom?.geo?.longitude ?? Number.NaN);
    return Number.isFinite(lat) && Number.isFinite(lon) ? [{ lat, lon }] : [];
  });
  if (points.length === 0) return null;
  const middle = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
  return { lat: middle(points.map((p) => p.lat)), lon: middle(points.map((p) => p.lon)) };
}

export function parseSearch(
  html: string,
  region: string,
  limit: number,
  brands?: readonly string[],
): RawListing[] {
  const $ = load(html);
  const items = ldItems($);
  const images = ldImages(items);
  const places = ldPlaces(items);
  const centre = ldCentre(items);
  const out: RawListing[] = [];
  $("li.cl-static-search-result").each((_, el) => {
    if (out.length >= limit) return false;
    const card = $(el);
    const title = card.find(".title").first().text().trim();
    const url = card.find("a[href]").first().attr("href")?.trim() ?? "";
    if (!title || !url.startsWith("https://")) return;
    const id =
      url
        .replace(/\/+$/, "")
        .split("/")
        .pop()
        ?.replace(/\.html$/, "") ?? "";
    if (!id) return;
    const priceText = card.find(".price").first().text().trim();
    const town = card.find(".location").first().text().replace(/\s+/g, " ").trim();
    const location = (centre && placeNear(town, centre)?.label) || town;
    out.push({
      sourceListingId: id,
      url,
      title,
      price: priceText.toLowerCase() === "free" ? 0 : parsePrice(priceText || null),
      shipping: null,
      currency: "USD",
      imageUrl: images.get(title)?.shift() ?? null,
      location: places.get(title)?.shift() || location || region,
      // The search result doesn't say: the title may.
      condition: conditionFromTitle(title, brands),
      seller: null,
      delivery: ["local"],
      raw: { region, priceText },
    });
    return;
  });
  return out;
}

function isCraigslistUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      (u.hostname === "craigslist.org" || u.hostname.endsWith(".craigslist.org"))
    );
  } catch {
    return false;
  }
}

const GONE_TEXT = /This posting has (been deleted|expired)|flagged for removal/i;

export function postingStatus(status: number, html: string): Availability {
  if (status === 404 || status === 410) return { result: "gone", detail: `HTTP ${status}` };
  if (status !== 200) return { result: "unknown", detail: `HTTP ${status}` };
  if (GONE_TEXT.test(html)) return { result: "gone", detail: "posting removed" };
  if (html.includes('id="postingbody"')) return { result: "live", detail: "posting page" };
  return { result: "unknown", detail: "unrecognized page" };
}

function conditionFrom(value: string | undefined): ListingCondition | undefined {
  if (!value) return undefined;
  const v = value.toLowerCase();
  if (v === "new") return "new";
  if (v === "salvage") return "for_parts";
  if (["like new", "excellent", "good", "fair"].includes(v)) return "used";
  return undefined;
}

export function parsePosting(html: string): ListingDetails {
  const $ = load(html);
  let ld: {
    description?: unknown;
    image?: unknown;
    offers?: {
      availableAtOrFrom?: { address?: { addressLocality?: unknown; addressRegion?: unknown } };
    };
  } = {};
  try {
    ld = JSON.parse($("script#ld_posting_data").first().text() || "{}");
  } catch {
    ld = {};
  }
  const body = $("#postingbody").clone();
  body.find(".print-qrcode-container, .print-information").remove();
  const description =
    (typeof ld.description === "string" && ld.description.trim()) ||
    body.text().replace(/\s+/g, " ").trim() ||
    null;
  const rawImages = Array.isArray(ld.image)
    ? ld.image
    : typeof ld.image === "string"
      ? [ld.image]
      : [];
  const photos = [
    ...new Set(
      rawImages.filter((u): u is string => typeof u === "string" && u.startsWith("https://")),
    ),
  ];
  const attributes: Record<string, string> = {};
  $(".attrgroup .attr").each((_, el) => {
    const label = $(el).find(".labl").text().trim().replace(/:$/, "");
    const value = $(el).find(".valu").text().replace(/\s+/g, " ").trim();
    if (label && value) attributes[label] = value;
  });
  let postedAt: string | null = null;
  $(".postinginfos .postinginfo").each((_, el) => {
    if (postedAt || !/posted:/i.test($(el).text())) return;
    const dt = $(el).find("time[datetime]").attr("datetime");
    if (!dt) return;
    const d = new Date(dt.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    if (!Number.isNaN(d.getTime())) postedAt = d.toISOString();
  });
  const address = ld.offers?.availableAtOrFrom?.address;
  const place = [address?.addressLocality, address?.addressRegion]
    .filter((x): x is string => typeof x === "string" && x.trim() !== "")
    .join(", ");
  const details: ListingDetails = {
    description,
    photos,
    attributes,
    postedAt,
    location: place || null,
  };
  const condition = conditionFrom(attributes.condition);
  if (condition) details.condition = condition;
  return details;
}

/** The owner's cap on regions per user (design §6.3): each region is one more request per run. */
export function limitRegions(max: number) {
  return (o: CraigslistSettings): { options: CraigslistSettings; notes: string[] } =>
    o.regions.length > max
      ? {
          options: { ...o, regions: o.regions.slice(0, max) },
          notes: [`Craigslist regions limited to ${max} by the owner`],
        }
      : { options: o, notes: [] };
}

export interface CraigslistRegion {
  hostname: string;
  name: string;
  state: string;
  lat: number;
  lon: number;
}

export const REGIONS_URL = "https://reference.craigslist.org/Areas";

/** US regions from Craigslist's public reference data (design §6.3). Services cache the result. */
export function parseRegions(json: string): CraigslistRegion[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new SourceError("craigslist: the region list is not JSON");
  }
  if (!Array.isArray(data)) throw new SourceError("craigslist: the region list is not a list");
  const out: CraigslistRegion[] = [];
  for (const a of data as Record<string, unknown>[]) {
    const hostname = typeof a.Hostname === "string" ? a.Hostname : "";
    const lat = Number(a.Latitude);
    const lon = Number(a.Longitude);
    if (a.Country !== "US" || !/^[a-z0-9]+$/.test(hostname)) continue;
    if (
      a.Latitude === undefined ||
      a.Longitude === undefined ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lon)
    )
      continue;
    out.push({
      hostname,
      name: typeof a.Description === "string" && a.Description ? a.Description : hostname,
      state: typeof a.Region === "string" ? a.Region : "",
      lat,
      lon,
    });
  }
  return out.sort((x, y) => x.hostname.localeCompare(y.hostname));
}

export async function fetchRegions(ctx: SourceContext): Promise<CraigslistRegion[]> {
  const res = await ctx.http.request({
    url: REGIONS_URL,
    headers: { ...HEADERS, Accept: "application/json" },
  });
  if (res.status !== 200)
    throw new SourceError(`craigslist: region list returned HTTP ${res.status}`);
  return parseRegions(res.text);
}

export const craigslist: Source<CraigslistSettings> = {
  name: "craigslist",
  displayName: "Craigslist",
  local: true,
  // "Within my radius" on: Dealscope's radius. Off ("any"): the whole of each region.
  keepsBeyondRadius: (s) => !s.withinRadius,
  capabilities: new Set(["search", "paging", "availability", "details"]),
  settings: craigslistSettings,
  configured: () => ({ ok: true }),
  ready: (q) =>
    q.settings.regions.length
      ? { ok: true }
      : { ok: false, reason: "pick at least one Craigslist region on the Sources page" },

  async search(q: SourceQuery<CraigslistSettings>, ctx: SourceContext): Promise<SourcePage> {
    const regions = q.settings.regions;
    if (regions.length === 0) throw new SourceNotConfigured("craigslist: pick at least one region");
    const index = q.cursor ? Number(q.cursor) : 0;
    const region = Number.isInteger(index) ? regions[index] : undefined;
    if (!region) return { listings: [] };
    const res = await ctx.http.request({ url: searchUrl(region, q), headers: HEADERS });
    if (res.status !== 200)
      throw new SourceError(`craigslist: HTTP ${res.status} for region ${region}`);
    const listings = parseSearch(res.text, region, q.limit, q.brands);
    return { listings, nextCursor: index + 1 < regions.length ? String(index + 1) : undefined };
  },

  async check(listing: ListingRef, ctx: SourceContext): Promise<Availability> {
    if (!isCraigslistUrl(listing.url)) return { result: "unknown", detail: "not a Craigslist URL" };
    const res = await ctx.http.request({ url: listing.url, headers: HEADERS });
    return postingStatus(res.status, res.text);
  },

  async details(listing: ListingRef, ctx: SourceContext): Promise<ListingDetails | null> {
    if (!isCraigslistUrl(listing.url)) return null;
    const res = await ctx.http.request({ url: listing.url, headers: HEADERS });
    if (postingStatus(res.status, res.text).result !== "live") return null;
    return parsePosting(res.text);
  },
};
