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
    expect(peers?.kindOf("BOB Duallie Stroller Car Seat Adapter", 45)).toMatchObject({
      kind: "part",
      item: "adapter",
    });
    // As the title writes it, not "trai".
    expect(peers?.kindOf("BOB Duallie Stroller Snack Tray", 28)).toMatchObject({
      kind: "part",
      item: "tray",
    });
    // Never named before "for", but priced and worded like the cheap ones.
    expect(peers?.kindOf("BOB Duallie Stroller 3 Point Buckle Red Strap", 19).kind).toBe("cheaper");
    // A cheap one worded like the strollers is a bargain.
    const cheap = peers?.kindOf("BOB Duallie Double Jogging Stroller", 150);
    expect(cheap?.kind).toBe("same");
    expect(cheap?.likely).toBeGreaterThan(0.8);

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
    expect(reasons("BOB Duallie Pro Jogging Stroller Black").join()).toMatch(
      /counting \d+%: prices vary a lot, so as far as it's likely one of the dearer ones/,
    );
  });

  test("a few strollers among many accessories, some dearer than the small parts, still come first", () => {
    const few: Priced = [
      ["BOB Revolution Flex Duallie Double Jogging Stroller Black", 480],
      ["BOB Duallie Revolution Double Jogging Stroller 2010", 180],
      ["BOB Revolution Flex 3.0 Duallie Stroller Graphite", 560],
      ["BOB Revolution Flex Duallie 3.0 Black NEW", 740],
    ];
    const sold: Priced = [
      ["!Double Stroller Organizer for BOB Duallie and Jeep", 45],
      ["!Double Stroller Organizer Compatible with BOB Duallie", 50],
      ["!Stroller Organizer for BOB Duallie with Cooler Bag", 42],
      ["!Large Organizer for BOB Duallie Strollers", 60],
      ["!Infant Car Seat Adapter for BOB Duallie Strollers", 48],
      ["!Weather Shield for BOB Duallie Strollers", 57],
      ["!Snack Tray for BOB Duallie Jogging Strollers", 65],
      ["!Handlebar Console for BOB Duallie Strollers", 50],
      ["!Rain Cover for BOB Duallie Jogging Strollers", 64],
      ["BOB Gear Duallie Jogging Stroller Adapter", 55],
      ["BOB Gear Duallie Jogging Stroller Adapter for Graco Car Seats", 79],
      ["BOB Duallie Stroller Car Seat Adapter for Chicco", 60],
      ["BOB Gear Duallie Stroller Weather Shield in Box", 40],
      ["BOB Gear Duallie Double Stroller Weather Shield", 85],
      ["BOB Duallie Snack Tray", 60],
      ["BOB Duallie Stroller Snack Tray with Car Seat Attachment", 69],
      ["BOB Revolution Inner Tube for Single and Duallie Strollers", 15],
      ["BOB Revolution 16 Inch Inner Tube for Duallie Strollers", 20],
    ];
    const small = [
      ["3 Point Buckle Red Strap", 19],
      ["3 Point Buckle Strap 2008", 18],
      ["5 Point Buckle Clip", 15],
      ["5 Point Buckle Clip Safety", 18],
      ["Canopy Hinge 2012", 10],
      ["Canopy Hinge 2009 Older", 7],
      ["Nose Cone Plastic Piece", 20],
      ["Frame Connectors", 29],
      ["Frame Connector Single", 24],
      ["Replacement Shock 2008", 28],
      ["Lower Basket Brown", 14],
      ["Storage Basket Blue", 20],
      ["Rear Wheel Right Side", 38],
      ["Rear Wheel Left Side", 38],
      ["Front Wheel", 26],
      ["Handle Strap", 19],
      ["Brake Cable", 12],
      ["Cup Holder", 9],
    ].map(([t, price]) => [`BOB Duallie Stroller ${t}`, price] as [string, number]);
    const { peers } = read("bob duallie stroller", [...few, ...sold, ...small]);
    expect(peers?.varied).toBe(true);
    expect(peers?.typical).toBeGreaterThan(400);
    expect(peers?.kindOf("BOB Gear Duallie Jogging Stroller Adapter", 55)).toMatchObject({
      kind: "part",
      item: "adapter",
    });
    const order = ranked("bob duallie stroller", [...small, ...sold, ...few]);
    // The $180 one and the $480 one before every accessory, at any price.
    expect(order.slice(0, 2).map((r) => r.price)).toEqual([180, 480]);
    expect(
      order
        .slice(0, 4)
        .map((r) => r.price)
        .sort(),
    ).toEqual([180, 480, 560, 740]);
  });

  test("a few accessories among many games are enough to tell consoles from games", () => {
    const consoles = [399, 420, 450, 380, 499, 330, 475, 520, 410, 440, 360, 505].map(
      (price, i) =>
        [`Sony PS5 Console Disc Edition 825GB White No ${i + 1}`, price] as [string, number],
    );
    const names = [
      "Racer",
      "Golf",
      "Farm",
      "Ninja",
      "Pirates",
      "Zombies",
      "Chess",
      "Rally",
      "Boxing",
    ];
    const games = names.flatMap((name, i) => [
      [`${name} Legends PS5 Game Sealed`, 20 + 3 * i] as [string, number],
      [`${name} World Tour Sony PS5`, 15 + 4 * i] as [string, number],
      [`${name} Ultimate Edition PS5 New`, 30 + 2 * i] as [string, number],
    ]);
    const sold: Priced = [
      ["!Charging Dock for PS5 Controllers", 25],
      ["!Headset for PS5", 45],
      ["!Dust Cover for PS5", 15],
    ];
    const all = [...games, ...sold, ...consoles];
    // Under 8% of the results, but what they're for costs far more, and the games cost what they do.
    expect(sold.length / all.length).toBeLessThan(0.08);
    expect(read("ps5", all).peers?.varied).toBe(true);
    const order = ranked("ps5", all).slice(0, consoles.length);
    expect(order.filter((r) => /Console/.test(r.title)).length).toBe(consoles.length);
  });

  test("a part's name after a number says what the item has", () => {
    const { peers } = read("bob duallie stroller", [
      ...strollers,
      ...strollerParts,
      ["BOB Duallie Double Jogging Stroller 2 Trays", 170],
    ]);
    expect(peers?.kindOf("BOB Duallie Double Jogging Stroller 2 Trays", 170).kind).toBe("same");
    expect(peers?.kindOf("BOB Duallie Double Jogging Stroller Tray", 170).kind).toBe("part");
  });

  test("an older model for less isn't a part of the newer one", () => {
    const older = [900, 950, 980, 1020, 1050, 1090, 1120, 1150, 1180, 1200, 1240, 1260].map(
      (price, i) =>
        [`Canon EOS R6 Mirrorless Camera Body Shutter ${i + 2}000`, price] as [string, number],
    );
    const newer = [2050, 2100, 2150, 2200, 2250, 2300, 2350, 2400, 2450, 2500].map(
      (price, i) => [`Canon EOS R6 Mark II Camera Body Kit ${i + 1}`, price] as [string, number],
    );
    const sold: Priced = [
      ["!Battery for Canon EOS R6", 35],
      ["!Battery Charger for Canon EOS R6", 25],
      ["!Battery Grip for Canon EOS R6", 60],
      ["!Screen Protector for Canon EOS R6", 10],
    ];
    const all = [...newer, ...sold, ...older];
    expect(read("canon eos r6", all).peers?.varied ?? false).toBe(false);
    const order = ranked("canon eos r6", all);
    expect(order[0]?.price).toBe(900);
    expect(order.slice(0, older.length).some((r) => /Mark II/.test(r.title))).toBe(false);
  });

  /** Mixers from $75 to $450, hand mixers and what goes on them. */
  const mixers: Priced = [
    ["KitchenAid Artisan 5 Qt Tilt-Head Stand Mixer Empire Red KSM150PS", 250],
    ["KitchenAid Artisan Stand Mixer 5 Qt Tilt-Head Onyx Black", 220],
    ["KitchenAid Professional 600 6 Qt Bowl-Lift Stand Mixer", 280],
    ["KitchenAid Classic 4.5 Qt Tilt-Head Stand Mixer White K45SS", 160],
    ["KitchenAid Classic Plus Tilt-Head Stand Mixer White", 180],
    ["KitchenAid Professional 5 Plus Bowl-Lift Stand Mixer Silver KV25G", 300],
    ["KitchenAid Artisan Mini 3.5 Qt Tilt-Head Stand Mixer", 200],
    ["KitchenAid Stand Mixer with Bowl and Beater", 140],
    ["KitchenAid Mixer", 150],
    ["Kitchenaid Artisan Mixer Aqua Sky, barely used", 240],
    ["KitchenAid Commercial 8 Qt Bowl-Lift Stand Mixer", 450],
    ["KitchenAid 7 Qt Bowl-Lift Stand Mixer Black", 380],
    ["Vintage KitchenAid 5-Speed Hand Mixer White", 30],
    ["KitchenAid 9-Speed Hand Mixer", 45],
    ["KitchenAid Ultra Power Hand Mixer", 25],
    ["KitchenAid Cordless Hand Mixer Aqua", 50],
    ["KitchenAid 6-Speed Hand Mixer Refurbished", 35],
    ["!Dough Hook for KitchenAid Mixer", 15],
    ["!Cover for KitchenAid Mixer", 20],
    ["!Cover for KitchenAid Stand Mixer", 18],
    ["Vintage KitchenAid Mixer", 100],
    ["White KitchenAid Classic Mixer", 100],
    ["KitchenAid Classic Tilt-Head Stand Mixer White Clean", 75],
  ];

  test("a cheap whole one isn't sunk by a word or two that cheap ones have: mixers", () => {
    const order = ranked("kitchenaid mixer", mixers);
    const at = (title: string) => order.findIndex((r) => r.title === title);
    const hand = order.filter((r) => r.title.includes("Hand Mixer")).map((r) => at(r.title));
    for (const title of [
      "Vintage KitchenAid Mixer",
      "White KitchenAid Classic Mixer",
      "KitchenAid Classic Tilt-Head Stand Mixer White Clean",
    ]) {
      const { score } = order[at(title)] as (typeof order)[number];
      expect([title, score.reasons.join()]).not.toEqual([
        title,
        expect.stringContaining("worded like the cheaper"),
      ]);
      expect([title, score.base >= 45]).toEqual([title, true]);
      expect([title, at(title) < Math.min(...hand)]).toEqual([title, true]);
    }
    // One word that nearly all of the cheap ones have, and none of the dear, does say what it is.
    expect(order[at("KitchenAid 9-Speed Hand Mixer")]?.score.reasons.join()).toContain(
      "worded like the cheaper",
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

  test("something else at a middling price isn't a cheap console", () => {
    const consoles: Priced = [400, 425, 450, 480, 500, 520, 550, 610].map((p, i) => [
      `Sony PS5 ${["Disc", "Digital"][i % 2]} Edition ${["825GB", "1TB"][i % 2]} Console ${["White", "Slim", "Tested"][i % 3]}`,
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
      ...games.map((g, i): Priced[number] => [`${g} PS5 Game Sealed`, 20 + i * 5]),
      ["!Charging Stand for PS5", 15],
      ["!Vertical Stand for PS5", 18],
      ["!Skin for PS5", 9],
      // No other title has its words, or they're the games'.
      ["Ampere 22 Logic Power Supply SNAP-PS5", 300],
      ["Moon Harbor Collector's Chest PS5 Sealed", 220],
      ["PS5", 380],
    ];
    const order = ranked("ps5", all).map((r) => r.title);
    expect(order.slice(0, 9).filter((t) => !/Console|^PS5$/.test(t))).toEqual([]);
    const score = (title: string) =>
      ranked("ps5", all).find((r) => r.title === title)?.score.base ?? 0;
    expect(score("Ampere 22 Logic Power Supply SNAP-PS5")).toBeLessThan(score("PS5"));
  });

  test("a plain title near the typical price is one of them; an auction's bid says nothing", () => {
    const { peers } = read("kitchenaid mixer", mixers);
    const likely = (price: number | null) =>
      peers?.kindOf("KitchenAid Mixer", price).likely ?? Number.NaN;
    expect(likely(240)).toBeGreaterThan(likely(null));
    expect(likely(20)).toBeLessThan(likely(null));
    expect(peers?.kindOf("KitchenAid Hand Mixer", null).kind).toBe("same");
    expect(peers?.kindOf("KitchenAid Hand Mixer", 20).kind).toBe("cheaper");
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
    expect(peers?.kindOf("Tail Light Bulb for Toyota Tacoma", 6)).toMatchObject({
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
