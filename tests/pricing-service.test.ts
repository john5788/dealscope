// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables, calibration and listing pricing through the services, per product with its line
// as the fallback (design §8, §16; docs/design/specific-products.md §3.5).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { bumpCatalogVersion, getModel, getModelByKey } from "../src/db/repo/catalog.ts";
import {
  dropOtherShapes,
  forgetFound,
  getAsking,
  purgeExpiredAsking,
} from "../src/db/repo/comps.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { setHome, setUserSourceLayer } from "../src/db/repo/settings.ts";
import { recordAvailabilityCheck } from "../src/services/availability.ts";
import { applyMining } from "../src/services/catalog.ts";
import { addClaim, withdrawClaim } from "../src/services/claims.ts";
import {
  type AskingRefresh,
  askingDone,
  comparablesFor,
  loadingPrices,
  refreshAskingForListings,
  refreshWantAsking,
  waitForAsking,
} from "../src/services/comparables.ts";
import {
  type CompsTarget,
  calibrationFor,
  comparables,
  listingPricing,
  pricingTargets,
  recalibrate,
  refreshAsking,
} from "../src/services/comps.ts";
import type { Env } from "../src/services/env.ts";
import { addMarketObservations, addModelNote } from "../src/services/market.ts";
import { scoreListings } from "../src/services/ranking.ts";
import { executeRun } from "../src/services/runs.ts";
import { createWant } from "../src/services/wants.ts";
import { ebay } from "../src/sources/ebay.ts";
import type { RawListing } from "../src/sources/types.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ebayAskingRoute } from "./helpers/ebay-catalog.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

const NOW = "2026-12-15T10:00:00.000Z";
const LATER = "2026-12-15T17:00:00.000Z"; // 7 hours on: past the eBay cache limit

let db: Database;
let me: number;
let friend: number;
let f51: number;
let f47: number;
let target: CompsTarget;
let n = 0;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix 8", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
  f51 = getModelByKey(db, "code:0100290500")?.id ?? 0;
  f47 = getModelByKey(db, "code:0100290400")?.id ?? 0;
  target = { modelId: f51, condition: "used" };
});

/** Run a search that observes these listings; returns their ids, in order. */
async function observe(
  userId: number,
  listings: RawListing[],
  source: "craigslist" | "ebay" | "offerup" = "craigslist",
): Promise<number[]> {
  const cl = fakeSource(source);
  cl.script = [page(...listings)];
  n++;
  const s = insertSearch(db, {
    userId,
    kind: "saved",
    name: `s${n}`,
    query: "garmin",
    createdBy: "user",
    createdAt: T0,
  });
  await executeRun(fakeDeps(db, [cl]), { userId, searchId: s, trigger: "ui" });
  return listings.map(
    (l) =>
      db
        .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
        .get(l.sourceListingId)?.id ?? -1,
  );
}
const gone = (id: number) =>
  recordAvailabilityCheck(db, id, { result: "gone", detail: "" }, "test", T0);
const uid = () => `x${++n}`;
const fenix = (price: number, title = "Garmin Fenix 8 51mm AMOLED") => item(uid(), price, title);

const ASKING = [
  ...[600, 610, 620, 630, 640, 650, 660, 670, 680, 690].map((price) => ({
    title: "Garmin Fenix 8 51mm AMOLED",
    price,
  })),
  { title: "Garmin Fenix 8 47mm AMOLED", price: 500 },
  { title: "Garmin Fenix 8 47mm AMOLED", price: 520 },
  { title: "Garmin Fenix 8 watch", price: 560 },
  { title: "Silicone band for Garmin Fenix 8", price: 30 },
  { title: "Garmin Fenix 8 51mm AMOLED for parts", price: 100 },
];
const askingDeps = () => {
  const { http } = fakeHttp(ebayAskingRoute(ASKING, NOW));
  return { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) };
};

describe("an accessory only for what was searched", () => {
  test("isn't priced as the product its title names, in that search", async () => {
    addMarketObservations(
      db,
      me,
      [500, 510, 520, 530, 540].map((price) => ({ kind: "sold" as const, modelId: f51, price })),
      T0,
    );
    const [dock, watch] = (await observe(me, [
      fenix(40, "Garmin Fenix 8 51mm AMOLED Dock for battery"),
      fenix(480),
    ])) as [number, number];
    const scores = scoreListings(db, me, [dock, watch], {
      query: "garmin fenix 8 battery",
      now: NOW,
    });
    expect(scores.get(dock)?.reasons.join("; ")).toContain("an accessory");
    expect(scores.get(dock)?.reasons.join("; ")).not.toContain("$520");
    expect(scores.get(dock)?.warnings).toEqual([]);
    expect(scores.get(watch)?.reasons.join("; ")).toContain("$520");
  });
});

describe("a search for an accessory", () => {
  test("isn't penalised for it, nor priced as the product it's for", async () => {
    const watches = Array.from({ length: 10 }, (_, i) => fenix(600 + i * 10));
    const bands = [18, 22, 24, 26, 28, 30].map((price) =>
      fenix(price, "Silicone Band for Garmin Fenix 8 51mm AMOLED"),
    );
    const ids = await observe(me, [
      ...watches,
      ...bands,
      fenix(24, "For Garmin Fenix 8 51mm AMOLED Nylon Band"),
      fenix(24, "Charger for Garmin Fenix 8 51mm AMOLED"),
    ]);
    const [watch, band, forBand, charger] = [ids[0], ids[12], ids[16], ids[17]] as number[];
    const bandIds = ids.slice(10);
    const asked = scoreListings(db, me, bandIds, { query: "fenix 8 band", now: NOW });
    for (const id of [band, forBand] as number[]) {
      const s = asked.get(id);
      expect(s?.reasons.join("; ")).not.toContain("accessory");
      // $24 against a $640 watch would be a scam or the deal of the year.
      expect(s?.typical ?? null).toBeNull();
      expect(s?.warnings).toEqual([]);
      expect(s?.reasons.join("; ")).not.toContain("estimated sale price");
    }
    expect(asked.get(charger as number)?.reasons.join("; ")).toContain("an accessory");
    expect(asked.get(charger as number)?.value ?? 100).toBeLessThan(
      asked.get(band as number)?.value ?? 0,
    );
    // Not the one searched for: still not priced as the watch, nor a scam for costing less.
    expect(asked.get(charger as number)?.typical ?? null).toBeNull();
    expect(asked.get(charger as number)?.warnings).toEqual([]);
    const page = listingPricing(db, me, charger as number, NOW);
    expect(page).toMatchObject({ comparables: null, offer: null, outlier: false });
    expect(pricingTargets(db, me, [charger as number], NOW)).toEqual([]);
    // Searching for the watch, a band is still an accessory.
    const own = scoreListings(db, me, ids, { query: "garmin fenix 8", now: NOW });
    expect(own.get(band as number)?.reasons.join("; ")).toContain("an accessory");
    expect(own.get(band as number)?.warnings).toEqual([]);
    expect(own.get(watch as number)?.typical?.price).toBeGreaterThan(500);
    expect(own.get(watch as number)?.value ?? 0).toBeGreaterThan(
      own.get(band as number)?.value ?? 100,
    );
  });
});

