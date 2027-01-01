// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranking (design §11, §16): one test per adjustment, the reasons text, and the scenarios worth
// keeping from the old scorer (reference notes §7.8).
import { describe, expect, test } from "bun:test";
import {
  auctionPriceWeight,
  byExactScore,
  RANKING_WEIGHTS,
  type RankInput,
  rank,
} from "../src/domain/ranking.ts";

const base = (over: Partial<RankInput> = {}): RankInput => ({
  query: "garmin fenix 8",
  title: "Garmin Fenix 8 51mm",
  price: 520,
  shipping: null,
  condition: "used",
  firstPrice: 520,
  identity: "product",
  comparable: { typical: 520, low: 480, high: 560, count: 18, label: "the estimated sale price" },
  peerPrices: [],
  outlier: false,
  flags: [],
  signals: [],
  mark: null,
  mine: null,
  agent: null,
  friends: {},
  want: null,
  wrongHere: false,
  auction: null,
  rules: [],
  scam: [],
  retail: null,
  pricedToGo: null,
  ...over,
});

const delta = (over: Partial<RankInput>) => rank(base(over)).value - rank(base()).value;
const reasons = (over: Partial<RankInput>) => rank(base(over)).reasons;

describe("condition", () => {
  test("new is new; open box and refurbished count as used", () => {
    const points = (condition: RankInput["condition"]) => rank(base({ condition })).value;
    expect(points("new") - points("used")).toBe(4);
    expect(points("open_box")).toBe(points("used"));
    expect(points("refurbished")).toBe(points("used"));
    expect(rank(base({ condition: "open_box" })).parts.map((p) => p.label)).toContain(
      "condition: open box (used)",
    );
  });
});

