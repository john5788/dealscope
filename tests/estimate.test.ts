// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables, the estimated sale price, calibration and suggested offers (design §8, §16).
import { describe, expect, test } from "bun:test";
import {
  ageWeight,
  askingSummary,
  type CompPoint,
  calibrationFrom,
  chooseRange,
  estimateFromAsking,
  isOutlier,
  MIN_POINTS,
  offerGap,
  suggestOffer,
  weightedQuantile,
} from "../src/domain/estimate.ts";

const F8 = { size: "51mm", sapphire: "sapphire" };
const point = (price: number, over: Partial<CompPoint> = {}): CompPoint => ({
  source: "reported_sold",
  price,
  weight: 1,
  ageDays: 5,
  axes: F8,
  ...over,
});

describe("weighting", () => {
  test("half weight after 60 days; nothing once stale", () => {
    expect(ageWeight(0)).toBe(1);
    expect(ageWeight(60)).toBeCloseTo(0.5);
    expect(ageWeight(120)).toBeCloseTo(0.25);
    expect(ageWeight(400)).toBe(0);
  });
  test("weighted quantiles", () => {
    const vs = [100, 200, 300, 400].map((v) => ({ value: v, weight: 1 }));
    expect(weightedQuantile(vs, 0.5)).toBe(250);
    expect(
      weightedQuantile(
        [
          { value: 100, weight: 3 },
          { value: 400, weight: 1 },
        ],
        0.5,
      ),
    ).toBe(100);
  });
});

describe("choosing a comparable range", () => {
  test("the strongest source with at least five points wins", () => {
    const pts = [
      ...[500, 520, 540].map((p) => point(p, { source: "local_sold" })),
      ...[480, 500, 510, 530, 560].map((p) => point(p)),
    ];
    const r = chooseRange(pts, F8, null);
    expect(r).toMatchObject({
      source: "reported_sold",
      count: 5,
      median: 510,
      low: 480,
      high: 560,
    });
    expect(r?.dropped).toEqual([]);
  });

  test("the estimate stands in when real sales are thin", () => {
    const est = { median: 515, low: 490, high: 545, count: 18, ageDays: 0 };
    const r = chooseRange([point(500), point(520)], F8, est);
    expect(r).toMatchObject({ source: "estimated", median: 515, count: 18 });
  });

  test("a thin variant falls back to a broader set, dropping what adds most, and says so", () => {
    const pts = [
      point(560),
      point(570),
      point(540, { axes: { size: "51mm" } }),
      point(530, { axes: { size: "51mm" } }),
      point(550, { axes: { size: "51mm", sapphire: "sapphire" } }),
      point(500, { axes: { size: "47mm", sapphire: "sapphire" } }),
    ];
    // Sapphire known on 4, size 51 on 5: dropping sapphire adds more.
    const r = chooseRange(pts, F8, null);
    expect(r).toMatchObject({ source: "reported_sold", dropped: ["sapphire"], count: 5 });
    expect(r?.confidence).toBe("low");
    expect(r?.note).toContain("all sapphire values");
  });

  test("points with an unknown constrained axis don't count for that variant", () => {
    const pts = [1, 2, 3, 4, 5].map(() => point(500, { axes: { size: "51mm" } }));
    expect(chooseRange(pts, F8, null)?.dropped).toEqual(["sapphire"]);
  });

  test("stale points are left out", () => {
    const pts = [1, 2, 3, 4, 5].map(() => point(500, { ageDays: 500 }));
    expect(chooseRange(pts, F8, null)).toBeNull();
  });

  test("too little anywhere: none", () => {
    expect(chooseRange([point(500)], F8, null)).toBeNull();
    expect(MIN_POINTS).toBe(5);
  });
});