describe("a search by a line's name and a code", () => {
  test("keeps titles with the maker and no line, as its other results name the maker", async () => {
    const ids = await observe(me, [
      ...["128GB", "256GB", "Ultra", "Plus", "FE"].map((x) =>
        fenix(500, `Samsung Galaxy S24 ${x}`),
      ),
      fenix(500, "Samsung S24 Ultra 256GB"),
      fenix(500, "Insta360 S24 mount"),
    ]);
    const scores = scoreListings(db, me, ids, { query: "galaxy s24", now: NOW });
    const why = (i: number) => scores.get(ids[i] as number)?.reasons.join("; ");
    expect(why(5)).not.toContain("a different product");
    expect(why(6)).toContain("a different product: the title doesn't say “galaxy”");
  });

  test("keeps titles with only the name's short form, as its other results give both", async () => {
    const ids = await observe(me, [
      ...["Slim", "Digital", "Disc", "Pro", "Console"].map((x) =>
        fenix(400, `Sony PlayStation 5 PS5 ${x}`),
      ),
      fenix(400, "PS5 Slim 1TB"),
      fenix(400, "PlayStation 5 Slim 1TB"),
      fenix(400, "PS4 Slim 1TB"),
      fenix(20, "Charging dock for PS5"),
      fenix(60, "Starter Motor Power Select"),
      fenix(300, "PlayStation 4 Slim 1TB"),
    ]);
    const why = (query: string, i: number) =>
      scoreListings(db, me, ids, { query, now: NOW })
        .get(ids[i] as number)
        ?.reasons.join("; ");
    for (const query of ["playstation 5", "ps5"]) {
      for (const i of [5, 6]) {
        expect([query, i, why(query, i)]).not.toEqual([
          query,
          i,
          expect.stringMatching(/a different|not stated/),
        ]);
      }
      expect([query, why(query, 7)]).toEqual([query, expect.stringContaining("a different")]);
      expect([query, why(query, 8)]).toEqual([query, expect.stringContaining("accessory")]);
      expect([query, why(query, 9)]).toEqual([
        query,
        expect.stringContaining("a different product"),
      ]);
      expect([query, why(query, 10)]).toEqual([
        query,
        expect.stringContaining("a different model number"),
      ]);
    }
    expect(why("ps5", 7)).toContain("a different model number");
  });

  test("the box alone is an accessory, but not in a search for boxes", async () => {
    const ids = await observe(me, [fenix(20, "Sneaker 350 Box Only"), fenix(200, "Sneaker 350")]);
    const why = (query: string) =>
      scoreListings(db, me, ids, { query, now: NOW })
        .get(ids[0] as number)
        ?.reasons.join("; ");
    expect(why("sneaker 350")).toContain("an accessory");
    expect(why("sneaker 350 box")).not.toContain("an accessory");
  });

  test("a box for the item is what a search for its box is for", async () => {
    const ids = await observe(me, [fenix(10, "Original Box for Garmin Fenix 8 with manual")]);
    const why = (query: string) =>
      scoreListings(db, me, ids, { query, now: NOW })
        .get(ids[0] as number)
        ?.reasons.join("; ");
    expect(why("garmin fenix 8")).toContain("an accessory");
    expect(why("garmin fenix 8 box")).not.toContain("an accessory");
  });

  test("a copy for the part number searched for is an accessory, however many there are", async () => {
    const ids = await observe(me, [
      ...["4.0", "5.0", "6.0", "8.0", "9.0", "12.0"].map((x) =>
        fenix(30, `${x}Ah Battery for Milwaukee M18 48-11-1850`),
      ),
      fenix(90, "Milwaukee 48-11-1850 M18 XC5.0 Battery"),
    ]);
    const query = "milwaukee 48-11-1850 battery";
    const scores = scoreListings(db, me, ids, { query, now: NOW });
    const why = (i: number) => scores.get(ids[i] as number)?.reasons.join("; ");
    for (const i of [0, 5]) expect(why(i)).toContain("an accessory");
    expect(why(6)).not.toContain("an accessory");
  });

  test("the searched item is no accessory, whatever it's for", async () => {
    const ids = await observe(me, [
      fenix(90, "Canon EOS EF 50mm f/1.8 II PRIME lens for EOS 650 A2"),
      fenix(9, "Lens hood for Canon EF 50mm lens"),
    ]);
    const scores = scoreListings(db, me, ids, { query: "canon 50mm lens", now: NOW });
    const why = (i: number) => scores.get(ids[i] as number)?.reasons.join("; ");
    expect(why(0)).not.toContain("an accessory");
    expect(why(1)).toContain("an accessory");
  });

  test("nor is one searched by its number, whatever it runs on", async () => {
    const ids = await observe(me, [
      ...["Remastered", "Sealed", "Complete", "Mint", "Used"].map((x) =>
        fenix(20, `The Last of Us Part II ${x} PS5`),
      ),
      fenix(18, "The Last of Us Part II for Playstation 4 PS4 Brand New"),
      fenix(9, "The Last of Us Part II Steelbook Case for PS4/PS5 (No Game)"),
    ]);
    const scores = scoreListings(db, me, ids, { query: "the last of us part 2", now: NOW });
    const why = (i: number) => scores.get(ids[i] as number)?.reasons.join("; ");
    expect(why(5)).not.toContain("an accessory");
    expect(why(6)).toContain("an accessory");
  });

  test("a battery charger isn't the battery searched for", async () => {
    const ids = await observe(me, [
      ...["A", "B", "C", "D", "E"].map((x) => fenix(20, `${x} Battery for Dyson V10`)),
      fenix(30, "Battery & Charger for Dyson V10"),
      fenix(30, "Battery + Charger for Dyson V10 SV12"),
      fenix(9, "30.45V Charger for Dyson V10"),
      fenix(9, "Battery Charger for Dyson V10 V11"),
    ]);
    const scores = scoreListings(db, me, ids, { query: "dyson v10 battery", now: NOW });
    const why = (i: number) => scores.get(ids[i] as number)?.reasons.join("; ");
    for (const i of [0, 5]) expect(why(i)).not.toContain("an accessory");
    for (const i of [7, 8]) expect(why(i)).toContain("an accessory");
  });

  test("another product's edition isn't the name's second word", async () => {
    const ids = await observe(me, [
      ...["M1", "M2", "M3", "M4", "2021"].map((x) => fenix(900, `Apple MacBook Pro 14" ${x}`)),
      fenix(300, "iPhone 13 14 15 pro max"),
      fenix(900, 'Apple Pro 14" laptop'),
    ]);
    const scores = scoreListings(db, me, ids, { query: "macbook pro 14", now: NOW });
    const why = (i: number) => scores.get(ids[i] as number)?.reasons.join("; ");
    expect(why(5)).toContain("a different product: the title doesn't say “macbook”");
    for (const i of [0, 6]) expect(why(i)).not.toMatch(/a different|not stated/);
  });

  test("a size without its unit is read as the results give it", async () => {
    const ids = await observe(me, [
      ...["LG", "Dell", "Acer", "Asus", "HP"].map((x) => fenix(100, `${x} 27" Monitor`)),
      fenix(100, 'Samsung 32" Monitor'),
      fenix(100, "Samsung curved Monitor"),
    ]);
    const scores = scoreListings(db, me, ids, { query: "monitor 27", now: NOW });
    const why = (i: number) => scores.get(ids[i] as number)?.reasons.join("; ");
    expect(why(0)).not.toMatch(/a different|not stated/);
    expect(why(5)).toContain("a different size: 32in, not 27in");
    expect(why(6)).toContain("size not stated");
  });
});

