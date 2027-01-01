// SPDX-License-Identifier: AGPL-3.0-or-later
// The closed list of searches that the title rules are checked against before a release, each with what
// it's there to check. The rules learn from a search's own results, so every one is scored whole, through
// the app. A new search gets in only when real shopping exposes a serious bug, in place of a weaker one.
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { insertSearch } from "../src/db/repo/searches.ts";
import { matchesTitle, parseQuery } from "../src/domain/query-syntax.ts";
import { scoreListings } from "../src/services/ranking.ts";
import { executeRun } from "../src/services/runs.ts";
import { T0, testDb } from "./helpers/db.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

/** What a title's reasons say of it. `match` has none of the others. */
const SAYS = {
  accessory: "an accessory",
  number: "a different model number",
  size: "a different size",
  other: "a different product",
  noModel: "model number not stated",
  noSize: "size not stated",
  noName: "; the title doesn't say",
  wanted: "a wanted ad",
} as const;
type Verdict = "match" | keyof typeof SAYS;
type Results = Partial<Record<Verdict, readonly string[]>>;

let db: Database;
let me: number;
beforeEach(() => {
  ({ db, owner: me } = testDb());
});

/** Scores these titles as one search's results, each at $50 unless `prices` has another. */
async function results(query: string, titles: readonly string[], prices: number[] = []) {
  const source = fakeSource("craigslist");
  source.script = [page(...titles.map((t, i) => item(`t${i}`, prices[i] ?? 50, t)))];
  const searchId = insertSearch(db, {
    userId: me,
    kind: "saved",
    name: query,
    query: "anything",
    createdBy: "user",
    createdAt: T0,
  });
  await executeRun(fakeDeps(db, [source]), { userId: me, searchId, trigger: "ui" });
  const ids = titles.map(
    (_, i) =>
      db
        .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
        .get(`t${i}`)?.id as number,
  );
  const scores = scoreListings(db, me, ids, { query, now: T0 });
  return titles.map((title, i) => {
    const score = scores.get(ids[i] as number);
    return { title, value: score?.value ?? 0, reasons: score?.reasons.join("; ") ?? "" };
  });
}

/** Each title gets its verdict, and every match scores above everything that isn't one. */
async function check(query: string, expected: Results) {
  const verdicts = Object.entries(expected).flatMap(([verdict, titles]) =>
    titles.map((title) => ({ title, verdict: verdict as Verdict })),
  );
  const scored = await results(
    query,
    verdicts.map((v) => v.title),
  );
  const said = scored.map(({ title, reasons }, i) => {
    const { verdict } = verdicts[i] as { verdict: Verdict };
    const all = (Object.keys(SAYS) as (keyof typeof SAYS)[]).filter((k) =>
      reasons.includes(SAYS[k]),
    );
    const right = verdict === "match" ? all.length === 0 : all.includes(verdict);
    return [title, right ? verdict : `${all.join(" + ") || "match"}, not ${verdict}`];
  });
  expect(said).toEqual(verdicts.map((v) => [v.title, v.verdict]));
  const lowest = Math.min(
    ...scored.filter((_, i) => verdicts[i]?.verdict === "match").map((s) => s.value),
  );
  const above = scored.filter((s, i) => verdicts[i]?.verdict !== "match" && s.value >= lowest);
  expect([query, above]).toEqual([query, []]);
}

