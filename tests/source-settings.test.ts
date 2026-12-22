// SPDX-License-Identifier: AGPL-3.0-or-later
// The three settings layers (design §6.3): owner limits, user defaults, per-search overrides.
import { describe, expect, test } from "bun:test";
import { findPlaces, type Place } from "../src/domain/places.ts";
import {
  DEFAULT_RADIUS_MILES,
  mergeSourceSettings,
  overrideFor,
  PlaceSchema,
  SearchParamsSchema,
  SourceLayerSchema,
  UserSourceLayerSchema,
} from "../src/domain/source-settings.ts";
import { craigslist, limitRegions } from "../src/sources/craigslist.ts";
import { facebook } from "../src/sources/facebook.ts";

const place = (q: string): Place => {
  const p = findPlaces(q)[0];
  if (!p) throw new Error(`no place for ${q}`);
  return p;
};
const AUSTIN = place("Austin, TX");
const DENVER = place("Denver, CO");
const owner = { enabled: true, maxPages: 3 };
const fb = (o: Partial<Parameters<typeof mergeSourceSettings>[0]> = {}) =>
  mergeSourceSettings({
    owner,
    home: AUSTIN,
    homeRadiusMiles: 30,
    parseOptions: (r) => facebook.settings.parse(r),
    ...o,
  });

describe("mergeSourceSettings", () => {
  test("with nothing set, home and the source's defaults apply", () => {
    const e = fb();
    expect(e.enabled).toBe(true);
    expect(e.location).toEqual({ ...AUSTIN, radiusMiles: 30 });
    expect(e.options).toEqual({ localOnly: true, listedWithinDays: null });
    expect(e).toMatchObject({ condition: "any", maxPages: 3, notes: [] });
    expect(e.priceMin).toBeUndefined();
  });

  test("no home and no radius: no location, default radius kept for later", () => {
    const e = fb({ home: null, homeRadiusMiles: null });
    expect(e.location).toBeNull();
    expect(fb({ homeRadiusMiles: null }).location?.radiusMiles).toBe(DEFAULT_RADIUS_MILES);
  });

  test("user defaults set options; a search override beats them and can move the location", () => {
    const user = { options: { localOnly: false, listedWithinDays: 7 } };
    const withUser = fb({ user });
    expect(withUser.location).toEqual({ ...AUSTIN, radiusMiles: 30 });
    expect(withUser.options).toMatchObject({ localOnly: false, listedWithinDays: 7 });
    const both = fb({
      user,
      override: {
        place: DENVER,
        radiusMiles: 50,
        options: { listedWithinDays: 1 },
        priceMax: 600,
      },
    });
    expect(both.location).toEqual({ ...DENVER, radiusMiles: 50 });
    expect(both.options).toMatchObject({ localOnly: false, listedWithinDays: 1 }); // options merge key by key
    expect(both.priceMax).toBe(600);
  });

  test("the search's condition applies to every source, defaulting to any", () => {
    expect(fb({ condition: "used" }).condition).toBe("used");
    expect(fb().condition).toBe("any");
  });

  test("an override can clear the location back to none", () => {
    expect(fb({ override: { place: null } }).location).toBeNull();
  });

  test("the owner turning a source off wins over everyone", () => {
    const e = fb({
      owner: { enabled: false, maxPages: 3 },
      user: { enabled: true },
      override: { enabled: true },
    });
    expect(e.enabled).toBe(false);
    expect(e.notes).toContain("turned off by the owner");
    expect(fb({ user: { enabled: false } }).enabled).toBe(false);
    expect(fb({ user: { enabled: false }, override: { enabled: true } }).enabled).toBe(true);
  });

  test("pages are clamped to the owner's limit, with a note", () => {
    const e = fb({ defaultMaxPages: 10 });
    expect(e.maxPages).toBe(3);
    expect(e.notes).toContain("pages limited to 3 by the owner");
    expect(fb({ defaultMaxPages: 1 }).maxPages).toBe(1);
    expect(fb({ defaultMaxPages: null }).maxPages).toBe(3);
  });

  test("your pages per run apply to every source; a search can override one source", () => {
    expect(fb({ defaultMaxPages: 2 }).maxPages).toBe(2);
    expect(fb({ defaultMaxPages: 2, override: { maxPages: 1 } }).maxPages).toBe(1);
  });

  test("radius is kept within 1 to 500 miles", () => {
    expect(fb({ homeRadiusMiles: 0 }).location?.radiusMiles).toBe(1);
    expect(fb({ homeRadiusMiles: 9000 }).location?.radiusMiles).toBe(500);
  });

  test("unknown or invalid options are rejected", () => {
    expect(() => fb({ user: { options: { proxy: "http://x" } } })).toThrow();
    expect(() => fb({ override: { options: { listedWithinDays: 3 } } })).toThrow();
  });

  test("Craigslist regions are capped by the owner, with a note", () => {
    const e = mergeSourceSettings({
      owner,
      home: AUSTIN,
      homeRadiusMiles: 25,
      user: { options: { regions: ["austin", "sanantonio", "waco", "dallas"] } },
      parseOptions: (r) => craigslist.settings.parse(r),
      limitOptions: limitRegions(2),
    });
    expect(e.options.regions).toEqual(["austin", "sanantonio"]);
    expect(e.notes).toContain("Craigslist regions limited to 2 by the owner");
  });
});

describe("stored layers (design §6.3)", () => {
  test("a search's price range applies to every source; its per-source layer wins", () => {
    const params = SearchParamsSchema.parse({
      priceMin: 100,
      condition: "used",
      sources: { facebook: { priceMin: 150, options: { localOnly: false } } },
    });
    expect(overrideFor(params, "facebook")).toEqual({
      priceMin: 150,
      options: { localOnly: false },
    });
    expect(overrideFor(params, "ebay")).toEqual({ priceMin: 100 });
    expect(overrideFor(SearchParamsSchema.parse({}), "ebay")).toEqual({});
  });

  test("unknown keys and bad values are refused", () => {
    expect(() => SearchParamsSchema.parse({ radius: 5 })).toThrow();
    expect(() => SearchParamsSchema.parse({ priceMin: -1 })).toThrow();
    expect(() => SourceLayerSchema.parse({ condition: "used" })).toThrow();
    expect(() => UserSourceLayerSchema.parse({ enabled: true })).toThrow();
    expect(() => UserSourceLayerSchema.parse({ radiusMiles: 5 })).toThrow();
    expect(() => UserSourceLayerSchema.parse({ maxPages: 2 })).toThrow();
  });

  test("a stored place must be a resolved place, never bare coordinates", () => {
    expect(PlaceSchema.parse(AUSTIN)).toEqual(AUSTIN);
    expect(() => PlaceSchema.parse({ lat: 30, lon: -97 })).toThrow();
  });
});
