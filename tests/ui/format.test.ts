// SPDX-License-Identifier: AGPL-3.0-or-later
// What the results table and toasts say (design §13): badges, price tags, "was N", the price
// header's sort cycle, the refresh summary, and parsing typed prices.
import { describe, expect, test } from "bun:test";
import {
  age,
  ago,
  badges,
  buyingBadges,
  changeLabel,
  endsIn,
  filteredByOperators,
  isAuctionOnly,
  money,
  nextPriceSort,
  parseMoney,
  points,
  priceTag,
  type ResultItem,
  refreshSummary,
  scheduleLabel,
  scoreParts,
} from "../../src/ui/format.ts";
import { parsePriceList } from "../../src/ui/views/market.ts";
import { countsOf, defaultFilters, groupRows, localFilter } from "../../src/ui/views/search.ts";

export function row(over: Partial<ResultItem> = {}): ResultItem {
  return {
    listingId: 1,
    source: "facebook",
    title: "Garmin Fenix 8 51mm",
    url: "https://www.facebook.com/marketplace/item/1",
    imageUrl: null,
    location: "Austin, TX",
    distanceMiles: null,
    distanceUnknown: false,
    price: 450,
    shipping: null,
    firstPrice: 450,
    previousPrice: null,
    firstSeenAt: "2026-12-01T00:00:00.000Z",
    new: false,
    missing: false,
    stillUp: false,
    gone: false,
    droppedThisRun: false,
    priceDropOverall: false,
    targetPrice: null,
    targetMet: false,
    verdict: null,
    tooMuch: false,
    hidden: false,
    wrongProduct: false,
    buying: null,
    typical: null,
    scoreParts: [],
    level: null,
    modelId: null,
    model: null,
    score: 70,
    baseScore: 70,
    reasons: [],
    warnings: [],
    vote: null,
    noteCount: 0,
    sameItem: [],
    ...over,
  };
}

const NOW = Date.parse("2026-12-19T12:00:00Z");

describe("formatting", () => {
  test("money", () => {
    expect(money(1234)).toBe("$1,234");
    expect(money(12.5)).toBe("$12.50");
    expect(money(null)).toBe("—");
  });

  test("ages", () => {
    expect(ago("2026-12-19T11:59:40Z", NOW)).toBe("just now");
    expect(ago("2026-12-19T11:15:00Z", NOW)).toBe("45 min ago");
    expect(ago("2026-12-18T12:00:00Z", NOW)).toBe("24 h ago");
    expect(ago("2026-12-10T12:00:00Z", NOW)).toBe("9 d ago");
    expect(ago(null, NOW)).toBe("never");
    expect(age("2026-12-10T12:00:00Z", NOW)).toBe("9 d");
  });

  test("schedules", () => {
    expect(scheduleLabel(null)).toBe("Manual");
    expect(scheduleLabel(360)).toBe("Every 6 h");
    expect(scheduleLabel(90)).toBe("Every 90 min");
  });
});

describe("badges and tags (design §13)", () => {
  test("new, gone, not in latest results, still up", () => {
    expect(badges(row({ new: true })).map((b) => b.text)).toEqual(["new"]);
    expect(badges(row({ gone: true, missing: true })).map((b) => b.text)).toEqual(["gone"]);
    expect(badges(row({ missing: true })).map((b) => b.text)).toEqual(["not in latest results"]);
    expect(badges(row({ missing: true, stillUp: true })).map((b) => b.text)).toEqual(["still up"]);
  });

  test("↓ $X this run, too much, and at or under your $X", () => {
    expect(
      badges(row({ droppedThisRun: true, previousPrice: 500, price: 450 })).map((b) => b.text),
    ).toEqual(["↓ $50 this run"]);
    expect(badges(row({ tooMuch: true })).map((b) => b.text)).toEqual(["too much"]);
    expect(
      badges(row({ tooMuch: true, targetPrice: 460, targetMet: true })).map((b) => b.text),
    ).toEqual(["at or under your $460"]);
  });

  test("the price tag shows a drop or a rise from the price before", () => {
    expect(priceTag(row({ previousPrice: 500 }))).toEqual({ text: "↓ $50", kind: "drop" });
    expect(priceTag(row({ previousPrice: 430 }))).toEqual({ text: "↑ $20", kind: "rise" });
    expect(priceTag(row({ previousPrice: 450 }))).toBeNull();
    expect(priceTag(row({ previousPrice: null }))).toBeNull();
  });

  test('the score, with "was N" when your adjustments moved it, and reasons on hover', () => {
    expect(
      scoreParts(
        row({ score: 82.4, baseScore: 70, reasons: ["you liked it"], warnings: ["far away"] }),
      ),
    ).toEqual({
      score: 82,
      was: 70,
      title: "you liked it\n⚠ far away",
    });
    expect(scoreParts(row()).was).toBeNull();
  });

  test("the price header cycles low→high, high→low, biggest drop, then back to score", () => {
    expect(nextPriceSort("score")).toBe("price_asc");
    expect(nextPriceSort("price_asc")).toBe("price_desc");
    expect(nextPriceSort("price_desc")).toBe("biggest_drop");
    expect(nextPriceSort("biggest_drop")).toBe("score");
  });
});