const SEARCHES: Record<string, { checks: string } & Results> = {
  "milwaukee 48-11-1850 battery": {
    checks: "copies by part number are accessories, however many there are",
    match: [
      "Milwaukee 48-11-1850 M18 REDLITHIUM XC5.0 Battery",
      "Genuine Milwaukee M18 18V 5.0Ah Battery Pack 48-11-1850",
    ],
    accessory: [
      "For Milwaukee M18 48-11-1850 5.0Ah Battery 2-Pack",
      "Replacement Battery for Milwaukee M18 48-11-1850",
      "6.0Ah Battery for Milwaukee 48-11-1850",
      "18V Lithium Battery for Milwaukee M18 48-11-1850",
      "Upgraded Battery for Milwaukee M18 48-11-1850",
      "2 Pack Battery Compatible with Milwaukee 48-11-1850",
    ],
    number: ["Milwaukee M18 XC6.0 Battery 48-11-1860"],
  },
  "dyson v10 battery": {
    checks: "a battery for the product is what was searched for",
    match: [
      "Battery for Dyson V10",
      "25.2V Battery for Dyson V10 Animal Absolute",
      "6000mAh Battery for Dyson V10 SV12",
      "Replacement Battery for Dyson Cyclone V10",
      "Dyson V10 SV12 Battery 25.2V Genuine",
      "For Dyson V10 Replacement Battery 5000mAh",
    ],
    accessory: ["HEPA Filter for Dyson V10", "Soft Roller Brush Head for Dyson V11 V10"],
    number: ["Battery for Dyson V8 Animal"],
  },
  "iphone 15": {
    checks: "a phone's cases are accessories, and its neighbours other models",
    match: [
      "Apple iPhone 15 128GB Black Unlocked",
      "Apple iPhone 15 Pink 256GB (T-Mobile)",
      // A search keeps later versions.
      "Apple iPhone 15 Plus 128GB",
    ],
    accessory: ["Clear Case for iPhone 15", "For iPhone 15 Tempered Glass Screen Protector"],
    number: ["Apple iPhone 14 128GB Blue", "Apple iPhone 16 Pro 256GB"],
  },
  "macbook pro 14 case": {
    checks: "real cases aren't accessories, whoever makes them",
    match: [
      "Hard Shell Case for MacBook Pro 14 inch M3",
      'Slim Case for MacBook Pro 14" 2021-2024',
      "Clear Case for MacBook Pro 14 inch A2442",
      "Matte Case for MacBook Pro 13 14 16 inch",
      "Leather Case for MacBook Pro 14 M4",
      'Sleeve Case for MacBook Pro 14"',
      "MOSISO Compatible with MacBook Pro 14 inch Case 2021-2025 M4 M3 A2442",
      "Spigen Urban Fit Case for MacBook Pro 14 M4 Pro",
    ],
    accessory: [
      "Screen Protector for MacBook Pro 14 inch",
      "Keyboard Cover for MacBook Pro 14 inch",
      // Its sizes go down, and it has the 14: a bag, not a case.
      "Laptop Bag for 15 14 13 11 inch MacBook Pro",
    ],
    size: ["Hard Case for MacBook Pro 16 inch"],
  },
  "canon 50mm lens": {
    checks: "a lens for a camera is a lens",
    match: [
      "Canon EF 50mm f/1.8 STM Lens",
      "Canon EF 50mm f/1.8 II Prime Lens for EOS Cameras",
      "Canon RF50mm F1.8 STM Lens",
    ],
    accessory: ["Lens Hood for Canon EF 50mm f/1.8"],
    size: ["Canon EF-S 18-55mm f/3.5-5.6 IS Lens", "Canon EF 85mm f/1.8 USM Lens"],
  },
  "sony wh-1000xm5": {
    checks: "codes a letter or a digit apart are other models",
    match: [
      "Sony WH-1000XM5 Wireless Headphones Black",
      "Sony WH1000XM5 Noise Canceling Headphones",
    ],
    accessory: ["Ear Pads for Sony WH-1000XM5"],
    number: ["Sony WF-1000XM5 Wireless Earbuds", "Sony WH-1000XM4 Headphones Silver"],
  },
  "canon eos r6": {
    checks: "a letter after the number is another model",
    match: ["Canon EOS R6 Mirrorless Camera Body", "Canon R6 Body Only", "Canon EOS R6 Mark II"],
    accessory: ["Camera Cage for Canon EOS R6"],
    number: ["Canon EOS R5 Mirrorless Camera Body", "Canon EOS R5C Cinema Camera"],
  },
  "ipad 9th gen": {
    checks: "a generation, a number and a size beside it",
    match: [
      "Apple iPad 9 64GB Wi-Fi",
      'Apple iPad 10.2" 9th Gen 64GB Space Gray',
      "Apple iPad (9th Generation) 256GB",
    ],
    number: ["Apple iPad 8th Gen 32GB", "Apple iPad 10th Gen 64GB"],
  },
  "grand theft auto 5": {
    checks: "the console's number isn't the game's",
    match: [
      "Grand Theft Auto V - PlayStation 5",
      "Grand Theft Auto GTA V - Sony PlayStation 5 PS5",
      "Grand Theft Auto 5 - Playstation 4",
      "Grand Theft Auto 5 Xbox One",
      "Grand Theft Auto V Premium Edition - PlayStation 4",
    ],
    number: [
      "Grand Theft Auto 6 - Playstation 5",
      "PS 5 Grand Theft Auto 6 -Sealed",
      "Grand Theft Auto 6 Standard Edition - PlayStation 5",
      "Grand Theft Auto VI - PlayStation 5",
    ],
  },
  ps5: {
    checks: "a short name is its full one",
    match: [
      "Sony PlayStation 5 PS5 Slim Disc Edition 1TB",
      "PS5 Digital Edition Console",
      "PlayStation 5 PS5 Console with Controller",
      "Sony PS5 PlayStation 5 Pro 2TB",
      "Sony PlayStation 5 Console White",
      "PS5 PlayStation 5 Console CFI-1215A",
      "PlayStation 5 PS5 Digital 825GB",
    ],
    accessory: ["Charging Dock for PS5 Controller"],
    number: ["PS4 Pro 1TB Console", "Sony PlayStation 4 Slim 500GB"],
  },
  "tv wall mount 65": {
    checks: "ranges and lists of sizes, however they're written",
    match: [
      "TV Wall Mount for 42-100 inch TVs",
      'Tilting TV Wall Mount 37" to 75"',
      "TV Wall Mount for 32 40 50 55 65 70 inch TV",
      'Low Profile TV Wall Mount FOR 30- 70" TV',
      "Full Motion TV Wall Mount for 32-65″ TVs, 37.4” Long Extension",
      "TV Wall Mount for 40-86 Inch TVs",
    ],
    size: ["TV Wall Mount for 32-55 inch TVs", "TV Wall Mount 26 32 40 42 50 55 inch"],
  },
  "macbook air 13": {
    checks: "a size without its unit",
    match: [
      'Apple MacBook Air 13" M2 256GB',
      'MacBook Air 13" 2017 i5 8GB',
      "Apple MacBook Air 13-inch M1 2020",
      'Apple MacBook Air 13" 2019 Space Gray',
      'MacBook Air 13" M3 16GB',
    ],
    size: ["Apple MacBook Air 15-inch M3", 'Apple MacBook Air 11" i5'],
  },
  "air jordan 11": {
    checks: "a shoe's size isn't its model",
    match: [
      "Nike Air Jordan 11 Retro Bred Men's Size 10",
      "Air Jordan 11 Retro Low US 11",
      "Air Jordan XI Retro Concord",
    ],
    number: [
      "Jordan Air Jordan 6 Retro White Mid Top Men's Shoe US 11 EU 45",
      "Air Jordan 1 Mid Pink Volt - Women's 11 - Worn Once, No Box - $140",
      "Air Jordan 3 Retro Pine Green Mens 11",
      "Air Jordan 2 Men's High Top Leather Basketball Sneaker Black/Red 11",
      "Jordan 1 Low Dark Mocha Sizes 7-11",
      "Jordan 5 Grape Reimagined sizes 8,9,10,11,12",
    ],
    noModel: [
      "Men's Size 11 Air Jordan",
      "Air Jordan Legacy 312 Low White/Red/Metallic Gold Men's 11",
      "Nike Air Jordan Retro 2 Low White/Blue SIZE 12 MENS Legend 11",
    ],
  },
  "garmin fenix 8 51mm": {
    checks: "a model and its size",
    match: ["Garmin Fenix 8 51mm AMOLED Sapphire", "Garmin fēnix 8 Solar 51 mm GPS Watch"],
    number: ["Garmin Fenix 7X Sapphire Solar 51mm"],
    size: ["Garmin Fenix 8 47mm AMOLED"],
    noSize: ["Garmin Fenix 8 Solar Sapphire Watch"],
  },
  "toyota tacoma 2015 tail light": {
    checks: "a part for a car is what was searched for, and a range of years",
    match: [
      "Tail Light Assembly for 2005-2015 Toyota Tacoma Left",
      "Tail Light for Toyota Tacoma 2012-2015 Right Passenger Side",
      "Tail Lights Left & Right Pair for Toyota Tacoma 2005-2015",
      "Rear Tail Light Brake Lamp for 2005-2015 Toyota Tacoma",
      "LED Tail Lights Lamps for Toyota Tacoma 05-15 Clear Lens",
      "Driver Side Tail Light Housing for 2015 Toyota Tacoma",
      "For Toyota Tacoma 2005-2015 Tail Light Lamp Left Driver Side",
      "2015 Toyota Tacoma OEM Tail Light",
      "Tail Light Lamp Passenger Right Side for Toyota Tacoma 2005-2015",
      "Tail Light Brake Lamp Red Passenger Right Side for 2005-2015 Toyota Tacoma",
      "LED Tail Light Lamp Clear Passenger Right Side for Toyota Tacoma 05-15",
      "Passenger Right Side For Toyota Tacoma 2005-2015 Rear Tail Light Lamp",
      "Taillights Assembly Brake Rear Lamps Compatible with 2005-2015 Tacoma",
      "Tacoma Replacement for 2005-2015 Tacoma Left and Right Tail Lights",
    ],
    accessory: [
      "Floor Mats for Toyota Tacoma 2005-2015",
      "Chrome Trim for Toyota Tacoma 2005-2015 Tail Light",
    ],
    noModel: ["Tail Light for Toyota Tacoma 2016-2023 Right"],
  },
  "wet tile saw": {
    checks: "no brand and no number",
    match: ["Ridgid 8 in. Wet Tile Saw with Stand", "QEP 7-inch Wet Tile Saw 120V"],
    accessory: ["Diamond Blade for Wet Tile Saw", "Water Pump for Ridgid Wet Tile Saw"],
  },
  "bob duallie stroller": {
    checks: "what's for a stroller isn't one, even when most results are",
    match: ["BOB Revolution Flex Duallie Double Stroller", "BOB Duallie Jogging Stroller Orange"],
    accessory: [
      "Double Stroller Organizer for BOB Duallie",
      "Stroller Organizer Compatible with BOB Duallie",
      "Stroller Rain Cover for BOB Duallie",
      "Double Stroller Handlebar Console for BOB Duallie",
      "Stroller Snack Tray for BOB Duallie",
      "Double Stroller Weather Shield for BOB Duallie",
    ],
  },
  "dining table": {
    checks: "people looking for one",
    match: [
      "Oak Dining Table with 6 Chairs",
      "Round Dining Table for 4",
      "Glass dining table",
      "Extendable Dining Table 60 to 75 Inch for 6-8 People",
    ],
    wanted: ["WANTED: small dining table", "Want to buy a dining table"],
  },
  "dewalt 20v battery": {
    checks: "copies are accessories, with no help from the catalog",
    match: [
      "DeWalt 20V MAX 5.0Ah Battery DCB205",
      "Genuine DEWALT DCB203 20V Max 2Ah Battery",
      "DEWALT 20V MAX XR 4.0Ah Lithium-Ion Battery",
      "DeWalt 20V Battery and Charger",
      "New DeWalt 20V MAX 6Ah Battery DCB206",
    ],
    accessory: [
      "For DeWalt 20V Max 6.0Ah Battery 2-Pack DCB206",
      "2Pack For DeWalt 20V Battery 8.0Ah",
      "Pack For DeWalt 20V Max XR Lithium Battery",
      "6.0Ah Battery for DeWalt 20V Max",
      "2x Battery for DeWalt 20V Tool DCB200",
      "Wall Mount for DeWalt 20V Battery",
      "Adapter for DeWalt 20V Battery to Dyson V8",
    ],
  },
  "rtx 4070": {
    checks: "a letter or two on the number is another card",
    match: [
      "MSI GeForce RTX 4070 Ventus 2X 12GB",
      "NVIDIA GeForce RTX™ 4070 Founders Edition",
      "Gaming PC Ryzen 7 RTX 4070 32GB RAM",
    ],
    accessory: ["Backplate for ASUS TUF RTX 4070"],
    number: ["Gigabyte GeForce RTX 4070Ti 12GB"],
    // A long number after a name may be a part number, so another one says less.
    noModel: ["ASUS GeForce RTX 4080 16GB"],
  },
  "lego 75192": {
    checks: "a set by its number",
    match: ["LEGO Star Wars Millennium Falcon 75192", "LEGO 75192 UCS Millennium Falcon Sealed"],
    accessory: [
      "LED Light Kit for LEGO 75192",
      "LEGO Millennium Falcon 75192 EMPTY BOX ONLY",
      "Display Stand for LEGO Millennium Falcon #75192",
    ],
    noModel: ["LEGO Star Wars Millennium Falcon 75105"],
  },
  "1/2 impact wrench": {
    checks: "a fraction is a size",
    match: [
      'Milwaukee M18 FUEL 1/2" High Torque Impact Wrench',
      "Ingersoll Rand Air Impact Wrench 1/2-inch Drive",
      "½ Impact Wrench Cordless 21V",
      '3/8" and 1/2" Impact Wrench Set',
      'Brushless Impact Wrench 1/2" for DeWalt 20V Battery',
      'Cordless 1/2" Impact Wrench 900N.m With Socket For Makita 18V Battery',
      '20V Cordless Impact Wrench w/2 Battery For DeWalt 1/2" High Torque',
      // Too few titles say "inch" for the results to teach that it's no item.
      "Cordless Impact Wrench 1/2 Inch for Makita 18V Battery, 900Ft-Lbs Brushless",
    ],
    accessory: ['Socket Adapter for 1/2" Impact Wrench'],
    size: ['Makita 3/8" Impact Wrench', '1/4" Air Impact Wrench', '3/4" Drive Impact Wrench'],
    noSize: ["Ryobi 18V Cordless Impact Wrench"],
  },
  "32gb ddr5 ram": {
    checks: "a kit's size, not one stick's",
    match: [
      "Corsair Vengeance 32GB (2x16GB) DDR5 6000 RAM",
      "Crucial 32GB DDR5 5600 Laptop RAM",
      "TeamGroup 32GB DDR5 6000 Desktop Memory RAM",
      "Crucial Pro 32GB DDR5 5600 Desktop Memory",
      "Kingston Fury 32GB DDR5 5600MHz DIMM Memory For AMD (KF556C36)",
    ],
    accessory: ["32GB DDR5 Heatsink for AMD Desktop RAM"],
    size: ["G.Skill 64GB (2x32GB) DDR5 6000 RAM", "Samsung 16GB DDR5 4800 RAM"],
  },
  "iphone 14 pro 256gb unlocked": {
    checks: "a model and its storage together",
    match: [
      "Apple iPhone 14 Pro 256GB Unlocked Deep Purple",
      "Apple iPhone 14 Pro 128/256/512GB Unlocked - All Colors",
      "iPhone 14 Pro - 256 GB - Gold (Unlocked)",
    ],
    number: ["Apple iPhone 15 Pro 256GB Unlocked"],
    size: ["Apple iPhone 14 Pro 128GB Unlocked", "Apple iPhone 14 Pro 512GB Unlocked"],
    other: ["Apple iPhone 14 256GB Unlocked Blue"],
  },
  "nike dunk low size 10": {
    checks: "a shoe's size, when it's what was searched for",
    match: [
      "Size 10 - Nike Dunk Low Retro Panda",
      "Nike Dunk Low Retro White Green Men's 10",
      "Nike Dunk Low Kentucky Men's Size US 7-12",
      "Nike Dunk Low Court Purple Sz: US 10",
    ],
    size: [
      "Size 11 - Nike Dunk Low Retro Grey Fog",
      "Nike Dunk Low Panda Men's Size 9.5",
      "Nike Dunk Low Toddler Size 10C",
    ],
    noSize: ["Nike Dunk Low Retro Team Green Men's Shoes"],
  },
  "levis 501 34x32": {
    checks: "a model with a waist and a length",
    match: [
      "Levi's 501 Original Fit Jeans Men's 34x32 Blue",
      "Levis 501 Button Fly Jeans 34 x 32 Dark Wash",
      "Levi's 501 Jeans Mens 34x32 Fits 33x31 Light Wash",
      "Levi's 501 34x32 And 33x30 . Good Condition $20 Each Or Both For 35",
    ],
    number: ["Levi's 501 Jeans Men's 34x30 Black"],
    noModel: ["Levi's 501 Shrink To Fit Button Fly Jeans", "Levi's 505 Regular Fit Jeans 34x32"],
  },
  "king mattress": {
    checks: "what's for a mattress isn't one",
    match: [
      "12 inch Memory Foam Mattress King Size",
      "Serta Hybrid King Mattress in a Box",
      "King Size Bamboo Mattress Available for pickup Saturday 11/14/26",
    ],
    accessory: ["Metal Bed Frame for King Mattress", "Waterproof Protector for King Mattress"],
  },
  "charizard psa 10": {
    checks: "a grade is a number",
    match: ["Charizard VMAX Champion's Path PSA 10", "PSA 10 Charizard GX Hidden Fates GEM MINT"],
    number: ["Charizard VMAX Champion's Path PSA 9", "PSA 8 Charizard Base Set 4/102"],
    other: ["Charizard V Near Mint Ungraded"],
  },
  "kitchenaid mixer": {
    checks: "a brand written as two words",
    match: ["KitchenAid Artisan 5 Qt Stand Mixer Red", "Kitchen Aid Stand Mixer White"],
    accessory: ["Flex Edge Beater for KitchenAid Mixer", "Bowl Cover for KitchenAid Stand Mixer"],
  },
};