describe("eBay asking prices and the estimate", () => {
  test("a summary for the product, never listings, for at most six hours", async () => {
    await refreshAsking(askingDeps(), target);
    const c = comparables(db, me, target, NOW);
    expect(c?.range).toMatchObject({ source: "estimated", count: 10, line: null });
    expect(c?.estimate?.confidence).toBe("low");
    expect(c?.estimate?.basis).toContain("uncalibrated");
    // The 47mms are another product; "one of these", the band and the for-parts listing are out.
    expect(getAsking(db, f51, "used", NOW)?.summary.count).toBe(10);
    expect(getAsking(db, f47, "used", NOW)).toBeNull();
    const stored = db.query<{ s: string }, []>("SELECT summary_json AS s FROM comps_cache").all();
    expect(stored.every((r) => !r.s.includes("Garmin"))).toBe(true);
    expect(getAsking(db, f51, "used", LATER)).toBeNull();
    expect(comparables(db, me, target, LATER)?.range).toBeNull();
    expect(purgeExpiredAsking(db, LATER)).toBeGreaterThan(0);
  });

  test("without eBay keys there's nothing to fetch", async () => {
    expect(await refreshAsking({ db, ebay: null }, target)).toBeNull();
  });

  test("open box and refurbished are used prices; only new is new", async () => {
    const { http } = fakeHttp(
      ebayAskingRoute(
        [
          ...[900, 910, 920].map((price) => ({
            title: "Garmin Fenix 8 51mm AMOLED",
            price,
            condition: "new",
          })),
          { title: "Garmin Fenix 8 51mm AMOLED", price: 700, condition: "open_box" },
          { title: "Garmin Fenix 8 51mm AMOLED", price: 650, condition: "refurbished" },
          { title: "Garmin Fenix 8 51mm AMOLED", price: 600, condition: "used" },
        ],
        NOW,
      ),
    );
    const deps = { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) };
    await refreshAsking(deps, { modelId: f51, condition: "new" });
    await refreshAsking(deps, { modelId: f51, condition: "used" });
    expect(getAsking(db, f51, "new", NOW)?.summary.count).toBe(3);
    expect(getAsking(db, f51, "used", NOW)?.summary.count).toBe(3);
  });

  test("a refresh that finds nothing drops the old prices instead of passing them off as fresh", async () => {
    await refreshAsking(askingDeps(), target);
    expect(getAsking(db, f51, "used", NOW)).not.toBeNull();
    const { http } = fakeHttp(
      ebayAskingRoute([{ title: "Garmin Fenix 8 watch", price: 560 }], NOW),
    );
    const got = await refreshAsking(
      { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
      target,
    );
    expect(got).toBeNull();
    expect(getAsking(db, f51, "used", NOW)).toBeNull();
  });

  test("a catalog change drops every cached asking price: they were sorted under the old one", async () => {
    await refreshAsking(askingDeps(), target);
    expect(getAsking(db, f51, "used", NOW)).not.toBeNull();
    bumpCatalogVersion(db, NOW);
    expect(getAsking(db, f51, "used", NOW)).toBeNull();
  });
});