describe("adjustments", () => {
  const cases: [string, Partial<RankInput>, number, string][] = [
    [
      "price drop since first seen (scaled, up to 12)",
      { firstPrice: 650 },
      12,
      "↓ $130 (20%) since first seen",
    ],
    ["a smaller drop", { firstPrice: 547 }, 3, "↓ $27 (5%) since first seen"],
    [
      "too much, target not met",
      { mark: { verdict: null, targetPrice: 450 } },
      -35,
      "above your $450 target",
    ],
    [
      "too much, target met",
      { mark: { verdict: null, targetPrice: 550 } },
      15,
      "at or under your $550 target",
    ],
    ["passed", { mark: { verdict: "passed", targetPrice: null } }, -50, "you passed on it"],
    [
      "not interested",
      { mine: { vote: -1, reasons: ["not_interested"] } },
      -50,
      "you passed on it",
    ],
    ["your 👍", { mine: { vote: 1, reasons: [] } }, 10, "you liked it"],
    ["your 👎 without a reason", { mine: { vote: -1, reasons: [] } }, -40, "you gave it 👎"],
    [
      "damaged (your 👎, topped up to a 👎's cost)",
      { mine: { vote: -1, reasons: ["damaged"] } },
      -40,
      "damaged",
    ],
    ["for parts (a condition signal)", { signals: ["for_parts"] }, -30, "for parts"],
    ["your scam flag", { mine: { vote: -1, reasons: ["scam"] } }, -60, "you flagged it as a scam"],
    ["one friend's factual reason", { friends: { damaged: 1 } }, -5, "flagged damaged by 1 person"],
    [
      "friends' reasons are capped",
      { friends: { damaged: 3, scam: 2 } },
      -15,
      "flagged scam by 2 people",
    ],
    [
      "the assistant's 👍",
      { agent: { vote: 1, reasons: [], note: "clean 51mm" } },
      6,
      "Your assistant: clean 51mm",
    ],
    ["the assistant's 👎", { agent: { vote: -1, reasons: [] } }, -15, "your assistant gave it 👎"],
    [
      "the assistant's factual reason, at half weight",
      { agent: { vote: null, reasons: ["damaged"] } },
      -15,
      "Your assistant: damaged",
    ],
    ["want match", { want: { level: "match", reasons: [] } }, 10, "matches your want"],
    [
      "want likely",
      { want: { level: "likely", reasons: ["lens unknown"] } },
      3,
      "likely matches your want (lens unknown)",
    ],
    [
      "want mismatch",
      { want: { level: "mismatch", reasons: ["a different model"] } },
      -30,
      "doesn't match your want (a different model)",
    ],
    [
      "an accepted preference rule",
      {
        signals: ["for_parts"],
        rules: [
          {
            rule: { kind: "signal", signal: "for_parts", adjust: -25 },
            text: "You usually skip listings for parts",
          },
        ],
      },
      -55,
      "You usually skip listings for parts",
    ],
    [
      "a scam-pattern note",
      { scam: ["matches a reported scam pattern: stock photos"] },
      -40,
      "matches a reported scam pattern: stock photos",
    ],
    ["near the retail price", { retail: 530 }, -20, "near the retail price (new is $530)"],
    [
      "priced to go",
      { pricedToGo: "priced to go (under $550 these go within a day)" },
      5,
      "priced to go (under $550 these go within a day)",
    ],
    ["saved: no change", { mark: { verdict: "saved", targetPrice: null } }, 0, ""],
  ];
  for (const [name, over, expected, reason] of cases) {
    test(name, () => {
      expect(delta(over)).toBe(expected);
      if (reason) expect(reasons(over)).toContain(reason);
    });
  }

  test("far from its end, an auction's bid says nothing about the deal", () => {
    const far = { hoursLeft: 96 };
    const cheapBid = rank(base({ auction: far, price: 120, firstPrice: 300 }));
    const neutral = rank(base({ price: 520 }));
    expect(cheapBid.reasons).toContain(
      "an auction ending in 96h: the bid counts once it's under 24h",
    );
    // The price counts as neutral: a low bid is no great deal, and bids rising aren't drops.
    expect(cheapBid.base).toBe(neutral.base);
    expect(cheapBid.reasons.some((r) => r.startsWith("↓"))).toBe(false);
    const target = rank(
      base({ auction: far, price: 120, mark: { verdict: null, targetPrice: 300 } }),
    );
    expect(target.reasons.some((r) => r.includes("target"))).toBe(false);
    expect(rank(base({ auction: { hoursLeft: null }, price: 120 })).reasons).toContain(
      "an auction: the current bid isn't what it'll sell for",
    );
  });

  test("one that has ended says so", () => {
    const ended = rank(base({ auction: { hoursLeft: -2 }, price: 120 })).reasons.join("; ");
    expect(ended).toContain("an auction that has ended");
    expect(ended).not.toContain("the bid counts in full");
  });

  test("over its last 24 hours, an auction's bid counts more and more", () => {
    expect(auctionPriceWeight(30, 24)).toBe(0);
    expect(auctionPriceWeight(24, 24)).toBe(0);
    expect(auctionPriceWeight(12, 24)).toBe(0.5);
    expect(auctionPriceWeight(0, 24)).toBe(1);
    expect(auctionPriceWeight(-1, 24)).toBe(1);
    expect(auctionPriceWeight(null, 24)).toBe(0);
    const at = (hoursLeft: number) => rank(base({ auction: { hoursLeft }, price: 260 }));
    const fixed = rank(base({ price: 260 }));
    // A low bid scores higher the closer the end, reaching a fixed price's score at the end.
    expect(at(30).base).toBeLessThan(at(12).base);
    expect(at(12).base).toBeLessThan(at(1).base);
    expect(at(0).base).toBe(fixed.base);
    expect(at(6).reasons).toContain("an auction ending in 6h: its bid counts for 75%");
    expect(at(6).reasons.some((r) => r.includes("under the estimated sale price"))).toBe(true);
    // A low bid is no sign of a scam.
    expect(rank(base({ auction: { hoursLeft: 1 }, price: 60, outlier: true })).warnings).toEqual(
      [],
    );
  });

  test("the parts add up to the score, for every kind of listing", () => {
    const inputs: Partial<RankInput>[] = [
      {},
      { price: 300 },
      { price: 900, shipping: 0 },
      { flags: ["accessory"] },
      { title: "Garmin Instinct 2s", price: 150 },
      { title: "Garmin Fenix 5", price: 110 },
      { auction: { hoursLeft: 6 }, price: 200 },
      { auction: { hoursLeft: 96 }, price: 200 },
      { mine: { vote: -1, reasons: ["too_expensive", "damaged"] } },
      { mine: { vote: 1, reasons: [] }, agent: { vote: -1, reasons: ["scam"], note: "x" } },
      { friends: { damaged: 2 }, wrongHere: true, firstPrice: 700 },
      { outlier: true, price: 90, query: null },
      { price: null },
    ];
    for (const over of inputs) {
      const s = rank(base(over));
      const sum = s.parts.reduce((a, p) => a + p.points, 0);
      const baseSum = s.parts.filter((p) => p.kind === "base").reduce((a, p) => a + p.points, 0);
      expect({ over, total: Math.round(sum) }).toEqual({ over, total: s.value });
      expect({ over, base: Math.round(baseSum) }).toEqual({ over, base: s.base });
    }
  });

  test("an item for what was searched is an accessory, even when the catalog doesn't know it", () => {
    const band = rank(base({ title: "Garmin quickfit 26mm band for fenix , epix ..", price: 25 }));
    expect(band.reasons).toContain("an accessory: it's for “fenix”");
    expect(band.base).toBeLessThanOrEqual(RANKING_WEIGHTS.accessoryCap);
    const watch = rank(base({ title: "Garmin Fenix 8 47mm, perfect for hiking", price: 480 }));
    expect(watch.reasons.some((r) => r.startsWith("an accessory"))).toBe(false);
  });

  test("a part says what it was and what it cost", () => {
    const s = rank(
      base({ title: "Garmin Instinct 2s", price: 150, mine: { vote: 1, reasons: [] } }),
    );
    expect(s.parts).toContainEqual(
      expect.objectContaining({
        kind: "base",
        label: "a different product: the title doesn't say “fenix” (-65, base at most 35)",
      }),
    );
    expect(s.parts).toContainEqual({ label: "you liked it", points: 10, kind: "adjustment" });
  });

  test("the comparable price is kept, for the auction's note", () => {
    expect(rank(base({ auction: { hoursLeft: 96 } })).typical).toEqual({
      price: 520,
      label: "the estimated sale price",
    });
    expect(rank(base({ comparable: null })).typical).toBeUndefined();
  });

  test("wrong product for this search: in this search only, and no 👎", () => {
    // −40, and kept at most 0, so it sorts below everything not marked whatever its price.
    const marked = rank(base({ wrongHere: true }));
    expect(marked.parts.some((p) => p.points === -40)).toBe(true);
    expect(marked.value).toBeLessThanOrEqual(0);
    expect(marked.parts.reduce((t, p) => t + p.points, 0)).toBeCloseTo(marked.value, 0);
    expect(reasons({ wrongHere: true })).toContain(
      "you said it's the wrong product for this search",
    );
    expect(reasons({ wrongHere: true })).not.toContain("you gave it 👎");
    expect(reasons({ wrongHere: true, wrongHereBy: "agent" })).toContain(
      "your assistant said it's the wrong product for this search",
    );
  });

  test("a wanted ad sells nothing: far down, and its price isn't judged", () => {
    const q = { query: "sony a7 iv", comparable: null, peerPrices: [1400, 1500, 1600, 1700] };
    const title = "We buy Sony a7 IV cameras";
    const ad = rank(
      base({ ...q, title, price: 1, firstPrice: 1, identity: "unknown", flags: ["wanted_ad"] }),
    );
    const sale = rank(base({ ...q, title, price: 1500, identity: "unknown" }));
    expect(ad.reasons).toContain("a wanted ad: someone buying, not selling");
    expect(ad.reasons).toContain("not judged: a wanted ad's price isn't an asking price");
    expect(ad.warnings).toEqual([]);
    expect(ad.value).toBe(0);
    expect(sale.value).toBeGreaterThan(40);
  });

  test("given away, when the title says so: free, not a placeholder or a scam", () => {
    const q = {
      query: "dining table",
      comparable: null,
      identity: "unknown" as const,
      peerPrices: [150, 200, 250, 300],
    };
    const warning =
      "far below the other results: a placeholder price, another item, a scam or a broken unit";
    const free = rank(base({ ...q, title: "FREE: Round Dining Table & 3 Chairs", price: 0 }));
    expect(free.reasons).toContain("free");
    expect(free.warnings).toEqual([]);
    const plain = rank(base({ ...q, title: "Round Dining Table & 3 Chairs", price: 0 }));
    expect(plain.warnings).toContain(warning);
    expect(free.value).toBeGreaterThan(plain.value);
    // "Free" with a real price, or something else free, changes nothing.
    const delivery = rank(base({ ...q, title: "Dining Table, FREE DELIVERY", price: 0 }));
    expect(delivery.warnings).toContain(warning);
    // A known product's own range still warns: a $0 one is worth a second look.
    const known = rank(base({ title: "FREE Garmin Fenix 8 51mm", price: 0, outlier: true }));
    expect(known.warnings.join()).toMatch(/possible scam/);
  });

  test("far below the search's other prices, without a comparable, is treated as an outlier", () => {
    const q = { query: "sony a7 iv", comparable: null, peerPrices: [1400, 1500, 1600, 1700] };
    const placeholder = rank(base({ ...q, title: "Sony a7 IV body", price: 1 }));
    expect(placeholder.warnings).toContain(
      "far below the other results: a placeholder price, another item, a scam or a broken unit",
    );
    const deal = rank(base({ ...q, title: "Sony a7 IV body", price: 1100 }));
    expect(deal.warnings).toEqual([]);
    expect(placeholder.value).toBeLessThan(deal.value);
    // An auction's low bid isn't one.
    const bid = rank(
      base({ ...q, title: "Sony a7 IV body", price: 1, auction: { hoursLeft: 48 } }),
    );
    expect(bid.warnings).not.toContain(
      "far below the other results: a placeholder price, another item, a scam or a broken unit",
    );
  });

  test("where prices vary a lot, a cheap one isn't called a scam, nor credited", () => {
    const scam =
      "far below the other results: a placeholder price, another item, a scam or a broken unit";
    const cheaper =
      "much cheaper than most of these results, whose prices vary a lot: maybe another kind of item";
    // $45 to $2,500: a $50 bike is an ordinary cheap one, a $1 one isn't.
    const bikes = [45, 60, 95, 120, 175, 200, 350, 500, 900, 2500];
    const bike = (price: number, peerPrices = bikes) =>
      rank(
        base({
          query: "mountain bike",
          title: "Mountain Bike",
          comparable: null,
          identity: "unknown",
          peerPrices,
          price,
        }),
      );
    expect(bike(50).warnings).toEqual([]);
    expect(bike(50).reasons).toContain(cheaper);
    expect(bike(1).warnings).toContain(scam);
    expect(bike(1).value).toBe(bike(50).value);
    expect(bike(50).value).toBeLessThan(bike(200).value);
    // Prices close together: the same $50 stands out. So it does among too few to tell.
    expect(bike(50, [425, 450, 480, 500, 500, 520, 560, 609, 650]).warnings).toContain(scam);
    expect(bike(50, [60, 200, 500, 2500]).warnings).toContain(scam);
  });

  test("every 👎 costs at least a bare one, whatever its reasons", () => {
    for (const r of ["not_my_spec", "too_far"]) {
      expect(delta({ mine: { vote: -1, reasons: [r] } })).toBe(-40);
      expect(reasons({ mine: { vote: -1, reasons: [r] } })).toContain("you gave it 👎");
    }
    expect(delta({ mine: { vote: -1, reasons: ["too_expensive"] } })).toBe(-40);
    // Reasons that cost more keep their own cost, with nothing added.
    expect(delta({ mine: { vote: -1, reasons: ["not_interested"] } })).toBe(-50);
    expect(delta({ mine: { vote: -1, reasons: ["scam"] } })).toBe(-60);
    expect(reasons({ mine: { vote: -1, reasons: ["scam"] } })).not.toContain("you gave it 👎");
    // A condition signal isn't your 👎's doing: the 👎 still costs its own.
    expect(delta({ signals: ["damaged"], mine: { vote: -1, reasons: [] } })).toBe(-70);
  });

  test("a 👎 only for the price is answered once the price meets your target", () => {
    const met = { mark: { verdict: null, targetPrice: 550 } } as const;
    expect(delta({ ...met, mine: { vote: -1, reasons: ["too_expensive"] } })).toBe(15);
    expect(delta({ ...met, mine: { vote: -1, reasons: ["too_expensive", "too_far"] } })).toBe(
      15 - 40,
    );
    const unmet = { mark: { verdict: null, targetPrice: 450 } } as const;
    expect(delta({ ...unmet, mine: { vote: -1, reasons: ["too_expensive"] } })).toBe(-40);
  });

  test("warnings for scams and from friends", () => {
    const s = rank(
      base({
        mine: { vote: -1, reasons: ["scam"] },
        friends: { damaged: 2 },
      }),
    );
    expect(s.warnings).toEqual(["you flagged it as a scam", "flagged damaged by 2 people"]);
  });

  test("the weight set carries a version", () => {
    expect(RANKING_WEIGHTS.version).toBe(10);
  });
});

