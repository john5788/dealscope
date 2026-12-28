// SPDX-License-Identifier: AGPL-3.0-or-later
// OfferUp (reference notes §4, live probe 2026-12-12). Synthetic fixtures; no network.
import { describe, expect, test } from "bun:test";
import type { SearchLocation } from "../src/domain/location.ts";
import { type OfferUpSettings, offerup, parseSearch } from "../src/sources/offerup.ts";
import { SourceError, SourceNotConfigured, type SourceQuery } from "../src/sources/types.ts";
import { ctx, fakeHttp, fixture } from "./helpers/fake-http.ts";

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
  o: Partial<SourceQuery<OfferUpSettings>> = {},
  settings: Partial<OfferUpSettings> = {},
) {
  return {
    text: "garmin watch",
    condition: "any" as const,
    location: AUSTIN,
    limit: 50,
    settings: offerup.settings.parse(settings),
    ...o,
  };
}

const page = () => fakeHttp(() => ({ body: fixture("offerup", "search.html") }));

describe("settings", () => {
  test("defaults: newest first, any condition", () => {
    expect(offerup.settings.parse({})).toEqual({ sort: "-posted" });
  });
  test("search only: no availability check or details (design §6.2)", () => {
    expect(offerup.check).toBeUndefined();
    expect(offerup.details).toBeUndefined();
    expect([...offerup.capabilities]).toEqual(["search"]);
  });
});

describe("request", () => {
  test("URL parameters and the location cookie", async () => {
    const { http, requests } = page();
    await offerup.search(query({ priceMin: 100, priceMax: 400.5 }), ctx(http));
    const url = new URL(requests[0]?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://offerup.com/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "garmin watch",
      radius: "30",
      SORT: "-posted",
      PRICE_MIN: "100",
      PRICE_MAX: "401",
    });
    const cookie = requests[0]?.headers?.Cookie ?? "";
    expect(cookie.startsWith("ou.location=")).toBe(true);
    expect(JSON.parse(decodeURIComponent(cookie.slice("ou.location=".length)))).toEqual({
      city: "Austin",
      state: "TX",
      zipCode: "78701",
      longitude: -97.74,
      latitude: 30.27,
      source: "user",
    });
  });

  test("the radius rounds up to OfferUp's steps; beyond 50 miles means maximum", async () => {
    const radius = async (miles: number) => {
      const { http, requests } = page();
      await offerup.search(query({ location: { ...AUSTIN, radiusMiles: miles } }), ctx(http));
      return new URL(requests[0]?.url ?? "").searchParams.get("radius");
    };
    expect(await radius(3)).toBe("5");
    expect(await radius(12)).toBe("20");
    expect(await radius(25)).toBe("30");
    expect(await radius(40)).toBe("50");
    expect(await radius(200)).toBe("80");
  });

  test("condition: new is new; everything else is used", async () => {
    const cond = async (o: Partial<SourceQuery<OfferUpSettings>>) => {
      const { http, requests } = page();
      await offerup.search(query(o), ctx(http));
      return new URL(requests[0]?.url ?? "").searchParams.get("CONDITION");
    };
    expect(await cond({})).toBeNull();
    expect(await cond({ condition: "new" })).toBe("NEW");
    // OfferUp's USED would leave out open box, refurbished and broken: ask for all, drop new.
    expect(await cond({ condition: "used" })).toBeNull();
    const { http } = page();
    const used = await offerup.search(query({ condition: "used" }), ctx(http));
    expect(used.listings.map((l) => l.condition)).not.toContain("new");
    expect(used.listings.length).toBeGreaterThan(0);
  });

  test("needs a location", async () => {
    const { http } = page();
    await expect(offerup.search(query({ location: null }), ctx(http))).rejects.toBeInstanceOf(
      SourceNotConfigured,
    );
  });

  test("a page without the embedded data is an error (the layout changed)", async () => {
    const { http } = fakeHttp(() => ({ body: fixture("offerup", "search-no-data.html") }));
    await expect(offerup.search(query(), ctx(http))).rejects.toBeInstanceOf(SourceError);
  });
});

describe("parsing", () => {
  test("fields, with each listing once although the page embeds it twice", async () => {
    const { http } = page();
    const { listings, nextCursor } = await offerup.search(query(), ctx(http));
    expect(nextCursor).toBeUndefined();
    expect(listings.map((l) => l.sourceListingId)).toEqual([
      "aaaaaaaa-0000-4000-8000-000000000001",
      "aaaaaaaa-0000-4000-8000-000000000002",
      "aaaaaaaa-0000-4000-8000-000000000003",
    ]);
    expect(listings[0]).toMatchObject({
      url: "https://offerup.com/item/detail/aaaaaaaa-0000-4000-8000-000000000001",
      title: "Garmin epix Pro (Gen 2) 47mm Sapphire",
      price: 300,
      shipping: null,
      currency: "USD",
      imageUrl: "https://images.offerup.com/test=/250x333/aa/one.jpg",
      location: "Austin, TX",
      condition: "used",
      seller: null,
      delivery: ["local"],
    });
    expect(listings[1]).toMatchObject({
      price: 1050,
      delivery: ["local", "shipping"],
      condition: "used",
    });
    expect(listings[2]).toMatchObject({
      price: 0,
      imageUrl: null,
      location: null,
      condition: "new",
    });
  });

  test("price range and limit", async () => {
    const { http } = page();
    const inRange = await offerup.search(query({ priceMin: 100, priceMax: 500 }), ctx(http));
    expect(inRange.listings.map((l) => l.price)).toEqual([300]);
    const { http: h2 } = page();
    expect((await offerup.search(query({ limit: 1 }), ctx(h2))).listings).toHaveLength(1);
  });
});

test("a listing OfferUp gives no condition for takes it from its title", () => {
  const plain = fixture("offerup", "search.html");
  const said = plain
    .replaceAll('"Garmin epix Pro (Gen 2) 47mm Sapphire"', '"Brand New Garmin epix Pro (Gen 2)"')
    .replaceAll('"Garmin Edge 1050"', '"Brand New Garmin Edge 1050"');
  const at = (h: string, title: string) =>
    parseSearch(h, { limit: 50 }).find((l) => l.title === title)?.condition;
  // OfferUp says nothing about the epix: used, unless its title plainly says new.
  expect(at(plain, "Garmin epix Pro (Gen 2) 47mm Sapphire")).toBe("used");
  expect(at(said, "Brand New Garmin epix Pro (Gen 2)")).toBe("new");
  // It says "Used (normal wear)" for the Edge: the site's word wins over the title's.
  expect(at(said, "Brand New Garmin Edge 1050")).toBe("used");
  // "New" before a brand the catalog knows is plain too.
  const title = "New Garmin epix Pro";
  const branded = plain.replaceAll('"Garmin epix Pro (Gen 2) 47mm Sapphire"', `"${title}"`);
  expect(
    parseSearch(branded, { limit: 50, brands: ["Garmin"] }).find((l) => l.title === title)
      ?.condition,
  ).toBe("new");
});
