// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparables, the estimated sale price, calibration and suggested offers (design §8, §16).
import { describe, expect, test } from "bun:test";
import {
  ageWeight,
  askingSummary,
  type CompPoint,
  calibrationFrom,
  chooseRange,
  type Estimate,
  estimateFromAsking,
  filledAs,
  fillRoom,
  isOutlier,
  MIN_POINTS,
  offerGap,
  pricedLikeOthers,
  suggestOffer,
  weightedQuantile,
} from "../src/domain/estimate.ts";

const point = (price: number, over: Partial<CompPoint> = {}): CompPoint => ({
  source: "reported_sold",
  price,
  weight: 1,
  ageDays: 5,
  ...over,
});
const own = (
  points: CompPoint[],
  estimate: Parameters<typeof chooseRange>[0]["estimate"] = null,
) => ({
  points,
  estimate,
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
    const r = chooseRange(own(pts));
    expect(r).toMatchObject({
      source: "reported_sold",
      count: 5,
      typical: 510,
      low: 480,
      high: 560,
      line: null,
    });
  });

  test("the estimate stands in when real sales are thin", () => {
    const est = { typical: 515, low: 490, high: 545, count: 18, ageDays: 0 };
    const r = chooseRange(own([point(500), point(520)], est));
    expect(r).toMatchObject({ source: "estimated", typical: 515, count: 18, line: null });
  });

  test("a thin product falls back to its whole line, and says so", () => {
    const mine = [point(560), point(570)];
    const siblings = [point(540), point(530), point(550), point(500)];
    const r = chooseRange(own(mine), {
      name: "Garmin Fenix 8",
      points: [...mine, ...siblings],
      estimate: null,
    });
    expect(r).toMatchObject({ source: "reported_sold", count: 6, line: "Garmin Fenix 8" });
    expect(r?.confidence).toBe("low");
    expect(r?.note).toBe(
      "based on all Garmin Fenix 8 products (6 reported sales); only 2 sales of this one",
    );
  });

  test("the product's own estimate comes before its line's sales", () => {
    const est = { typical: 515, low: 490, high: 545, count: 18, ageDays: 0 };
    const line = {
      name: "Garmin Fenix 8",
      points: [1, 2, 3, 4, 5].map(() => point(400)),
      estimate: null,
    };
    expect(chooseRange(own([], est), line)).toMatchObject({ source: "estimated", line: null });
  });

  test("stale points are left out", () => {
    const pts = [1, 2, 3, 4, 5].map(() => point(500, { ageDays: 500 }));
    expect(chooseRange(own(pts))).toBeNull();
  });

  test("too little anywhere: none", () => {
    expect(
      chooseRange(own([point(500)]), { name: "X", points: [point(500)], estimate: null }),
    ).toBeNull();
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
      "kept",
      "low",
      "median",
      "p25",
      "p32",
      "p40",
      "secondLow",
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
    expect(
      estimateFromAsking(s, { factor: 1, points: 0, calibrated: false }, {}, { market: 5, ebay: 3 })
        ?.basis,
    ).toContain("5 live listings on the marketplaces and 3 eBay asking prices");
    expect(e?.basis).toContain("calibration from 30 sales");
  });

  test("a price far over the others is left out too: a kit or bundle read as the product", () => {
    const s = askingSummary(asks([24, 28, 30, 32, 35, 38, 219]));
    expect(s).toMatchObject({ count: 6, high: 38 });
  });

  test("a price far under the others is left out: a placeholder, an accessory or a broken unit", () => {
    const s = askingSummary(asks([9.99, 500, 520, 540, 560, 580, 600]));
    expect(s?.count).toBe(6);
    expect(s?.low).toBe(500);
  });

  const fills = (prices: number[], ageDays = 5) =>
    asks(prices, ageDays).map((a) => ({ ...a, fills: true }));

  test("eBay's prices count as the room left for them, together", () => {
    const market = asks([700, 720, 740, 760, 780]);
    const ebay = fills([500, 505, 510, 515, 520, 525, 530, 535, 540, 545]);
    expect(askingSummary([...market, ...ebay])).toMatchObject({ count: 15, median: 535 });
    expect(askingSummary([...market, ...ebay], 1)).toMatchObject({
      count: 15,
      median: 730,
      p32: 700,
    });
    expect(filledAs([...market, ...ebay], 1)).toBe(1);
    expect(filledAs([...market, ...ebay], 10)).toBeNull();
  });

  test("two and a half for each listing the market is short, and all of them beside none", () => {
    expect([1, 2, 5, 9, 10, 12].map((n) => fillRoom(n, 10))).toEqual([22.5, 20, 12.5, 2.5, 0, 0]);
    expect(fillRoom(0, 10)).toBe(Number.POSITIVE_INFINITY);
  });

  test("old eBay listings fade first, and only what's left is scaled down", () => {
    // Most eBay listings are months old: these eighty count as about eleven. Scaled to 8 first and
    // then faded, they'd count as one beside two live ones.
    const ebay = [
      ...fills(
        Array.from({ length: 10 }, (_, i) => 300 + i),
        20,
      ),
      ...fills(
        Array.from({ length: 70 }, (_, i) => 300 + i / 7),
        200,
      ),
    ];
    const all = [...asks([440, 450]), ...ebay];
    expect(filledAs(all, 20)).toBeNull();
    expect(filledAs(all, 8)).toBe(8);
    for (const room of [20, 8]) expect(askingSummary(all, room)?.p40).toBeLessThan(320);
  });

  test("a few live listings don't outweigh many eBay prices", () => {
    const ebay = fills(Array.from({ length: 80 }, (_, i) => 300 + i));
    const alone = askingSummary(ebay, fillRoom(0, 10));
    const withTwo = askingSummary([...asks([440, 450]), ...ebay], fillRoom(2, 10));
    expect((withTwo?.p32 ?? 0) - (alone?.p32 ?? 0)).toBeLessThan(5);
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
    expect(o?.reason).toBe(
      "listed at $560; these usually go about 12% under asking, and sell around $520: offer about $495",
    );
  });
  test("without enough offer data, a default gap, labeled as such", () => {
    const gap = offerGap([0.2]);
    expect(gap).toMatchObject({ gap: 0.1, points: 1, typical: false });
    expect(suggestOffer({ listPrice: 500, comparable: null, gap })?.reason).toContain(
      "a typical 10%",
    );
  });
  test("rounded to $1 under $100, and never at or above asking", () => {
    const gap = offerGap([]);
    expect(suggestOffer({ listPrice: 25, comparable: null, gap })).toMatchObject({ offer: 23 });
    expect(suggestOffer({ listPrice: 99, comparable: null, gap })).toMatchObject({ offer: 89 });
    const one = suggestOffer({ listPrice: 1, comparable: null, gap });
    expect(one?.offer).toBe(0.9);
    expect(one?.reason).toContain("offer about $0.90");
  });
  test("already under the comparable: offer off the asking price", () => {
    expect(
      suggestOffer({ listPrice: 400, comparable: 520, gap: offerGap([0.1, 0.1, 0.1]) })?.offer,
    ).toBe(360);
  });
  test("a multi-pack: no higher than the comparable for that many", () => {
    const gap = offerGap([]);
    const two = { listing: 2, product: 1 };
    expect(suggestOffer({ listPrice: 125, comparable: 65, gap, units: two })).toEqual({
      offer: 115,
      reason:
        "listed at $125 for 2; with no offer data yet, assuming a typical 10% under asking, and sell around $65 each: offer about $115",
    });
    expect(suggestOffer({ listPrice: 190, comparable: 65, gap, units: two })?.offer).toBe(130);
    // Four of a product that's itself a 2-pack.
    const four = suggestOffer({
      listPrice: 300,
      comparable: 100,
      gap,
      units: { listing: 4, product: 2 },
    });
    expect(four?.offer).toBe(200);
    expect(four?.reason).toContain("listed at $300 for 4;");
    expect(four?.reason).toContain("sell around $100 for 2:");
  });
  test("shipping is paid on top, so the two together are no higher than the comparable", () => {
    const gap = offerGap([]);
    const o = suggestOffer({ listPrice: 36, comparable: 30, gap, shipping: 8.52 });
    expect(o?.offer).toBe(21);
    expect(o?.reason).toContain("listed at $36 plus $9 shipping;");
    // Off the asking price when that's already lower, and free shipping changes nothing.
    expect(suggestOffer({ listPrice: 20, comparable: 60, gap, shipping: 9 })?.offer).toBe(18);
    expect(suggestOffer({ listPrice: 36, comparable: 30, gap, shipping: 0 })?.offer).toBe(30);
    // Shipping that costs as much as the product leaves nothing to offer.
    expect(suggestOffer({ listPrice: 12, comparable: 15, gap, shipping: 15 })).toBeNull();
  });
});

