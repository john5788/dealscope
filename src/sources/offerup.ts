// SPDX-License-Identifier: AGPL-3.0-or-later
// OfferUp (design §6.2, §6.3; reference notes §4; live probe 2026-12-12).
// Search only: item pages sit behind Cloudflare, so there's no availability check or details.
// Listings are embedded in the page's __NEXT_DATA__ as ModularFeedListing objects; the nesting
// changes, so the whole tree is walked. Location goes in the ou.location cookie.
import { load } from "cheerio/slim";
import { z } from "zod";
import { snapUpToStep } from "../domain/location.ts";
import { conditionFromTitle, parsePrice } from "../domain/text.ts";
import {
  type ListingCondition,
  type RawListing,
  type Source,
  type SourceContext,
  SourceError,
  SourceNotConfigured,
  type SourcePage,
  type SourceQuery,
} from "./types.ts";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

/** OfferUp's distance choices in miles; 80 is its "Maximum". */
export const RADIUS_STEPS = [5, 10, 20, 30, 50, 80] as const;

export const offerupSettings = z
  .object({
    sort: z
      .enum(["-posted", "best_match", "distance", "price", "-price"])
      .default("-posted")
      .meta({
        label: "Sort",
        applies: "site",
        choiceLabels: {
          "-posted": "Newest first",
          best_match: "Best match",
          distance: "Closest first",
          price: "Price: low to high",
          "-price": "Price: high to low",
        },
      }),
  })
  .strict();

export type OfferUpSettings = z.infer<typeof offerupSettings>;

function radiusParam(miles: number): number {
  return snapUpToStep(miles, RADIUS_STEPS);
}

export function searchRequest(q: SourceQuery<OfferUpSettings>): { url: string; cookie: string } {
  const loc = q.location;
  if (!loc) throw new SourceNotConfigured("offerup: set a search location");
  const p = new URLSearchParams({
    q: q.text,
    radius: String(radiusParam(loc.radiusMiles)),
    SORT: q.settings.sort,
  });
  // The search's condition is the only one. New is new; everything else is used. OfferUp takes
  // one condition, and its USED leaves out open box, refurbished and broken, so a used search
  // asks for everything and drops the new listings after parsing.
  if (q.condition === "new") p.set("CONDITION", "NEW");
  if (q.priceMin !== undefined) p.set("PRICE_MIN", String(Math.floor(q.priceMin)));
  if (q.priceMax !== undefined) p.set("PRICE_MAX", String(Math.ceil(q.priceMax)));
  const location = {
    city: loc.city,
    state: loc.state,
    zipCode: loc.zip ?? "",
    longitude: loc.lon,
    latitude: loc.lat,
    source: "user",
  };
  return {
    url: `https://offerup.com/search?${p}`,
    cookie: `ou.location=${encodeURIComponent(JSON.stringify(location))}`,
  };
}

type Json = Record<string, unknown>;

function collectListings(node: unknown, out: Json[]): void {
  if (Array.isArray(node)) {
    for (const v of node) collectListings(v, out);
  } else if (node && typeof node === "object") {
    const o = node as Json;
    if (o.__typename === "ModularFeedListing") out.push(o);
    for (const v of Object.values(o)) collectListings(v, out);
  }
}

function conditionOf(
  text: unknown,
  title: string,
  brands: readonly string[] | undefined,
): ListingCondition {
  const t = typeof text === "string" ? text.toLowerCase() : "";
  if (!t) return conditionFromTitle(title, brands);
  if (t.startsWith("new")) return "new";
  if (t.includes("open box")) return "open_box";
  if (t.includes("recondition") || t.includes("refurb")) return "refurbished";
  if (t.includes("parts") || t.includes("broken")) return "for_parts";
  return "used";
}

export function parseSearch(
  html: string,
  q: Pick<SourceQuery<unknown>, "limit" | "priceMin" | "priceMax" | "brands">,
): RawListing[] {
  const script = load(html)("script#__NEXT_DATA__").first().text();
  if (!script) throw new SourceError("offerup: no __NEXT_DATA__ on the search page");
  let data: unknown;
  try {
    data = JSON.parse(script);
  } catch {
    throw new SourceError("offerup: __NEXT_DATA__ is not JSON");
  }
  const found: Json[] = [];
  collectListings(data, found);
  const seen = new Set<string>();
  const out: RawListing[] = [];
  for (const item of found) {
    if (out.length >= q.limit) break;
    const id = String(item.listingId ?? item.id ?? "").trim();
    const title = String(item.title ?? "").trim();
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const price = parsePrice(item.price ?? null);
    if (price !== null) {
      if (q.priceMin !== undefined && price < q.priceMin) continue;
      if (q.priceMax !== undefined && price > q.priceMax) continue;
    }
    const image = item.image as { url?: unknown } | null | undefined;
    const flags = Array.isArray(item.flags) ? item.flags.map(String) : [];
    const delivery: ("local" | "shipping")[] = ["local"];
    if (flags.some((f) => f.includes("SHIP"))) delivery.push("shipping");
    out.push({
      sourceListingId: id,
      url: `https://offerup.com/item/detail/${encodeURIComponent(id)}`,
      title,
      price,
      shipping: null,
      currency: "USD",
      imageUrl:
        typeof image?.url === "string" && image.url.startsWith("https://") ? image.url : null,
      location:
        typeof item.locationName === "string" && item.locationName.trim()
          ? item.locationName.trim()
          : null,
      // OfferUp doesn't always say: then the title may.
      condition: conditionOf(item.conditionText, title, q.brands),
      seller: null,
      delivery,
      raw: item,
    });
  }
  return out;
}

export const offerup: Source<OfferUpSettings> = {
  name: "offerup",
  displayName: "OfferUp",
  local: true,
  capabilities: new Set(["search"]),
  settings: offerupSettings,
  configured: () => ({ ok: true }),
  ready: (q) =>
    q.location ? { ok: true } : { ok: false, reason: "set your search location in Settings" },

  async search(q: SourceQuery<OfferUpSettings>, ctx: SourceContext): Promise<SourcePage> {
    const { url, cookie } = searchRequest(q);
    const res = await ctx.http.request({ url, headers: { ...HEADERS, Cookie: cookie } });
    if (res.status !== 200) throw new SourceError(`offerup: search returned HTTP ${res.status}`);
    const listings = parseSearch(res.text, q);
    return {
      listings: q.condition === "used" ? listings.filter((l) => l.condition !== "new") : listings,
    };
  },
};