describe("the searches checked before a release", () => {
  for (const [query, { checks, ...expected }] of Object.entries(SEARCHES))
    test(`${query}: ${checks}`, () => check(query, expected));

  test("nintendo switch -lite: a word left out", async () => {
    const parsed = parseQuery("nintendo switch -lite");
    const titles = [
      "Nintendo Switch Console Neon",
      "Nintendo Switch OLED White",
      "Nintendo Switch Lite Turquoise",
      "Nintendo SwitchLite Coral",
    ];
    const kept = titles.filter((t) => matchesTitle(parsed, t));
    expect(kept).toEqual(titles.slice(0, 2));
    await check(parsed.text, { match: kept });
  });

  test("dining table: a $1 or $0 listing is no great deal", async () => {
    const titles = [
      ...["Oak", "Glass", "Round", "Folding", "Marble", "White", "Pine"].map(
        (x) => `${x} dining table`,
      ),
      "Looking for a dining table",
    ];
    const scored = await results("dining table", titles, [200, 220, 240, 260, 280, 1, 0, 1]);
    const best = Math.max(...scored.slice(0, 5).map((s) => s.value));
    for (const s of scored.slice(5)) expect([s.title, s.value < best]).toEqual([s.title, true]);
    expect(scored.at(-1)?.reasons).toContain("a wanted ad");
  });

  test("air jordan 11: 11s are more than one 11, where no 11S is a model of its own", async () => {
    const colours = ["Black", "White", "Red", "Blue", "Bred", "Cool Grey", "Concord", "Gamma"];
    const named = (name: string) =>
      [1, 4, 11, 11, 11].flatMap((n) => colours.map((c) => `${name} ${n} Retro ${c} Size 10`));
    const pairs = ["Jordan 11s Concords Size 9", "Jordan 4s Bred Size 9"];
    for (const query of ["air jordan 11", "jordan 11s"]) {
      const scored = await results(query, [...named("Air Jordan"), ...pairs]);
      const [eleven, four] = scored.slice(-2);
      expect([query, eleven?.reasons]).not.toEqual([query, expect.stringContaining(SAYS.number)]);
      expect([query, eleven?.value]).toEqual([query, expect.any(Number)]);
      expect(eleven?.value).toBeGreaterThan(40);
      expect(four?.reasons).toContain(SAYS.number);
      expect(scored[16]?.reasons).not.toContain(SAYS.number);
    }
    // "6s" is another iPhone: many titles say so, and some with a capital S.
    const phones = [1, 2, 3, 4, 5].flatMap((n) => colours.map((c) => `iPhone 6 ${n}6GB ${c}`));
    const [small] = (await results("iphone 6", [...phones, "Apple iPhone 6S", "iPhone 6s"])).slice(
      -1,
    );
    expect(small?.reasons).toContain(SAYS.number);
  });

  test("wet tile saw: a broken one is marked for parts", async () => {
    const [saw, broken] = await results("wet tile saw", [
      "Ridgid Wet Tile Saw",
      "Ryobi Wet Tile Saw for parts not working",
    ]);
    expect(broken?.reasons).toContain("parts");
    expect(broken?.value).toBeLessThan(saw?.value as number);
  });
});

