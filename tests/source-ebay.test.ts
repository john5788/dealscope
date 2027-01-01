// SPDX-License-Identifier: AGPL-3.0-or-later
// eBay Browse API (reference notes §5, design §6.2, §7.7). Synthetic fixtures; no network.
import { beforeEach, describe, expect, test } from "bun:test";
import type { SearchLocation } from "../src/domain/location.ts";
import {
  conditionFrom,
  type EbaySettings,
  ebay,
  limitMarketplaces,
  resetEbayTokenCache,
} from "../src/sources/ebay.ts";
import type { HttpRequest } from "../src/sources/http.ts";
import {
  SourceBudgetExhausted,
  SourceError,
  SourceNotConfigured,
  type SourceQuery,
} from "../src/sources/types.ts";
import { ctx, type FakeReply, fakeHttp, fixture, TEST_ENV } from "./helpers/fake-http.ts";

const AUSTIN: SearchLocation = {
  label: "Austin, TX",
  city: "Austin",
  state: "TX",
  zip: "78701",
  lat: 30.27,
  lon: -97.74,
  radiusMiles: 25,
};

function query(o: Partial<SourceQuery<EbaySettings>> = {}, settings: Partial<EbaySettings> = {}) {
  return {
    text: "garmin fenix 8",
    condition: "any" as const,
    location: AUSTIN,
    limit: 50,
    settings: ebay.settings.parse(settings),
    ...o,
  };
}

function api(
  search = fixture("ebay", "search.json"),
  extra: (r: HttpRequest) => FakeReply | undefined = () => undefined,
) {
  return fakeHttp((req) => {
    if (req.url === "https://api.ebay.com/identity/v1/oauth2/token")
      return { body: fixture("ebay", "token.json") };
    if (req.url.startsWith("https://api.ebay.com/buy/browse/v1/item_summary/search"))
      return { body: search };
    return extra(req);
  });
}

const searchUrl = (requests: HttpRequest[]) =>
  new URL(requests.find((r) => r.url.includes("/item_summary/search"))?.url ?? "https://x/");

beforeEach(() => resetEbayTokenCache());

describe("configuration", () => {
  test("needs production keys; sandbox keys are refused with a clear reason", () => {
    expect(ebay.configured(TEST_ENV).ok).toBe(true);
    expect(ebay.configured({ ...TEST_ENV, ebay: undefined })).toMatchObject({ ok: false });
    const sbx = ebay.configured({
      ...TEST_ENV,
      ebay: { clientId: "MyApp-abc-SBX-1234", clientSecret: "s", marketplaceIds: ["EBAY_US"] },
    });
    expect(sbx.ok).toBe(false);
    expect(sbx.reason).toMatch(/sandbox/i);
  });
  test("searching without keys is a configuration error", async () => {
    const { http } = api();
    await expect(
      ebay.search(query(), ctx(http, { ...TEST_ENV, ebay: undefined })),
    ).rejects.toBeInstanceOf(SourceNotConfigured);
  });
  test("defaults", () => {
    expect(ebay.settings.parse({})).toEqual({
      marketplaces: ["EBAY_US"],
      sort: "best_match",
      buyingOptions: ["FIXED_PRICE", "BEST_OFFER", "AUCTION"],
      itemLocationCountry: "US",
      freeShippingOnly: false,
      maxShipping: null,
      localPickup: false,
      returnsAccepted: false,
      categoryIds: [],
      shipToMyZip: true,
    });
  });
});

describe("app token", () => {
  test("client credentials with Basic auth, cached across calls", async () => {
    const { http, requests } = api();
    await ebay.search(query(), ctx(http));
    await ebay.search(query(), ctx(http));
    const tokenCalls = requests.filter((r) => r.url.includes("oauth2/token"));
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]?.method).toBe("POST");
    expect(tokenCalls[0]?.headers?.Authorization).toBe(`Basic ${btoa("test-client:test-secret")}`);
    expect(new URLSearchParams(tokenCalls[0]?.body)).toEqual(
      new URLSearchParams({
        grant_type: "client_credentials",
        scope: "https://api.ebay.com/oauth/api_scope",
      }),
    );
    const searches = requests.filter((r) => r.url.includes("item_summary"));
    expect(searches.every((r) => r.headers?.Authorization === "Bearer v^1.1#test-app-token")).toBe(
      true,
    );
  });
  test("rejected keys are a configuration error", async () => {
    const { http } = fakeHttp((req) =>
      req.url.includes("oauth2/token")
        ? { status: 401, body: '{"error":"invalid_client"}' }
        : undefined,
    );
    await expect(ebay.search(query(), ctx(http))).rejects.toBeInstanceOf(SourceNotConfigured);
  });
});

