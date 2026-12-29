// SPDX-License-Identifier: AGPL-3.0-or-later
// Craigslist (reference notes §3, live probe 2026-12-12). Synthetic fixtures; no network.
import { describe, expect, test } from "bun:test";
import { nearest, type SearchLocation } from "../src/domain/location.ts";
import {
  type CraigslistSettings,
  craigslist,
  fetchRegions,
  parseRegions,
} from "../src/sources/craigslist.ts";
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
  overrides: Partial<SourceQuery<CraigslistSettings>> = {},
  settings: Partial<CraigslistSettings> = {},
) {
  return {
    text: "garmin",
    condition: "any" as const,
    location: AUSTIN,
    limit: 50,
    settings: craigslist.settings.parse({ regions: ["austin"], ...settings }),
    ...overrides,
  };
}

describe("settings", () => {
  test("defaults: titles only, all sellers, all for sale, no regions", () => {
    expect(craigslist.settings.parse({})).toEqual({
      regions: [],
      withinRadius: false,
      category: "sss",
      seller: "any",
      titlesOnly: true,
      hasPhoto: true,
      postedToday: false,
    });
  });
  test("bad region names and categories are rejected", () => {
    expect(craigslist.settings.safeParse({ regions: ["aus tin"] }).success).toBe(false);
    expect(craigslist.settings.safeParse({ regions: ["../x"] }).success).toBe(false);
    expect(craigslist.settings.safeParse({ category: "s?s" }).success).toBe(false);
  });
});

describe("search URL", () => {
  test("region, query, newest first, titles only, with photos", async () => {
    const { http, requests } = fakeHttp(() => ({
      body: fixture("craigslist", "search-empty.html"),
    }));
    await craigslist.search(query(), ctx(http));
    const url = new URL(requests[0]?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://www.craigslist.org/search/area/austin");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      cat: "sss",
      hasPic: "1",
      query: "garmin",
      sort: "date",
      srchType: "T",
    });
  });

  test("every option maps to its parameter", async () => {
    const { http, requests } = fakeHttp(() => ({
      body: fixture("craigslist", "search-empty.html"),
    }));
    await craigslist.search(
      query(
        { priceMin: 50.7, priceMax: 400 },
        {
          category: "ela",
          seller: "owner",
          titlesOnly: false,
          hasPhoto: true,
          postedToday: true,
          withinRadius: true,
        },
      ),
      ctx(http),
    );
    const url = new URL(requests[0]?.url ?? "");
    expect(url.searchParams.get("cat")).toBe("ela");
    expect(url.searchParams.get("purveyor")).toBe("owner");
    expect(url.searchParams.has("srchType")).toBe(false);
    expect(url.searchParams.get("hasPic")).toBe("1");
    expect(url.searchParams.get("postedToday")).toBe("1");
    expect(url.searchParams.get("min_price")).toBe("50");
    expect(url.searchParams.get("max_price")).toBe("400");
    expect(url.searchParams.get("postal")).toBe("78701");
    expect(url.searchParams.get("search_distance")).toBe("25");
  });

  test("the search's condition maps to Craigslist's codes", async () => {
    const { http, requests } = fakeHttp(() => ({
      body: fixture("craigslist", "search-empty.html"),
    }));
    await craigslist.search(query({ condition: "new" }), ctx(http));
    await craigslist.search(query({ condition: "used" }), ctx(http));
    expect(new URL(requests[0]?.url ?? "").searchParams.getAll("condition")).toEqual(["10"]);
    expect(new URL(requests[1]?.url ?? "").searchParams.getAll("condition")).toEqual([
      "20",
      "30",
      "40",
      "50",
      "60",
    ]);
  });

  test("within radius needs a ZIP; without one it's skipped", async () => {
    const { http, requests } = fakeHttp(() => ({
      body: fixture("craigslist", "search-empty.html"),
    }));
    await craigslist.search(
      query({ location: { ...AUSTIN, zip: null } }, { withinRadius: true }),
      ctx(http),
    );
    expect(new URL(requests[0]?.url ?? "").searchParams.has("postal")).toBe(false);
  });

  test("no regions is a configuration error, not an empty result", async () => {
    const { http } = fakeHttp(() => undefined);
    await expect(craigslist.search(query({}, { regions: [] }), ctx(http))).rejects.toBeInstanceOf(
      SourceNotConfigured,
    );
  });
});