describe("a price counts as much as Dealscope knows what the item is", () => {
  const cheap = { price: 20, comparable: null, peerPrices: [40, 40, 40] };
  const pricePart = (over: Partial<RankInput>) =>
    rank(base(over)).parts.find((p) => p.label.startsWith("price:"));

  test("a known product: the whole swing", () => {
    expect(pricePart({ ...cheap, identity: "product" })?.points).toBe(50);
  });

  test("one of several products: half the swing, against their typical prices", () => {
    expect(pricePart({ ...cheap, identity: "candidates" })?.points).toBe(37.5);
    const vs = pricePart({
      identity: "candidates",
      price: 30,
      comparable: { typical: 40, low: 30, high: 50, count: 3, label: "the products it could be" },
    });
    expect(vs?.label).toContain("counting 50%: one of several products");
    expect(vs?.points).toBeCloseTo(25 + 0.5 * 12.5);
  });

  test("one of several products, far under the cheapest of them: another item, not a bargain", () => {
    // A $10 "M12 charger" read as one of the M12 batteries ($26 to $45).
    const range = { typical: 31, low: 26, high: 45, count: 3, label: "the products it could be" };
    const charger = pricePart({ identity: "candidates", price: 10, comparable: range });
    expect(charger?.points).toBe(RANKING_WEIGHTS.outlierPrice);
    expect(charger?.label).toContain("far below the products it could be (the cheapest $26)");
    expect(charger?.label).not.toContain("scam");
    // Just over the floor still counts, at half the swing.
    const battery = pricePart({ identity: "candidates", price: 19, comparable: range });
    expect(battery?.points ?? 0).toBeGreaterThan(25);
    // A known product is judged by its own range (isOutlier), not by this.
    const known = pricePart({ identity: "product", price: 10, comparable: range });
    expect(known?.points).toBe(50);
  });

  test("a 2-pack of a single product is judged per unit", () => {
    const one = { typical: 63, low: 60, high: 79, count: 11, label: "the estimated sale price" };
    const pair = pricePart({ price: 126, comparable: one, units: { listing: 2, product: 1 } });
    expect(pair?.label).toContain("$126 for 2, $63 for 1, is $0 under");
    expect(pair?.points).toBe(25);
    // Flagged far below the range, the warning still says what it was judged at.
    const cheap = rank(
      base({ price: 40, comparable: one, outlier: true, units: { listing: 2, product: 1 } }),
    );
    expect(cheap.warnings).toContain(
      "far below the comparable range ($40 for 2, $20 for 1): possible scam or broken unit",
    );
    // Without it, $126 would be twice the single's price.
    expect(pricePart({ price: 126, comparable: one })?.points ?? 0).toBeLessThan(25);
  });

  test("unknown in a search: as much as the title matches the search", () => {
    const strong = pricePart({ ...cheap, identity: "unknown", title: "Garmin Fenix 8 watch" });
    const weak = pricePart({ ...cheap, identity: "unknown", title: "Garmin charger cable" });
    expect(strong?.points ?? 0).toBeGreaterThan(weak?.points ?? 0);
    expect(weak?.points ?? 0).toBeGreaterThan(25);
  });

  test("unknown without a search (a want, your saved listings): not judged", () => {
    const part = pricePart({ ...cheap, identity: "unknown", query: null });
    expect(part).toMatchObject({ points: 25, label: "price: not judged: the product isn't known" });
  });

  test("a want's view matches the title with what the want is for", () => {
    const s = rank(
      base({
        query: null,
        relevanceQueries: ["Milwaukee M12 REDLITHIUM CP3.0 Battery"],
        title: "Milwaukee M12 Lithium-Ion Battery Charger",
      }),
    );
    const real = rank(
      base({
        query: null,
        relevanceQueries: ["Milwaukee M12 REDLITHIUM CP3.0 Battery"],
        title: "Milwaukee M12 REDLITHIUM 12V 3.0 Ah Lithium-Ion Battery (48-11-2430)",
      }),
    );
    expect(s.parts[0]?.label).toContain("with what the want is for");
    expect(real.parts[0]?.points ?? 0).toBeGreaterThan(s.parts[0]?.points ?? 0);
    // Without them (your saved listings), the flat part stays.
    expect(rank(base({ query: null })).parts[0]?.label).toBe("no search words to match");
  });
});

