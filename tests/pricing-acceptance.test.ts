// SPDX-License-Identifier: AGPL-3.0-or-later
// Milestone 5 acceptance (build plan §3): a pasted list of sold prices, recorded as observations,
// changes a want's comparable range and suggested offer, and the calibration factor updates.
// eBay asking prices come through the real eBay source (fake HTTP).
import { expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { addAliases, getModelByKey, loadCatalog } from "../src/db/repo/catalog.ts";
import { getCalibrationRow } from "../src/db/repo/comps.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { getWant } from "../src/db/repo/wants.ts";
import { addProductByHand, applyMining } from "../src/services/catalog.ts";
import { comparables, perProductCost, refreshAsking, wantPricing } from "../src/services/comps.ts";
import { addMarketObservations } from "../src/services/market.ts";
import { scoreListings } from "../src/services/ranking.ts";
import { executeRun } from "../src/services/runs.ts";
import { createWant } from "../src/services/wants.ts";
import { ebay } from "../src/sources/ebay.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ebayAskingRoute } from "./helpers/ebay-catalog.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

const NOW = "2026-12-15T10:00:00.000Z";

test("milestone 5: pasted sold prices change a want's range and offer, and calibrate", async () => {
  const { db, owner: me } = testDb();
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix 8", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);

  const w = createWant(
    db,
    me,
    { spec: "Fenix 8 51mm AMOLED", targetPrice: 550, createdBy: "agent" },
    NOW,
  );
  const want = getWant(db, me, w.wantId);
  const product = want?.productIds[0];
  if (!want || product === undefined) throw new Error("want has no product");

  // Live eBay asking prices (summaries cached for at most 6 hours).
  const { http } = fakeHttp(
    ebayAskingRoute(
      [
        ...[600, 610, 620, 630, 640, 650, 660, 670, 680, 690].map((price) => ({
          title: "Garmin Fenix 8 51mm AMOLED",
          price,
        })),
        { title: "Garmin Fenix 8 47mm AMOLED", price: 500 },
        { title: "Garmin Fenix 8 47mm AMOLED", price: 520 },
      ],
      NOW,
    ),
  );
  await refreshAsking(
    { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
    { modelId: product, condition: "used" },
  );

  const before = wantPricing(db, me, want, NOW);
  expect(before?.comparables.range).toMatchObject({ source: "estimated", count: 10, line: null });
  expect(before?.comparables.calibration).toEqual({ factor: 1, points: 0, calibrated: false });
  expect(getCalibrationRow(db, "all", "used")).toBeNull();

  // "Here's a screenshot of eBay sold prices": the assistant reads six sales and records them.
  const pasted = "Sold: $540, $555, $520, $560, $545, $530";
  const prices = [...pasted.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  addMarketObservations(
    db,
    me,
    prices.map((price) => ({
      kind: "sold" as const,
      modelId: product,
      price,
      sourceLabel: "eBay sold, screenshot",
      evidence: pasted,
      confidence: 0.9,
    })),
    NOW,
  );

  const after = wantPricing(db, me, want, NOW);
  expect(after?.comparables.range).toMatchObject({
    source: "reported_sold",
    count: 6,
    typical: 543,
    low: 520,
    high: 560,
  });
  expect(after?.comparables.range?.typical).not.toBe(before?.comparables.range?.typical);
  expect(after?.offer?.offer).not.toBe(before?.offer?.offer);
  expect(after?.offer?.reason).toContain("sell around $543");

  // The calibration factor: the product's sold median against its asking median (645).
  const cal = getCalibrationRow(db, "all", "used");
  expect(cal?.points).toBe(6);
  expect(cal?.factor).toBeCloseTo(542.5 / 645, 2);
  expect(after?.comparables.calibration).toMatchObject({ calibrated: true, points: 6 });
  expect(after?.comparables.estimate?.basis).toContain("calibration from 6 sales");
});

test("a multi-pack with the product's part number isn't one of it in the asking prices", async () => {
  const { db } = testDb();
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix 8", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
  const product = getModelByKey(db, "code:0100290500")?.id ?? 0;
  const { http } = fakeHttp(
    ebayAskingRoute(
      [
        ...[600, 610, 620, 630, 640, 650].map((price) => ({
          title: "Garmin Fenix 8 51mm AMOLED 010-02905-00",
          price,
        })),
        { title: "Garmin Fenix 8 51mm AMOLED 010-02905-00 2 Pack", price: 1250 },
        { title: "Lot of 3 Garmin Fenix 8 51mm AMOLED 010-02905-00", price: 1800 },
      ],
      NOW,
    ),
  );
  const cached = await refreshAsking(
    { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
    { modelId: product, condition: "used" },
  );
  expect(cached?.summary).toMatchObject({ count: 6, high: 650 });
});

test("a product that is itself a 2-pack keeps its 2-packs, as its seller names say", async () => {
  // eBay's catalogue title doesn't say "2 Pack"; what sets it apart in sellers' titles does.
  const { db } = testDb();
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix 8", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
  const product = getModelByKey(db, "code:0100290500")?.id ?? 0;
  addAliases(db, product, ["2 pk"]);
  const { http } = fakeHttp(
    ebayAskingRoute(
      [
        // It has the 2-pack's part number, so it's the 2-pack too.
        { title: "Garmin Fenix 8 51mm AMOLED 010-02905-00", price: 1180 },
        { title: "Garmin Fenix 8 51mm AMOLED 010-02905-00 4 Pack", price: 2300 },
        ...[1200, 1250].map((price) => ({
          title: "Garmin Fenix 8 51mm AMOLED 010-02905-00 2 Pack",
          price,
        })),
      ],
      NOW,
    ),
  );
  const cached = await refreshAsking(
    { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
    { modelId: product, condition: "used" },
  );
  expect(cached?.summary).toMatchObject({ count: 3, low: 1180, high: 1250 });
});

test("a listing with a 2-pack's part number is the 2-pack, whether or not its title says so", async () => {
  const { db, owner: me } = testDb();
  const pack = addProductByHand(
    db,
    { brand: "Acme", name: "Lumo Filter 2-Pack 2210-14", partNumber: "2210-14" },
    T0,
  ).modelId;
  const { http } = fakeHttp(
    ebayAskingRoute(
      [
        ...[80, 84, 90, 96, 100].map((price) => ({
          title: "Acme Lumo Filter 2-Pack 2210-14",
          price,
        })),
        { title: "Acme Lumo Filter 2210-14", price: 78 },
        // Two of the 2-pack: neither one of it nor its price.
        { title: "Acme Lumo Filter 2210-14 4 Pack", price: 160 },
      ],
      NOW,
    ),
  );
  const cached = await refreshAsking(
    { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
    { modelId: pack, condition: "used" },
  );
  expect(cached?.summary).toMatchObject({ count: 6, low: 78, high: 100 });

  const model = loadCatalog(db).models.find((m) => m.id === pack);
  if (!model) throw new Error("no product");
  const cost = (title: string, price: number) =>
    perProductCost({ title, price, shipping: null }, model);
  expect(cost("Acme Lumo Filter 2210-14", 78)).toBe(78);
  expect(cost("Acme Lumo Filter 2-Pack 2210-14", 80)).toBe(80);
  expect(cost("Acme Lumo Filter 2210-14 4 Pack", 160)).toBe(80);
  expect(cost("4 - Acme Lumo Filter 2210-14", 160)).toBe(80);

  // Its score is against the 2-pack's price, not at double its own.
  const cl = fakeSource("craigslist");
  cl.script = [page(item("p1", 78, "Acme Lumo Filter 2210-14"))];
  const searchId = insertSearch(db, {
    userId: me,
    kind: "saved",
    name: "filters",
    query: "acme lumo filter",
    createdBy: "user",
    createdAt: T0,
  });
  await executeRun(fakeDeps(db, [cl]), { userId: me, searchId, trigger: "ui" });
  const id = db.query<{ id: number }, []>("SELECT id FROM listings").get()?.id ?? 0;
  const score = scoreListings(db, me, [id], { query: "acme lumo filter", now: NOW }).get(id);
  expect(score?.reasons.join("; ")).toContain("under the estimated sale price");
  expect(score?.reasons.join("; ")).not.toContain("for 2");
  expect(comparables(db, me, { modelId: pack, condition: "used" }, NOW)?.market).toHaveLength(1);
});

test("asking prices search the part number too, count a listing once, and leave out kits", async () => {
  // Many titles give the part number and not the name the catalog searches by; a kit names the
  // product beside another item's part number.
  const { db } = testDb();
  const lens = addProductByHand(
    db,
    { brand: "Acme", name: "Lumo 50mm Lens 2210-14", partNumber: "2210-14" },
    T0,
  ).modelId;
  const byName = ebayAskingRoute(
    [
      { id: "a", title: "Acme Lumo 50mm Lens 2210-14", price: 100 },
      { id: "b", title: "Acme Lumo 50mm Lens 2210-14", price: 110 },
    ],
    NOW,
  );
  const byNumber = ebayAskingRoute(
    [
      { id: "b", title: "Acme Lumo 50mm Lens 2210-14", price: 110 },
      ...[120, 130, 140].map((price, i) => ({
        id: `n${i}`,
        title: "Acme 2210-14 Prime Lens",
        price,
      })),
      { id: "kit", title: "Acme Camera Body 7710-20 Kit w/ 2210-14 Lens", price: 900 },
    ],
    NOW,
  );
  const { http, requests } = fakeHttp((req) =>
    /^2210.14$/.test(new URL(req.url).searchParams.get("q") ?? "") ? byNumber(req) : byName(req),
  );
  const cached = await refreshAsking(
    { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
    { modelId: lens, condition: "used" },
  );
  expect(
    requests
      .filter((r) => r.url.includes("item_summary"))
      .map((r) => new URL(r.url).searchParams.get("q")),
  ).toEqual([expect.stringContaining("lumo"), expect.stringMatching(/^2210.14$/)]);
  expect(cached?.summary).toMatchObject({ count: 5, low: 100, high: 140 });
});

test("a count beside a capacity is of what's in a kit, not of kits", () => {
  const { db } = testDb();
  const add = (name: string, partNumber: string) =>
    addProductByHand(db, { brand: "Acme", name, partNumber }, T0).modelId;
  const starter = add("Z18 18V XC5.0 Starter Kit Dual", "4059-1852");
  const mend = add("Puncture Repair Kit", "2210-14");
  const cost = (id: number, title: string, price: number) => {
    const model = loadCatalog(db).models.find((m) => m.id === id);
    if (!model) throw new Error("no product");
    return perProductCost({ title, price, shipping: null }, model);
  };
  for (const title of [
    "Acme 4059-1852 Z18 XC5.0 Starter Kit 2x 5.0Ah Batteries + Charger NEW",
    "Acme Z18 X2 2 Pack XC5.0 Ah Starter Kit 5.0 OEM Battery Charger 4059-1852",
    "Z18 High Output 5.0 Ah Battery Pack (2-Pack) Starter Kit",
  ])
    expect({ title, cost: cost(starter, title, 135) }).toEqual({ title, cost: 135 });
  expect(cost(starter, "Lot of 2 Acme Z18 XC5.0 Starter Kits", 270)).toBe(135);
  expect(cost(mend, "Acme Puncture Repair Kit 2 Pack", 20)).toBe(10);
});