describe("paging through regions", () => {
  test("each page is one region; the cursor is the next region", async () => {
    const { http, requests } = fakeHttp(() => ({
      body: fixture("craigslist", "search-empty.html"),
    }));
    const q = query({}, { regions: ["austin", "sanantonio"] });
    const first = await craigslist.search(q, ctx(http));
    expect(first.nextCursor).toBe("1");
    const second = await craigslist.search({ ...q, cursor: first.nextCursor }, ctx(http));
    expect(second.nextCursor).toBeUndefined();
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/search/area/austin",
      "/search/area/sanantonio",
    ]);
  });
  test("a cursor past the last region is an empty page", async () => {
    const { http, requests } = fakeHttp(() => undefined);
    const page = await craigslist.search({ ...query(), cursor: "5" }, ctx(http));
    expect(page).toEqual({ listings: [] });
    expect(requests).toHaveLength(0);
  });
});

describe("parsing results", () => {
  const run = async (limit = 50) => {
    const { http } = fakeHttp(() => ({ body: fixture("craigslist", "search.html") }));
    return (await craigslist.search(query({ limit }), ctx(http))).listings;
  };

  test("fields from the cards", async () => {
    const [first] = await run();
    expect(first).toMatchObject({
      sourceListingId: "AbCdEf123456GhIjKl",
      url: "https://www.craigslist.org/view/d/round-rock-garmin-fenix-sapphire/AbCdEf123456GhIjKl",
      title: "Garmin Fenix 7 Sapphire & charger",
      price: 1380,
      shipping: null,
      currency: "USD",
      location: "Round Rock, TX",
      condition: "used",
      seller: null,
      delivery: ["local"],
    });
  });

  test("a title's New before a brand the catalog knows is new", async () => {
    const body = fixture("craigslist", "search.html").replaceAll("Garmin Edge", "New Garmin Edge");
    const { http } = fakeHttp(() => ({ body }));
    const { listings } = await craigslist.search(query({ brands: ["Garmin"] }), ctx(http));
    expect(listings.filter((l) => l.condition === "new").map((l) => l.title)).toEqual([
      "New Garmin Edge 530",
    ]);
  });

  test("photos come from the JSON-LD, matched by title in page order", async () => {
    const images = (await run()).map((l) => l.imageUrl);
    expect(images).toEqual([
      "https://images.craigslist.org/00a0a_fenixAAA_600x450.jpg",
      "https://images.craigslist.org/00c0c_gpsONE_600x450.jpg",
      "https://images.craigslist.org/00d0d_gpsTWO_600x450.jpg",
      null, // javascript: URL refused
      "https://images.craigslist.org/00e0e_edge_600x450.jpg", // a single string, not a list
      null, // not in the JSON-LD
    ]);
  });

  test("places come from the JSON-LD with their state, matched by title in page order", async () => {
    // The cards name the town alone ("Round Rock"), which can't be placed (design §6.3).
    const gps = (await run()).filter((l) => l.title === "Garmin gps");
    // Where the JSON-LD names none, the card's town is the one near the page's other postings.
    expect(gps.map((l) => l.location)).toEqual(["Kyle, TX", "Buda, TX"]);
  });

  test("a town that isn't near them stays as it's written", async () => {
    const page = fixture("craigslist", "search.html").replaceAll("Kyle", "north side / 512");
    const { http } = fakeHttp(() => ({ body: page }));
    const listings = (await craigslist.search(query(), ctx(http))).listings;
    expect(listings.map((l) => l.location)).toContain("north side / 512");
  });

  test("listings sharing a title stay separate (review decision 5)", async () => {
    const gps = (await run()).filter((l) => l.title === "Garmin gps");
    expect(gps.map((l) => [l.sourceListingId, l.price])).toEqual([
      ["GpsOne000000000000", 30],
      ["GpsTwo000000000000", 45],
    ]);
  });

  test("free is 0, a missing price is null, a missing location falls back to the region", async () => {
    const byTitle = Object.fromEntries((await run()).map((l) => [l.title, l]));
    expect(byTitle["Bad image"]?.price).toBe(0);
    expect(byTitle["Bad image"]?.location).toBe("austin");
    expect(byTitle["Garmin Edge 530"]?.price).toBeNull();
  });

  test("cards without a title are dropped; the limit applies", async () => {
    expect((await run()).map((l) => l.title)).not.toContain("");
    expect(await run(2)).toHaveLength(2);
  });

  test("bad JSON-LD still parses the cards, without photos", async () => {
    const page = fixture("craigslist", "search.html").replace('"@type":"ItemList"', "{not json");
    const { http } = fakeHttp(() => ({ body: page }));
    const listings = (await craigslist.search(query(), ctx(http))).listings;
    expect(listings).toHaveLength(6);
    expect(listings.every((l) => l.imageUrl === null)).toBe(true);
  });
});