describe("a title that leaves out only the searched maker or line", () => {
  const searches: Record<string, Results> = {
    "rtx 4070": {
      match: [
        "MSI GeForce RTX 4070 Ventus 2X 12GB",
        "Gaming PC Ryzen 7 RTX 4070 32GB RAM",
        "Alienware Aurora R16 RTX 4070",
      ],
      noName: ["4070 12GB Gaming Pc", "alienware r15 4070"],
      other: ["RX 7800 XT 16GB Gaming PC", "GeForce GTX 1660 Super"],
    },
    "iphone 14 pro 256gb unlocked": {
      match: [
        "Apple iPhone 14 Pro Max 256GB Unlocked 90% Battery",
        "iPhone 14 Pro Max 256GB Unlocked Battery 88%",
        "Apple iPhone 14 Pro 256GB Unlocked, Battery Health 91%",
        "iPhone 14 Pro Max 256GB Unlocked Gold",
      ],
      noName: ["14 Pro Max 256gb like New Unlocked 84% Battery", "14 pro 256gb unlocked"],
      // The model is what's missing, or more than the line is.
      other: ["iPhone 14 256GB Unlocked", "Galaxy 14 Pro 256GB Unlocked", "14 256gb unlocked"],
    },
    "levis 501 34x32": {
      match: [
        "Levi's 501 Original Fit Jeans Men's 34x32 Blue",
        "Levis 501 Jeans 34 x 32 Dark Wash",
      ],
      noName: ["501,original fit,dark blue,34x32"],
      other: ["Wrangler Jeans 34x32", "Dark Wash Jeans 34x32"],
    },
    "dewalt 20v battery": {
      match: [
        "DeWalt 20V MAX XR 5.0Ah Lithium-Ion Battery DCB205",
        "DEWALT DCB205 20V Max XR 5Ah Lithium Ion Battery",
        "New DeWalt 20V MAX XR Battery DCB205 2 Pack Lithium-Ion",
      ],
      noName: ["2 Pack DCB205 20V Max XR 5.0Ah Lithium-Ion Battery New"],
      other: [
        "Craftsman V20 20V Battery 4.0Ah",
        "Waitley 20V 6.0Ah Battery",
        "Porter Cable 20V Max Lithium Battery",
      ],
    },
    "canon 50mm lens": {
      match: [
        "Canon EF 50mm f/1.8 STM Lens",
        "Canon RF 50mm F1.8 STM Lens",
        "Canon EF 50mm f/1.4 USM Lens",
        "Canon 50mm f1.8 STM Lens",
        "Canon EF 50mm F1.8 STM Lens",
      ],
      noName: ["50mm f1.8 STM lens"],
      other: ["Meike 50mm T2.1 RF Lens", "Meike 50mm T2.1 RF", "Sigma 50mm 1.4 Art Lens"],
    },
    // Neither opens with a maker or a line and its number.
    "charizard psa 10": {
      match: ["Charizard Base Set PSA 10", "Charizard VMAX PSA 10 Gem Mint"],
      other: ["Charizard TAG 10", "Charizard VMAX CGC 10"],
    },
    "tv wall mount 65": {
      match: ["TV Wall Mount 32-65 Inch", "Full Motion TV Wall Mount 65"],
      other: ["Samsung 65 inch Smart TV"],
    },
  };
  for (const [query, { noName = [], other = [], match = [] }] of Object.entries(searches))
    test(query, async () => {
      await check(query, { match, noName, other });
      const scored = await results(query, [...match, ...noName, ...other]);
      const of = (t: string) => scored.find((s) => s.title === t)?.value;
      for (const t of noName) expect([t, (of(t) as number) >= 20]).toEqual([t, true]);
      for (const t of other) expect([t, (of(t) as number) <= 5]).toEqual([t, true]);
    });

  test("without the part number too: as far down as with the maker and no number", async () => {
    const [, , , left, maker, other] = await results("milwaukee 48-11-1850 battery", [
      "Milwaukee 48-11-1850 M18 18V XC 5.0 Ah Lithium-Ion Battery Extended Capacity",
      "Milwaukee M18 18-Volt 5.0 Ah Lithium-Ion XC Extended Capacity Battery 48-11-1850",
      "Milwaukee 48-11-1850 M18 18-Volt 5.0 Ah Lithium-Ion XC Extended Capacity Battery",
      "M18 18-Volt 5.0 Ah Lithium-Ion XC Extended Capacity Battery",
      "Milwaukee M18 XC 5.0 Battery",
      "M12 3.0 Battery",
    ]);
    expect(left?.reasons).toContain("model number not stated; the title doesn't say “milwaukee”");
    expect(left?.value).toBeGreaterThan(10);
    expect(left?.value).toBeLessThan(maker?.value as number);
    expect(other?.reasons).toContain("a different product: the title doesn't say “milwaukee”");
    expect(other?.value).toBe(0);
  });

  test("a cheap one stays below those that say everything", async () => {
    const [full, , , cheap] = await results(
      "rtx 4070",
      [
        "MSI GeForce RTX 4070 12GB",
        "ASUS Dual RTX 4070 12GB",
        "Gigabyte RTX 4070 Windforce",
        "4070 12GB",
      ],
      [500, 520, 480, 200],
    );
    expect(cheap?.value).toBe(40);
    expect(cheap?.value).toBeLessThan(full?.value as number);
  });
});