describe("search request", () => {
  test("query, limit, marketplace, and the ZIP for shipping costs", async () => {
    const { http, requests } = api();
    await ebay.search(query(), ctx(http));
    const url = searchUrl(requests);
    expect(url.searchParams.get("q")).toBe("garmin fenix 8");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.get("offset")).toBe("0");
    expect(url.searchParams.get("sort")).toBeNull();
    // All three buying options by default, which leaves out classified ads.
    expect(url.searchParams.get("filter")?.split(",")).toEqual([
      "buyingOptions:{FIXED_PRICE|BEST_OFFER|AUCTION}",
      "itemLocationCountry:US",
    ]);
    const req = requests.find((r) => r.url.includes("item_summary"));
    expect(req?.headers?.["X-EBAY-C-MARKETPLACE-ID"]).toBe("EBAY_US");
    expect(req?.headers?.["X-EBAY-C-ENDUSERCTX"]).toBe(
      "contextualLocation=country%3DUS%2Czip%3D78701",
    );
  });

  test("every option maps to a filter", async () => {
    const { http, requests } = api();
    await ebay.search(
      query(
        { priceMin: 100, priceMax: 700, condition: "used", limit: 500 },
        {
          sort: "newlyListed",
          buyingOptions: ["FIXED_PRICE", "BEST_OFFER"],
          freeShippingOnly: true,
          localPickup: true,
          returnsAccepted: true,
          categoryIds: ["178893"],
          shipToMyZip: false,
        },
      ),
      ctx(http),
    );
    const url = searchUrl(requests);
    expect(url.searchParams.get("limit")).toBe("200");
    expect(url.searchParams.get("sort")).toBe("newlyListed");
    expect(url.searchParams.get("category_ids")).toBe("178893");
    expect(url.searchParams.get("filter")?.split(",")).toEqual([
      "price:[100.00..700.00]",
      "priceCurrency:USD",
      "conditionIds:{1500|1750|2000|2010|2020|2030|2500|2750|2990|3000|3010|4000|5000|6000|7000}",
      "buyingOptions:{FIXED_PRICE|BEST_OFFER}",
      "itemLocationCountry:US",
      "maxDeliveryCost:0",
      "pickupCountry:US",
      "pickupPostalCode:78701",
      "pickupRadius:25",
      "pickupRadiusUnit:mi",
      "returnsAccepted:true",
    ]);
    expect(
      requests.find((r) => r.url.includes("item_summary"))?.headers?.["X-EBAY-C-ENDUSERCTX"],
    ).toBeUndefined();
  });

  test("an open price range and a shipping cap", async () => {
    const { http, requests } = api();
    await ebay.search(
      query({ priceMax: 300, condition: "new" }, { maxShipping: 15, itemLocationCountry: null }),
      ctx(http),
    );
    expect(searchUrl(requests).searchParams.get("filter")?.split(",")).toEqual([
      "price:[..300.00]",
      "priceCurrency:USD",
      "conditionIds:{1000}",
      "buyingOptions:{FIXED_PRICE|BEST_OFFER|AUCTION}",
      "maxDeliveryCost:15",
    ]);
  });

  test("local pickup needs a ZIP", async () => {
    const { http } = api();
    await expect(
      ebay.search(query({ location: { ...AUSTIN, zip: null } }, { localPickup: true }), ctx(http)),
    ).rejects.toBeInstanceOf(SourceNotConfigured);
  });

  test("works without a location (eBay is nationwide)", async () => {
    const { http, requests } = api();
    await ebay.search(query({ location: null }), ctx(http));
    expect(
      requests.find((r) => r.url.includes("item_summary"))?.headers?.["X-EBAY-C-ENDUSERCTX"],
    ).toBeUndefined();
  });
});