describe("availability", () => {
  const ref = {
    sourceListingId: "AbCdEf123456GhIjKl",
    title: "x",
    url: "https://www.craigslist.org/view/d/x/AbCdEf123456GhIjKl",
  };
  const check = async (reply: { status?: number; body?: string }, url = ref.url) => {
    const { http, requests } = fakeHttp(() => reply);
    const result = await craigslist.check?.({ ...ref, url }, ctx(http));
    return { result, requests };
  };

  test("a posting body means live", async () => {
    expect((await check({ body: fixture("craigslist", "posting.html") })).result?.result).toBe(
      "live",
    );
  });
  test("deleted, expired or flagged text means gone", async () => {
    for (const f of ["posting-deleted.html", "posting-expired.html", "posting-flagged.html"]) {
      expect((await check({ body: fixture("craigslist", f) })).result?.result).toBe("gone");
    }
  });
  test("404 and 410 mean gone; other statuses are unknown", async () => {
    expect((await check({ status: 404 })).result?.result).toBe("gone");
    expect((await check({ status: 410 })).result?.result).toBe("gone");
    expect((await check({ status: 302 })).result?.result).toBe("unknown");
  });
  test("a page that is neither is unknown", async () => {
    expect(
      (await check({ body: "<html><title>something else</title></html>" })).result?.result,
    ).toBe("unknown");
  });
  test("non-Craigslist or non-https URLs aren't fetched", async () => {
    for (const url of [
      "http://www.craigslist.org/view/d/x/1",
      "https://craigslist.org.evil.example/x",
      "https://example.com/x",
    ]) {
      const { result, requests } = await check({ body: "" }, url);
      expect(result?.result).toBe("unknown");
      expect(requests).toHaveLength(0);
    }
  });
});

describe("details", () => {
  test("description, photos, attributes, posted time and city-level location", async () => {
    const { http } = fakeHttp(() => ({ body: fixture("craigslist", "posting.html") }));
    const d = await craigslist.details?.(
      {
        sourceListingId: "AbCdEf123456GhIjKl",
        title: "x",
        url: "https://www.craigslist.org/view/d/x/AbCdEf123456GhIjKl",
      },
      ctx(http),
    );
    expect(d).toEqual({
      description:
        "Fenix 7 sapphire solar, 47mm. Light scratches on the bezel. Comes with the charger.",
      photos: [
        "https://images.craigslist.org/00a0a_fenixAAA_600x450.jpg",
        "https://images.craigslist.org/00b0b_fenixBBB_600x450.jpg",
      ],
      attributes: {
        condition: "good",
        "make / manufacturer": "Garmin",
        "model name / number": "Fenix 7 Sapphire",
        "size / dimensions": "47mm",
      },
      postedAt: "2026-11-05T18:49:01.000Z",
      location: "Round Rock, TX",
      condition: "used",
    });
  });
  test("a gone posting has no details", async () => {
    const { http } = fakeHttp(() => ({ status: 404 }));
    expect(
      await craigslist.details?.(
        { sourceListingId: "x", title: "x", url: "https://www.craigslist.org/view/d/x/x" },
        ctx(http),
      ),
    ).toBeNull();
  });
});

describe("regions", () => {
  test("US regions from the public reference list, with names, states and coordinates", async () => {
    const { http, requests } = fakeHttp(() => ({ body: fixture("craigslist", "areas.json") }));
    const regions = await fetchRegions(ctx(http));
    expect(requests[0]?.url).toBe("https://reference.craigslist.org/Areas");
    expect(regions.map((r) => r.hostname)).toEqual(["austin", "sanantonio", "sfbay", "waco"]);
    expect(regions[0]).toEqual({
      hostname: "austin",
      name: "austin",
      state: "TX",
      lat: 30.3,
      lon: -97.75,
    });
  });

  test("nearest regions to a location are suggested first", () => {
    const regions = parseRegions(fixture("craigslist", "areas.json"));
    const near = nearest({ lat: 30.27, lon: -97.74 }, regions, 3);
    expect(near.map((r) => r.hostname)).toEqual(["austin", "sanantonio", "waco"]);
    expect(near[0]?.distanceMiles).toBeLessThan(5);
  });

  test("a broken list is an error", () => {
    expect(() => parseRegions("{")).toThrow(SourceError);
    expect(() => parseRegions('{"a":1}')).toThrow(SourceError);
  });
});