describe("cheap parts don't outrank the item", () => {
  /** The titles of a search's first results, best first. */
  const first = async (query: string, listings: readonly [string, number][], n: number) =>
    (
      await results(
        query,
        listings.map(([t]) => t),
        listings.map(([, p]) => p),
      )
    )
      .sort((a, b) => b.value - a.value)
      .slice(0, n)
      .map((r) => r.title);

  test("dyson v10 battery: chargers and screws", async () => {
    const batteries = [30, 32, 35, 38, 40, 42, 45, 48].map((p, i): [string, number] => [
      `Battery for Dyson V10 SV12 ${4000 + i * 500}mAh`,
      p,
    ]);
    const parts: [string, number][] = [
      ["Dyson V10 Battery Charger for V10 Vacuum", 12],
      ["Dyson V10 Battery Wall Charger", 11],
      ["Battery Charger for Dyson V10 V11", 13],
      ["Dyson V10 Battery Screws for V10", 5],
      ["Dyson V10 Battery Screws Set", 4],
      ["Battery Screws for Dyson V10", 5],
    ];
    const top = await first("dyson v10 battery", [...parts, ...batteries], 8);
    expect(top.filter((t) => /Charger|Screws/.test(t))).toEqual([]);
  });

  test("xbox series x: games and controllers", async () => {
    const consoles = [300, 380, 420, 450, 400, 430].map((p, i): [string, number] => [
      `Microsoft Xbox Series X 1TB Console ${["Black", "White", "Disc", "Sealed", "Used", "Boxed"][i]}`,
      p,
    ]);
    const others: [string, number][] = [
      ["Star Racer Xbox Series X Game", 15],
      ["Dark Tower Xbox Series X Game", 20],
      ["Iron Keep Xbox Series X Game", 25],
      ["Sky Fort Xbox Series X Game", 30],
      ["Controller for Xbox Series X", 30],
      ["Wireless Controller for Xbox Series X", 35],
      ["Xbox Series X Controller Red", 40],
    ];
    const top = await first("xbox series x", [...others, ...consoles], 6);
    expect(top.filter((t) => !t.includes("Console"))).toEqual([]);
  });
});

