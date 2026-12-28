// SPDX-License-Identifier: AGPL-3.0-or-later
// Facebook Marketplace (reference notes §2, live probe 2026-12-12). Synthetic fixtures; no network.
import { describe, expect, test } from "bun:test";
import type { SearchLocation } from "../src/domain/location.ts";
import {
  type FacebookSettings,
  facebook,
  parseGraphqlBody,
  parseResults,
} from "../src/sources/facebook.ts";
import type { HttpRequest } from "../src/sources/http.ts";
import {
  SourceBlocked,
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

function query(
  o: Partial<SourceQuery<FacebookSettings>> = {},
  settings: Partial<FacebookSettings> = {},
) {
  return {
    text: "garmin",
    condition: "any" as const,
    location: AUSTIN,
    limit: 50,
    settings: facebook.settings.parse(settings),
    ...o,
  };
}

const routes =
  (
    search: string = fixture("facebook", "search-page1.json"),
    token = fixture("facebook", "token-page.html"),
  ) =>
  (req: HttpRequest): FakeReply | undefined => {
    if (req.url.startsWith("https://www.facebook.com/marketplace/")) {
      return {
        body: token,
        url: "https://www.facebook.com/marketplace/austin/search/?query=garmin",
      };
    }
    if (req.url === "https://www.facebook.com/api/graphql/") return { body: search };
    return undefined;
  };

function graphqlVariables(req: HttpRequest | undefined) {
  const form = new URLSearchParams(req?.body ?? "");
  return { form, variables: JSON.parse(form.get("variables") ?? "{}") };
}

describe("settings and configuration", () => {
  test("defaults: local pickup only, any condition, any age", () => {
    expect(facebook.settings.parse({})).toEqual({
      localOnly: true,
      listedWithinDays: null,
    });
  });
  test("needs a doc_id", () => {
    expect(facebook.configured(TEST_ENV).ok).toBe(true);
    expect(facebook.configured({ ...TEST_ENV, facebook: { docId: "" } }).ok).toBe(false);
  });
  test("needs a location", async () => {
    const { http } = fakeHttp(routes());
    await expect(facebook.search(query({ location: null }), ctx(http))).rejects.toBeInstanceOf(
      SourceNotConfigured,
    );
  });
});

describe("request", () => {
  test("token page first, then the GraphQL POST with the token, headers and variables", async () => {
    const { http, requests } = fakeHttp(routes());
    await facebook.search(query({ priceMin: 100, priceMax: 400 }), ctx(http));
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe("https://www.facebook.com/marketplace/search/?query=garmin");
    expect(requests[0]?.headers?.["User-Agent"]).toContain("iPhone");
    const post = requests[1];
    expect(post?.method).toBe("POST");
    expect(post?.headers?.["x-fb-lsd"]).toBe("TestLsdToken_123");
    expect(post?.headers?.Referer).toBe(
      "https://www.facebook.com/marketplace/austin/search/?query=garmin",
    );
    expect(post?.headers?.["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const { form, variables } = graphqlVariables(post);
    expect(form.get("doc_id")).toBe("1234567890");
    expect(form.get("lsd")).toBe("TestLsdToken_123");
    expect(form.get("fb_api_req_friendly_name")).toBe(
      "CometMarketplaceSearchContentContainerQuery",
    );
    expect(variables.count).toBe(24);
    expect(variables.cursor).toBeUndefined();
    expect(variables.params.bqf).toEqual({ callsite: "COMMERCE_MKTPLACE_WWW", query: "garmin" });
    const p = variables.params.browse_request_params;
    expect(p.commerce_enable_shipping).toBe(false);
    expect(p.commerce_enable_local_pickup).toBe(true);
    expect(p.filter_location_latitude).toBe(30.27);
    expect(p.filter_location_longitude).toBe(-97.74);
    expect(p.filter_radius_km).toBe(40); // 25 miles
    expect(p.filter_price_lower_bound).toBe(10000); // cents
    expect(p.filter_price_upper_bound).toBe(40000);
    expect(p.commerce_search_and_rp_condition).toBeNull();
    expect(p.commerce_search_and_rp_ctime_days).toBeNull();
  });

  test("options: shipped items, listed within", async () => {
    const { http, requests } = fakeHttp(routes());
    await facebook.search(query({}, { localOnly: false, listedWithinDays: 7 }), ctx(http));
    const p = graphqlVariables(requests[1]).variables.params.browse_request_params;
    expect(p.commerce_enable_shipping).toBe(true);
    expect(p.commerce_search_and_rp_ctime_days).toBe("7");
  });

  test("the search's condition maps: new is new, used is like new, good or fair", async () => {
    for (const [condition, expected] of [
      ["new", "new"],
      ["used", "used_like_new,used_good,used_fair"],
    ] as const) {
      const { http, requests } = fakeHttp(routes());
      await facebook.search(query({ condition }), ctx(http));
      expect(
        graphqlVariables(requests[1]).variables.params.browse_request_params
          .commerce_search_and_rp_condition,
      ).toBe(expected);
    }
  });

  test("the token is also found in a script call; the next page reuses it", async () => {
    const { http, requests } = fakeHttp(
      routes(undefined, fixture("facebook", "token-page-script.html")),
    );
    const first = await facebook.search(query(), ctx(http));
    expect(requests[1]?.headers?.["x-fb-lsd"]).toBe("ScriptToken_456");
    const before = requests.length;
    await facebook.search({ ...query(), cursor: first.nextCursor }, ctx(http));
    expect(requests.length - before).toBe(1); // no second token fetch
    const { variables } = graphqlVariables(requests.at(-1));
    expect(variables.cursor).toBe('{"pg":0,"c2c":{"it":15}}');
    expect(requests.at(-1)?.headers?.["x-fb-lsd"]).toBe("ScriptToken_456");
  });

  test("a login wall instead of a token is a block", async () => {
    const { http } = fakeHttp((req) =>
      req.url.includes("/marketplace/")
        ? {
            body: fixture("facebook", "login-page.html"),
            url: "https://www.facebook.com/login/?next=x",
          }
        : undefined,
    );
    await expect(facebook.search(query(), ctx(http))).rejects.toBeInstanceOf(SourceBlocked);
  });

  test("no token anywhere is an error", async () => {
    const { http } = fakeHttp(() => ({ body: "<html><title>Marketplace</title></html>" }));
    await expect(facebook.search(query(), ctx(http))).rejects.toBeInstanceOf(SourceError);
  });

  test("an error response is reported", async () => {
    const { http } = fakeHttp(routes(fixture("facebook", "search-error.json")));
    await expect(facebook.search(query(), ctx(http))).rejects.toThrow(/something went wrong/);
  });

  test("a rate limit keeps Facebook's code and description for the server log", async () => {
    const body =
      'for (;;);{"error":1675004,"errorSummary":"Rate limit exceeded","errorDescription":"Please wait a few minutes before you try again."}';
    const { http } = fakeHttp(routes(body));
    const err = await facebook.search(query(), ctx(http)).catch((e: unknown) => e);
    expect((err as SourceError).message).toBe("facebook: search failed: Rate limit exceeded");
    expect((err as SourceError).detail).toEqual({
      code: 1675004,
      summary: "Rate limit exceeded",
      description: "Please wait a few minutes before you try again.",
    });
  });
});

describe("parsing", () => {
  const run = async (o: Partial<SourceQuery<FacebookSettings>> = {}) => {
    const { http } = fakeHttp(routes());
    return facebook.search(query(o), ctx(http));
  };

  test("fields", async () => {
    const [a] = (await run()).listings;
    expect(a).toMatchObject({
      sourceListingId: "900000000000001",
      url: "https://www.facebook.com/marketplace/item/900000000000001/",
      title: "Garmin Fenix 7 Pro Sapphire",
      price: 250,
      originalPrice: 300,
      shipping: null,
      currency: "USD",
      imageUrl: "https://scontent-test.xx.fbcdn.net/v/t39/p1.jpg?oh=sig1",
      location: "Austin, TX",
      condition: "used",
      seller: "Test Seller",
      category: "1001",
      delivery: ["local"],
      siteStatus: "live",
    });
  });

  test("a title's New before a brand the catalog knows is new", () => {
    const body = fixture("facebook", "search-page1.json").replaceAll(
      "Garmin Edge",
      "New Garmin Edge",
    );
    const { listings } = parseResults(parseGraphqlBody(body), { limit: 50, brands: ["Garmin"] });
    expect(listings.filter((l) => l.condition === "new").map((l) => l.title)).toEqual([
      "New Garmin Edge 840 bike computer",
    ]);
  });

  test("price fallbacks, delivery and site status", async () => {
    const byId = Object.fromEntries((await run()).listings.map((l) => [l.sourceListingId, l]));
    expect(byId["900000000000002"]).toMatchObject({
      price: 1099.5,
      imageUrl: "https://scontent-test.xx.fbcdn.net/v/t39/p2.jpg",
      location: "Round Rock, Texas",
      delivery: ["local", "shipping"],
      siteStatus: "pending",
    });
    expect(byId["900000000000003"]).toMatchObject({
      price: 80,
      location: "Kyle, TX",
      siteStatus: "sold",
      imageUrl: null,
    });
    expect(byId["900000000000004"]).toMatchObject({ price: 0, delivery: ["shipping"] });
  });

  test("ads, empty ids and repeated ids are skipped", async () => {
    expect((await run()).listings.map((l) => l.sourceListingId)).toEqual([
      "900000000000001",
      "900000000000002",
      "900000000000003",
      "900000000000004",
    ]);
  });

  test("prices outside the requested range are dropped; unpriced listings pass", async () => {
    const ids = (await run({ priceMin: 100, priceMax: 500 })).listings.map(
      (l) => l.sourceListingId,
    );
    expect(ids).toEqual(["900000000000001"]);
  });

  test("the limit applies", async () => {
    expect((await run({ limit: 2 })).listings).toHaveLength(2);
  });

  test("a next cursor when there's another page; none on the last page", async () => {
    expect((await run()).nextCursor).toBeDefined();
    const { http } = fakeHttp(routes(fixture("facebook", "search-page2.json")));
    const last = await facebook.search(query(), ctx(http));
    expect(last.nextCursor).toBeUndefined();
    expect(last.listings.map((l) => l.title)).toEqual(["Garmin Forerunner 265"]);
  });

  test("a malformed cursor is an error, not a silent first page", async () => {
    const { http } = fakeHttp(routes());
    await expect(
      facebook.search({ ...query(), cursor: "not-a-cursor" }, ctx(http)),
    ).rejects.toBeInstanceOf(SourceError);
  });
});

describe("availability and details", () => {
  const ref = {
    sourceListingId: "900000000000001",
    title: "x",
    url: "https://www.facebook.com/marketplace/item/900000000000001/",
  };
  const at = (reply: FakeReply) => {
    const { http, requests } = fakeHttp(() => reply);
    return { http, requests };
  };

  test("og:title means live; a bare 'Facebook' title means gone; anything else unknown", async () => {
    expect(
      (await facebook.check?.(ref, ctx(at({ body: fixture("facebook", "item-live.html") }).http)))
        ?.result,
    ).toBe("live");
    expect(
      (await facebook.check?.(ref, ctx(at({ body: fixture("facebook", "item-gone.html") }).http)))
        ?.result,
    ).toBe("gone");
    expect(
      (await facebook.check?.(ref, ctx(at({ body: fixture("facebook", "login-page.html") }).http)))
        ?.result,
    ).toBe("unknown");
    expect((await facebook.check?.(ref, ctx(at({ status: 404 }).http)))?.result).toBe("gone");
    expect((await facebook.check?.(ref, ctx(at({ status: 302 }).http)))?.result).toBe("unknown");
    // Server errors throw after retries; the run executor counts a failed check as unknown.
    await expect(facebook.check?.(ref, ctx(at({ status: 500 }).http))).rejects.toBeInstanceOf(
      SourceError,
    );
  });

  test("the check fetches the item page by id", async () => {
    const { http, requests } = at({ body: fixture("facebook", "item-live.html") });
    await facebook.check?.(ref, ctx(http));
    expect(requests[0]?.url).toBe("https://www.facebook.com/marketplace/item/900000000000001/");
  });

  test("details logged out: the main photo and the city; no seller description", async () => {
    const d = await facebook.details?.(
      ref,
      ctx(at({ body: fixture("facebook", "item-live.html") }).http),
    );
    expect(d).toEqual({
      description: null,
      photos: ["https://scontent-test.xx.fbcdn.net/v/t39/p1-large.jpg?oh=sig2"],
      attributes: {},
      postedAt: null,
      location: "Austin, Texas",
    });
    // Said wherever its details are shown, so an empty description isn't mistaken for none.
    expect(facebook.detailsLimit).toContain("no description");
    expect(
      await facebook.details?.(ref, ctx(at({ body: fixture("facebook", "item-gone.html") }).http)),
    ).toBeNull();
  });

  test("ids that aren't numeric aren't fetched", async () => {
    const { http, requests } = at({ body: "" });
    expect((await facebook.check?.({ ...ref, sourceListingId: "../x" }, ctx(http)))?.result).toBe(
      "unknown",
    );
    expect(requests).toHaveLength(0);
  });
});
