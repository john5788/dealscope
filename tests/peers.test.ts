// SPDX-License-Identifier: AGPL-3.0-or-later
// What a price is compared with when nothing is known of the product: a search's results are often of
// several kinds, and a cheap part is no bargain next to the item (design §11). Titles are written in the
// wording of live listings, not copied from them.
import { describe, expect, test } from "bun:test";
import { dearerFrom, type PeerListing, readPrices } from "../src/domain/peers.ts";
import { rank } from "../src/domain/ranking.ts";
import { readSearch, readTitle, type SearchReading } from "../src/domain/text.ts";

/** Titles with their prices; one that starts with "!" is an accessory by its phrasing. */
type Priced = [title: string, price: number | null][];

function read(query: string, listings: Priced) {
  const titles = listings.map(([t]) => t.replace(/^!/, ""));
  const search = readSearch(query, titles);
  const results: PeerListing[] = listings.map(([t, price]) => ({
    title: readTitle(search, t.replace(/^!/, "")),
    price,
    accessory: t.startsWith("!"),
  }));
  return { search, peers: readPrices(search, new Set(), results), results };
}

/** What each title scores in its search, highest first. */
function ranked(query: string, listings: Priced) {
  const { search, peers, results } = read(query, listings);
  const prices = results.flatMap((r) => (r.accessory || !r.price ? [] : [r.price]));
  return results
    .map((r) => ({ ...r, score: score(query, search, r, peers, prices) }))
    .sort((a, b) => b.score.base - a.score.base);
}
const score = (
  query: string,
  search: SearchReading,
  r: PeerListing,
  peers: ReturnType<typeof readPrices>,
  peerPrices: number[],
) =>
  rank({
    query,
    search,
    title: r.title,
    price: r.price,
    shipping: null,
    condition: "used",
    firstPrice: null,
    identity: "unknown",
    comparable: null,
    peerPrices,
    peers,
    outlier: false,
    flags: r.accessory ? ["accessory"] : [],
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
  });

const strollers: Priced = [
  ["BOB Revolution Flex Duallie Double Jogging Stroller", 480],
  ["BOB Duallie Pro Jogging Stroller Black", 420],
  ["BOB Gear Revolution Duallie Jogging Stroller", 350],
  ["BOB Duallie Double Jogging Stroller Orange", 300],
  ["BOB Duallie Flex 3.0 Jogging Stroller Graphite", 600],
];
const strollerParts: Priced = [
  ["BOB Duallie Stroller Infant Car Seat Adapter for Graco", 60],
  ["BOB Duallie Jogging Stroller Adapter for Chicco Car Seats", 55],
  ["BOB Duallie Stroller Car Seat Adapter", 45],
  ["!Inner Tube for BOB Duallie Stroller", 15],
  ["BOB Duallie Stroller Rear Tire Inner Tube", 12],
  ["!Snack Tray for BOB Duallie Stroller", 30],
  ["BOB Duallie Stroller Snack Tray", 28],
  ["!Replacement Tray for BOB Duallie", 25],
  ["!Tube for BOB Duallie Stroller Front Wheel", 14],
  ["BOB Duallie Stroller 3 Point Buckle Red Strap", 19],
  ["BOB Duallie Stroller 5 Point Buckle Clip Replacement", 15],
  ["BOB Duallie Stroller Buckle Strap 2010 Replacement", 18],
  ["BOB Duallie Stroller Canopy Hinge Replacement", 10],
];