describe("outliers", () => {
  const range = { low: 480, count: 6, source: "local_sold" as const };
  test("far below the range is flagged, unless a reported low covers it", () => {
    expect(isOutlier(250, range, null)).toBe(true);
    expect(isOutlier(450, range, null)).toBe(false);
    expect(isOutlier(250, range, 240)).toBe(false);
  });

  test("another seller asking within 15% of the higher price makes a low price the market's; a repost doesn't", () => {
    const self = { listingId: 1, price: 36, title: "M12 CP3.0 Battery" };
    const other = (listingId: number, price: number, title = "Milwaukee CP3.0 battery") => ({
      listingId,
      price,
      title,
    });
    expect(pricedLikeOthers([self, other(2, 35)], self)).toBe(true);
    expect(pricedLikeOthers([self, other(2, 41)], self)).toBe(true);
    expect(pricedLikeOthers([self, other(2, 42)], self)).toBe(true);
    expect(pricedLikeOthers([self, other(2, 43)], self)).toBe(false);
    // Both ways or neither: $35.99 shipped and $41.54 shipped vouch for each other.
    const a = { listingId: 3, price: 35.99, title: "Battery A" };
    const b = { listingId: 4, price: 41.54, title: "Battery B" };
    expect([pricedLikeOthers([b], a), pricedLikeOthers([a], b)]).toEqual([true, true]);
    expect(pricedLikeOthers([self, other(2, 36, " m12 cp3.0 BATTERY ")], self)).toBe(false);
    expect(pricedLikeOthers([self], self)).toBe(false);
  });

  test("on a few asking prices, it's flagged when far below all of them but the cheapest", () => {
    // How many prices a search finds goes up and down; the warning mustn't come and go with it.
    const at = (prices: number[]) => {
      const e = estimateFromAsking(
        askingSummary(prices.map((price) => ({ price, ageDays: 0 }))),
        { factor: 1, points: 0, calibrated: false },
        {},
      );
      if (!e) throw new Error("no estimate");
      return { ...e, source: "estimated" as const };
    };
    const eight = [600, 630, 660, 790, 850, 870, 880, 900];
    for (const prices of [eight, [...eight, 1040], [...eight, 1040, 1050]]) {
      expect(isOutlier(300, at(prices), null)).toBe(true);
      expect(isOutlier(480, at(prices), null)).toBe(false);
    }
    expect(isOutlier(300, at(eight), 290)).toBe(false);
    // The cheapest price can be the listing itself: it doesn't clear itself.
    expect(isOutlier(300, at([300, ...eight.slice(0, 5)]), null)).toBe(true);
  });

  test("a few asking prices with too-high ones among them don't make a normal price a scam", () => {
    // Two ask 300 and 320; the others are 2-packs that don't say so.
    const e = estimateFromAsking(
      askingSummary([300, 320, 600, 620, 640].map((price) => ({ price, ageDays: 40 }))),
      { factor: 1, points: 0, calibrated: false },
      {},
    );
    expect(isOutlier(250, { ...(e as Estimate), source: "estimated" }, null)).toBe(false);
  });
});