describe("base score", () => {
  test("price against the comparable, with the reason", () => {
    const s = rank(base({ price: 480 }));
    expect(s.reasons).toContain("$40 under the estimated sale price ($520, 18 points)");
    expect(s.base).toBeGreaterThan(rank(base()).base);
    expect(rank(base({ price: 600 })).reasons).toContain(
      "$80 over the estimated sale price ($520, 18 points)",
    );
  });

  test("without comparables, against the other results, and it says so", () => {
    const s = rank(base({ comparable: null, peerPrices: [500, 540, 560], price: 480 }));
    expect(s.reasons).toContain("compared with the other results: no comparables yet");
  });

  test("while its prices are fetched, it says they're loading, with the same score", () => {
    const over = { comparable: null, peerPrices: [500, 540, 560], price: 480 };
    const s = rank(base({ ...over, pricesLoading: true }));
    expect(s.reasons).toContain(
      "compared with the other results: eBay's prices for it are still loading",
    );
    expect(s.value).toBe(rank(base(over)).value);
  });

  test("a cent off since first seen earns nothing", () => {
    const s = rank(base({ price: 44.98, firstPrice: 44.99 }));
    expect(s.reasons.join()).not.toContain("since first seen");
    expect(s.value).toBe(rank(base({ price: 44.98, firstPrice: 44.98 })).value);
  });

  test("an outlier is flagged, not rewarded", () => {
    const cheap = rank(base({ price: 250, outlier: true }));
    expect(cheap.warnings).toContain(
      "far below the comparable range: possible scam or broken unit",
    );
    expect(cheap.base).toBeLessThan(rank(base({ price: 480 })).base);
  });

  test("no price: a low score and a warning", () => {
    expect(rank(base({ price: null })).warnings).toContain("no price");
  });
});