describe("parsing", () => {
  test("fields, total with shipping, and no seller data anywhere", async () => {
    const { http } = api();
    const page = await ebay.search(query(), ctx(http));
    expect(page.listings).toHaveLength(2);
    const [a, b] = page.listings;
    expect(a).toMatchObject({
      sourceListingId: "v1|110000000001|0",
      url: "https://www.ebay.com/itm/110000000001",
      title: "Garmin Fenix 8 51mm AMOLED Sapphire",
      price: 649.99,
      shipping: 12.5,
      currency: "USD",
      imageUrl: "https://i.ebayimg.com/images/g/test1/s-l225.jpg",
      location: "Denver, CO",
      condition: "used",
      seller: null,
      category: "178893",
      delivery: ["shipping"],
    });
    expect(b).toMatchObject({
      price: 499,
      shipping: 0,
      condition: "refurbished",
      imageUrl: null,
      location: null,
    });
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain("some_seller_name");
    expect(serialized).not.toContain("another_seller");
    expect(serialized).not.toContain("feedback");
  });

  test("a listing's address is kept without the search's own words in it, and with its variation", async () => {
    const at = async (itemWebUrl: string) => {
      const body = JSON.stringify({
        total: 1,
        itemSummaries: [{ itemId: "v1|1|0", title: "A thing", itemWebUrl }],
      });
      const { http } = api(body);
      return (await ebay.search(query(), ctx(http))).listings[0]?.url;
    };
    const plain = "https://www.ebay.com/itm/110000000001";
    expect(await at(`${plain}?_skw=garmin+fenix&hash=item1a:g:AbC&amdata=enc%3Axyz`)).toBe(plain);
    expect(await at(`${plain}?_skw=x&var=412345678901&hash=item1a`)).toBe(
      `${plain}?var=412345678901`,
    );
    expect(await at("http://www.ebay.com/itm/1")).toBeUndefined();
  });

  test("an auction without a price is priced at its current bid, and its bids are kept", async () => {
    const body = JSON.stringify({
      total: 1,
      itemSummaries: [
        {
          itemId: "v1|120000000001|0",
          title: "Garmin Fenix 8 47mm",
          itemWebUrl: "https://www.ebay.com/itm/120000000001",
          currentBidPrice: { value: "212.50", currency: "USD" },
          bidCount: 7,
          buyingOptions: ["AUCTION"],
          itemEndDate: "2026-12-24T18:00:00.000Z",
          conditionId: "3000",
        },
      ],
    });
    const { http } = api(body);
    const [l] = (await ebay.search(query(), ctx(http))).listings;
    expect(l).toMatchObject({ price: 212.5 });
    expect(l?.raw).toMatchObject({
      buyingOptions: ["AUCTION"],
      currentBidPrice: { value: "212.50" },
      bidCount: 7,
      itemEndDate: "2026-12-24T18:00:00.000Z",
    });
  });

  test("offset paging: next cursor while eBay says there's more", async () => {
    const { http } = api();
    const first = await ebay.search(query({ limit: 2 }), ctx(http));
    expect(first.nextCursor).toBe("0:2");
    const { http: h2, requests } = api(fixture("ebay", "search-last.json"));
    const last = await ebay.search({ ...query({ limit: 2 }), cursor: "0:2" }, ctx(h2));
    expect(searchUrl(requests).searchParams.get("offset")).toBe("2");
    expect(last.nextCursor).toBeUndefined();
    expect(last.listings[0]).toMatchObject({ condition: "new", shipping: null });
  });

  test("each chosen eBay site is searched in turn, then paging ends", async () => {
    const settings = {
      marketplaces: ["EBAY_US", "EBAY_MOTORS_US"] as EbaySettings["marketplaces"],
    };
    const { http, requests } = api(fixture("ebay", "search-last.json"));
    const first = await ebay.search(query({}, settings), ctx(http));
    expect(first.nextCursor).toBe("1:0");
    const second = await ebay.search({ ...query({}, settings), cursor: "1:0" }, ctx(http));
    expect(second.nextCursor).toBeUndefined();
    const sent = requests
      .filter((r) => r.url.includes("item_summary"))
      .map((r) => r.headers?.["X-EBAY-C-MARKETPLACE-ID"]);
    expect(sent).toEqual(["EBAY_US", "EBAY_MOTORS_US"]);
  });

  test("a cursor for a site that isn't chosen is refused", async () => {
    const { http } = api();
    await expect(ebay.search({ ...query(), cursor: "1:0" }, ctx(http))).rejects.toThrow(
      /malformed cursor/,
    );
  });

  test("the owner's allowed list trims the chosen sites, never to none", () => {
    const both = ebay.settings.parse({ marketplaces: ["EBAY_US", "EBAY_MOTORS_US"] });
    expect(limitMarketplaces(["EBAY_US", "EBAY_MOTORS_US"])(both).notes).toEqual([]);
    const trimmed = limitMarketplaces(["EBAY_MOTORS_US"])(both);
    expect(trimmed.options.marketplaces).toEqual(["EBAY_MOTORS_US"]);
    expect(trimmed.notes).toHaveLength(1);
    const onlyUs = ebay.settings.parse({});
    expect(limitMarketplaces(["EBAY_MOTORS_US"])(onlyUs).options.marketplaces).toEqual([
      "EBAY_MOTORS_US",
    ]);
  });

  test("no results", async () => {
    const { http } = api(fixture("ebay", "search-empty.json"));
    expect(await ebay.search(query(), ctx(http))).toEqual({ listings: [] });
  });
});