describe("odd titles with a general rule", () => {
  const odd: Record<string, Results> = {
    // A percentage is no model number.
    "macbook air 13": {
      match: [
        "Apple MacBook Air 13 inch M2 256GB",
        'MacBook Air 13" M1 8GB',
        'MacBook Air 13" M3 Midnight',
        "MacBook Air 13in 2020",
        "Apple MacBook Air 13-inch Retina",
        'Apple MacBook Air M2 13" 91% Battery',
        // What it has after a comma isn't what it's for.
        "Apple MacBook Air 13-inch Laptop, 16GB Memory, Made for AI, 12MP Camera",
      ],
      accessory: ["Charger for MacBook Air 13, 65W", "Sleeve for Apple, 13 inch MacBook Air"],
      noSize: ["Near mint M2 16GB MacBook Air 95% Battery"],
      size: ['MacBook Air 15" M3 95% Battery'],
    },
    // How long an arm on it is isn't its size; a range that ends below is.
    "tv wall mount 65": {
      match: [
        "TV Wall Mount 32-65 Inch",
        'Full Motion TV Wall Mount 65"',
        "Tilting TV Wall Mount 37 to 70 inch",
        "TV Wall Mount 65 inch Swivel",
        'Fixed TV Wall Mount 65"',
      ],
      noSize: ['Corner TV Wall Mount with Extra Long 38.5" Extension Arm'],
      size: ['TV Wall Mount 32" to 55"'],
    },
    // Two of 16GB, where titles add them up.
    "32gb ddr5 ram": {
      match: [
        "Corsair 32GB (2x16GB) DDR5 RAM",
        "Crucial DDR5 RAM 32GB 2 x 16GB",
        "Kingston 32GB Kit 2x16GB DDR5 RAM",
        "Samsung 16GB DDR5 Laptop RAM x2",
        "Micron 2x16GB DDR5 RAM",
      ],
      size: ["Samsung 16GB DDR5 Laptop RAM", "Crucial 8GB DDR5 RAM x2"],
      noSize: ["Micron 2x8GB DDR5 RAM"],
    },
    // "G" after a number of two digits or more, where the search has gigabytes; "5G" is a network.
    "iphone 14 pro 256gb unlocked": {
      match: [
        "Apple iPhone 14 Pro 256GB Unlocked",
        "Apple iPhone 14 Pro 128GB 256G 512GB Unlocked",
        "iPhone 14 Pro 256G Unlocked",
      ],
      // No title adds up two phones.
      size: ["iPhone 14 Pro 128G Unlocked", "iPhone 14 Pro 128GB Unlocked x2"],
      noSize: ["iPhone 14 Pro 5G Unlocked"],
    },
    // What a pair of jeans fits like is a size too, with a half inch.
    "levis 501 34x32": {
      match: [
        "Levi's 501 Jeans 34x32 Blue",
        "Levis 501 Jeans Tag 34x32 Fits 34x29.5 Dark Wash",
        // X's on the number are no other model's, written on it or apart.
        "Levi's 501XX Button Fly Jeans 34x32",
        "Vintage Levis 501xx Mens Jeans 34 x 32",
        "Levi's 501 XX Jeans 34x32 Indigo",
      ],
      number: ["Levi's 501 Jeans 34x30 Black"],
      noModel: ["Levi's 505 Jeans 34x32", "Levi's 505XX Jeans 34x32"],
    },
    // "For 4" ends at the comma: what comes after it is the item again.
    "dining table": {
      match: [
        "Dining Table Solid Wood",
        "Dinning Table and Chairs Set for 4, Dining Table Chairs",
        "Kitchen Table Set for 6, Dining Room Table",
      ],
      accessory: ["Protector Pad for Dining Table", "Legs for 2, 4 Dining Tables"],
    },
  };
  for (const [query, expected] of Object.entries(odd)) test(query, () => check(query, expected));
});