describe("a search whose results are of several kinds", () => {
  test("parts the results name are no bargains: a stroller's adapters, tubes and trays", () => {
    const { peers } = read("bob duallie stroller", [...strollers, ...strollerParts]);
    expect(peers?.varied).toBe(true);
    expect(peers?.typical).toBe(420);
    expect(peers?.kindOf("BOB Duallie Stroller Car Seat Adapter", 45)).toEqual({
      kind: "part",
      item: "adapter",
    });
    expect(peers?.kindOf("BOB Duallie Stroller Snack Tray", 28).kind).toBe("part");
    // Never named before "for", but priced and worded like the cheap ones.
    expect(peers?.kindOf("BOB Duallie Stroller 3 Point Buckle Red Strap", 19)).toEqual({
      kind: "cheaper",
    });
    // A cheap one worded like the strollers is a bargain.
    expect(peers?.kindOf("BOB Duallie Double Jogging Stroller", 150)).toEqual({ kind: "same" });

    const order = ranked("bob duallie stroller", [...strollerParts, ...strollers]);
    expect(
      order
        .slice(0, 5)
        .map((r) => r.title)
        .sort(),
    ).toEqual(strollers.map(([t]) => t).sort());
    const reasons = (title: string) => order.find((r) => r.title === title)?.score.reasons ?? [];
    expect(reasons("BOB Duallie Stroller Car Seat Adapter")).toContain(
      "not compared with the other results: the title says “adapter”, which these sell for the item",
    );
    expect(reasons("BOB Duallie Stroller 3 Point Buckle Red Strap")).toContain(
      "priced and worded like the cheaper of these results: likely a part or another kind of item",
    );
    expect(reasons("BOB Duallie Pro Jogging Stroller Black").join()).toContain(
      "counting 40%: prices vary a lot, so it's with the dearer ones",
    );
  });

  test("the dearer of them are what was searched for: consoles, not games", () => {
    const consoles: Priced = [500, 520, 480, 450, 610, 550].map((p, i) => [
      `Sony PS5 Console Disc Edition ${i + 1}TB`,
      p,
    ]);
    const games = [
      "Astro Quest",
      "Star Racer",
      "Dark Tower",
      "Iron Keep",
      "Wild Coast",
      "Sky Fort",
    ];
    const all: Priced = [
      ...consoles,
      ...games.map((g, i): [string, number] => [`${g} PS5 Game Sealed`, 20 + i * 5]),
      ["!Charging Stand for PS5", 15],
      ["!Vertical Stand for PS5", 18],
      ["!Skin for PS5", 9],
      ["PS5 Console", 300],
    ];
    const order = ranked("ps5", all);
    expect(order.slice(0, 7).every((r) => r.title.includes("Console"))).toBe(true);
    // The cheapest console is the best deal among them.
    expect(order[0]?.title).toBe("PS5 Console");
  });

  test("another name for the item isn't a part: it costs as much", () => {
    const lights: Priced = [45, 50, 55, 48, 60, 52, 47, 58].flatMap(
      (p, i): Priced => [
        [`Tail Light for Toyota Tacoma ${i + 1} LED`, p],
        [`Tail Light Assembly for Toyota Tacoma ${i + 1}`, p + 2],
      ],
    );
    const all: Priced = [
      ...lights,
      ["Tail Light Bulb for Toyota Tacoma", 6],
      ["Tail Light Bulb for Tacoma Red", 7],
    ];
    const peers = read("toyota tacoma tail light", all).peers;
    expect(peers?.kindOf("Tail Light Assembly for Toyota Tacoma 1", 47).kind).toBe("same");
    expect(peers?.kindOf("Tail Light Bulb for Toyota Tacoma", 6)).toEqual({
      kind: "part",
      item: "bulb",
    });
  });

  test("a search for what comes with something else is compared with that", () => {
    const controllers: Priced = [40, 45, 50, 55, 60, 65, 70, 50].map((p, i) => [
      `PS5 Controller Wireless Colour ${i + 1}`,
      p,
    ]);
    const all: Priced = [
      ...controllers,
      ...[500, 520, 540, 600, 480].map((p): [string, number] => [
        `PS5 Console with Controller ${p}`,
        p,
      ]),
      ["!Charging Dock for PS5 Controller", 15],
      ["!Dock for PS5 Controller", 12],
      ["PS5 Controller Dock", 14],
    ];
    const { peers } = read("ps5 controller", all);
    expect(peers?.varied).toBe(false);
    expect(peers?.typical).toBe(55);
    expect(ranked("ps5 controller", all)[0]?.title).toContain("Controller Wireless");
  });

  test("the price that splits the cheaper from the dearer", () => {
    expect(dearerFrom([10, 12, 15, 400, 450, 500])).toBeCloseTo(400);
    // On ratios: $90 is three times $30, and $350 under four times $90.
    expect(dearerFrom([20, 25, 30, 90, 300, 350])).toBeCloseTo(90);
  });
});

describe("a search whose results are of one kind is compared as before", () => {
  test("cheap tables and bikes stay on top, however much prices vary", () => {
    const prices = [40, 60, 90, 120, 200, 350, 500, 900, 1500, 2500];
    const tables: Priced = prices.map((p, i) => [`Dining Table ${i + 1} Solid Wood`, p]);
    expect(read("dining table", tables).peers).toBeNull();
    const bikes: Priced = prices.map((p, i) => [`Mountain Bike ${i + 1} Large`, p]);
    expect(read("mountain bike", bikes).peers).toBeNull();
    // One accessory among many isn't enough to say so.
    expect(
      read("mountain bike", [...bikes, ...bikes, ["!Rack for Mountain Bike", 20]]).peers,
    ).toBeNull();
  });

  test("so are too few to tell", () => {
    expect(read("bob duallie stroller", strollers).peers).toBeNull();
    expect(read("bob duallie stroller", []).peers).toBeNull();
  });
});