describe("conditionFrom", () => {
  test("eBay's condition ids, by eBay's own names for them", () => {
    for (const [id, name, condition] of [
      [1000, "New with tags", "new"],
      [1500, "New other (see details)", "open_box"],
      [1750, "New with imperfections", "open_box"],
      [2000, "Certified - Refurbished", "refurbished"],
      [2010, "Excellent - Refurbished", "refurbished"],
      [2020, "Very Good - Refurbished", "refurbished"],
      [2030, "Good - Refurbished", "refurbished"],
      [2500, "Seller refurbished", "refurbished"],
      [2750, "Like New", "used"],
      [2750, "Graded", "used"],
      [2990, "Pre-owned - Excellent", "used"],
      [3000, "Pre-owned - Good", "used"],
      [3010, "Pre-owned - Fair", "used"],
      [6000, "Acceptable", "used"],
      [7000, "For parts or not working", "for_parts"],
    ] as const)
      expect([id, name, conditionFrom(String(id), name)]).toEqual([id, name, condition]);
    expect(conditionFrom(undefined, "Like New")).toBe("used");
    expect(conditionFrom(undefined, "New")).toBe("new");
    expect(conditionFrom(undefined, undefined)).toBe("unknown");
  });
});

describe("details, availability, comps and catalog samples", () => {
  const ref = {
    sourceListingId: "v1|110000000001|0",
    title: "x",
    url: "https://www.ebay.com/itm/110000000001",
  };
  const itemRoute =
    (body: string, status = 200) =>
    (r: HttpRequest) =>
      r.url.includes("/buy/browse/v1/item/") ? { status, body } : undefined;

  test("details: a store template's styling and scripts aren't part of the description", async () => {
    const item = JSON.parse(fixture("ebay", "item.json")) as Record<string, unknown>;
    item.description =
      "<style>.style1 { border-style: solid; }</style><script>var a = 1;</script><p>Lightly used.</p><p>With charger.</p>";
    const { http } = api(undefined, itemRoute(JSON.stringify(item)));
    const d = await ebay.details?.(ref, ctx(http));
    expect(d?.description).toBe("Lightly used. With charger.");
  });

  test("details: item specifics, MPN, category, photos, plain-text description, no seller", async () => {
    const { http, requests } = api(undefined, itemRoute(fixture("ebay", "item.json")));
    const d = await ebay.details?.(ref, ctx(http));
    const itemReq = requests.find((r) => r.url.includes("/item/"));
    expect(itemReq?.url).toBe(
      "https://api.ebay.com/buy/browse/v1/item/v1%7C110000000001%7C0?fieldgroups=PRODUCT",
    );
    expect(d).toEqual({
      description: "Lightly used Fenix 8, 51mm, sapphire lens. Box & charger included.",
      photos: [
        "https://i.ebayimg.com/images/g/test1/s-l1600.jpg",
        "https://i.ebayimg.com/images/g/test2/s-l1600.jpg",
      ],
      attributes: {
        Brand: "Garmin",
        Model: "Garmin Fenix 8",
        "Case Size": "51 mm",
        Lens: "Sapphire Crystal",
      },
      postedAt: "2026-12-01T10:00:00.000Z",
      location: "Denver, CO",
      condition: "used",
      category: "Jewelry & Watches|Watches, Parts & Accessories|Watches|Smart Watches",
      mpn: "010-02905-10",
    });
    expect(JSON.stringify(d)).not.toContain("some_seller_name");
  });

  test("details of a missing item is null", async () => {
    const { http } = api(undefined, itemRoute("{}", 404));
    expect(await ebay.details?.(ref, ctx(http))).toBeNull();
  });

  test("an item is looked up on each allowed site until one has it", async () => {
    const env = {
      ...TEST_ENV,
      ebay: {
        clientId: "test-client",
        clientSecret: "s",
        marketplaceIds: ["EBAY_US", "EBAY_MOTORS_US"],
      },
    };
    const { http, requests } = api(undefined, (req) =>
      req.url.includes("/item/")
        ? req.headers?.["X-EBAY-C-MARKETPLACE-ID"] === "EBAY_MOTORS_US"
          ? { body: fixture("ebay", "item.json") }
          : { status: 404, body: "{}" }
        : undefined,
    );
    expect(await ebay.details?.(ref, ctx(http, env))).not.toBeNull();
    expect(
      requests
        .filter((r) => r.url.includes("/item/"))
        .map((r) => r.headers?.["X-EBAY-C-MARKETPLACE-ID"]),
    ).toEqual(["EBAY_US", "EBAY_MOTORS_US"]);
  });

  test("availability: 404 or out of stock is gone; in stock is live", async () => {
    const check = async (body: string, status = 200) => {
      const { http } = api(undefined, itemRoute(body, status));
      return (await ebay.check?.(ref, ctx(http)))?.result;
    };
    expect(await check(fixture("ebay", "item.json"))).toBe("live");
    expect(await check(fixture("ebay", "item-oos.json"))).toBe("gone");
    expect(await check("{}", 404)).toBe("gone");
  });

  test("comps: asking prices only (price, shipping, condition, age, category), nothing that identifies a seller", async () => {
    const { http, requests } = api();
    const comps = await ebay.comps(
      { text: "garmin fenix 8", condition: "used", limit: 200 },
      ctx(http),
    );
    expect(comps).toEqual([
      {
        itemId: "v1|110000000001|0",
        title: "Garmin Fenix 8 51mm AMOLED Sapphire",
        price: 649.99,
        shipping: 12.5,
        condition: "used",
        listedAt: "2026-12-01T10:00:00.000Z",
        categoryId: "178893",
      },
      {
        itemId: "v1|110000000002|0",
        title: "Garmin Fenix 8 47mm",
        price: 499,
        shipping: 0,
        condition: "refurbished",
        listedAt: null,
        categoryId: null,
      },
    ]);
    expect(searchUrl(requests).searchParams.get("filter")).toContain("buyingOptions:{FIXED_PRICE}");
  });

  test("comps: a ZIP goes along, so eBay works out the shipping", async () => {
    const { http, requests } = api();
    await ebay.comps({ text: "fenix", condition: "used", limit: 5, zip: "78701" }, ctx(http));
    await ebay.comps({ text: "fenix", condition: "used", limit: 5, zip: null }, ctx(http));
    expect(
      requests
        .filter((r) => r.url.includes("item_summary"))
        .map((r) => r.headers?.["X-EBAY-C-ENDUSERCTX"]),
    ).toEqual(["contextualLocation=country%3DUS%2Czip%3D78701", undefined]);
  });

  test("catalog sample: summaries plus item specifics, barcode and product data for the first N", async () => {
    const { http, requests } = api(undefined, itemRoute(fixture("ebay", "item.json")));
    const sample = await ebay.catalogSample(
      { text: "garmin fenix", items: 2, details: 1 },
      ctx(http),
    );
    expect(sample).toHaveLength(2);
    expect(sample[0]).toEqual({
      itemId: "v1|110000000001|0",
      title: "Garmin Fenix 8 51mm AMOLED Sapphire",
      price: 649.99,
      condition: "used",
      categoryId: "178893",
      categoryPath: "Jewelry & Watches|Watches, Parts & Accessories|Watches|Smart Watches",
      mpn: "010-02905-10",
      aspects: {
        Brand: "Garmin",
        Model: "Garmin Fenix 8",
        "Case Size": "51 mm",
        Lens: "Sapphire Crystal",
      },
      gtins: ["0753759000001"],
      epid: "6005110",
      product: {
        title: "Garmin fenix 8 51mm AMOLED Sapphire GPS Watch",
        mpns: ["010-02905-10"],
        gtins: ["0753759000001"],
      },
    });
    expect(sample[1]).toEqual({
      itemId: "v1|110000000002|0",
      title: "Garmin Fenix 8 47mm",
      price: 499,
      condition: "refurbished",
      categoryId: null,
      categoryPath: null,
      mpn: null,
      aspects: {},
      gtins: [],
      epid: null,
      product: null,
    });
    expect(requests.filter((r) => r.url.includes("/item/"))).toHaveLength(1);
  });
});