describe("more searches that rules were fixed for", () => {
  const more: Record<string, { checks: string } & Results> = {
    "rocky 2 dvd": {
      checks: "how many discs or films isn't which film",
      match: [
        "Rocky II DVD Widescreen",
        "Rocky 2 (DVD, 1979)",
        "Rocky 1 and 2 Movie Collection DVD",
      ],
      number: ["Rocky 4 2-Disc DVD Set", "Rocky IV (DVD, 2-Disc Set)", "Rocky III DVD"],
      noModel: ["Rocky 6-Film Collection DVD", "Rocky Anniversary Edition 2-Disc Set DVD"],
    },
    "the last of us part 2": {
      checks: "a part by its number, in either kind of numeral",
      match: ["The Last of Us Part II PS4", "The Last of Us 2 PS4", "The Last of Us Pt. 2 PS5"],
      number: ["The Last of Us Part 1 PS5"],
    },
    "kill bill volume 2": {
      checks: "a volume by its number, digits or words",
      match: [
        "Kill Bill Vol. 2 DVD",
        "Kill Bill Volume Two DVD",
        "Kill Bill Vol 1 and 2 DVD 2012 2-DVD Lot",
        "Kill Bill: Volume 1 & 2 Blu-ray",
      ],
      number: ["Kill Bill DVD Volume 1  2-Disc Set", "Kill Bill Volume One DVD"],
    },
    "breaking bad season 2 dvd": {
      checks: "a season by its number or its place, not its discs",
      match: [
        "Breaking Bad: The Complete Second Season (4 DVDs) DVD",
        "Breaking Bad Season 2 DVD",
        "Breaking Bad Season Two DVD",
        "Breaking Bad Seasons 1-3 DVD",
      ],
      number: [
        "Breaking Bad (DVD) Fourth Season 4 Disc 2",
        "Breaking Bad: The Complete Third Season (2 DVD Set)",
        "Breaking Bad Season 5 DVD 2 Disc",
      ],
    },
    "ford f150 2018 grille": {
      checks: "another part of another car",
      match: [
        "Front Grille for 2018-2020 Ford F150",
        "Grille Honeycomb Black for Ford F150 2018 2019 2020",
        "Mesh Grille with LED Lights for Ford F150 2018-2020",
        "Front Bumper Grille Chrome for Ford F150 18-20",
        "Upper Grille Insert for Ford F150 2018",
        "2018 Ford F150 XLT OEM Grille",
      ],
      accessory: ["Tonneau Cover for Ford F150 2015-2020"],
    },
  };
  for (const [query, { checks, ...expected }] of Object.entries(more))
    test(`${query}: ${checks}`, () => check(query, expected));
});
