// SPDX-License-Identifier: AGPL-3.0-or-later
// Serves a synthetic catalog sample as eBay Browse API responses, so mining tests can go through
// the real eBay source: search pages of item summaries (with ePIDs), then item details for the
// first items (item specifics, barcode and eBay's product data).
import type { CatalogItem } from "../../src/sources/ebay.ts";
import type { HttpRequest } from "../../src/sources/http.ts";
import type { Sample } from "../fixtures/catalog/samples.ts";
import { type FakeReply, fixture } from "./fake-http.ts";

const CONDITION_IDS: Record<string, string> = {
  new: "1000",
  open_box: "1500",
  refurbished: "2000",
  used: "3000",
  for_parts: "7000",
};

function summary(i: CatalogItem) {
  return {
    itemId: i.itemId,
    title: i.title,
    price: i.price === null ? undefined : { value: i.price.toFixed(2), currency: "USD" },
    conditionId: CONDITION_IDS[i.condition] ?? "3000",
    categories: i.categoryId ? [{ categoryId: i.categoryId }] : [],
    itemWebUrl: `https://www.ebay.com/itm/${i.itemId.split("|")[1]}`,
    ...(i.epid ? { epid: i.epid } : {}),
  };
}

function detail(i: CatalogItem) {
  return {
    ...summary(i),
    categoryId: i.categoryId,
    categoryPath: i.categoryPath,
    mpn: i.mpn ?? undefined,
    gtin: i.gtins[0],
    product: i.product ?? undefined,
    localizedAspects: Object.entries(i.aspects).map(([name, value]) => ({
      type: "STRING",
      name,
      value,
    })),
  };
}

/** A fake-http route answering eBay token, search and item requests from the samples by query. */
export function ebayCatalogRoute(samples: Record<string, Sample>) {
  return (req: HttpRequest): FakeReply | undefined => {
    if (req.url === "https://api.ebay.com/identity/v1/oauth2/token")
      return { body: fixture("ebay", "token.json") };
    const u = new URL(req.url);
    if (u.pathname === "/buy/browse/v1/item_summary/search") {
      const sample = samples[(u.searchParams.get("q") ?? "").toLowerCase()];
      const items = sample?.items ?? [];
      const offset = Number(u.searchParams.get("offset") ?? 0);
      const limit = Number(u.searchParams.get("limit") ?? 50);
      const page = items.slice(offset, offset + limit);
      return {
        body: JSON.stringify({
          total: items.length,
          offset,
          limit,
          ...(offset + limit < items.length ? { next: "more" } : {}),
          itemSummaries: page.map(summary),
        }),
      };
    }
    if (u.pathname.startsWith("/buy/browse/v1/item/")) {
      const id = decodeURIComponent(u.pathname.slice("/buy/browse/v1/item/".length));
      for (const s of Object.values(samples)) {
        const i = s.items.findIndex((x) => x.itemId === id);
        const item = s.items[i];
        if (item && i < s.details) return { body: JSON.stringify(detail(item)) };
      }
      return { status: 404, body: "{}" };
    }
    return undefined;
  };
}

/**
 * A fake-http route answering eBay searches with these asking listings (for comps). Shipping worked
 * out by distance has a cost only in an answer to a request with a ZIP, as on eBay.
 */
export function ebayAskingRoute(
  items: readonly {
    title: string;
    price: number;
    ageDays?: number;
    condition?: string;
    id?: string;
    shipping?: number;
  }[],
  now: string,
) {
  return (req: HttpRequest): FakeReply | undefined => {
    if (req.url === "https://api.ebay.com/identity/v1/oauth2/token")
      return { body: fixture("ebay", "token.json") };
    if (!req.url.startsWith("https://api.ebay.com/buy/browse/v1/item_summary/search"))
      return undefined;
    const zip = (req.headers?.["X-EBAY-C-ENDUSERCTX"] ?? "").includes("zip%3D");
    const calculated = (cost: number) => ({
      shippingCostType: "CALCULATED",
      ...(zip ? { shippingCost: { value: cost.toFixed(2), currency: "USD" } } : {}),
    });
    return {
      body: JSON.stringify({
        total: items.length,
        offset: 0,
        limit: 200,
        itemSummaries: items.map((it, i) => ({
          itemId: it.id ?? `v1|9${String(i).padStart(8, "0")}|0`,
          title: it.title,
          price: { value: it.price.toFixed(2), currency: "USD" },
          conditionId: CONDITION_IDS[it.condition ?? "used"] ?? "3000",
          categories: [{ categoryId: "178893" }],
          itemCreationDate: new Date(
            Date.parse(now) - (it.ageDays ?? 3) * 86_400_000,
          ).toISOString(),
          itemWebUrl: `https://www.ebay.com/itm/9${i}`,
          ...(it.shipping === undefined ? {} : { shippingOptions: [calculated(it.shipping)] }),
        })),
      }),
    };
  };
}
