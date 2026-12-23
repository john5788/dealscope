// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables, calibration and listing pricing through the services (design §8, §16).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { getModelByKey } from "../src/db/repo/catalog.ts";
import { getAsking, purgeExpiredAsking } from "../src/db/repo/comps.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { recordAvailabilityCheck } from "../src/services/availability.ts";
import { applyMining } from "../src/services/catalog.ts";
import { addClaim } from "../src/services/claims.ts";
import {
  type CompsTarget,
  calibrationFor,
  comparables,
  listingPricing,
  recalibrate,
  refreshAsking,
} from "../src/services/comps.ts";
import { addMarketObservations, addModelNote, recordPurchase } from "../src/services/market.ts";
import { executeRun } from "../src/services/runs.ts";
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
let f8: number;
let target: CompsTarget;
let n = 0;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
  f8 = getModelByKey(db, "garmin|fenix|8")?.id ?? 0;
  target = { modelId: f8, constraints: { size: "51mm", sapphire: "sapphire" }, condition: "used" };
});

/** Run a search that observes these listings; returns their ids, in order. */
async function observe(userId: number, listings: RawListing[]): Promise<number[]> {
  const cl = fakeSource("craigslist");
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
const fenix = (price: number, title = "Garmin Fenix 8 51mm Sapphire") => item(uid(), price, title);

const ASKING = [
  ...[600, 610, 620, 630, 640, 650, 660, 670, 680, 690].map((price) => ({
    title: "Garmin Fenix 8 51mm Sapphire AMOLED",
    price,
  })),
  { title: "Garmin Fenix 8 47mm", price: 500 },
  { title: "Garmin Fenix 8 47mm", price: 520 },
  { title: "Silicone band for Garmin Fenix 8", price: 30 },
  { title: "Garmin Fenix 8 51mm Sapphire for parts", price: 100 },
];
const askingDeps = () => {
  const { http } = fakeHttp(ebayAskingRoute(ASKING, NOW));
  return { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) };
};

describe("eBay asking prices and the estimate", () => {
  test("summaries per level, never listings, for at most six hours", async () => {
    await refreshAsking(askingDeps(), target);
    const c = comparables(db, me, target, NOW);
    expect(c?.range).toMatchObject({ source: "estimated", count: 10, dropped: [] });
    expect(c?.estimate?.confidence).toBe("low");
    expect(c?.estimate?.basis).toContain("uncalibrated");
    // The band and the for-parts listing were left out; the 47mms only count at the model level.
    expect(getAsking(db, f8, {}, "used", NOW)?.summary.count).toBe(12);
    const stored = db.query<{ s: string }, []>("SELECT summary_json AS s FROM comps_cache").all();
    expect(stored.every((r) => !r.s.includes("Garmin"))).toBe(true);
    expect(getAsking(db, f8, target.constraints, "used", LATER)).toBeNull();
    expect(comparables(db, me, target, LATER)?.range).toBeNull();
    expect(purgeExpiredAsking(db, LATER)).toBeGreaterThan(0);
  });

  test("without eBay keys there's nothing to fetch", async () => {
    expect(await refreshAsking({ db, ebay: null }, target)).toBeNull();
  });
});

