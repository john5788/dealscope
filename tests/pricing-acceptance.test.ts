// SPDX-License-Identifier: AGPL-3.0-or-later
// Milestone 5 acceptance (build plan §3): a pasted list of sold prices, recorded as observations,
// changes a want's comparable range and suggested offer, and the calibration factor updates.
// eBay asking prices come through the real eBay source (fake HTTP).
import { expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { getCalibrationRow } from "../src/db/repo/comps.ts";
import { getWant } from "../src/db/repo/wants.ts";
import { applyMining } from "../src/services/catalog.ts";
import { refreshAsking, wantPricing } from "../src/services/comps.ts";
import { addMarketObservations } from "../src/services/market.ts";
import { createWant } from "../src/services/wants.ts";
import { ebay } from "../src/sources/ebay.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ebayAskingRoute } from "./helpers/ebay-catalog.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";

const NOW = "2026-12-15T10:00:00.000Z";

test("milestone 5: pasted sold prices change a want's range and offer, and calibrate", async () => {
  const { db, owner: me } = testDb();
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);

  const w = createWant(
    db,
    me,
    { spec: "Fenix 8 51mm sapphire", targetPrice: 550, createdBy: "agent" },
    NOW,
  );
  const want = getWant(db, me, w.wantId);
  if (!want?.modelId) throw new Error("want has no model");

  // Live eBay asking prices (summaries cached for at most 6 hours).
  const { http } = fakeHttp(
    ebayAskingRoute(
      [
        ...[600, 610, 620, 630, 640, 650, 660, 670, 680, 690].map((price) => ({
          title: "Garmin Fenix 8 51mm Sapphire AMOLED",
          price,
        })),
        { title: "Garmin Fenix 8 47mm", price: 500 },
        { title: "Garmin Fenix 8 47mm", price: 520 },
      ],
      NOW,
    ),
  );
  await refreshAsking(
    { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(NOW) },
    { modelId: want.modelId, constraints: want.constraints, condition: "used" },
  );

  const before = wantPricing(db, me, want, NOW);
  expect(before?.comparables.range).toMatchObject({ source: "estimated", count: 10, dropped: [] });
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
      modelId: want.modelId as number,
      constraints: want.constraints,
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
    median: 543,
    low: 520,
    high: 560,
  });
  expect(after?.comparables.range?.median).not.toBe(before?.comparables.range?.median);
  expect(after?.offer?.offer).not.toBe(before?.offer?.offer);
  expect(after?.offer?.reason).toContain("sell around $543");

  // The calibration factor: model-level sold median against the asking median (635).
  const cal = getCalibrationRow(db, "all", "used");
  expect(cal?.points).toBe(6);
  expect(cal?.factor).toBeCloseTo(542.5 / 635, 2);
  expect(after?.comparables.calibration).toMatchObject({ calibrated: true, points: 6 });
  expect(after?.comparables.estimate?.basis).toContain("calibration from 6 sales");
});