describe("asking prices and the estimate", () => {
  const asks = (prices: number[], ageDays = 5) => prices.map((price) => ({ price, ageDays }));

  test("a summary keeps only aggregates, weighted to fresh listings", () => {
    const fresh = asks([500, 520, 540, 560, 580, 600]);
    const old = asks([900, 950, 1000], 200);
    const s = askingSummary([...fresh, ...old]);
    expect(s).toMatchObject({ count: 9, low: 500, high: 1000 });
    // The stale overpriced listings barely move the weighted lower percentiles.
    expect(s?.p32).toBeLessThan(560);
    expect(Object.keys(s ?? {}).sort()).toEqual([
      "count",
      "high",
      "low",
      "median",
      "p25",
      "p32",
      "p40",
    ]);
  });

  test("the estimate is the lower part of the asking range, times the calibration factor", () => {
    const s = askingSummary(asks([500, 520, 540, 560, 580, 600, 620, 640]));
    const e = estimateFromAsking(s, { factor: 0.9, points: 30, calibrated: true }, {});
    expect(e?.value).toBeCloseTo((s?.p32 ?? 0) * 0.9, 0);
    expect(e?.low).toBeLessThan(e?.value ?? 0);
    expect(e?.high).toBeGreaterThan(e?.value ?? 0);
    expect(e?.confidence).toBe("medium");
    expect(e?.basis).toContain("8 eBay asking prices");
    expect(e?.basis).toContain("calibration from 30 sales");
  });

  test("uncalibrated estimates say so and are less confident", () => {
    const s = askingSummary(asks([500, 520, 540, 560, 580, 600]));
    const e = estimateFromAsking(s, { factor: 1, points: 0, calibrated: false }, {});
    expect(e?.confidence).toBe("low");
    expect(e?.basis).toContain("uncalibrated");
  });

  test("bounds: never above retail, widened to a reported low", () => {
    const s = askingSummary(asks([700, 720, 740, 760, 780, 800]));
    const e = estimateFromAsking(
      s,
      { factor: 1, points: 10, calibrated: true },
      { retail: 649, low: 400 },
    );
    expect(e?.value).toBeLessThanOrEqual(649);
    expect(e?.high).toBeLessThanOrEqual(649);
    expect(e?.low).toBe(400);
  });

  test("too few asking prices: no estimate", () => {
    expect(
      estimateFromAsking(
        askingSummary(asks([500, 520])),
        { factor: 1, points: 0, calibrated: false },
        {},
      ),
    ).toBeNull();
  });
});

describe("calibration", () => {
  test("sold medians against asking medians, weighted by sales, across models", () => {
    const c = calibrationFrom([
      { soldMedian: 450, askingMedian: 500, points: 10, category: "watches" },
      { soldMedian: 850, askingMedian: 1000, points: 6, category: "cameras" },
      { soldMedian: 95, askingMedian: 100, points: 1, category: "cameras" },
    ]);
    expect(c.all).toMatchObject({ points: 17 });
    expect(c.all.factor).toBeCloseTo(0.9);
    // Not enough per category yet to split.
    expect(c.byCategory).toEqual({});
  });
  test("split by category once a category has enough sales", () => {
    const c = calibrationFrom([
      { soldMedian: 450, askingMedian: 500, points: 25, category: "watches" },
      { soldMedian: 800, askingMedian: 1000, points: 4, category: "cameras" },
    ]);
    expect(c.byCategory.watches?.factor).toBeCloseTo(0.9);
    expect(c.byCategory.cameras).toBeUndefined();
  });
  test("no sales: nothing to learn", () => {
    expect(calibrationFrom([]).all).toEqual({ factor: 1, points: 0 });
  });
});

describe("suggested offers", () => {
  test("the typical gap between asking and accepted prices, against the comparable", () => {
    const gap = offerGap([0.1, 0.12, 0.15, 0.12]);
    expect(gap).toMatchObject({ gap: 0.12, points: 4 });
    const o = suggestOffer({ listPrice: 560, comparable: 520, gap });
    expect(o).toMatchObject({ offer: 495 });
    expect(o.reason).toBe(
      "listed at $560; these usually go about 12% under asking, and sell around $520: offer about $495",
    );
  });
  test("without enough offer data, a default gap, labeled as such", () => {
    const gap = offerGap([0.2]);
    expect(gap).toMatchObject({ gap: 0.1, points: 1, typical: false });
    expect(suggestOffer({ listPrice: 500, comparable: null, gap }).reason).toContain(
      "a typical 10%",
    );
  });
  test("already under the comparable: offer off the asking price", () => {
    expect(
      suggestOffer({ listPrice: 400, comparable: 520, gap: offerGap([0.1, 0.1, 0.1]) }).offer,
    ).toBe(360);
  });
});

describe("outliers", () => {
  const range = { median: 520, low: 480, high: 560 };
  test("far below the range is flagged, unless a reported low covers it", () => {
    expect(isOutlier(250, range, null)).toBe(true);
    expect(isOutlier(450, range, null)).toBe(false);
    expect(isOutlier(250, range, 240)).toBe(false);
  });
});