describe("scenarios from the old scorer", () => {
  test("the cheaper of two identical listings ranks first", () => {
    expect(rank(base({ price: 500 })).value).toBeGreaterThan(rank(base({ price: 540 })).value);
  });

  test("an accessory ranks below the real product even when much cheaper", () => {
    const band = rank(base({ title: "Garmin Fenix 8 band", price: 30, flags: ["accessory"] }));
    expect(band.value).toBeLessThan(rank(base({ price: 600 })).value);
    expect(band.base).toBeLessThanOrEqual(30);
  });

  test("a lower shipped total beats a lower item price, and the reason says shipped total", () => {
    const q = { query: "dji osmo pocket 4p", title: "DJI Osmo Pocket 4P Creator Combo" };
    const comparable = {
      typical: 850,
      low: 800,
      high: 900,
      count: 9,
      label: "the estimated sale price",
    };
    const free = rank(base({ ...q, comparable, price: 825.9, shipping: 0 }));
    const shipped = rank(base({ ...q, comparable, price: 759, shipping: 99.99 }));
    expect(free.value).toBeGreaterThan(shipped.value);
    expect(shipped.reasons.some((r) => r.includes("shipped total"))).toBe(true);
  });

  test("a model-number mismatch ranks below the exact model even when cheaper", () => {
    const q = { query: "dji osmo pocket 4p" };
    const wrong = rank(base({ ...q, title: "DJI OSMO POCKET 4 - CREATOR COMBO", price: 400 }));
    const right = rank(base({ ...q, title: "DJI Osmo Pocket 4P Creator Combo", price: 600 }));
    expect(wrong.value).toBeLessThan(right.value);
    expect(wrong.reasons).toContain("a different model number");
  });

  test("a cheap older generation doesn't outrank the model searched for", () => {
    const q = { query: "garmin fenix 8", peerPrices: [110, 250, 325, 600, 650] };
    const older = rank(base({ ...q, title: "Garmin Fenix 5", price: 110 }));
    const right = rank(base({ ...q, title: "Garmin Fenix 8 47mm AMOLED", price: 600 }));
    expect(older.reasons).toContain("a different model number");
    expect(older.value).toBeLessThan(right.value);
  });

  test("another size sinks; a title that gives no size costs a little, and says so", () => {
    const q = { query: "garmin fenix 8 51mm", peerPrices: [500, 550, 600, 650] };
    const small = rank(base({ ...q, title: "Garmin Fenix 8 47mm AMOLED", price: 600 }));
    const unsized = rank(base({ ...q, title: "Garmin fenix 8 AMOLED", price: 600 }));
    const sized = rank(base({ ...q, title: "Garmin fenix 8 51mm AMOLED", price: 600 }));
    expect(small.reasons).toContain("a different size: 47mm, not 51mm");
    expect(unsized.reasons).toContain("size not stated");
    expect(unsized.reasons.some((r) => r.startsWith("a different"))).toBe(false);
    expect(small.value).toBeLessThan(unsized.value);
    expect(unsized.value).toBeLessThan(sized.value);
  });

  test("a title that doesn't give the model number ranks below one that does", () => {
    const q = { query: "garmin fenix 8 51mm", peerPrices: [500, 550, 600, 650] };
    const other = rank(base({ ...q, title: "Garmin Fenix E AMOLED", price: 550 }));
    const right = rank(base({ ...q, title: "Garmin Fenix 8 51mm AMOLED", price: 550 }));
    expect(other.reasons).toContain("model number not stated");
    expect(other.value).toBeLessThan(right.value);
  });

  test("another product from the same brand doesn't outrank the model searched for", () => {
    const q = { query: "garmin fenix 8", peerPrices: [65, 150, 175, 250, 600, 650] };
    const other = rank(base({ ...q, title: "Garmin instinct 2s", price: 175 }));
    const right = rank(base({ ...q, title: "Garmin Fenix 8 47mm AMOLED", price: 600 }));
    expect(other.reasons).toContain("a different product: the title doesn't say “fenix”");
    expect(other.value).toBeLessThan(right.value);
  });
});

describe("ordering", () => {
  test("two scores that both show 60 order by their exact sum", () => {
    const part = (points: number) => ({ label: "x", points, kind: "base" as const });
    const under = { parts: [part(20), part(35.8), part(4)] }; // 59.8
    const peers = { parts: [part(20), part(35.6), part(4)] }; // 59.6
    expect([peers, under].sort(byExactScore)).toEqual([under, peers]);
  });
});