describe("real sales", () => {
  test("local sales: confirmed-gone listings, leaving out accessories, for parts and disputes", async () => {
    const ids = await observe(
      me,
      [500, 510, 520, 530, 540].map((p) => fenix(p)),
    );
    const [band, parts, disputed] = await observe(me, [
      fenix(30, "Silicone band for Garmin Fenix 8 51mm"),
      fenix(90, "Garmin Fenix 8 51mm AMOLED for parts"),
      fenix(300),
    ]);
    // Two people disagree on which product it is: left out for everyone.
    addClaim(
      db,
      me,
      { listingId: disputed as number, attr: "model", value: String(f47), by: "user" },
      T0,
    );
    addClaim(
      db,
      friend,
      { listingId: disputed as number, attr: "model", value: String(f51), by: "user" },
      T0,
    );
    // Could be one of several products: left out too.
    const [someFenix] = await observe(me, [fenix(200, "Garmin Fenix 8 watch")]);
    for (const id of [...ids, band, parts, disputed, someFenix]) gone(id as number);
    const c = comparables(db, me, target, NOW);
    expect(c?.range).toMatchObject({
      source: "local_sold",
      count: 5,
      typical: 520,
      low: 500,
      high: 540,
      line: null,
    });
    expect(c?.sales.local).toBe(5);
  });

  test("one item on two sites, or posted again, was sold once, and only when its last posting is gone", async () => {
    const title = "Garmin Fenix 8 51mm AMOLED, barely worn";
    const on = async (source: "craigslist" | "offerup", day: number) => {
      const [id] = await observe(me, [fenix(600, title)], source);
      const at = `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
      db.run("UPDATE listings SET first_seen_at = ?, last_seen_at = ? WHERE id = ?", [
        at,
        at,
        id as number,
      ]);
      return id as number;
    };
    const sold = () => comparables(db, me, target, NOW)?.sales.local;
    const [first, elsewhere, again] = [
      await on("craigslist", 5),
      await on("offerup", 8),
      await on("craigslist", 10),
    ];
    gone(first as number);
    gone(elsewhere as number);
    // Taken down, but up again since: not sold.
    expect(sold()).toBe(0);
    gone(again as number);
    expect(sold()).toBe(1);
  });

  test("a gone eBay listing isn't a sale: eBay listings aren't kept as price history", async () => {
    const ids = await observe(
      me,
      [500, 510, 520, 530, 540].map((p) => fenix(p)),
      "ebay",
    );
    for (const id of ids) gone(id);
    const c = comparables(db, me, target, NOW);
    expect(c?.sales.local).toBe(0);
    expect(c?.range).toBeNull();
  });

  test("a listing still up isn't a sale, but it's the live market's asking price", async () => {
    await observe(
      me,
      [500, 510, 520, 530, 540].map((p) => fenix(p)),
    );
    const c = comparables(db, me, target, NOW);
    expect(c?.sales.local).toBe(0);
    expect(c?.range?.source).toBe("estimated");
    expect(c?.estimate?.basis).toContain("5 live listings on the marketplaces");
    expect(c?.asking).toMatchObject({ from: { market: 5, ebay: 0 }, ageHours: null });
  });

  test("reported sales; private ones reach only their reporter", () => {
    addMarketObservations(
      db,
      friend,
      [530, 540, 550, 560, 570].map((price) => ({
        kind: "sold" as const,
        modelId: f51,
        price,
        visibility: "private" as const,
      })),
      T0,
    );
    expect(comparables(db, me, target, NOW)?.range).toBeNull();
    expect(comparables(db, friend, target, NOW)?.range).toMatchObject({
      source: "reported_sold",
      typical: 550,
    });
  });

  test("a thin product falls back to its whole line, labeled, at low confidence", () => {
    addMarketObservations(
      db,
      me,
      [500, 510, 520, 530, 540].map((price) => ({ kind: "sold" as const, modelId: f47, price })),
      T0,
    );
    addMarketObservations(db, me, [{ kind: "sold", modelId: f51, price: 600 }], T0);
    const r = comparables(db, me, target, NOW)?.range;
    expect(r).toMatchObject({
      source: "reported_sold",
      count: 6,
      line: "Garmin Fenix 8",
      confidence: "low",
    });
    expect(r?.note).toBe(
      "based on all Garmin Fenix 8 products (6 reported sales); only 1 sale of this one",
    );
    // The sibling with enough of its own uses its own.
    expect(comparables(db, me, { modelId: f47, condition: "used" }, NOW)?.range?.line).toBeNull();
  });
});

describe("a want's asking prices", () => {
  test("a line want refreshes its listings' products, keeping prices under 6 hours old", async () => {
    await observe(
      me,
      [500, 510, 520].map((p) => fenix(p)),
    );
    const line = getModel(db, f51)?.line?.key ?? null;
    const w = createWant(db, me, { line, createdBy: "user" }, T0);
    const { http, requests } = fakeHttp(ebayAskingRoute(ASKING, NOW));
    let at = NOW;
    const env = {
      db,
      ebay: () => ({ source: ebay, ctx: ctx(http) }),
      now: () => new Date(at),
    } as unknown as Env;
    expect((await refreshWantAsking(env, me, w.wantId)).fetched).toBe(1);
    // The 3 live listings Dealscope found, and the search's 10 added to them.
    expect(getAsking(db, f51, "used", NOW)).toMatchObject({
      summary: { count: 13 },
      from: { market: 3, ebay: 10 },
    });
    // Fresh: nothing to fetch.
    const before = requests.length;
    expect((await refreshWantAsking(env, me, w.wantId)).fetched).toBe(0);
    expect(requests.length).toBe(before);
    // 7 hours on, it's expired and fetched again.
    at = LATER;
    expect((await refreshWantAsking(env, me, w.wantId)).fetched).toBe(1);
  });

  test("a view and get_comparables asking at once share one eBay request", async () => {
    const ids = await observe(
      me,
      [500, 510, 520].map((p) => fenix(p)),
    );
    let calls = 0;
    const { http } = fakeHttp(ebayAskingRoute(ASKING, NOW));
    const env = {
      db,
      ebay: () => ({
        source: {
          comps: async (...args: Parameters<typeof ebay.comps>) => {
            calls++;
            return ebay.comps(...args);
          },
        },
        ctx: ctx(http),
      }),
      now: () => new Date(NOW),
    } as unknown as Env;
    const [, view] = await Promise.all([
      refreshAskingForListings(env, me, ids),
      comparablesFor(env, me, { modelId: f51, condition: "used" }, { refresh: true }),
    ]);
    expect(calls).toBe(1);
    expect(view.refreshedAsking).toBe(true);
    expect(view.comparables?.asking?.summary.count).toBe(13);
  });

  test("while eBay is asked, scores say so; over a restart the last prices stand until it answers", async () => {
    const ids = await observe(
      me,
      [500, 510, 520].map((p) => fenix(p)),
    );
    const { http } = fakeHttp(ebayAskingRoute(ASKING, NOW));
    let answer!: () => void;
    let calls = 0;
    const env = {
      db,
      ebay: () => ({
        source: {
          comps: async (...args: Parameters<typeof ebay.comps>) => {
            calls++;
            await new Promise<void>((r) => {
              answer = r;
            });
            return ebay.comps(...args);
          },
        },
        ctx: ctx(http),
      }),
      now: () => new Date(NOW),
    } as unknown as Env;
    const scores = () =>
      [
        ...scoreListings(db, me, ids, {
          query: null,
          now: NOW,
          loading: loadingPrices(env),
        }).values(),
      ].map((s) => !!s.pricesLoading);
    expect(scores()).toEqual([false, false, false]);
    const first = refreshAskingForListings(env, me, ids);
    await Bun.sleep(1);
    expect([...loadingPrices(env)]).toEqual([`${f51}|used`]);
    expect(scores()).toEqual([true, true, true]);
    answer();
    await first;
    expect(loadingPrices(env).size).toBe(0);
    expect(scores()).toEqual([false, false, false]);

    forgetFound(db);
    dropOtherShapes(db);
    expect(getAsking(db, f51, "used", NOW)?.summary.count).toBe(13);
    // Nobody waits: there are prices to use.
    expect(await refreshAskingForListings(env, me, ids)).toEqual({ fetched: 0, behind: true });
    const again = askingDone(env);
    await Bun.sleep(1);
    expect(calls).toBe(2);
    expect(scores()).toEqual([false, false, false]); // judged on the last prices meanwhile
    answer();
    await again;
    // Up to date now: not asked again.
    expect((await refreshAskingForListings(env, me, ids)).fetched).toBe(0);
    // Another release's shape isn't read.
    db.run("UPDATE comps_cache SET summary_json = json_set(summary_json, '$.shape', 99)");
    dropOtherShapes(db);
    expect(getAsking(db, f51, "used", NOW)).toBeNull();
  });

  test("an assistant's call waits only so long for eBay; the fetch goes on", async () => {
    let finish!: (r: AskingRefresh) => void;
    const fetching = new Promise<AskingRefresh>((r) => {
      finish = r;
    });
    expect(await waitForAsking(fetching, 5)).toBe(true);
    finish({ fetched: 1, behind: false });
    expect(await waitForAsking(fetching, 1_000)).toBe(false);
    expect(await waitForAsking(fetching)).toBe(false);
    // More behind the answer: it isn't waited for, and is said.
    expect(await waitForAsking(Promise.resolve({ fetched: 1, behind: true }))).toBe(true);
  });

  test("showing listings fetches what their products are missing, sparingly", async () => {
    const ids = [
      ...(await observe(
        me,
        [500, 510, 520].map((p) => fenix(p)),
      )),
      ...(await observe(
        me,
        [400, 410].map((p) => fenix(p, "Garmin Fenix 8 47mm Solar")),
      )),
    ];
    // eBay has no 47mm Solar listings.
    const solar = getModelByKey(db, "code:0100290600")?.id ?? 0;
    const { http, requests } = fakeHttp(ebayAskingRoute(ASKING, NOW));
    let at = NOW;
    let down = false;
    const env = {
      db,
      ebay: () =>
        down
          ? {
              source: {
                comps: async () => {
                  throw new Error("eBay is down");
                },
              },
              ctx: ctx(http),
            }
          : { source: ebay, ctx: ctx(http) },
      now: () => new Date(at),
    } as unknown as Env;
    expect((await refreshAskingForListings(env, me, ids)).fetched).toBe(2);
    expect(getAsking(db, f51, "used", NOW)?.summary.count).toBe(13);
    expect(getAsking(db, solar, "used", NOW)).toBeNull();
    // The 51mm's prices are fresh, and eBay had nothing for the Solar: not asked again for 6 hours.
    const before = requests.length;
    expect((await refreshAskingForListings(env, me, ids)).fetched).toBe(0);
    expect(requests.length).toBe(before);
    // Expired, but eBay fails: no asking prices, and no asking again for 10 minutes.
    at = LATER;
    down = true;
    expect((await refreshAskingForListings(env, me, ids)).fetched).toBe(0);
    down = false;
    at = "2026-12-15T17:05:00.000Z";
    expect((await refreshAskingForListings(env, me, ids)).fetched).toBe(0);
    at = "2026-12-15T17:11:00.000Z";
    expect((await refreshAskingForListings(env, me, ids)).fetched).toBe(2);
  });
});

describe("calibration", () => {
  test("learned from real sales against asking prices, then the estimate says so", async () => {
    await refreshAsking(askingDeps(), target);
    addMarketObservations(
      db,
      me,
      [570, 570, 570, 570, 570, 570].map((price) => ({
        kind: "sold" as const,
        modelId: f51,
        price,
      })),
      NOW,
    );
    const r = recalibrate(db, NOW);
    const askingMedian = getAsking(db, f51, "used", NOW)?.summary.median ?? 0;
    expect(r.changed).toBe(true);
    expect(r.all.points).toBe(6);
    expect(r.all.factor).toBeCloseTo(570 / askingMedian, 2);
    expect(calibrationFor(db, null, "used")).toMatchObject({ calibrated: true, points: 6 });
    expect(comparables(db, me, target, NOW)?.estimate?.basis).toContain("calibration from 6 sales");
  });

  test("one sale isn't enough: the factor stays 1 and the estimate says how many there are", async () => {
    await refreshAsking(askingDeps(), target);
    addMarketObservations(db, me, [{ kind: "sold", modelId: f51, price: 400 }], NOW);
    expect(recalibrate(db, NOW).all.points).toBe(1);
    expect(calibrationFor(db, null, "used")).toEqual({ factor: 1, points: 1, calibrated: false });
    const e = comparables(db, me, target, NOW)?.estimate;
    expect(e?.confidence).toBe("low");
    expect(e?.basis).toContain("uncalibrated: 1 sale so far, 5 needed");
  });

  test("when the last shared sale goes, the factor is back to 1 from no sales", async () => {
    await refreshAsking(askingDeps(), target);
    addMarketObservations(
      db,
      me,
      [570, 570, 570, 570, 570, 570].map((price) => ({
        kind: "sold" as const,
        modelId: f51,
        price,
      })),
      NOW,
    );
    recalibrate(db, NOW);
    expect(calibrationFor(db, null, "used")).toMatchObject({ calibrated: true, points: 6 });
    db.run("DELETE FROM market_observations");
    recalibrate(db, NOW);
    expect(calibrationFor(db, null, "used")).toEqual({ factor: 1, points: 0, calibrated: false });
  });

  test("private observations never calibrate the instance", async () => {
    await refreshAsking(askingDeps(), target);
    addMarketObservations(
      db,
      me,
      [{ kind: "sold", modelId: f51, price: 400, visibility: "private" }],
      NOW,
    );
    expect(recalibrate(db, NOW).changed).toBe(false);
  });
});

describe("a listing's pricing", () => {
  const sold = (prices: number[]) =>
    addMarketObservations(
      db,
      me,
      prices.map((price) => ({
        kind: "sold" as const,
        modelId: f51,
        price,
      })),
      T0,
    );

  test("suggested offer: the default gap until there's offer data, then the learned one", async () => {
    sold([500, 510, 520, 530, 540]);
    const [id] = await observe(me, [fenix(560)]);
    expect(listingPricing(db, me, id as number, NOW)?.offer).toEqual({
      offer: 505,
      reason:
        "listed at $560; with no offer data yet, assuming a typical 10% under asking, and sell around $520: offer about $505",
    });
    addMarketObservations(
      db,
      me,
      (
        [
          [450, 520],
          [440, 500],
          [480, 545],
        ] as const
      ).map(([price, priceHigh]) => ({
        kind: "offer_accepted" as const,
        modelId: f51,
        price,
        priceHigh,
      })),
      T0,
    );
    expect(listingPricing(db, me, id as number, NOW)?.offer?.reason).toContain(
      "these usually go about 12% under asking",
    );
  });

  test("a multi-pack's offer is for all of it, and shipping comes off what it's worth", async () => {
    sold([500, 510, 520, 530, 540]);
    const [pair, shipped] = await observe(me, [
      fenix(1100, "2 Pack Garmin Fenix 8 51mm AMOLED"),
      { ...fenix(560), shipping: 40 },
    ]);
    expect(listingPricing(db, me, pair as number, NOW)?.offer).toEqual({
      offer: 990,
      reason:
        "listed at $1100 for 2; with no offer data yet, assuming a typical 10% under asking, and sell around $520 each: offer about $990",
    });
    expect(listingPricing(db, me, shipped as number, NOW)?.offer).toMatchObject({
      offer: 480,
      reason: expect.stringContaining("listed at $560 plus $40 shipping;"),
    });
  });

  test("a reported fast-selling or scam price is about one, so a multi-pack is held to it per one", async () => {
    sold([500, 510, 520, 530, 540]);
    addMarketObservations(
      db,
      me,
      [{ kind: "velocity", modelId: f51, priceHigh: 500, evidence: "under $500 they go in a day" }],
      T0,
    );
    addModelNote(
      db,
      me,
      {
        modelId: f51,
        kind: "scam_pattern",
        body: "51mms under $300",
        structured: { price_below: 300 },
      },
      T0,
    );
    const [fast, cheap, dear] = (await observe(me, [
      fenix(980, "2 Pack Garmin Fenix 8 51mm AMOLED"),
      fenix(560, "2 Pack Garmin Fenix 8 51mm AMOLED"),
      fenix(1100, "2 Pack Garmin Fenix 8 51mm AMOLED"),
    ])) as [number, number, number];
    const scam = "matches a reported scam pattern: 51mms under $300";
    const at = (id: number) => listingPricing(db, me, id, NOW);
    expect(at(fast)).toMatchObject({
      pricedToGo: expect.stringContaining("priced to go"),
      scam: [],
    });
    expect(at(cheap)?.scam).toEqual([scam]);
    expect(at(dear)).toMatchObject({ pricedToGo: null, scam: [] });
    const scores = scoreListings(db, me, [fast, cheap, dear], {
      query: "garmin fenix 8",
      now: NOW,
    });
    expect(scores.get(fast)?.reasons.join()).toContain("priced to go");
    expect(scores.get(cheap)?.warnings.join()).toContain(scam);
    expect(scores.get(dear)?.reasons.join()).not.toContain("priced to go");
  });

  test("a possible scam is flagged on eight asking prices as on ten", async () => {
    // A search finds eight one day and ten the next; the warning mustn't come and go with it.
    const [cheap, fair] = await observe(me, [
      fenix(560, "2 Pack Garmin Fenix 8 51mm AMOLED"),
      fenix(1100, "2 Pack Garmin Fenix 8 51mm AMOLED"),
    ]);
    for (const count of [8, 10]) {
      const { http } = fakeHttp(ebayAskingRoute(ASKING.slice(0, count), NOW));
      await refreshAsking(
        { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
        target,
      );
      expect(comparables(db, me, target, NOW)?.range?.count).toBe(count);
      const scores = scoreListings(db, me, [cheap as number, fair as number], {
        query: "garmin fenix 8",
        now: NOW,
      });
      expect(scores.get(cheap as number)?.warnings.join()).toContain(
        "$560 for 2, $280 for 1): possible scam",
      );
      expect(scores.get(fair as number)?.warnings).toEqual([]);
      expect(listingPricing(db, me, cheap as number, NOW)?.outlier).toBe(true);
    }
  });

  test("an outlier, seller questions and scam warnings", async () => {
    sold([500, 510, 520, 530, 540]);
    addModelNote(
      db,
      friend,
      {
        modelId: f51,
        kind: "issue",
        body: "early screens delaminate",
        structured: { question: "Any bubbling under the screen?" },
      },
      T0,
    );
    addModelNote(
      db,
      friend,
      {
        modelId: f51,
        kind: "scam_pattern",
        body: "cheap 51mms on Craigslist with stock photos",
        structured: { price_below: 300, sources: ["craigslist"] },
      },
      T0,
    );
    const [cheap] = await observe(me, [fenix(200)]);
    const p = listingPricing(db, me, cheap as number, NOW);
    expect(p).toMatchObject({
      outlier: true,
      questions: ["Any bubbling under the screen?"],
      scam: ["matches a reported scam pattern: cheap 51mms on Craigslist with stock photos"],
    });
  });

  test("a reported low bound keeps a cheap listing from looking like a scam", async () => {
    sold([500, 510, 520, 530, 540]);
    addMarketObservations(
      db,
      me,
      [{ kind: "bound", modelId: f51, priceLow: 180, evidence: "sells as low as $180" }],
      T0,
    );
    const [cheap] = await observe(me, [fenix(200)]);
    expect(listingPricing(db, me, cheap as number, NOW)?.outlier).toBe(false);
  });
});

describe("the live market sets the estimate (design §8.2)", () => {
  const counting = () => {
    const { http, requests } = fakeHttp(ebayAskingRoute(ASKING, NOW));
    const env = {
      db,
      ebay: () => ({ source: ebay, ctx: ctx(http) }),
      now: () => new Date(NOW),
    } as unknown as Env;
    return { env, searches: () => requests.filter((r) => r.url.includes("item_summary")).length };
  };

  // eBay sightings count only under 6 hours old; the runs here saw them at T0.
  const seenNowOnEbay = () =>
    db.run("UPDATE listings SET last_seen_at = ? WHERE source = 'ebay'", [NOW]);

  test("ten live listings, on any marketplace, set it alone: no eBay search", async () => {
    // A product is a product wherever it's listed: Craigslist and eBay listings count alike.
    const ids = [
      ...(await observe(
        me,
        [500, 510, 520, 530, 540, 550].map((p) => fenix(p)),
      )),
      ...(await observe(
        me,
        [560, 570, 580, 590].map((p) => fenix(p)),
        "ebay",
      )),
    ];
    seenNowOnEbay();
    const { env, searches } = counting();
    expect((await refreshAskingForListings(env, me, ids)).fetched).toBe(0);
    expect(searches()).toBe(0);
    const c = comparables(db, me, target, NOW);
    expect(c?.asking).toMatchObject({ from: { market: 10, ebay: 0 }, ageHours: null });
    expect(c?.estimate?.basis).toContain("10 live listings on the marketplaces");
    expect(c?.market.map((m) => m.source).sort()).toEqual([
      ...Array(6).fill("craigslist"),
      ...Array(4).fill("ebay"),
    ]);
  });

  test("one item on two local sites, or posted again, is one asking price", async () => {
    const title = "Garmin Fenix 8 51mm AMOLED, barely worn";
    const [cl] = await observe(me, [fenix(450, title), fenix(500), fenix(520)]);
    const [ou] = await observe(me, [fenix(450, title), fenix(540, title)], "offerup");
    const market = () =>
      comparables(db, me, target, NOW)
        ?.market.map((m) => m.price)
        .sort((a, b) => a - b);
    expect(market()).toEqual([450, 500, 520, 540]);
    // Posted again on the one site: still one.
    db.run("UPDATE listings SET first_seen_at = ?, last_seen_at = ? WHERE id IN (?, ?)", [
      "2026-12-05T10:00:00.000Z",
      "2026-12-06T10:00:00.000Z",
      cl as number,
      ou as number,
    ]);
    await observe(me, [fenix(450, title)]);
    expect(market()).toEqual([450, 500, 520, 540]);
  });

  test("a seller's many alike all count, on a local site or eBay: each is one you can buy", async () => {
    const title = "Garmin Fenix 8 51mm AMOLED, brand new in box";
    const many = (source: "craigslist" | "ebay") =>
      observe(
        me,
        [1, 2, 3].map(() => fenix(700, title)),
        source,
      );
    await many("craigslist");
    await many("ebay");
    seenNowOnEbay();
    expect(comparables(db, me, { modelId: f51, condition: "new" }, NOW)?.market.length).toBe(0);
    expect(comparables(db, me, target, NOW)?.market.map((m) => m.price)).toEqual(
      Array(6).fill(700),
    );
  });

  test("one whose end has passed isn't in it, though it was seen an hour ago", async () => {
    const ending = (price: number, itemEndDate: string) => ({
      ...fenix(price),
      raw: { buyingOptions: ["AUCTION", "FIXED_PRICE"], itemEndDate },
    });
    const [over, up] = await observe(
      me,
      [ending(300, "2026-12-15T09:30:00.000Z"), ending(520, "2026-12-15T10:30:00.000Z")],
      "ebay",
    );
    seenNowOnEbay();
    const market = comparables(db, me, target, NOW)?.market.map((m) => m.listingId);
    expect(market).toContain(up as number);
    expect(market).not.toContain(over as number);
    expect(pricingTargets(db, me, [over as number], NOW)).toEqual([]);
  });

  test("too few: an eBay search adds the asking prices it doesn't already have", async () => {
    // Two of the search's listings are ones Dealscope already found: counted once.
    await observe(me, [item("v1|900000000|0", 600, "Garmin Fenix 8 51mm AMOLED")], "ebay");
    await observe(me, [item("v1|900000001|0", 610, "Garmin Fenix 8 51mm AMOLED")], "ebay");
    await observe(me, [fenix(505)]);
    seenNowOnEbay();
    const { env, searches } = counting();
    expect((await refreshAskingForListings(env, me, [])).fetched).toBe(0);
    const view = await comparablesFor(env, me, { modelId: f51, condition: "used" });
    expect(searches()).toBeGreaterThan(0);
    expect(view.comparables?.asking).toMatchObject({
      summary: { count: 11, low: 505 },
      from: { market: 3, ebay: 8 },
    });
    expect(view.comparables?.estimate?.basis).toContain(
      "3 live listings on the marketplaces and 8 eBay asking prices from a search to add to them",
    );
  });

  test("two live listings don't outweigh dozens of eBay prices, most of them old", async () => {
    await observe(me, [fenix(900), fenix(910)]);
    const { http } = fakeHttp(
      ebayAskingRoute(
        Array.from({ length: 40 }, (_, i) => ({
          title: "Garmin Fenix 8 51mm AMOLED",
          price: 600 + i,
          ageDays: i % 20 === 0 ? 5 : 200,
        })),
        NOW,
      ),
    );
    await refreshAsking(
      { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
      target,
    );
    const c = comparables(db, me, target, NOW);
    expect(c?.asking?.from).toMatchObject({ market: 2, ebay: 40 });
    expect(c?.estimate?.value).toBeLessThan(640);
  });

  test("the tenth live listing doesn't make the estimate jump", async () => {
    // eBay asks 600 to 690, the marketplaces about 400. At nine live listings eBay's ten prices
    // count as two and a half, so the tenth changes the estimate about as much as any other would.
    await observe(
      me,
      [400, 404, 408, 412, 416, 420, 424, 428, 432].map((p) => fenix(p)),
    );
    const { env } = counting();
    const look = async () =>
      (await comparablesFor(env, me, { modelId: f51, condition: "used" })).comparables;
    const nine = await look();
    expect(nine?.asking).toMatchObject({ from: { market: 9, ebay: 10, ebayCountsAs: 2.5 } });
    await observe(me, [fenix(436)]);
    expect(nine?.estimate?.basis).toContain(
      "9 live listings on the marketplaces and 10 eBay asking prices from a search, counted as 2.5 listings",
    );
    const ten = await look();
    expect(ten?.asking).toMatchObject({ from: { market: 10, ebay: 0 } });
    expect(Math.abs((nine?.estimate?.value ?? 0) - (ten?.estimate?.value ?? 0))).toBeLessThan(10);
  });

  test("an eBay listing counts only while its sighting is under 6 hours old (design §7.7)", async () => {
    const [seen] = await observe(me, [fenix(500)], "ebay");
    const at = (h: number) => new Date(Date.parse(NOW) + h * 3600_000).toISOString();
    db.run("UPDATE listings SET last_seen_at = ? WHERE id = ?", [NOW, seen as number]);
    expect(comparables(db, me, target, at(5))?.market).toHaveLength(1);
    expect(comparables(db, me, target, at(7))?.market).toHaveLength(0);
  });

  test("a claim changes the estimate at once, not when the eBay search expires", async () => {
    await observe(me, [fenix(505)]);
    // Its title says only the line: no product's price until someone says which it is.
    const [vague] = await observe(me, [{ ...fenix(515), title: "Garmin Fenix 8 watch" }]);
    const { env, searches } = counting();
    const look = async () =>
      (await comparablesFor(env, me, { modelId: f51, condition: "used" })).comparables;
    expect((await look())?.asking?.from.market).toBe(1);
    const once = searches();
    await look();
    expect(searches()).toBe(once);

    const claim = (value: string) =>
      addClaim(
        db,
        me,
        { listingId: vague as number, attr: "model", value, evidence: "photo", by: "agent" },
        NOW,
      );
    const id = claim(String(f51));
    expect((await look())?.asking?.from.market).toBe(2);
    withdrawClaim(db, me, id, NOW);
    expect((await look())?.asking?.from.market).toBe(1);
    // One that changes nothing about the listing keeps the search's prices.
    const before = searches();
    claim("none");
    await look();
    expect(searches()).toBe(before);
  });

  test("a search that changes the live market changes the estimate when it's next shown", async () => {
    const [first = 0] = await observe(me, [fenix(505)]);
    const { env, searches } = counting();
    const look = async () => {
      await refreshAskingForListings(env, me, [first]);
      const rows = comparables(db, me, target, NOW)?.market ?? [];
      return rows.map((r) => [r.listingId, r.cost, r.counted]);
    };
    expect(await look()).toEqual([[first, 505, true]]);
    const once = searches();
    // The same listing seen again, at the same price: nothing to ask eBay about.
    const again = db
      .query<{ id: string }, [number]>("SELECT source_listing_id AS id FROM listings WHERE id = ?")
      .get(first)?.id as string;
    await observe(me, [item(again, 505, "Garmin Fenix 8 51mm AMOLED")]);
    await look();
    expect(searches()).toBe(once);
    // A new one is counted at once, not when the eBay prices expire.
    const [later = 0] = await observe(me, [fenix(515)]);
    expect(await look()).toEqual([
      [first, 505, true],
      [later, 515, true],
    ]);
    // So is a price drop, and a listing that's gone.
    await observe(me, [item(again, 495, "Garmin Fenix 8 51mm AMOLED")]);
    expect(await look()).toEqual([
      [first, 495, true],
      [later, 515, true],
    ]);
    expect(comparables(db, me, target, NOW)?.asking?.summary.low).toBe(495);
    gone(later);
    expect(await look()).toEqual([[first, 495, true]]);
    expect(comparables(db, me, target, NOW)?.asking?.from.market).toBe(1);
    // All from the one search: what it found was added to the listings as they were each time.
    expect(searches()).toBe(once);
    const kept = comparables(db, me, target, NOW)?.asking;
    await comparablesFor(env, me, target, { refresh: true });
    expect(searches()).toBeGreaterThan(once);
    expect(comparables(db, me, target, NOW)?.asking).toEqual(kept as NonNullable<typeof kept>);
  });

  test("a catalog change sorts what eBay found again, without asking it again", async () => {
    const ids = await observe(me, [fenix(505)]);
    const { env, searches } = counting();
    await refreshAskingForListings(env, me, ids);
    const before = comparables(db, me, target, NOW)?.asking;
    expect(before?.from.ebay).toBeGreaterThan(0);
    const once = searches();
    bumpCatalogVersion(db, NOW);
    await refreshAskingForListings(env, me, ids);
    expect(searches()).toBe(once);
    expect(comparables(db, me, target, NOW)?.asking).toEqual(before as NonNullable<typeof before>);
  });

  test("prices are used for 6 hours, and replaced behind the answer after 5", async () => {
    const ids = await observe(me, [fenix(505)]);
    const c = counting();
    let hours = 0;
    const at = () => new Date(Date.parse(NOW) + hours * 3600_000);
    const env = { ...c.env, now: at } as Env;
    const look = () => refreshAskingForListings(env, me, ids);
    expect(await look()).toEqual({ fetched: 1, behind: false });
    hours = 4.9;
    expect(await look()).toEqual({ fetched: 0, behind: false });
    // What needs fetching is itself looked at every quarter of an hour.
    hours = 5.2;
    expect(await look()).toEqual({ fetched: 0, behind: true });
    expect(comparables(db, me, target, at().toISOString())?.asking?.fetchedAt).toBe(NOW);
    await askingDone(env);
    expect(comparables(db, me, target, at().toISOString())?.asking?.fetchedAt).toBe(
      at().toISOString(),
    );
    // Not looked at in time, they're gone: then it waits.
    hours = 11.3;
    expect(comparables(db, me, target, at().toISOString())?.asking?.fetchedAt ?? null).toBeNull();
    expect(await look()).toEqual({ fetched: 1, behind: false });
  });

  test("an eBay listing that's gone doesn't count because a search found it while it was up", async () => {
    const [up = 0] = await observe(
      me,
      [item("v1|900000000|0", 600, "Garmin Fenix 8 51mm AMOLED")],
      "ebay",
    );
    seenNowOnEbay();
    const { env } = counting();
    await refreshAskingForListings(env, me, [up]);
    const from = () => comparables(db, me, target, NOW)?.asking?.from;
    const before = from();
    expect(before?.market).toBe(1);
    gone(up);
    expect(from()).toEqual({ market: 0, ebay: before?.ebay ?? 0 });
  });

  test("the last search's prices are added to the listings as they are now", async () => {
    await observe(me, [fenix(505)]);
    const { env } = counting();
    await comparablesFor(env, me, { modelId: f51, condition: "used" });
    const [later] = await observe(me, [fenix(515)]);
    const c = comparables(db, me, target, NOW);
    expect(c?.asking?.from).toEqual({ market: 2, ebay: 10 });
    expect(Object.keys(c?.asking ?? {}).toSorted()).toEqual([
      "ageHours",
      "category",
      "fetchedAt",
      "from",
      "listingIds",
      "summary",
    ]);
    expect(c?.market.find((m) => m.listingId === later)?.counted).toBe(true);
  });

  test("eBay is asked again once the listings it had nothing to add to have left the market", async () => {
    // The search's only listings are ones a run just found: nothing to add to them.
    const found = [600, 610, 620, 630, 640];
    const { http, requests } = fakeHttp(
      ebayAskingRoute(
        found.map((price, i) => ({ title: "Garmin Fenix 8 51mm AMOLED", price, id: `v1|${i}|0` })),
        NOW,
      ),
    );
    let at = NOW;
    const env = {
      db,
      ebay: () => ({ source: ebay, ctx: ctx(http) }),
      now: () => new Date(at),
    } as unknown as Env;
    const ids = await observe(
      me,
      found.map((price, i) => item(`v1|${i}|0`, price, "Garmin Fenix 8 51mm AMOLED")),
      "ebay",
    );
    db.run("UPDATE listings SET last_seen_at = ?", ["2026-12-15T05:00:00.000Z"]);
    await refreshAskingForListings(env, me, ids);
    expect(comparables(db, me, target, at)?.asking?.from).toEqual({ market: 5, ebay: 0 });
    const once = requests.length;
    await refreshAskingForListings(env, me, ids);
    expect(requests.length).toBe(once);
    // Two hours on, their sightings are too old to count (design §7.7), and eBay still has them.
    at = "2026-12-15T12:00:00.000Z";
    await refreshAskingForListings(env, me, ids);
    expect(comparables(db, me, target, at)?.asking?.from).toEqual({ market: 0, ebay: 5 });
  });

  test("eBay's prices include shipping to the viewer, as the listings they judge do", async () => {
    const { http, requests } = fakeHttp(
      ebayAskingRoute(
        [600, 610, 620, 630, 640].map((price) => ({
          title: "Garmin Fenix 8 51mm AMOLED",
          price,
          shipping: 15,
        })),
        NOW,
      ),
    );
    const env = {
      db,
      ebay: () => ({ source: ebay, ctx: ctx(http) }),
      now: () => new Date(NOW),
    } as unknown as Env;
    const low = async (userId: number) => {
      const t = { modelId: f51, condition: "used" as const };
      return (await comparablesFor(env, userId, t, { refresh: true })).comparables?.asking?.summary
        .low;
    };
    const austin = {
      label: "Austin, TX",
      city: "Austin",
      state: "TX",
      zip: "78701",
      lat: 30,
      lon: -97,
    };
    setHome(db, me, austin, 25, NOW);
    expect(await low(me)).toBe(615);
    // Without a ZIP eBay doesn't say, and none is sent when you've turned that off.
    expect(await low(friend)).toBe(600);
    setUserSourceLayer(db, me, "ebay", { options: { shipToMyZip: false } }, NOW);
    const before = requests.length;
    expect(await low(me)).toBe(600);
    expect(JSON.stringify(requests.slice(before))).not.toContain("78701");
  });

  test("a run tells the sites' parsers which brands the catalog knows", async () => {
    const cl = fakeSource("craigslist");
    const s = insertSearch(db, {
      userId: me,
      kind: "saved",
      name: "brands",
      query: "garmin",
      createdBy: "user",
      createdAt: T0,
    });
    await executeRun(fakeDeps(db, [cl]), { userId: me, searchId: s, trigger: "ui" });
    expect(cl.queries[0]?.brands).toEqual(["garmin"]);
  });

  test("a listing's shipping counts in its market price, as a score judges it", async () => {
    const [shipped] = await observe(me, [{ ...fenix(480), shipping: 20 }], "ebay");
    seenNowOnEbay();
    expect(comparables(db, me, target, NOW)?.market).toMatchObject([
      { listingId: shipped, price: 480, shipping: 20, cost: 500, counted: true },
    ]);
  });

  test("the basis counts only the prices the estimate kept", async () => {
    await observe(me, [fenix(505)]);
    const { http } = fakeHttp(
      ebayAskingRoute(
        [
          ...[600, 610, 620, 630, 640, 650, 660, 670, 680, 690].map((price) => ({
            title: "Garmin Fenix 8 51mm AMOLED",
            price,
          })),
          // A placeholder price: left out of the summary, so not counted in its basis either.
          { title: "Garmin Fenix 8 51mm AMOLED", price: 9 },
        ],
        NOW,
      ),
    );
    const cached = await refreshAsking(
      { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
      target,
    );
    expect(cached).toMatchObject({
      summary: { count: 11, low: 505 },
      from: { market: 1, ebay: 10 },
    });
  });

  test("the market rows say which ones the estimate kept, priced to the cent", async () => {
    const ids = await observe(
      me,
      [500, 510, 520, 530, 540, 9].map((p) => ({ ...fenix(p), shipping: 6.55 })),
    );
    const rows = comparables(db, me, target, NOW)?.market ?? [];
    expect(rows.find((r) => r.listingId === ids[0])).toMatchObject({ cost: 506.55, counted: true });
    // A placeholder price is shown, but not counted.
    expect(rows.find((r) => r.listingId === ids[5])).toMatchObject({ cost: 15.55, counted: false });
  });

  test("gone listings and ones unseen for 30 days aren't the live market", async () => {
    const [down, old, ...rest] = await observe(
      me,
      [500, 510, 520, 530, 540].map((p) => fenix(p)),
    );
    gone(down as number);
    db.run("UPDATE listings SET last_seen_at = '2026-11-14T10:00:00.000Z' WHERE id = ?", [
      old as number,
    ]);
    expect(comparables(db, me, target, NOW)?.market.map((m) => m.listingId)).toEqual(rest);
  });

  test("a cheap listing another seller also asks about is the market's price, not a scam", async () => {
    addMarketObservations(
      db,
      me,
      [500, 510, 520, 530, 540].map((price) => ({ kind: "sold" as const, modelId: f51, price })),
      T0,
    );
    const [lone] = await observe(me, [fenix(200)]);
    expect(listingPricing(db, me, lone as number, NOW)?.outlier).toBe(true);
    // The same title at the same price is likely the same seller twice: still alone.
    await observe(me, [fenix(200)]);
    expect(listingPricing(db, me, lone as number, NOW)?.outlier).toBe(true);
    // Another seller asks $215: that's what the market asks.
    await observe(me, [fenix(215, "Garmin Fenix 8 51mm AMOLED GPS watch")]);
    expect(listingPricing(db, me, lone as number, NOW)?.outlier).toBe(false);
  });

  test("two eBay listings still vouch for each other when their sighting is too old to price by", async () => {
    addMarketObservations(
      db,
      me,
      [500, 510, 520, 530, 540].map((price) => ({ kind: "sold" as const, modelId: f51, price })),
      T0,
    );
    const pair = await observe(
      me,
      [fenix(200), fenix(215, "Garmin Fenix 8 51mm AMOLED GPS watch")],
      "ebay",
    );
    seenNowOnEbay();
    const at = (h: number) => new Date(Date.parse(NOW) + h * 3600_000).toISOString();
    const flagged = (now: string) => {
      const scores = scoreListings(db, me, pair, { query: null, now });
      return pair.map((id) => [
        listingPricing(db, me, id, now)?.outlier,
        (scores.get(id)?.warnings ?? []).some((w) => w.includes("far below")),
      ]);
    };
    const fine = pair.map(() => [false, false]);
    expect(flagged(NOW)).toEqual(fine);
    expect(flagged(at(12))).toEqual(fine);
    // Not in the market an estimate is made from, though.
    expect(comparables(db, me, target, at(12))?.market).toHaveLength(0);
    // Unseen for a month, or gone, it's no longer someone asking.
    expect(flagged(at(31 * 24))).toEqual(pair.map(() => [true, true]));
  });
});