describe("search view helpers", () => {
  test("the refresh toast counts new, drops, at target, and the missing ones being checked", () => {
    const items = [
      row({ new: true }),
      row({ droppedThisRun: true, targetMet: true, targetPrice: 460 }),
      row(),
    ];
    expect(refreshSummary(items, 2)).toBe(
      "Refreshed: 1 new, 1 drop, 1 at target. Checking whether 2 missing listings are still up.",
    );
    expect(refreshSummary(items, 0)).toBe("Refreshed: 1 new, 1 drop, 1 at target.");
  });

  test('"removed by -/+ filters" adds up every source', () => {
    expect(filteredByOperators([{ filteredByQuery: 3 }, { filteredByQuery: 2 }, {}])).toBe(5);
  });

  test("counts for the counted toggles leave hidden rows out (except Show hidden)", () => {
    const c = countsOf([
      row({ new: true }),
      row({ new: true, hidden: true }),
      row({ droppedThisRun: true }),
      row({ tooMuch: true }),
      row({ buying: { formats: ["auction"], currentBid: 10, bids: 1, endsAt: null } }),
      row({ buying: { formats: ["buy_it_now"], currentBid: null, bids: null, endsAt: null } }),
    ]);
    expect(c).toEqual({
      new: 1,
      droppedThisRun: 1,
      hidden: 1,
      tooMuch: 1,
      auctions: 1,
      bySource: [["facebook", 5]],
    });
  });

  test("sources: counted in a fixed order, and any can be left out", () => {
    const rows = [
      row({ listingId: 1, source: "ebay" }),
      row({ listingId: 2, source: "facebook" }),
      row({ listingId: 3, source: "offerup" }),
      row({ listingId: 4, source: "ebay", hidden: true }),
    ];
    expect(countsOf(rows).bySource).toEqual([
      ["facebook", 1],
      ["offerup", 1],
      ["ebay", 1],
    ]);
    const only = (hiddenSources: string[]) =>
      localFilter(rows, { text: "", droppedThisRun: false, hiddenSources }).map((i) => i.listingId);
    expect(only(["facebook"])).toEqual([1, 3, 4]);
    expect(only(["facebook", "craigslist"])).toEqual([1, 3, 4]);
    expect(only([])).toEqual([1, 2, 3, 4]);
  });

  test("auctions ending soon: auctions only, soonest first, unknown ends last", () => {
    const auction = (listingId: number, endsAt: string | null) =>
      row({ listingId, buying: { formats: ["auction"], currentBid: 10, bids: 1, endsAt } });
    const rows = [
      auction(1, "2026-12-27T00:00:00.000Z"),
      row({ listingId: 2 }),
      auction(3, null),
      auction(4, "2026-12-24T00:00:00.000Z"),
    ];
    expect(
      localFilter(rows, { text: "", droppedThisRun: false, auctionsOnly: true }).map(
        (i) => i.listingId,
      ),
    ).toEqual([4, 1, 3]);
    expect(localFilter(rows, { text: "", droppedThisRun: false })).toHaveLength(4);
    // One that has ended isn't among them, nor counted.
    const over = { ...auction(5, "2026-12-20T00:00:00.000Z"), gone: true };
    expect(
      localFilter([...rows, over], { text: "", droppedThisRun: false, auctionsOnly: true }),
    ).toHaveLength(3);
    expect(countsOf([...rows, over]).auctions).toBe(3);
  });

  test("a gone listing's badge says whether it ended, or was sold or removed", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    const ends = (endsAt: string | null) =>
      row({ gone: true, buying: { formats: ["auction"], currentBid: 10, bids: 1, endsAt } });
    const title = (i: ResultItem) => badges(i, now).find((b) => b.kind === "gone")?.title;
    expect(title(ends("2026-12-23T11:00:00.000Z"))).toBe("Ended");
    expect(title(ends("2026-12-23T13:00:00.000Z"))).toBe("Sold or removed");
    expect(title(row({ gone: true }))).toBe("Sold or removed");
    expect(buyingBadges(ends("2026-12-23T11:00:00.000Z"), now)[0]?.title).toBe(
      "This auction has ended",
    );
  });

  test("the score's tooltip lists every part with its points", () => {
    const s = scoreParts(
      row({
        score: 59,
        baseScore: 49,
        warnings: ["no price"],
        scoreParts: [
          { label: "strong title match (100% of 20)", points: 20, kind: "base" },
          { label: "price: neutral, an auction's bid doesn't count yet", points: 25, kind: "base" },
          { label: "condition: used", points: 4, kind: "base" },
          { label: "you liked it", points: 10, kind: "adjustment" },
        ],
      }),
    );
    expect(s.title.split("\n")).toEqual([
      "Base deal score: 49 of 100",
      "  +20  strong title match (100% of 20)",
      "  +25  price: neutral, an auction's bid doesn't count yet",
      "  +4  condition: used",
      "Adjustments: +10",
      "  +10  you liked it",
      "Score: 59",
      "",
      "⚠ no price",
    ]);
    expect(points(12.64)).toBe("+12.6");
    expect(points(-40)).toBe("−40");
  });

  test("an auction's badge says what the model usually goes for, when known", () => {
    const b = buyingBadges({
      buying: { formats: ["auction"], currentBid: 207.5, bids: 15, endsAt: null },
      typical: { price: 480, label: "the estimated sale price" },
    });
    expect(b.map((x) => x.text)).toEqual(["Auction · 15 bids", "usually ~$480"]);
    expect(b[1]?.title).toContain("the estimated sale price");
  });

  test("hide passed starts on; the text filter matches title and location", () => {
    expect(defaultFilters()).toMatchObject({
      hidePassed: true,
      savedOnly: false,
      newOnly: false,
      includeHidden: false,
    });
    const rows = [
      row({ title: "Fenix 8" }),
      row({ title: "Forerunner", location: "Fenix, AZ" }),
      row({ title: "Edge" }),
    ];
    expect(localFilter(rows, { text: "fenix", droppedThisRun: false })).toHaveLength(2);
    expect(
      localFilter([row({ droppedThisRun: true }), row()], { text: "", droppedThisRun: true }),
    ).toHaveLength(1);
  });

  test("eBay's buying formats: the auction's bids and time left, Buy It Now, Best Offer", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    const buying = (over: Partial<NonNullable<ResultItem["buying"]>>) =>
      row({
        source: "ebay",
        buying: { formats: [], currentBid: null, bids: null, endsAt: null, ...over },
      });
    const auction = buying({
      formats: ["auction"],
      currentBid: 212.5,
      bids: 7,
      endsAt: "2026-12-23T17:00:00.000Z",
    });
    expect(buyingBadges(auction, now).map((b) => b.text)).toEqual([
      "Auction · 7 bids · ends in 5h",
    ]);
    expect(isAuctionOnly(auction)).toBe(true);
    const both = buying({ formats: ["auction", "buy_it_now", "best_offer"], bids: 1 });
    expect(buyingBadges(both, now).map((b) => b.text)).toEqual([
      "Auction · 1 bid",
      "Buy It Now",
      "Best Offer",
    ]);
    expect(isAuctionOnly(both)).toBe(false);
    expect(buyingBadges(row(), now)).toEqual([]);
  });

  test("an auction's time left", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    expect(endsIn("2026-12-23T12:40:00.000Z", now)).toBe("ends in 40 min");
    expect(endsIn("2026-12-26T12:00:00.000Z", now)).toBe("ends in 3d");
    expect(endsIn("2026-12-23T11:00:00.000Z", now)).toBe("ended");
    expect(endsIn(null, now)).toBeNull();
  });

  test("group by model: a count and price range per model", () => {
    const g = groupRows(
      [
        row({ listingId: 1, price: 400 }),
        row({ listingId: 2, price: 520 }),
        row({ listingId: 3, price: null }),
      ],
      [
        { modelId: 9, model: "Fenix 8", listingIds: [1, 2] },
        { modelId: null, model: "Unknown product", listingIds: [3] },
        { modelId: 5, model: "Empty", listingIds: [] },
      ],
    );
    expect(g.map((x) => [x.model, x.rows.length, x.range])).toEqual([
      ["Fenix 8", 2, [400, 520]],
      ["Unknown product", 1, null],
    ]);
  });
});

describe("typed prices", () => {
  test("parseMoney", () => {
    expect(parseMoney("")).toBeNull();
    expect(parseMoney(" $1,250 ")).toBe(1250);
    expect(parseMoney("abc")).toBeInstanceOf(Error);
    expect(parseMoney("-5")).toBeInstanceOf(Error);
  });

  test("a pasted list of sold prices: the first number on each line", () => {
    expect(parsePriceList("$450\nsold 480 (with box)\n\n1,200.50; 430")).toEqual([
      450, 480, 1200.5, 430,
    ]);
    expect(parsePriceList("nothing here")).toEqual([]);
  });

  test("change labels", () => {
    expect(changeLabel({ kind: "price_drop", oldValue: 500, newValue: 450 })).toBe(
      "Price dropped: $500 → $450",
    );
    expect(changeLabel({ kind: "gone", oldValue: null, newValue: null })).toBe("Sold or removed");
  });
});