describe("real sales", () => {
  test("local sales: confirmed-gone listings, leaving out accessories, for parts and disputes", async () => {
    const ids = await observe(
      me,
      [500, 510, 520, 530, 540].map((p) => fenix(p)),
    );
    const [band, parts, disputed] = await observe(me, [
      fenix(30, "Sapphire band for Garmin Fenix 8 51mm"),
      fenix(90, "Garmin Fenix 8 51mm Sapphire for parts"),
      fenix(300),
    ]);
    addClaim(
      db,
      me,
      { listingId: disputed as number, attr: "size", value: "47mm", by: "user" },
      T0,
    );
    addClaim(
      db,
      friend,
      { listingId: disputed as number, attr: "size", value: "51mm", by: "user" },
      T0,
    );
    for (const id of [...ids, band, parts, disputed]) gone(id as number);
    const c = comparables(db, me, target, NOW);
    expect(c?.range).toMatchObject({
      source: "local_sold",
      count: 5,
      median: 520,
      low: 500,
      high: 540,
      dropped: [],
    });
    expect(c?.sales.local).toBe(5);
  });

  test("a listing still up isn't a sale", async () => {
    await observe(
      me,
      [500, 510, 520, 530, 540].map((p) => fenix(p)),
    );
    expect(comparables(db, me, target, NOW)?.range).toBeNull();
  });

  test("Bought it: shared purchases count for everyone, private ones only for the buyer", async () => {
    const ids = await observe(
      me,
      [500, 510, 520, 530].map((p) => fenix(p)),
    );
    for (const id of ids) gone(id);
    recordPurchase(
      db,
      friend,
      {
        modelId: f8,
        constraints: { size: "51mm", sapphire: "sapphire" },
        price: 480,
        share: false,
      },
      T0,
    );
    expect(comparables(db, me, target, NOW)?.range).toBeNull();
    expect(comparables(db, friend, target, NOW)?.range).toMatchObject({
      source: "local_sold",
      count: 5,
    });
  });

  test("reported sales; private ones reach only their reporter", () => {
    addMarketObservations(
      db,
      friend,
      [530, 540, 550, 560, 570].map((price) => ({
        kind: "sold" as const,
        modelId: f8,
        constraints: { size: "51mm", sapphire: "sapphire" },
        price,
        visibility: "private" as const,
      })),
      T0,
    );
    expect(comparables(db, me, target, NOW)?.range).toBeNull();
    expect(comparables(db, friend, target, NOW)?.range).toMatchObject({
      source: "reported_sold",
      median: 550,
    });
  });

  test("a thin variant falls back to a broader set, labeled, at low confidence", () => {
    addMarketObservations(
      db,
      me,
      [500, 510, 520, 530, 540].map((price) => ({
        kind: "sold" as const,
        modelId: f8,
        constraints: { size: "51mm" },
        price,
      })),
      T0,
    );
    const r = comparables(db, me, target, NOW)?.range;
    expect(r).toMatchObject({ source: "reported_sold", dropped: ["sapphire"], confidence: "low" });
    expect(r?.note).toContain("only 0 for the exact variant");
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
        modelId: f8,
        price,
      })),
      NOW,
    );
    const r = recalibrate(db, NOW);
    const askingMedian = getAsking(db, f8, {}, "used", NOW)?.summary.median ?? 0;
    expect(r.changed).toBe(true);
    expect(r.all.points).toBe(6);
    expect(r.all.factor).toBeCloseTo(570 / askingMedian, 2);
    expect(calibrationFor(db, null, "used")).toMatchObject({ calibrated: true, points: 6 });
    expect(comparables(db, me, target, NOW)?.estimate?.basis).toContain("calibration from 6 sales");
  });

  test("private observations never calibrate the instance", async () => {
    await refreshAsking(askingDeps(), target);
    addMarketObservations(
      db,
      me,
      [{ kind: "sold", modelId: f8, price: 400, visibility: "private" }],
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
        modelId: f8,
        constraints: { size: "51mm", sapphire: "sapphire" },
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
        modelId: f8,
        price,
        priceHigh,
      })),
      T0,
    );
    expect(listingPricing(db, me, id as number, NOW)?.offer?.reason).toContain(
      "these usually go about 12% under asking",
    );
  });

  test("an outlier, seller questions, scam warnings and impossible combinations", async () => {
    sold([500, 510, 520, 530, 540]);
    addModelNote(
      db,
      friend,
      {
        modelId: f8,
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
        modelId: f8,
        kind: "scam_pattern",
        body: "cheap 51mms on Craigslist with stock photos",
        structured: { price_below: 300, sources: ["craigslist"] },
      },
      T0,
    );
    addModelNote(
      db,
      friend,
      {
        modelId: f8,
        kind: "valid_combo",
        body: "no Solar in this test",
        structured: { axis: "display type", excluded: "solar", when: { size: "51mm" } },
      },
      T0,
    );
    const [cheap, solar] = await observe(me, [
      fenix(200),
      fenix(600, "Garmin Fenix 8 51mm Solar Sapphire"),
    ]);
    const p = listingPricing(db, me, cheap as number, NOW);
    expect(p).toMatchObject({
      outlier: true,
      questions: ["Any bubbling under the screen?"],
      scam: ["matches a reported scam pattern: cheap 51mms on Craigslist with stock photos"],
    });
    expect(listingPricing(db, me, solar as number, NOW)?.impossible).toEqual([
      "impossible combination: no Solar in this test",
    ]);
  });

  test("a reported low bound keeps a cheap listing from looking like a scam", async () => {
    sold([500, 510, 520, 530, 540]);
    addMarketObservations(
      db,
      me,
      [{ kind: "bound", modelId: f8, priceLow: 180, evidence: "sells as low as $180" }],
      T0,
    );
    const [cheap] = await observe(me, [fenix(200)]);
    expect(listingPricing(db, me, cheap as number, NOW)?.outlier).toBe(false);
  });
});