describe("eBay's daily limit", () => {
  /** eBay refusing a search with 429, and what its Analytics API says about the limit. */
  const refused = (analytics: FakeReply) => {
    const { http, requests } = fakeHttp((req) => {
      if (req.url.endsWith("/oauth2/token")) return { body: fixture("ebay", "token.json") };
      if (req.url.includes("/rate_limit/")) return analytics;
      return { status: 429, body: JSON.stringify({ errors: [{ message: "Too many requests" }] }) };
    });
    const until: string[] = [];
    const run = ebay
      .search(query(), { ...ctx(http), usedUpUntil: (x) => until.push(x) })
      .then(() => null)
      .catch((err: unknown) => err);
    return { run, until, searches: () => requests.filter((r) => r.url.includes("/search")).length };
  };
  const limit = (remaining: number, reset: string): FakeReply => ({
    body: JSON.stringify({
      rateLimits: [
        {
          apiName: "browse",
          resources: [
            { name: "buy.browse", rates: [{ limit: 5000, remaining, reset, timeWindow: 86400 }] },
            { name: "buy.browse.item.bulk", rates: [{ limit: 5000, remaining: 5000, reset }] },
          ],
        },
      ],
    }),
  });
  const reset = new Date(Date.now() + 5 * 3600_000).toISOString();

  test("used up: says until when, after one try, and it isn't eBay failing", async () => {
    const r = refused(limit(0, reset));
    const err = await r.run;
    expect(err).toBeInstanceOf(SourceBudgetExhausted);
    expect((err as Error).message).toContain(reset);
    expect(r.until).toEqual([reset]);
    expect(r.searches()).toBe(1);
  });
  test("some left: an ordinary failure, and nothing is held back", async () => {
    const r = refused(limit(1200, reset));
    const err = await r.run;
    expect(err).toBeInstanceOf(SourceError);
    expect(err).not.toBeInstanceOf(SourceBudgetExhausted);
    expect(r.until).toEqual([]);
  });
  test("eBay doesn't say: asked again in an hour", async () => {
    const r = refused({ status: 500 });
    expect(await r.run).toBeInstanceOf(SourceBudgetExhausted);
    const wait = Date.parse(r.until[0] ?? "") - Date.now();
    expect(wait).toBeGreaterThan(55 * 60_000);
    expect(wait).toBeLessThanOrEqual(3600_000);
  });
});
