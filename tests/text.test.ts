// SPDX-License-Identifier: AGPL-3.0-or-later
// Price and text helpers (reference notes §7, with the review decisions in §13).
import { describe, expect, test } from "bun:test";
import { isUsableAlias, trimFiller } from "../src/domain/normalize.ts";
import {
  checkTitle,
  conditionFromTitle,
  forTheSearched,
  isBoxOnly,
  isModelTokenMismatch,
  isTheSearched,
  isWantedAd,
  makersSearchedFor,
  modelCheck,
  modelMismatch,
  normalizeText,
  offeredFree,
  offersBox,
  offersTheSearched,
  offersThing,
  otherItems,
  parsePrice,
  productWords,
  readSearch,
  readTitle,
  searchesForAds,
  shortNameSearched,
  soldBeside,
  thingsSearchedFor,
  titleSimilarity,
  unitCount,
  withFullName,
  withoutPricesOrAges,
  withShortName,
  withUnits,
} from "../src/domain/text.ts";

describe("parsePrice", () => {
  test("common formats", () => {
    expect(parsePrice("$1,299.99")).toBe(1299.99);
    expect(parsePrice(42)).toBe(42);
    expect(parsePrice("949")).toBe(949);
    expect(parsePrice("US $ 120")).toBe(120);
  });
  test("no number, negative or missing gives null", () => {
    expect(parsePrice("Free shipping")).toBeNull();
    expect(parsePrice(-5)).toBeNull();
    expect(parsePrice(null)).toBeNull();
    expect(parsePrice(undefined)).toBeNull();
    expect(parsePrice(Number.NaN)).toBeNull();
  });
  test("a dollar amount beats an earlier bare number", () => {
    expect(parsePrice("2 for $50")).toBe(50);
  });
  test("one-digit decimals are kept", () => {
    expect(parsePrice("$9.5")).toBe(9.5);
  });
});

describe("normalizeText", () => {
  test("lowercase, punctuation to spaces, collapsed", () => {
    expect(normalizeText("  Sony WH-1000XM5 (Black)!! ")).toBe("sony wh 1000xm5 black");
  });
  test("accents are stripped", () => {
    expect(normalizeText("Garmin fēnix 8")).toBe("garmin fenix 8");
  });
});

describe("titleSimilarity", () => {
  test("all query tokens present scores 1", () => {
    expect(titleSimilarity("garmin fenix", "Garmin Fenix 7 Sapphire")).toBe(1);
  });
  test("unrelated text scores low", () => {
    expect(titleSimilarity("garmin fenix", "kitchen table")).toBeLessThan(0.35);
  });
  test("partial overlap sits between", () => {
    const s = titleSimilarity("garmin fenix 7", "Garmin Forerunner 7");
    expect(s).toBeGreaterThan(0.5);
    expect(s).toBeLessThan(1);
  });
  test("empty input scores 0", () => {
    expect(titleSimilarity("", "x")).toBe(0);
    expect(titleSimilarity("x", "  ")).toBe(0);
  });
});

describe("a bare decimal in the query", () => {
  const q = "milwaukee m12 3.0 battery";
  test("is a size: stated with a unit or on a code, not a model number", () => {
    for (const title of [
      "Milwaukee M12 12V 3.0 Ah Lithium-Ion Battery (48-11-2430)",
      "Milwaukee M12 XC 3.0 12V 3.0Ah",
      "Milwaukee M12 CP3.0 Battery",
    ])
      expect(modelCheck(q, title)).toEqual({
        mismatch: null,
        unstated: { model: false, size: false },
      });
    expect(modelCheck(q, "Milwaukee M12 battery").unstated).toEqual({ model: false, size: true });
  });
  test("another decimal is another size", () => {
    expect(modelCheck(q, "Milwaukee M12 2.0Ah battery").mismatch).toEqual({
      kind: "size",
      size: "3.0",
      other: "2.0",
    });
  });
});

describe("isModelTokenMismatch", () => {
  test("a query model token missing from the title is a mismatch", () => {
    expect(isModelTokenMismatch("DJI OSMO Pocket 4P", "DJI OSMO POCKET 4 - CREATOR COMBO")).toBe(
      true,
    );
    expect(isModelTokenMismatch("DJI OSMO Pocket 4P", "DJI OSMO Pocket 4P Creator Combo")).toBe(
      false,
    );
  });
  test("a size matches however it's written: 51mm, 51 mm, 51MM, solar51mm", () => {
    for (const title of [
      "Garmin Fenix 8 51 mm AMOLED Sapphire",
      "GARMIN FENIX 8 51MM",
      "Garmin Fenix 8 solar51mm Titanium",
      "Garmin fenix8 51mm",
    ])
      expect(modelMismatch("garmin fenix 8 51mm", title)).toBeNull();
    expect(modelMismatch("garmin fenix 8 51mm", "Garmin Fenix 8 47 mm")).toEqual({
      kind: "size",
      size: "51mm",
      other: "47mm",
    });
    // No size at all: it may be the right one.
    expect(modelMismatch("garmin fenix 8 51mm", "Garmin fenix 8")).toBeNull();
    // The size is there, with another (its 22mm band): no conflict.
    expect(modelMismatch("garmin fenix 8 51mm", "Garmin Fenix 8 51mm 22mm band")).toBeNull();
    expect(modelMismatch("milwaukee m18 6ah", "Milwaukee M18 battery")).toBeNull();
    // A one-letter model name run into a number isn't a size: the X100V stays the X100V.
    expect(modelMismatch("fujifilm x100v", "Fujifilm X100V silver")).toBeNull();
    expect(modelMismatch("fujifilm x100v", "Fujifilm X100F silver")).toEqual({ kind: "number" });
  });
  test("what a title leaves out is unstated, not a conflict", () => {
    const check = (q: string, t: string) => modelCheck(q, t);
    // No "m18" at all: may be the right one.
    expect(check("milwaukee m18 6ah", "Milwaukee 6.0 Ah Battery Brand New")).toEqual({
      mismatch: null,
      unstated: { model: true, size: false },
    });
    // The name with no number, or with a letter: unstated, not top-ranked either.
    expect(check("garmin fenix 8 51mm", "Garmin Fenix E").unstated).toEqual({
      model: true,
      size: true,
    });
    // A size's number as a decimal states it; another decimal leaves it unstated.
    expect(check("milwaukee m18 6ah", "Milwaukee M18 XC6.0 battery").unstated.size).toBe(false);
    expect(check("milwaukee m18 6ah", "Milwaukee M18 XC5.0 battery").unstated.size).toBe(true);
    // A code of the same shape, or another number after the name, is a conflict.
    expect(check("milwaukee m18 6ah", "Milwaukee M12 6.0Ah battery").mismatch).toEqual({
      kind: "number",
    });
    expect(check("sony wh 1000xm5", "Sony WH-1000XM4 headphones").mismatch).toEqual({
      kind: "number",
    });
    expect(check("sony a7 iv", "Sony A7 III body").mismatch).toEqual({ kind: "number" });
    expect(check("sony a7 iv", "Sony Alpha A7IV body").mismatch).toBeNull();
    expect(check("sony a7 iv", "Sony A7R IV body").mismatch).toEqual({ kind: "number" });
    for (const title of ["Sony A7R3 body", "Sony a7r4 kit", "Sony a7s3 used"])
      expect(check("sony a7 iv", title).mismatch).toEqual({ kind: "number" });
    // The word before a letter-first code may be a brand: the number after it isn't a rival.
    for (const title of [
      "MILWAUKEE 48-11-1865 18V 6AH LITHIUM ION BATTERY (B26012122)",
      "Milwaukee 8.0 forge",
      "Milwaukee 12.0 battery",
      "MILWAUKEE 18 vt",
      'Milwaukee 1/2" Brushless',
    ])
      expect(check("milwaukee m18 6ah", title).mismatch).toBeNull();
    expect(check("dji osmo pocket 4p", "DJI OSMO POCKET 4 - CREATOR COMBO").mismatch).toEqual({
      kind: "number",
    });
    // A year isn't a code of the same shape as a number-only model.
    expect(check("nvidia rtx 4090", "NVIDIA RTX graphics card 2024").mismatch).toBeNull();
    // "M-18" is "M18"; "7,0 Ah" is 7.0 Ah.
    expect(check("milwaukee m18 6ah", "Milwaukee M-18 6,0 Ah")).toEqual({
      mismatch: null,
      unstated: { model: false, size: false },
    });
    expect(check("milwaukee m18 6ah", "Milwaukee M18 7,0 Ah").mismatch).toEqual({
      kind: "size",
      size: "6ah",
      other: "7ah",
    });
  });

  test("a title with the name but no number isn't a mismatch: it may be the right one", () => {
    expect(isModelTokenMismatch("garmin fenix 8", "Garmin Fenix")).toBe(false);
    expect(isModelTokenMismatch("garmin fenix 8", "Garmin Fenix E")).toBe(false);
  });
  test("a title without the product line is a different product", () => {
    for (const title of [
      "Garmin instinct 2s",
      "Garmin watch",
      "Garmin Phoenix, 7 Sapphire Solar",
      "Garmin eTrex 20 Handheld GPS",
      "Garmin In-Reach 1st Gen",
      "Garmin Instinct 3 AMOLED 45mm – $225 OBO",
      "Garmin smartwatch, like new",
    ])
      expect(modelMismatch("garmin fenix 8", title)).toEqual({ kind: "name", name: "fenix" });
    expect(modelMismatch("dji osmo pocket 4p", "DJI Osmo Action 4")).toEqual({
      kind: "name",
      name: "pocket",
    });
  });
  test("searches without a model number never mismatch", () => {
    expect(modelMismatch("garmin watch", "Garmin eTrex 20 Handheld GPS")).toBeNull();
  });
  test("a short name before a model number isn't required", () => {
    expect(isModelTokenMismatch("wh-1000xm5", "Sony 1000XM5 headphones")).toBe(false);
  });
  test("a lone digit conflicts when the title gives the name another number", () => {
    for (const title of [
      "Garmin Fenix 5",
      "Garmin fénix 6 pro solar 51mm",
      "Garmin Fenix 7s Pro Sapphire Solar, 42mm",
      "Garmin Fenix 5X Sapphire Edition",
      "Garmin Fenix 6S Pro Smartwatch",
      "garmin fenix7",
    ])
      expect(isModelTokenMismatch("garmin fenix 8", title)).toBe(true);
  });
  test("the right number, however it's written, is not a mismatch", () => {
    for (const title of [
      "Garmin Fenix 8 47mm AMOLED",
      "Garmin fēnix 8 Pro",
      "GARMIN FENIX8 51MM",
      "Fenix 8 with Fenix 7 bands",
    ])
      expect(isModelTokenMismatch("garmin fenix 8", title)).toBe(false);
    expect(isModelTokenMismatch("garmin fenix8", "Garmin Fenix 8")).toBe(false);
    expect(isModelTokenMismatch("garmin fenix8", "Garmin Fenix 7")).toBe(true);
  });
  test("years and long numbers after the name aren't model numbers", () => {
    expect(isModelTokenMismatch("garmin fenix 8", "Garmin Fenix 2024 edition")).toBe(false);
  });
  test("a digit with no name before it isn't checked", () => {
    expect(isModelTokenMismatch("8 garmin", "Garmin Fenix 7")).toBe(false);
  });
  test("a size or a count after the brand isn't another model in a search by part number", () => {
    const q = "milwaukee 48-11-1850 battery";
    for (const title of [
      "Milwaukee 18v Battery 5ah",
      "Milwaukee 2 Pack 5ah battery",
      "Milwaukee Battery 5ah",
    ])
      expect(modelCheck(q, title)).toMatchObject({ mismatch: null, unstated: { model: true } });
    expect(modelMismatch("osmo pocket 4p", "DJI Osmo Pocket 4 camera")).toEqual({ kind: "number" });
  });
  test("another part number of the same series, in digits alone, is another product", () => {
    const kind = (q: string, t: string) => modelCheck(q, t).mismatch?.kind ?? null;
    expect(kind("milwaukee 48-11-1850", "Milwaukee M18 5.0 Battery 48-11-1840")).toBe("number");
    // Where the title was cut off.
    expect(kind("milwaukee 48-11-1850", "Battery for Milwaukee M18 48-11-1830...")).toBe("number");
    expect(kind("milwaukee 48-11-1850", "Milwaukee M18 Battery 48-11-1850...")).toBeNull();
    expect(kind("48-11-1850", "Milwaukee 48111840 battery")).toBe("number");
    // A letter after it is a version of it.
    const q = "milwaukee 48-11-1850 battery";
    expect(kind(q, "Genuine Milwaukee 48-11-1850R M18 XC5.0 Resistant Battery")).toBeNull();
    expect(kind(q, "Milwaukee 48-11-1840R M18 Battery")).toBe("number");
    expect(kind("bosch 0601912460", "Bosch 0601912461 drill")).toBe("number");
    // Named among others, or a number of another kind.
    expect(kind("48-11-1850", "Milwaukee battery 48-11-1840 48-11-1850")).toBeNull();
    expect(kind("48-11-1850", "Milwaukee 48-11-1850 battery, call 555-010-1234")).toBeNull();
    expect(kind("bosch 0601912460", "Bosch drill, barcode 4059952512345")).toBeNull();
    expect(modelCheck("bosch 0601912460", "Bosch drill").unstated.model).toBe(true);
  });
  test("tokens split by punctuation still match", () => {
    expect(isModelTokenMismatch("wh-1000xm5", "Sony WH 1000XM5")).toBe(false);
  });
});

describe("a line's name the title leaves out or writes another way", () => {
  const says = (query: string, title: string, results: string[] = []) => {
    const c = modelCheck(query, title, makersSearchedFor(query, results));
    return c.mismatch?.kind ?? (c.unstated.model ? "not stated" : "same");
  };

  test("the maker and a code with letters say enough", () => {
    for (const [query, title] of [
      ["canon eos r6", "Canon R6 mirrorless camera"],
      ["canon eos 5d", "Canon 5D Mark IV"],
      ["samsung galaxy s24", "Samsung S24 Plus Black"],
      ["dyson cyclone v10", "Dyson V10 Cordless Stick Vacuum"],
    ] as const)
      expect([title, says(query, title)]).toEqual([title, "same"]);
    // Its version is still compared.
    expect(says("canon eos r6 mark ii", "Canon R6 Mark III body")).toBe("number");
    expect(says("canon eos r6", "Canon EOS R5 body")).toBe("number");
  });
  test("not another code, another maker's, or one with something else named between", () => {
    for (const [query, title] of [
      ["canon eos r6", "Canon R5 body"],
      ["canon eos r6", "Yamaha R6 2008"],
      ["canon eos r6", "R6 body, barely used"],
      ["apple ipad m4", "Apple MacBook Air M4 16GB"],
      ["garmin fenix 47mm", "Garmin 47mm watch"],
      // A bare number says nothing on its own.
      ["garmin fenix 8", "Garmin 8 watch"],
    ] as const)
      expect([title, says(query, title)]).toEqual([title, "name"]);
  });
  test("a search without the maker learns it from its results", () => {
    const phones = ["128GB", "256GB", "Ultra", "Plus", "FE"].map((x) => `Samsung Galaxy S24 ${x}`);
    expect([...makersSearchedFor("galaxy s24", phones)]).toEqual(["samsung"]);
    expect(says("galaxy s24", "Samsung S24 Ultra 256GB", phones)).toBe("same");
    // Too few results say nothing, and a line that is the maker has none.
    expect(says("galaxy s24", "Samsung S24 Ultra 256GB", phones.slice(1))).toBe("name");
    const cars = [
      "2015 Audi S4",
      "2018 Audi S4 quattro",
      "Black Audi S4",
      "Audi S4 B8",
      "My Audi S4",
    ];
    expect(
      makersSearchedFor("audi s4", [...cars, "Wheel for Audi S4", "Mat for Audi S4"]).size,
    ).toBe(0);
    expect(says("audi s4", "Samsung Galaxy S4 16GB", cars)).toBe("name");
  });
  test("the name written apart or run together is the name", () => {
    expect(says("quietcomfort 35", "Bose Quiet Comfort 35 II")).toBe("same");
    expect(says("quietcomfort 35", "Bose Quiet Comfort 25")).toBe("number");
    // With its version written onto the number.
    expect(says("quietcomfort 35", "BOSE Quiet Comfort 35ii With Accessories")).toBe("same");
    expect(says("quietcomfort 35", "Bose Quiet Comfort 25ii")).toBe("number");
    expect(says("play station 5", "Sony PlayStation 5 console")).toBe("same");
    expect(says("play station 5", "Sony PlayStation 4 console")).toBe("number");
    expect(says("bose qc35", "Bose QC 35 headphones")).toBe("same");
    expect(says("toyota 4runner", "2004 Toyota 4 Runner")).toBe("same");
  });
});

describe("a name's short form, as the results write it", () => {
  const consoles = [
    "Sony PlayStation 5 PS5 Slim 1TB",
    "PlayStation 5 PS5 Disc Edition",
    "Sony PS5 PlayStation 5 Digital",
    "Sony PlayStation 5 Slim",
    "Sony PlayStation 5 Console",
  ];
  test("is learned from titles that give both, whichever was searched", () => {
    const ps5 = { long: ["playstation"], short: "ps", number: "5" };
    for (const query of ["playstation 5", "sony playstation ps5", "ps5"])
      expect(shortNameSearched(query, consoles)).toEqual(ps5);
    // Of two spellings, the one most titles have, whichever comes first.
    const spelled = ["Sony Play Station 5 PS5", ...consoles];
    expect(shortNameSearched("ps5", spelled)).toEqual(ps5);
    // The search's own spelling is kept.
    expect(shortNameSearched("play station 5", consoles)).toEqual({
      ...ps5,
      long: ["play", "station"],
    });
    const phones = Array.from({ length: 5 }, () => "Bose Quiet Comfort 35 QC35 II");
    expect(shortNameSearched("bose quietcomfort 35", phones)).toEqual({
      long: ["quietcomfort"],
      short: "qc",
      number: "35",
    });
  });
  test("not from a few titles, another number, or a code of something else", () => {
    expect(shortNameSearched("playstation 5", consoles.slice(1))).toBeNull();
    expect(shortNameSearched("playstation 4", consoles)).toBeNull();
    const drones = Array.from({ length: 30 }, () => "DJI Mavic 3 drone");
    expect(shortNameSearched("dji mavic 3", [...drones, "DJI Mavic 3 M3 Pro"])).toBeNull();
    const phones = Array.from({ length: 5 }, () => "Samsung Galaxy S24 Ultra");
    expect(shortNameSearched("galaxy s24", phones)).toBeNull();
  });
  test("a title that gives one is read with both", () => {
    const name = shortNameSearched("playstation 5", consoles);
    const read = (title: string) => withShortName(title, name);
    for (const title of ["PS5 Disc Edition", "Brand New PS5 Disc Slim 1TB", "Sony PS 5 Slim"]) {
      expect(modelMismatch("playstation 5", title)).toEqual({ kind: "name", name: "playstation" });
      expect([title, modelMismatch("playstation 5", read(title))]).toEqual([title, null]);
      expect(titleSimilarity("playstation 5", read(title))).toBe(1);
    }
    expect(modelCheck("ps5", read("Sony PlayStation 5 Slim"))).toEqual({
      mismatch: null,
      unstated: { model: false, size: false },
    });
    // What's for one is still for one, another number is still another, and both stay as they are.
    expect(forTheSearched("playstation 5", read("Charging dock for PS5 controller"))).toBe(
      "playstation",
    );
    expect(read("Sony PS4 Slim")).toBe("Sony PS4 Slim");
    expect(read(consoles[0] as string)).toBe(consoles[0] as string);
    // Its version stays after the number.
    const qc = { long: ["quietcomfort"], short: "qc", number: "35" };
    expect(modelMismatch("quietcomfort 35 ii", withShortName("Bose QC35 II", qc))).toBeNull();
    // Another number the short form gives beside the full name is the name's.
    expect(modelMismatch("quietcomfort 35", withShortName("Bose QuietComfort QC 45", qc))).toEqual({
      kind: "number",
    });
    expect(modelMismatch("playstation 5", read("Sony PlayStation PS4 Slim"))).toEqual({
      kind: "number",
    });
    for (const title of ["PlayStation 4 or 5 controller", "PlayStation 3, 4, 5 headset"])
      expect([title, modelMismatch("playstation 5", read(title))]).toEqual([title, null]);
  });
  test("a search by the short form is read with the full name", () => {
    const name = shortNameSearched("ps5", consoles);
    expect(withFullName("ps5", name)).toBe("playstation 5");
    expect(withFullName("sony playstation ps5 slim", name)).toBe("sony playstation 5 slim");
    expect(withFullName("playstation 5", name)).toBe("playstation 5");
    expect(withFullName("ps5", null)).toBe("ps5");
  });
});

describe("a number that only counts something", () => {
  test("isn't the model when the name has its own", () => {
    for (const title of [
      "PlayStation 4 + 2 Controllers + 5 Games",
      "Sony PlayStation 4 Slim Console Bundle w/ Controller & 5 Games",
    ])
      expect([title, modelMismatch("playstation 5", title)]).toEqual([title, { kind: "number" }]);
    expect(modelMismatch("dji mavic 3", "DJI Mavic 2 Drone w/ Remote, 3 Batteries")).toEqual({
      kind: "number",
    });
    // A list of models, or one named again.
    for (const [query, title] of [
      ["iphone 15", "Case for iPhone 18 Pro Max 17 16 15 14 13 Plus"],
      ["iphone 15", "Magnetic Case For iPhone 14 15 Cases"],
      ["fitbit charge 5", "Bands for Fitbit Charge 6/ Charge 5 Bands"],
      ["playstation 5", "Sony PlayStation  5 Digital, 2 Controllers"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, null]);
  });
  test("or when it's far from the name", () => {
    const notStated = { mismatch: null, unstated: { model: true, size: false } };
    for (const [query, title] of [
      ["dji mavic 3", "DJI Mavic Pro 4K Drone Fly More Combo 3 Batteries Case"],
      ["nintendo switch 2", "Nintendo Switch Console Neon Blue Joy-Con Grip, 2 Games"],
    ] as const)
      expect([title, modelCheck(query, title)]).toEqual([title, notStated]);
    // Near the name it may be the model.
    for (const [query, title] of [
      ["jordan 4", "Air Jordan Retro 4 Shoes Size 10"],
      ["dji mavic 3", "DJI Mavic 3 Drone Fly More Combo 3 Batteries"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, null]);
  });
  test("nor a later one, when the name is numbered in Roman numerals", () => {
    for (const [query, title] of [
      ["rocky 2 dvd", "Rocky IV (Blu-ray/DVD, 2010, 2-Disc Set) BRAND NEW"],
      ["rocky 2 dvd", "Sylvester Stallone Rocky III / Rocky IV (2 DVD Set)"],
      ["rocky 2 dvd", "ROCKY III  IV 2 Movies DVD"],
      ["diablo 4", "Diablo III Eternal Collection - PlayStation 4"],
      ["final fantasy 7", "Final Fantasy III 3 Trading Arts Mini Figure FULL SET 7"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
    for (const [query, title] of [
      ["rocky 2 dvd", "Rocky I/II/III DVD"],
      ["rocky 2 dvd", "Rocky III and Rocky II"],
      ["final fantasy 7", "Final Fantasy XVI 16 + VII 7 Crisis Core"],
      ["final fantasy 7", "Final Fantasy VIII and Final Fantasy 7"],
      ["diablo 4", "Diablo IV - PlayStation 5"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, null]);
  });
  test("nor how many or which size, when the name has its own number", () => {
    for (const [query, title] of [
      ["spider-man 2", "Spider-Man 3 Blu Ray 2-Disc w/ Slipcover"],
      ["rocky 2 dvd", "Rocky 4 DVD Buy 2 Save 45%"],
      ["star wars episode 5", "Star Wars Episode 1 Action Figures Lot of 5"],
      ["air jordan 11", "Air Jordan 5 Retro Black Men's Size 11"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
    for (const [query, title] of [
      ["spider-man 2", "Spider-Man 1 and Spider-Man 2 Blu Ray 2-Disc"],
      ["air jordan 11", "Air Jordan 11 Retro Size 11"],
      ["iphone 15 case", "Case for iPhone 13 Pro 14 15-Pro"],
      ["rocky 2 dvd", "Rocky DVD Buy 2 Save 45%"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, null]);
  });
  test("nor a set's discs or films, or a shoe's size", () => {
    for (const [query, title] of [
      ["rocky 2 dvd", "Rocky 4 2-Disc DVD Set"],
      ["air jordan 11", "Jordan Air Jordan 6 Retro White Men's Shoe US 11 EU 45"],
      ["air jordan 11", "Air Jordan 1 Mid Pink Volt - Women's 11 - No Box"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
    const notStated = { mismatch: null, unstated: { model: true, size: false } };
    for (const [query, title] of [
      ["rocky 2 dvd", "Rocky 6-Film Collection DVD"],
      ["rocky 2 dvd", "Rocky Anniversary DVD 2 Disc Set"],
      ["air jordan 11", "Men's Size 11 Air Jordan"],
      ["air jordan 11", "Air Jordan Retro Size 11"],
    ] as const)
      expect([title, modelCheck(query, title)]).toEqual([title, notStated]);
    for (const [query, title] of [
      ["rocky 2 dvd", "Rocky 1 and 2 Movie Collection Set DVD"],
      ["iphone 14 case", "iPhone 13 14 15 Case"],
      ["air jordan 11", "Air Jordan 11 Retro Men's US 11"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, null]);
  });
  test("nor is another word's own, as the results teach", () => {
    const games = [
      "Grand Theft Auto V - PlayStation 5",
      "Grand Theft Auto V PlayStation 4",
      "Grand Theft Auto 5 Playstation 5",
      "Grand Theft Auto VI - PlayStation 5",
      "Grand Theft Auto V Premium Edition PlayStation 4",
    ];
    const search = readSearch("grand theft auto 5", games);
    expect([...search.numbered]).toEqual(["playstation"]);
    const says = (title: string) => checkTitle(search, title);
    for (const title of [
      "Grand Theft Auto 6 - Playstation 5",
      "PS 5 Grand Theft Auto 6 -Sealed",
      "Grand Theft Auto IV Playstation 5",
    ])
      expect([title, says(title).mismatch]).toEqual([title, { kind: "number" }]);
    expect(says("Grand Theft Auto San Andreas PlayStation 5")).toEqual({
      mismatch: null,
      unstated: { model: true, size: false },
    });
    for (const title of [...games.slice(0, 3), "Grand Theft Auto GTA V - Sony PlayStation 5"])
      expect([title, says(title).mismatch]).toEqual([title, null]);
    // From a few titles nothing is learned, nor from a word that often has none.
    expect(readSearch("grand theft auto 5", games.slice(1)).numbered.size).toBe(0);
    const plain = [...games, "Grand Theft Auto V PlayStation Hits"];
    expect(readSearch("grand theft auto 5", plain).numbered.size).toBe(0);
    expect(readSearch("rtx 4070", games).numbered.size).toBe(0);
  });
  test("nor is how long shipping or a warranty takes", () => {
    expect(modelMismatch("airpods pro 2", "AirPods Pro 3 with 2 Day Shipping")).toEqual({
      kind: "number",
    });
    expect(modelMismatch("airpods pro 2", "AirPods Pro 2, 2 year warranty")).toBeNull();
  });
  test("nor is a price", () => {
    expect(modelCheck("playstation 5", "Klonoa sonic game playstation $5 each")).toEqual({
      mismatch: null,
      unstated: { model: true, size: false },
    });
  });
});

describe("a size in a search without its unit", () => {
  const laptops = ["M1", "M2", "2017", "2019", "2020", "i5"].map((x) => `MacBook Air 13" ${x}`);
  const monitors = ["LG", "Dell", "Acer", "Asus", "HP"].map((x) => `${x} 27" Monitor`);
  test("gets the unit its results give it", () => {
    expect(withUnits("macbook air 13", laptops)).toBe("macbook air 13in");
    expect(withUnits("Monitor 27 curved", monitors)).toBe("Monitor 27in curved");
    expect(withUnits("monitor 27", monitors.slice(1))).toBe("monitor 27");
    expect(withUnits("monitor 27", [])).toBe("monitor 27");
  });
  test("but a model number and a part number stay as they are", () => {
    const cameras = ["Black", "White", "Combo", "Bundle", "New"].map(
      (x) => `GoPro Hero 12 ${x} 27MP, 12MP mode`,
    );
    expect(withUnits("gopro hero 12", cameras)).toBe("gopro hero 12");
    const packs = ["A", "B", "C", "D", "E"].map((x) => `Battery 48-11-1850 ${x} 11" 48mm`);
    expect(withUnits("battery 48-11-1850", packs)).toBe("battery 48-11-1850");
  });
  test("matches that size and tells the others apart", () => {
    const air = readSearch("macbook air 13", laptops);
    const same = { mismatch: null, unstated: { model: false, size: false } };
    for (const title of [
      'Apple MacBook Air 13" M2 256GB',
      "Apple MacBook Air 13.3-inch 2017",
      "13 Inch MacBook Air A2179",
      "MacBook Air 13 M3 512GB",
    ])
      expect([title, checkTitle(air, title)]).toEqual([title, same]);
    for (const title of ['MacBook Air 11" i5', 'MacBook Air 15" M3 13 hours battery'])
      expect([title, checkTitle(air, title).mismatch?.kind]).toEqual([title, "size"]);
    expect(checkTitle(air, "Apple MacBook Air silver")).toEqual({
      mismatch: null,
      unstated: { model: false, size: true },
    });
    const ten = readSearch("ipad 10", ["iPad 10 64GB", "iPad 10th Gen", 'iPad 9 10.2"']);
    expect(checkTitle(ten, 'Apple iPad 9 10.2" 64GB').mismatch).toEqual({ kind: "number" });
    // Small sizes aren't rounded.
    expect(modelMismatch('angle grinder 5"', 'Angle Grinder 4.5"')?.kind).toBe("size");
  });
});

describe("a size as a fraction", () => {
  const says = (query: string, title: string) => modelCheck(query, title);
  const same = { mismatch: null, unstated: { model: false, size: false } };
  test("is stated by the same one, however it's written", () => {
    for (const [query, title] of [
      ["1/2 impact wrench", 'Milwaukee 1/2" Impact Wrench'],
      ["1/2 impact wrench", "Impact Wrench 1/2-inch Drive"],
      ["1/2 impact wrench", "\u00bd Impact Wrench"],
      ["1/2 impact wrench", 'Impact Wrench Set 1/4"/3/8"/1/2"'],
      ["1/2 impact wrench", "0.5 inch Impact Wrench"],
      ["1/2 impact wrench", 'M18 2 1/2" Impact Wrench'],
      ["1-1/4 hole saw", '1-1/4" Hole Saw'],
      ["1-1/4 hole saw", "Hole Saw 1 1/4 in"],
    ] as const)
      expect([title, says(query, title)]).toEqual([title, same]);
  });
  test("and another one is another size", () => {
    for (const [query, title, size, other] of [
      ["1/2 impact wrench", 'Makita 3/8" Impact Wrench', "1/2", "3/8"],
      ["1/4 router bit", '1-1/4" Router Bit', "1/4", "1 1/4"],
      ["1-1/4 hole saw", '1/4" Hole Saw', "1 1/4", "1/4"],
    ] as const)
      expect([title, says(query, title).mismatch]).toEqual([title, { kind: "size", size, other }]);
    // None, a date and a share aren't sizes.
    for (const title of ["Cordless Impact Wrench", "Impact Wrench 9/10", "Impact Wrench 24/7"])
      expect([title, says("1/2 impact wrench", title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: true } },
      ]);
  });
});

describe("a size of clothes in a search", () => {
  const says = (title: string) => modelCheck("nike dunk low size 10", title);
  test("is stated with a word for it, in a range or a list, or alone", () => {
    for (const title of [
      "Size 10 - Nike Dunk Low Panda",
      "Nike Dunk Low Panda Men's 10",
      "Nike Dunk Low Sz: US 10",
      "Nike Dunk Low Mens US Size 7-12",
      "Nike Dunk Low Size 9, 10, 11",
      "Nike Dunk Low Size 10M",
      "Nike Dunk Low Panda 10",
    ])
      expect([title, says(title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
  });
  test("and another one is another size", () => {
    for (const [title, other] of [
      ["Nike Dunk Low Size 11", "11"],
      ["Nike Dunk Low Men's 9.5", "9.5"],
      ["Nike Dunk Low Toddler Size 10C", "10C"],
      ["Nike Dunk Low 10 Colors Size 8", "8"],
    ] as const)
      expect([title, says(title).mismatch]).toEqual([title, { kind: "size", size: "10", other }]);
    expect(says("Nike Dunk Low Retro White").unstated).toEqual({ model: false, size: true });
  });
});

describe("sizes that share a unit", () => {
  test("each has it", () => {
    const says = (title: string) => modelCheck("iphone 14 pro 256gb", title);
    const same = { mismatch: null, unstated: { model: false, size: false } };
    expect(says("iPhone 14 Pro 128/256/512GB")).toEqual(same);
    expect(says("iPhone 14 Pro 128/512GB").mismatch?.kind).toBe("size");
  });
});

describe("a year in a search", () => {
  test("is in a range of years", () => {
    const notStated = { mismatch: null, unstated: { model: true, size: false } };
    const same = { mismatch: null, unstated: { model: false, size: false } };
    const says = (title: string) => modelCheck("toyota tacoma 2015", title);
    for (const title of [
      "Toyota Tacoma 2005-2015 grille",
      "2012 - 2018 Toyota Tacoma grille",
      "Toyota Tacoma 05-15 grille",
      "Toyota Tacoma 2014-17 grille",
    ])
      expect([title, says(title)]).toEqual([title, same]);
    for (const title of ["Toyota Tacoma 2016-2023 grille", "Toyota Tacoma 2012 grille"])
      expect([title, says(title)]).toEqual([title, notStated]);
  });
});

describe("a size among many", () => {
  const ranges = [
    "TV Wall Mount for 32-70 Inch TVs",
    'Tilting TV Wall Mount 37" to 75" Black',
    "TV Wall Mount for 32 42 50 55 65 70 inch TVs",
    "Slim TV Wall Mount for 42-100 inch TV",
    "TV Wall Mount for 40 50 55 60 65 75 inch",
  ];
  test("teaches that the search's number is a size", () => {
    expect(withUnits("tv wall mount 65", ranges)).toBe("tv wall mount 65in");
    // Models before a size, and lenses that zoom.
    const models = ["12", "13", "14", "11", "16"].map((x) => `iPhone ${x} 15 6.1 inch Case`);
    expect(withUnits("iphone 15 case", models)).toBe("iphone 15 case");
    const zooms = ["Canon", "Nikon", "Sony", "Sigma", "Tamron"].map((x) => `${x} 35-70mm Lens`);
    expect(withUnits("lens 35", zooms)).toBe("lens 35");
  });
  test("is that size, and a range or list without it another", () => {
    const search = readSearch("tv wall mount 65", ranges);
    for (const title of ranges)
      expect([title, checkTitle(search, title).mismatch]).toEqual([title, null]);
    for (const title of [
      "Full Motion TV Wall Mount for 32-55 inch TVs",
      "TV Wall Mount 26 32 40 42 46 50 55 inch",
    ])
      expect([title, checkTitle(search, title).mismatch?.kind]).toEqual([title, "size"]);
    expect(modelMismatch("macbook pro 14 inch case", "Case for MacBook Pro 13 14 16 inch")).toBe(
      null,
    );
    expect(modelMismatch("35mm lens", "Nikkor 35-70mm Zoom Lens")?.kind).toBe("size");
  });
});

describe("a name of two words", () => {
  const apple = ["M1", "M2", "M3", "M4", "2021"].map((x) => `Apple MacBook Pro 14" ${x}`);
  const pro = readSearch("macbook pro 14", apple);
  test("isn't another model's edition with the second word", () => {
    for (const title of [
      "iPhone 12 13 14 15 16 17 18 pro max",
      "Apple iPhone 14 Pro 256GB",
      "iPhone 15pro max 14",
    ])
      expect([title, checkTitle(pro, title).mismatch]).toEqual([
        title,
        { kind: "name", name: "macbook" },
      ]);
    for (const title of ['Apple Pro 14" laptop M1', "MacBook 14 Pro", 'Mac Book Pro 14"'])
      expect([title, checkTitle(pro, title).mismatch]).toEqual([title, null]);
  });
  test("but a maker may be left out", () => {
    const drones = ["Pro", "Classic", "Cine", "Combo", "New"].map((x) => `DJI Mavic 3 ${x}`);
    const mavic = readSearch("dji mavic 3", drones);
    expect(checkTitle(mavic, "2 Mavic batteries").mismatch).toBeNull();
    expect(checkTitle(readSearch("macbook pro 14", []), "iPhone 14 Pro").mismatch).toBeNull();
  });
});

describe("a name in the plural", () => {
  test("is the name", () => {
    for (const [query, title] of [
      ["monitor 27in", '2 Acer 27" LED Monitors'],
      ["monitors 27in", 'Acer 27" LED Monitor'],
      ["airpods 4", "Apple AirPod 4 left"],
    ] as const) {
      expect([title, modelCheck(query, title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
      expect([title, titleSimilarity(query.replace("in", ""), title)]).toEqual([title, 1]);
    }
    expect(forTheSearched("camera", "Strap for cameras")).toBe("cameras");
  });
  test("and a number right before it is how many, or whose size", () => {
    const notStated = { mismatch: null, unstated: { model: true, size: false } };
    expect(modelCheck("jordan 4", "Kids size 4 Jordans")).toEqual(notStated);
    expect(modelCheck("jordan 4", "Air Jordans 4 retro").unstated.model).toBe(false);
    // Past a dozen it's no count, and before one of them it isn't either.
    for (const title of ["Dell 27 Monitors", "AOC 27 Monitor"])
      expect([title, modelCheck("monitors 27", title).unstated.model]).toEqual([title, false]);
  });
});

describe("a word that only says a number follows", () => {
  test("may be written another way, or left out", () => {
    for (const [query, title] of [
      ["the last of us part 2", "The Last Of Us 2 PS4"],
      ["the last of us part 2", "The Last of Us II"],
      ["the last of us part 2", "The Last of Us Pt. 2"],
      ["kill bill volume 2", "Kill Bill Vol. 2 (DVD, 2004)"],
      ["kill bill volume 2", "Kill Bill Vol.1 &2 Blu-ray"],
      ["kill bill vol 2", "Kill Bill: Volume II"],
      ["guardians of the galaxy vol 2", "Guardians of the Galaxy 2 Blu-ray"],
      ["the office season 3 dvd", "The Office Seasons 1-5 DVD"],
      ["star wars episode 5", "Star Wars Ep. V"],
      ["apple watch series 9", "Apple Watch 9 45mm GPS"],
    ] as const)
      expect([title, modelCheck(query, title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
  });
  test("but another number is another one", () => {
    for (const [query, title] of [
      ["kill bill volume 2", "Kill Bill Vol. 1 (DVD, 2004)"],
      ["the last of us part 2", "The Last of Us 1 PS5"],
      ["star wars episode 5", "Star Wars Ep 1 Phantom Menace"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
  });
  test("nor is it another product's number, or none", () => {
    for (const [query, title, name] of [
      ["apple watch series 9", "Samsung Galaxy Watch 9", "series"],
      ["apple watch series 9", "Apple Watch Ultra 2", "series"],
      ["the last of us part 2", "The Last of Us Remastered PS4", "part"],
      // "Ultra" is a name, not a word for a number.
      ["apple watch ultra 2", "Apple Watch 2 42mm", "ultra"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "name", name }]);
  });
});

describe("a number a title gives in words or by its place", () => {
  test("is that season's or volume's", () => {
    for (const [query, title] of [
      ["breaking bad season 2 dvd", "Breaking Bad: The Complete Second Season (4 DVDs)"],
      ["breaking bad season 2 dvd", "Breaking Bad 2nd Season DVD"],
      ["breaking bad season 2 dvd", "Breaking Bad First & Second Season DVD"],
      ["breaking bad season 2 dvd", "Breaking Bad Seasons 1-3 DVD"],
      ["kill bill volume 2", "Kill Bill Volume Two"],
      ["kill bill volume 2", "Kill Bill Vol 1 and 2 DVD 2012 2-DVD Lot"],
    ] as const)
      expect([title, modelCheck(query, title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
    for (const [query, title] of [
      ["breaking bad season 2 dvd", "Breaking Bad (DVD) Fourth Season 4 Disc 2"],
      ["breaking bad season 2 dvd", "Breaking Bad: The Complete Third Season (2 DVD Set)"],
      ["kill bill volume 2", "Kill Bill DVD Volume 1  2-Disc Set"],
      ["kill bill volume 2", "Kill Bill Volume One"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
  });
});

describe("a generation", () => {
  test("right after the name is its number", () => {
    for (const [query, title] of [
      ["airpods 4", "Apple AirPods 4th Generation"],
      ["airpods 4", "Apple AirPods (4th Gen)"],
      ["airpods pro 2", "AirPods Pro Gen 2 USB-C"],
      ["kindle paperwhite 11", "Kindle Paperwhite 11th Gen 8GB"],
      ["ipad 9th gen", "Apple iPad 9 64GB"],
      ["ipad 9th generation", "Apple iPad 9th gen"],
      ["ipad 9", "9th Gen iPad 64GB"],
      ["kindle paperwhite 11", "11th Gen Kindle Paperwhite"],
      ["kindle paperwhite 11", "Kindle Paperwhite 2022 11th Gen 8GB"],
      ["ipad 9th gen", 'Apple iPad 10.2" 9th Gen, 64GB'],
      ["airpods pro 2", "Case for AirPods Pro 3rd/2nd/1st Generation"],
      ["echo dot 4", "Stand for Echo Dot 4th and 5th Gen"],
      ["airpods pro 2", "AirPods Pro 2nd left"],
    ] as const) {
      expect([title, modelCheck(query, title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
    }
    expect(titleSimilarity("airpods 4", "Apple AirPods 4th Generation")).toBe(1);
    for (const [query, title] of [
      ["airpods pro 2", "Apple AirPods Pro 3rd Wireless"],
      ["kindle paperwhite 11", "Kindle Paperwhite 2018 10th Gen"],
      ["ipad 9th gen", 'Apple iPad 10.9" 10th Gen (2022)'],
      ["airpods 4", "Apple AirPods 3rd Generation"],
      ["kindle paperwhite 11", "Kindle Paperwhite 10th Gen"],
      ["surface pro 11", "Surface Pro 7 i7 11th Gen"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
  });
  test("or after its size without a unit", () => {
    expect(modelCheck("ipad 9th gen", "Apple iPad 10.2 9th Gen 256GB")).toEqual({
      mismatch: null,
      unstated: { model: false, size: false },
    });
    expect(modelMismatch("ipad 9th gen", "Apple iPad 10.9 10th Gen")).toEqual({ kind: "number" });
  });
  test("elsewhere it may be another part's, and beside a size it's no model", () => {
    const notStated = { mismatch: null, unstated: { model: true, size: false } };
    expect(modelCheck("surface pro 11", "Surface Pro i7 11th Gen")).toEqual(notStated);
    expect(modelCheck("ipad 3", "3rd Gen iPad Pro")).toEqual(notStated);
    expect(modelCheck("airpods pro 2", "AirPods Pro 3rd party case")).toEqual(notStated);
    expect(modelCheck("harry potter 1", "Harry Potter 20th Anniversary")).toEqual(notStated);
    const sizes = ["1st", "2nd", "4th", "M4", "M2"].map((x) => `iPad Pro 11" ${x}`);
    expect(checkTitle(readSearch("ipad pro 11", sizes), "iPad Pro 3rd Gen 256GB")).toEqual({
      mismatch: null,
      unstated: { model: false, size: true },
    });
  });
});

describe("a Roman numeral after the name", () => {
  test("is its number", () => {
    for (const [query, title] of [
      ["final fantasy 7", "Final Fantasy VII Remake PS5"],
      ["the last of us part 2", "The Last of Us Part II Remastered"],
      ["rocky 2 dvd", "ROCKY Triple Pack Rocky I/II/III DVD"],
      ["air jordan 11", "Nike Air Jordan XI Retro"],
      ["final fantasy 10", "Final Fantasy X HD"],
      ["star wars episode 5", "Star Wars Episodes IV-VI box set"],
    ] as const)
      expect([title, modelCheck(query, title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
    expect(titleSimilarity("final fantasy 7", "Final Fantasy VII")).toBe(1);
    for (const [query, title] of [
      ["rocky 2 dvd", "Rocky III DVD"],
      ["star wars episode 5", "Star Wars Episode IV A New Hope"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
  });
  test("but an I or X on its own is only when it was searched for", () => {
    const notStated = { mismatch: null, unstated: { model: true, size: false } };
    expect(modelCheck("jordan 4", "Air Jordan X Off-White")).toEqual(notStated);
    expect(modelCheck("iphone 15", "iPhone I'm selling")).toEqual(notStated);
  });
});

describe("a size on a letter or two", () => {
  test("is a size", () => {
    const says = (title: string) => modelCheck("canon 50mm lens", title);
    const same = { mismatch: null, unstated: { model: false, size: false } };
    expect(says("Canon RF50mm f/1.8 STM Lens")).toEqual(same);
    expect(says("Canon RF35mm f/1.8 Lens").mismatch).toEqual({
      kind: "size",
      size: "50mm",
      other: "35mm",
    });
  });
});

describe("a range with the number searched for in it", () => {
  test("has that model or size", () => {
    for (const [query, title] of [
      ["iphone 15", "Rugged iPhone 13-16 Pro Max Case"],
      ["iphone 15", "Case for iPhone 13 to iPhone 16"],
      ["galaxy s24", "Galaxy S21-S25 case"],
      ["tv 65in", '32" to 75" Inch TV frame'],
      ["tv 65in", "TV mount 32-75 inch"],
      ["monitor 27in", 'Monitor arm 27-32"'],
      ["tv wall mount 65", "TV Wall Mount for 42-100 Inch TV"],
      ["tv 65in", 'TV mount FOR 30- 70" TV'],
      ["tv 65in", "TV mount 32-65\u2033, 37.4\u201d arm"],
      ["macbook 13in", "Bag for 15 14 13 11 inch MacBook"],
    ] as const)
      expect([title, modelCheck(query, title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
    for (const [query, title, kind] of [
      ["iphone 15", "iPhone 12-14 case", "number"],
      ["playstation 5", "PlayStation 4 - 10 Games", "number"],
      ["iphone 5", "iPhone 4 - 16GB", "number"],
      ["tv 65in", 'TV mount 32-55"', "size"],
      ["canon 50mm lens", "Canon 24-70mm lens", "size"],
    ] as const)
      expect([title, modelMismatch(query, title)?.kind]).toEqual([title, kind]);
  });
});

describe("a short model number with a letter after it", () => {
  test("is another model, unless it's the letter of a word", () => {
    expect(modelMismatch("canon eos r6", "Canon EOS R5C body")).toEqual({ kind: "number" });
    expect(modelMismatch("garmin 255", "Garmin nuvi 255W GPS")).toEqual({ kind: "number" });
    expect(modelMismatch("garmin fenix 8", "Garmin Fenix 8 w/ box")).toBeNull();
    expect(modelMismatch("garmin fenix 8", "Garmin Fenix 7 w/ box")).toEqual({ kind: "number" });
    expect(modelMismatch("grand theft auto 5", "Grand Theft Auto 5 V Xbox One")).toBeNull();
    expect(modelMismatch("jordan 4", 'Jordan 4 "Black Cat" Retro')).toBeNull();
  });
});

describe("isBoxOnly", () => {
  test("a title of the box and nothing else", () => {
    for (const title of [
      "iPhone 15 Pro BOX ONLY",
      "Console Bundle BOX ONLY NO CONSOLE",
      "*Lot of 5* Phone *Empty Boxes*",
      "Sneaker 350 V2 Empty Shoe Box Only Plain",
      "EMPTY BOX tablet pro",
      "iPhone 15 Plus BOX ONLY",
    ])
      expect([title, isBoxOnly(title)]).toEqual([title, true]);
    for (const title of [
      "New in box only used once",
      "Console with box only, no manual",
      "Game + box only",
      "Xbox only",
      "Tool box only $50",
      "Phone in original box",
      "Phone and empty box",
    ])
      expect([title, isBoxOnly(title)]).toEqual([title, false]);
  });
  test("a search for a box is offered one for the item too", () => {
    for (const title of [
      "Original Box for Apple iPhone 15 Pro",
      "iPhone 15 Box Only",
      "Original BOX ONLY for a Apple iPhone 15 w/ Manual",
    ])
      expect([title, offersBox(title)]).toEqual([title, true]);
    for (const title of ["Case for iPhone 15 in box", "iPhone 15 in box"])
      expect([title, offersBox(title)]).toEqual([title, false]);
  });
});

describe("a model number with the next word written onto it", () => {
  test("is that number and the word", () => {
    for (const [query, title, other] of [
      ["iphone 15", "iPhone 15pro max silver", "iPhone 14pro max silver"],
      ["iphone 15", "iphone15pro max", "iphone14pro max"],
      ["galaxy s23", "Samsung Galaxy S23ultra", "Samsung Galaxy S22ultra"],
      ["gopro hero 12", "GoPro Hero12black", "GoPro Hero11black"],
    ] as const) {
      expect([title, modelCheck(query, title)]).toEqual([
        title,
        { mismatch: null, unstated: { model: false, size: false } },
      ]);
      expect([other, modelMismatch(query, other)]).toEqual([other, { kind: "number" }]);
      expect(titleSimilarity(query, title)).toBe(1);
    }
    expect(isModelTokenMismatch("iphone 15pro", "iPhone 15 Pro 128GB")).toBe(false);
  });
  test("a letter or two, or a numeral, is still another model", () => {
    for (const [query, title] of [
      ["iphone 15", "iPhone 15e"],
      ["rtx 3080", "RTX 3080ti"],
      ["sony a7", "Sony A7Riii"],
      ["iphone 15", "iPhone 18 Pro Max"],
    ] as const)
      expect([title, modelMismatch(query, title)]).toEqual([title, { kind: "number" }]);
  });
});

describe("a model code of letters and several digits, compared whole", () => {
  const says = (query: string, title: string) => {
    const c = modelCheck(query, title);
    return c.mismatch?.kind ?? (c.unstated.model ? "not stated" : "same");
  };
  const all = (query: string, titles: string[], is: string) => {
    for (const title of titles)
      expect([query, title, says(query, title)]).toEqual([query, title, is]);
  };

  test("is the same however it's written, and in any colour, kit or region", () => {
    all(
      "sony wh-1000xm5",
      [
        "Sony WH1000XM5 Wireless Headphones - Black",
        "SONY WH1000XM5/B Noise Canceling Headphones",
        "Sony WH\u20111000XM5 Headphones",
        "Sony WH 1000XM5",
        "Sony 1000XM5 headphones",
        "Sony WH-1000XM5SA Wireless Headphones",
        "Sony WF-1000XM5 earbuds and WH-1000XM5 headphones",
        "Sony WH-1000 XM5 Headphones",
        "Sony WH1000 XM5",
      ],
      "same",
    );
    all("sony wh1000xm5", ["Sony WH-1000XM5"], "same");
    all("sony wh 1000xm5", ["SONY WH1000XM5"], "same");
    all("dewalt dcd771", ["DEWALT DCD771C2 Drill Kit", "DeWalt DCD771B (Bare)", "DCD 771"], "same");
    all("dewalt dcd771c2", ["DeWalt DCD771 C2 Drill Kit", "20V Drill ONLY (DCD771) C2"], "same");
    all("kitchenaid ksm150", ["KitchenAid Artisan KSM150PSER Mixer"], "same");
    all("samsung un55tu7000", ["Samsung UN55TU7000FXZA 55 inch TV"], "same");
    // A digit in front of a maker's prefix is its region.
    all("kitchenaid ksm150", ["KitchenAid 5KSM150PSER Mixer", "Red Mixer 5KSM150 220V"], "same");
    all("lg oled55c3", ["LG OLED55C3PUA 55-Inch evo TV"], "same");
  });

  test("another number, other letters or another generation is another model", () => {
    all(
      "sony wh-1000xm5",
      [
        "New Sony WF-1000XM5 Earbuds Black",
        "Sony WF 1000XM5",
        "SONY WH1000XM6",
        "Sony WH-900N",
        "Sony WH-1000 XM4",
        "Sony WF-1000 XM5",
      ],
      "number",
    );
    all(
      "dewalt dcd771c2 drill",
      ["DeWalt DCD794 Atomic 20V Drill", "DeWalt DCD777 20V Drill (Bare Tool)", "DEWALT DCD799P1"],
      "number",
    );
    all("dewalt dcd771", ["DEWALT DCD794 20V MAX"], "number");
    all("kitchenaid ksm150", ["KitchenAid 5KSM175PSER Mixer"], "number");
    all("lg oled55c3", ["LG OLED55C2PUA TV", "LG OLED65C3PUA TV"], "number");
    all("samsung un55tu7000", ["Samsung UN55TU8000"], "number");
  });

  test("one left out, or without its version, isn't stated", () => {
    all(
      "dewalt dcd771c2 drill",
      ["DeWalt DCD771 20V Drill", "DEWALT 20V Drill Driver, DCB107 Charger", "DeWalt drill 2015"],
      "not stated",
    );
    all("dewalt dcd771", ["DEWALT 20V Max XR Compact Drill Driver"], "not stated");
    all("samsung sm-g998u", ["Samsung Galaxy S21 SM-G998U1"], "not stated");
  });

  test("a name and its number are judged as before: a letter after it can be another model", () => {
    all("fujifilm x100", ["Fujifilm X100F"], "number");
    all("fujifilm x100v", ["Fujifilm X100VI", "Fujifilm X100F"], "number");
    all("nikon d750", ["Nikon D7500", "Nikon D850"], "number");
    all("garmin forerunner255", ["Garmin Forerunner 255"], "same");
    all("garmin forerunner255", ["Garmin Fenix 8"], "name");
  });
});

describe("forTheSearched", () => {
  test("an item for what was searched", () => {
    expect(forTheSearched("garmin fenix 8", "Garmin quickfit 26mm band for fenix , epix ..")).toBe(
      "fenix",
    );
    expect(forTheSearched("canon r6", "Battery grip for the Canon R6")).toBe("canon");
    expect(forTheSearched("garmin fenix 8", "Charging dock compatible with Fenix 8")).toBe("fenix");
  });
  test("not when what follows \"for\" wasn't searched, or isn't a product", () => {
    expect(forTheSearched("garmin fenix 8", "Garmin Fenix 8 47mm, perfect for hiking")).toBeNull();
    expect(forTheSearched("garmin fenix 8", "Garmin Fenix 8 for sale")).toBeNull();
    expect(forTheSearched("garmin fenix 8", "Garmin Fenix 8 for parts, fenix 8 47mm")).toBeNull();
    expect(forTheSearched("garmin fenix 8", "Garmin Fenix 8 51mm Sapphire")).toBeNull();
  });
  test('not when "fit" says how it fits, or is part of the name', () => {
    for (const [query, title] of [
      ["mens jacket", "Mens Slim Fit Jacket Black"],
      ["dress shirt", "Regular Fit Dress Shirt 16"],
      ["sofa cover", "Stretch-Fit Sofa Cover"],
      ["nike jacket men", "Nike Mens Therma-FIT Puffer Jacket"],
      ["running shirt", "Nike Dri-FIT Running Shirt"],
      ["jacket no rips", "Zip Jacket Loose Fit - No Rips"],
      ["honda fit 2015", "Honda Fit 2015 EX"],
    ] as const)
      expect([title, forTheSearched(query, title)]).toEqual([title, null]);
    expect(forTheSearched("dyson v11", "Filter fit Dyson V11")).toBe("dyson");
    expect(forTheSearched("dyson v11", "Filter to fit Dyson V11")).toBe("dyson");
    expect(forTheSearched("honda fit 2015", "Floor mats for Honda Fit 2015")).toBe("honda");
  });
  test("not when it's for people, or a price", () => {
    expect(forTheSearched("nike jacket men", "Nike Windrunner Jacket for Men")).toBeNull();
    expect(forTheSearched("lego kids 10", "LEGO Set for Kids 10+")).toBeNull();
    expect(forTheSearched("blu-ray 10", "Blu-ray movies, 3 for $10")).toBeNull();
  });
  test("not when it's for a number of people, however it's written", () => {
    for (const title of [
      "Dome Tent for 6 People",
      "Dome tent for 4-6 people",
      "Dome tent for 4 to 6 persons",
      "Dome tent for up to 6 people",
      "Tent for 6 adults",
    ])
      expect([title, forTheSearched("6 person tent", title)]).toEqual([title, null]);
    // Still a model: a product's own number.
    expect(forTheSearched("iphone 15", "Clear Case for iPhone 15")).toBe("iphone");
    expect(forTheSearched("iphone 15", "Clear Case for 15 Pro")).toBe("15");
  });
  test("past the years of a model", () => {
    expect(
      forTheSearched("ford f150", "Headlights For 2009 2010 2011 2012 2013 Ford F-150 Pickup"),
    ).toBe("ford");
  });
  test('not when the title names the searched word before "for" too', () => {
    // Read as the classifier does: the item is the thing itself, said again for what it fits.
    expect(
      forTheSearched(
        "milwaukee m12 3.0",
        "Milwaukee M12 REDLITHIUM 3.0Ah Battery Pack for M12 tools",
      ),
    ).toBeNull();
    expect(forTheSearched("milwaukee m12 3.0", "Battery adapter for Milwaukee M12")).toBe(
      "milwaukee",
    );
  });
});

describe("how to get a thing, and what several cost", () => {
  const without = (title: string) => withoutPricesOrAges(title).replace(/\s+/g, " ").trim();
  test("say nothing of what it's for", () => {
    for (const [title, rest] of [
      ["King Mattress Available for pickup Tuesday 10/27/26", "King Mattress Tuesday 10/27/26"],
      ["Oak Desk for pickup only 90012", "Oak Desk only 90012"],
      ["Desk ready for pick up 6pm", "Desk 6pm"],
      ["Sofa for local pickup 12/4", "Sofa 12/4"],
      ["Two chairs $15 Each Or Both For 35", "Two chairs $15 Each Or"],
      ["Records 5 each, all for 40 obo", "Records 5 each, obo"],
    ] as const)
      expect([title, without(title)]).toEqual([title, rest]);
  });
  test("but a truck, a model and a size are what it's for", () => {
    for (const title of [
      "Tonneau Cover for Pickup Ford F150",
      "Cases $5 each for 15 Pro",
      "Lens caps, all for 50mm",
      "Bulbs, two for 9.5 inch lamp",
    ])
      expect(without(title)).toBe(title);
  });
});

describe("a number that says a size or how many", () => {
  const says = (query: string, title: string) => {
    const { mismatch, unstated } = checkTitle(readSearch(query, []), title);
    return mismatch?.kind ?? (unstated.model ? "not stated" : "match");
  };
  test("isn't the model", () => {
    for (const [query, title, said] of [
      ["air jordan 11", "Air Jordan 1 Low sizes 9, 10, 11", "number"],
      ["air jordan 11", "Air Jordan 1 Low Size US 7-12, 11", "number"],
      ["air jordan 11", "Air Jordan 3 Black Cement High Top Sneakers 11", "number"],
      ["air jordan 11", "Air Jordan Lift Off Black Infrared Men's US 11", "not stated"],
      ["iphone 15", "Apple iPhone 12 Phones Lot Unlocked Qty 15", "number"],
    ] as const)
      expect([title, says(query, title)]).toEqual([title, said]);
  });
  test("may be the model near the name, in a list, or joined to another", () => {
    for (const [query, title] of [
      ["air jordan 11", "Air Jordan Men's 11 Retro"],
      ["air jordan 11", "Air Jordan 4 Bred High Top and 11"],
      ["air jordan 11", "Air Jordan 4 Bred High Top + 11"],
      ["iphone 15", "Shockproof Case for iPhone 18 Pro Max 17 16 15"],
      ["iphone 15", "Case for iPhone 14 Pro Max Plus / 15"],
    ] as const)
      expect([title, says(query, title)]).toEqual([title, "match"]);
  });
});

describe("a model number with an s", () => {
  const colours = ["Black", "White", "Red", "Blue", "Green", "Grey", "Gold", "Pink"];
  const titles = (name: string) =>
    [1, 2, 3, 4, 5].flatMap((n) => colours.map((c) => `${name} ${n}00 ${c}`));
  test("is more than one of it, when few titles say so and none with a capital", () => {
    const few = [...titles("Air Jordan 11"), "Jordan 11s Concord Size 9"];
    expect(readSearch("air jordan 11", few).plural).toBe(true);
    expect(readSearch("jordan 11s", few).full).toBe("jordan 11");
    expect(readTitle(readSearch("air jordan 11", few), "Jordan 11s Bred")).toBe("Jordan 11 Bred");
  });
  test("is another model otherwise, and when there are too few titles to say", () => {
    const phones = titles("iPhone 6");
    expect(readSearch("iphone 6", [...phones, "Apple iPhone 6S 64GB"]).plural).toBe(false);
    const many = colours.map((c) => `Apple iPhone 6s ${c}`);
    expect(readSearch("iphone 6", [...phones, ...many]).plural).toBe(false);
    expect(readSearch("iphone 6", [...phones.slice(0, 20), "iPhone 6s"]).plural).toBe(false);
    // A shouted title says nothing.
    expect(readSearch("air jordan 11", [...titles("Air Jordan 11"), "JORDAN 11S"]).plural).toBe(
      true,
    );
  });
});

describe('forTheSearched after a bare "fit" or "compatible"', () => {
  test("a word of the item's own name isn't what it's for", () => {
    for (const title of [
      "Nike Therma Fit Jacket",
      "Nike Storm Fit Running Jacket - Mens Small",
      "Nike Therma Fit Hooded Full Zip Jacket",
    ])
      expect(forTheSearched("nike jacket men", title)).toBeNull();
    expect(
      forTheSearched("dyson v11 filter", "Dyson V11 V15 Compatible Washable Filter 3 Pack"),
    ).toBeNull();
  });
  test("a model number is, and so is any searched word when none comes before", () => {
    expect(forTheSearched("garmin fenix 8", "Garmin band fit Fenix 8")).toBe("8");
    expect(forTheSearched("dyson v11", "Dyson filter compatible V11")).toBe("v11");
    expect(forTheSearched("dyson v11", "Filter fit Dyson V11")).toBe("dyson");
    expect(forTheSearched("garmin fenix", "Garmin band compatible with Fenix")).toBe("fenix");
  });
  test('"fit" says what a part is for even when it was searched, with nothing searched before', () => {
    const q = "2015 honda fit";
    expect(forTheSearched(q, "Pair Fit 2015 2016 2017 Honda Fit Jazz Fog Lights")).toBe("honda");
    for (const title of ["2015 Honda Fit EX 4D", "Honda Fit 2015 LX", "2015 Fit EX Honda"])
      expect(forTheSearched(q, title)).toBeNull();
  });
});

describe("forTheSearched: the searched item, said the other way round", () => {
  test("a table for dining is a dining table", () => {
    expect(forTheSearched("dining table", "Oak Desk Table for dining, office, den")).toBeNull();
    expect(forTheSearched("gaming chair", "Chairs for gaming, set of 2")).toBeNull();
    expect(
      forTheSearched("cookware set", "Induction Compatible Stainless Steel Cookware Set"),
    ).toBeNull();
  });
  test("another item for it, or one for a model, is still an accessory", () => {
    expect(forTheSearched("dining table", "Four Chairs for Dining Table")).toBe("dining");
    expect(forTheSearched("bob double stroller", "Double Stroller Organizer for BOB")).toBe("bob");
    expect(forTheSearched("milwaukee m12 battery", "3.0Ah Battery for Milwaukee M12")).toBe("m12");
    expect(forTheSearched("ipad", "Smart Folio for iPad")).toBe("ipad");
  });
});

describe("forTheSearched: uses, ages and names", () => {
  test("a list of uses names no product", () => {
    for (const title of [
      '32" Square Oak Wood Folding Table Straight Edge for Cards, Games & Dining',
      "6 Ft Folding Plastic Table Perfect for Indoor Outdoor Dining Party Picnic",
    ])
      expect([title, forTheSearched("dining table", title)]).toEqual([title, null]);
    // It says the item again after "for", or nothing before it is the item.
    expect(forTheSearched("mountain bike", "Bike Seatpost for Mountain and Road Bike")).toBe(
      "mountain",
    );
    expect(forTheSearched("dining table", "Cloth for Patio, Kitchen, Dining")).toBe("dining");
    expect(forTheSearched("milwaukee battery", "Battery Charger for Milwaukee")).toBe("milwaukee");
  });

  test("a title that starts with it is for what was searched only when it says so", () => {
    expect(forTheSearched("iphone 15", "For iPhone 15 Clear Case")).toBe("iphone");
    expect(forTheSearched("dyson v11", "For the Dyson V11 Filter")).toBe("dyson");
    expect(
      forTheSearched("board game", "For the Gods! Factory Sealed Family Board Game Night"),
    ).toBeNull();
  });

  test("nor is it for an age", () => {
    expect(forTheSearched("lego 14", "Flower Bouquet Set for 14+ Block")).toBeNull();
    expect(forTheSearched("bike 12", "Girls Bike for ages 12+")).toBeNull();
  });
});

describe('a search with its own "for"', () => {
  const offers = (query: string, title: string) =>
    offersThing(title, thingsSearchedFor(query, [title]), query);
  test('says what it\'s for: the word before "for", however few titles come back', () => {
    expect([...thingsSearchedFor("case for iphone 15", [])]).toEqual(["case"]);
    expect(offers("case for iphone 15", "Clear Case for Apple iPhone 15")).toBe(true);
    expect(offers("cases 2 pack for iphone 15", "For iPhone 15 Clear Case")).toBe(true);
    expect(offers("case for iphone 15", "Screen protector for iPhone 15")).toBe(false);
    expect(offers("batteries for milwaukee m12", "3.0Ah Battery for Milwaukee M12")).toBe(true);
    expect(offers("boxes for brand x 200", "Box for Brand X 200")).toBe(true);
  });
  test("or how a name starts", () => {
    for (const title of [
      "need for speed carbon ps3",
      "Need for Speed Hot Pursuit 2",
      "PS2 Need For Speed Underground 2",
    ])
      expect([title, offers("need for speed", title)]).toEqual([title, true]);
    expect(offers("need for speed", "Steering wheel for Need for Speed PS3")).toBe(false);
  });
  test("or how it starts: then any of its words is what's searched for", () => {
    for (const title of [
      "For Honor PS4",
      "For Honor - PlayStation 4",
      // Whatever comes before it, when the title has every word.
      "Ubisoft For Honor PS4 NTSC-U/C 2017 Action & Adventure Video Game",
      "SONY PS4 FOR HONOR (EPJ033395)",
      "FREE SHIPPING!!! For Honor (Sony PlayStation 4, 2017)",
    ])
      expect([title, offers("for honor ps4", title)]).toEqual([title, true]);
    expect(offers("for honor ps4", "Controller skin for PS4")).toBe(false);
    expect(offers("for iphone 15 case", "Clear Case for iPhone 15")).toBe(true);
    expect(offers("for iphone 15 case", "Screen protector for iPhone 15")).toBe(false);
  });

  test("not who it's for, nor a name that only ends in one", () => {
    expect(thingsSearchedFor("jacket for men", []).size).toBe(0);
    expect(thingsSearchedFor("honda fit 2015", []).size).toBe(0);
  });
});

describe("a search for the product itself", () => {
  const copies = Array.from({ length: 8 }, (_, i) => `${i + 2}.0Ah Battery for Milwaukee M18`);
  test("by its part number, or for what its brand makes, learns no accessory", () => {
    expect([...thingsSearchedFor("milwaukee m18 battery", copies)]).toEqual(["batteri"]);
    const own = new Set(["batteri"]);
    expect(thingsSearchedFor("milwaukee m18 battery", copies, own).size).toBe(0);
    expect(thingsSearchedFor("milwaukee 48-11-1850 battery", copies).size).toBe(0);
    // Said outright, it's what was asked for.
    expect([...thingsSearchedFor("batteries for milwaukee m18", copies, own)]).toEqual(["batteri"]);
  });
  test("a model's box is how others come, a tool box is the thing", () => {
    const boxes = Array.from({ length: 8 }, (_, i) => `Box for iPhone 15 no ${i}`);
    expect(thingsSearchedFor("iphone 15 box", boxes).size).toBe(0);
    const tools = Array.from({ length: 8 }, (_, i) => `${i} Drawer Tool Box for Truck`);
    expect([...thingsSearchedFor("truck tool box", tools)]).toEqual(["box"]);
  });
  test("is offered by a title with all its words before what that's for", () => {
    for (const [query, title] of [
      ["canon 50mm lens", "Canon EF 50mm f/1.8 II Prime Lens for EOS 650"],
      ["canon 50mm lens", "Canon 50 mm Lens for Canon EF"],
      ["nikon en-el15 battery", "Genuine Nikon EN-EL15 Battery for D750 D800"],
      // The size may come later, or be written another way.
      ["tv wall mount 65in", "Tilting TV Wall Mount for 42-100 inch TVs"],
      ["1/2 impact wrench", 'Impact Wrench for DeWalt 20V Battery 1/2"'],
      // How big or strong it is comes between.
      ["1/2 impact wrench", "Cordless Impact Wrench 1/2 Inch for Makita 18V Battery"],
      ["1/2 impact wrench", 'Impact Wrench 1/2" 900 Ft-Lbs for Makita 18V Battery'],
      ["1/2 impact wrench", "Impact Wrench 1/2 inch Up to 700FT-LBS Fits Milwaukee M18"],
      ["cordless drill", "Cordless Drill 18 Volt for Makita Battery"],
      ["mixer bowl", "Glass Mixer Bowl 4.5 to 5 Quart for KitchenAid K45"],
    ] as const)
      expect([title, offersTheSearched(title, query)]).toEqual([title, true]);
    const title = 'Impact Wrench 1/2" 2000Nm Cordless Gun for DeWalt 20V Battery';
    expect(offersTheSearched(title, "impact wrench", new Set(["gun"]))).toBe(true);
    expect(offersTheSearched(title, "impact wrench")).toBe(false);
    for (const [query, title] of [
      ["canon 50mm lens", "Lens hood for Canon EF 50mm lens"],
      ["canon 50mm lens", "Canon 50mm lens cap for EOS"],
      ["canon 50mm lens", "Sigma 50mm Lens for Canon EF"],
      ["tv wall mount 65in", "TV Wall Mount Screws for 65 inch TVs"],
      ["wet tile saw", "Wet Tile Saw Stand for D24000"],
      ["1/2 impact wrench", "1/2 Impact Wrench Stand 6 Inch for DeWalt 20V"],
      ["1/2 impact wrench", "Impact Wrench Boot 1/2 Inch for Milwaukee 2767"],
      ["garmin fenix 8", "Band Garmin Fenix 8 for Forerunner 255"],
    ] as const)
      expect([title, offersTheSearched(title, query)]).toEqual([title, false]);
  });
});

describe("isTheSearched: the product a search names by its number, for something", () => {
  const titles = [
    "The Last of Us Part 2 Remastered PS5",
    "The Last of Us Part II Remastered PlayStation 5",
    "The Last of Us Part II PS4",
    "The Last of Us Part 2 PS4 Sealed",
    "The Last of Us Part II Remastered with Steelbook",
    "The Last of Us Part 2 w/ Controller",
    "Skin for The Last of Us Part 2 PS4 Disc",
  ];
  const search = readSearch("the last of us part 2", titles);
  const words = productWords(search, titles);
  const is = (title: string) => isTheSearched(title, search, words);
  test("its name comes right before what that is, or with what the results call it", () => {
    for (const title of [
      "The Last of Us Part II for Playstation 4 PS4 Brand New",
      "The Last Of Us Part 2 Remastered For Playstation 5",
      "The last of us part 2 wlf edition for playstation 5",
      "The Last Of Us 2 For The PlayStation 4 CIB",
      "Dragon Quest 3 + The Last of Us Part 2 for Playstation 5",
      "The Last of Us Part 2 Remastered + Final Fantasy Tactics for Playstation 5",
    ])
      expect([title, is(title)]).toEqual([title, true]);
  });
  test("not another item with the name, one for the product, or another number", () => {
    for (const title of [
      "The Last of US Part II Custom made G2 Steelbook Case For PS4/PS5 (No Game)",
      "The Last of Us Part 2 Controller for PlayStation 5",
      "1 Box Protector for THE LAST OF US PART 2 Collector's",
      "Skin The Last of Us Part 2 for PS4 5",
      "The Last of Us Part I for PlayStation 5",
      "The Last of Us Part 2 Remastered PS5",
      "For The Last of Us Part 2 for PS5",
    ])
      expect([title, is(title)]).toEqual([title, false]);
    const drone = readSearch("dji mavic 3", ["DJI Mavic 3 Drone"]);
    const battery = "DJI Mavic 3 Intelligent Flight Battery for Mavic 3 Drone 5000mAh";
    expect(isTheSearched(battery, drone, productWords(drone, Array(9).fill(battery)))).toBe(false);
  });
  test("a search may say what it's for too", () => {
    const games = Array.from({ length: 6 }, (_, i) => `Black Ops 6 PlayStation 5 PS5 no ${i}a`);
    const both = readSearch("black ops 6 ps5", games);
    const of = (title: string) =>
      isTheSearched(withShortName(title, both.short), both, productWords(both, games));
    expect(of("Call of Duty Black Ops 6 for PS5")).toBe(true);
    expect(of("Black Ops 6 Standard Edition for PlayStation 5")).toBe(true);
    expect(of("Black Ops 6 Thumbsticks for PlayStation 5")).toBe(false);
    expect(of("Black Ops 6 for Xbox One X 4")).toBe(false);
  });
});

describe("soldBeside: what goes with a thing isn't the thing", () => {
  const things = new Set(["batteri"]);
  const titles = [
    "Battery & Charger for Canon LP-E6",
    "Battery (2-Pack) + New Charger for Canon LP-E6",
    "Charger for Canon LP-E6",
    "Battery for Canon LP-E6",
    "Battery Charger for Canon LP-E6",
  ];
  const beside = soldBeside(titles, things);
  test("is learned from titles that join the two", () => {
    expect([...beside]).toEqual(["charger"]);
    expect(soldBeside(titles.slice(1), things).size).toBe(0);
    expect(soldBeside(titles, new Set()).size).toBe(0);
    // Said again, or a word for how it is: never joined, or mostly before the thing.
    const cases = [
      ...Array(5).fill("Case Cover for iPhone 15"),
      ...Array(3).fill("Cover for iPhone 15"),
      ...Array(2).fill("Clip & Case for iPhone 15"),
      ...Array(3).fill("Clip Case for iPhone 15"),
      "Clip for iPhone 15",
    ];
    expect(soldBeside(cases, new Set(["case"])).size).toBe(0);
  });
  test("a title that names the thing only in its name offers no such thing", () => {
    for (const [title, offered] of [
      ["Battery Charger for Canon LP-E6 LP-E6N", false],
      ["Battery LCD Dual Charger for Canon LP-E6", false],
      ["For Canon LP-E6 Camera Battery Power Adapter Charger", false],
      ["Battery & Charger for Canon LP-E6", true],
      ["Battery, Charger for Canon LP-E6", true],
      ["Battery for Canon LP-E6 with Charger", true],
      ["For Canon LP-E6 Battery Charger Dock Grip Battery", true],
      ["Upgraded 2000mAh High-Capacity Replacement for Canon LP-E6 Battery", true],
    ] as const)
      expect([title, offersThing(title, things, "canon lp-e6 battery", beside)]).toEqual([
        title,
        offered,
      ]);
  });
});

describe("thingsSearchedFor: a search for an accessory", () => {
  const cases = [
    "Clear Case for iPhone 15",
    "Leather cases for Apple iPhone 15",
    "Case 2 pack compatible with iPhone 15 Pro",
    "Shockproof case for iPhone 15",
    "Rugged cover for iPhone 15",
    "Case with stand, fits iPhone 15",
  ];
  test('the word right before "for" is what\'s searched for', () => {
    for (const query of ["iphone 15 case", "case iphone 15", "iphone 15 cases"]) {
      const things = thingsSearchedFor(query, cases);
      expect([query, [...things]]).toEqual([query, ["case"]]);
      expect(cases.map((t) => offersThing(t, things))).toEqual([
        true,
        true,
        true,
        true,
        false,
        true,
      ]);
      expect(offersThing("For iPhone 15 Clear Case", things)).toBe(true);
      expect(offersThing("Screws for iPhone 15 case", things)).toBe(false);
    }
  });
  test('its size before "for" isn\'t what it is', () => {
    const sized = [6, 7, 8, 9, 10].map((n) => `Charger Cable ${n} Feet for iPhone 15`);
    expect([...thingsSearchedFor("iphone 15 cable", sized)]).toEqual(["cable"]);
  });
  test('an opening that names nothing before "for" is no item', () => {
    const things = new Set(["charger"]);
    for (const title of [
      "Genuine OEM For Apple MacBook Air 45W Power Adapter Charger",
      "2 Pack For MacBook Air Charger",
      "New for MacBook Air 13 Charger",
    ])
      expect([title, offersThing(title, things)]).toEqual([title, true]);
    expect(offersThing("Cable for MacBook Air Charger", things)).toBe(false);
  });
  test("nothing, when the product itself was searched", () => {
    expect(thingsSearchedFor("iphone 15", cases).size).toBe(0);
    // Named before "for", but an organizer and a tray.
    const strollers = [
      ...Array(6).fill("Double Stroller Organizer for BOB"),
      ...Array(4).fill("Double Stroller Tray for BOB"),
    ];
    expect(thingsSearchedFor("bob double stroller", strollers).size).toBe(0);
    // Some copies of the thing itself, among chargers and holders for it.
    const batteries = [
      ...Array(3).fill("3.0Ah Battery for Milwaukee M12"),
      ...Array(7).fill("Wall holder for Milwaukee M12"),
    ];
    expect(thingsSearchedFor("milwaukee m12 battery", batteries).size).toBe(0);
  });
  test('when nearly all are for it, whatever the word before "for"', () => {
    const lights = [
      "Tail Light Assembly for 2005-2015 Toyota Tacoma",
      "Tail Lights Left & Right Pair for Toyota Tacoma",
      "Rear Tail Light Brake Lamp for Toyota Tacoma",
      "LED Tail Light Housing for Toyota Tacoma",
      "Driver Side Tail Light Unit for Toyota Tacoma",
      "Tail Light for Toyota Tacoma",
      "Floor Mats for Toyota Tacoma",
      "2015 Toyota Tacoma Tail Light",
    ];
    const things = thingsSearchedFor("toyota tacoma 2015 tail light", lights);
    expect([...things].sort()).toEqual(["light", "tail", "taillight"]);
    expect(lights.slice(0, 7).map((t) => offersThing(t, things))).toEqual([
      ...Array(6).fill(true),
      false,
    ]);
    // Copies are for the brand too, but fewer than two in three of the results are.
    const drills = [
      ...["4.0Ah", "5.0Ah", "6.0Ah"].map((x) => `${x} Battery Pack for Ryobi 18V`),
      ...["Slim", "Compact"].map((x) => `${x} Battery for Ryobi 18V`),
      ...["A", "B", "C", "D"].map((x) => `Ryobi 18V Battery ${x}`),
    ];
    expect(thingsSearchedFor("ryobi 18v battery", drills.slice(0, 3)).size).toBe(0);
    expect(thingsSearchedFor("ryobi 18v battery", [...drills, ...drills.slice(5)]).size).toBe(1);
    const packs = drills.map((t) => t.replace(" for", " Unit for"));
    expect(thingsSearchedFor("ryobi 18v battery", packs).size).toBe(0);
  });
  test('a maker named alone before "for" isn\'t the item', () => {
    const titles = [
      ...cases,
      "Stand for iPhone 15",
      "Screen protector for iPhone 15",
      "Magnetic mounts for iPhone 15",
    ];
    const things = new Set(["case"]);
    const items = otherItems(titles, things);
    for (const [title, offered] of [
      ["Spigen for iPhone 15 Case Clear", true],
      ["MOSISO Compatible with iPhone 15 Case Slim", true],
      ["Stand for iPhone 15 Case", false],
      ["Mounts for iPhone 15 Case", false],
      ["Spigen Stand for iPhone 15 Case", false],
      ["Spigen for iPhone 15", false],
    ] as const)
      expect([title, offersThing(title, things, "iphone 15 case", new Set(), items)]).toEqual([
        title,
        offered,
      ]);
  });
  test("nothing, from a few titles", () => {
    expect(thingsSearchedFor("iphone 15 case", cases.slice(0, 4)).size).toBe(0);
    expect(thingsSearchedFor("iphone 15 case", []).size).toBe(0);
    expect(offersThing("Clear Case for iPhone 15", new Set())).toBe(false);
  });
});

describe("isUsableAlias", () => {
  test("filler words alone, one plain word and short number prefixes can't name a product", () => {
    expect(isUsableAlias(["for"])).toBe(false);
    expect(isUsableAlias(["for", "the"])).toBe(false);
    expect(isUsableAlias(["48", "11"])).toBe(false);
    expect(isUsableAlias(["48", "11", "1865"])).toBe(true);
    expect(isUsableAlias(["m18"])).toBe(true);
    expect(isUsableAlias(["for", "m18"])).toBe(true);
    expect(isUsableAlias(["xc", "6.0"])).toBe(true);
    // One plain word ("multisport", "graphite", "count") is everywhere in a market, not a name.
    expect(isUsableAlias(["multisport"])).toBe(false);
    expect(isUsableAlias(["51mm"])).toBe(true);
    expect(isUsableAlias(["high", "output"])).toBe(true);
    expect(trimFiller(["for", "zap", "4", "only"])).toEqual(["zap", "4"]);
    expect(trimFiller(["for"])).toEqual([]);
  });
});

describe("unitCount: how many units a title says it is", () => {
  test("counts sellers write", () => {
    for (const [title, n] of [
      ["Milwaukee 48-11-2430 M12 REDLITHIUM 3.0 Battery 2 Pack", 2],
      ["M12 CP3.0 2-Pack", 2],
      ["Milwaukee M12 battery 2PK", 2],
      ["Fenix band 4pcs", 4],
      ["Pack of 2 Milwaukee batteries", 2],
      ["Lot of 3 batteries", 3],
      ["2X M12 USB Power Source", 2],
      ["Milwaukee XC3.0 and XC4.0 Battery Pair", 2],
      ["(2) New Milwaukee M12 CP2.0 Batteries", 2],
      ["2 New Genuine Milwaukee M12 CP2.0 Batteries", 2],
      ["Two (2) NEW Milwaukee M12 CP2.0 Batteries 48-11-2420", 2],
      ["Three Brand New Garmin bands", 3],
      ["Milwaukee M12 2/4 Pack CP3.0 Battery", 2],
      ["M12 Battery 2 or 4 Pack", 2],
      ["2 Pack3.5Ah12V Battery for M12", 2],
      ["Milwaukee M12 12 Pack", 12],
      ["Milwaukee M12 REDLITHIUM XC3.0 Two Pack", 2],
    ] as const)
      expect([title, unitCount(title)]).toEqual([title, n]);
  });

  test("a small number right before the product's brand is one", () => {
    expect(unitCount("2 - Acme Zap 3.0Ah Battery", "acme")).toBe(2);
    expect(unitCount("3 Acme Zap batteries", "acme")).toBe(3);
    expect(unitCount("2 - Drawer cabinet", "acme")).toBe(1);
    expect(unitCount("1 - Acme Zap battery", "acme")).toBe(1);
    expect(unitCount("2024 Acme Zap", "acme")).toBe(1);
    expect(unitCount("2 - Acme Zap 3.0Ah Battery")).toBe(1);
  });

  test("no count is one; a battery pack or a capacity isn't a count", () => {
    for (const title of [
      "Milwaukee M12 REDLITHIUM CP3.0 Battery Pack",
      "Milwaukee M12 2x3.0 battery",
      "Garmin Fenix 8 51mm",
      "Milwaukee M18 1 Pack battery",
      "Garmin Fenix 8 (2024)",
      "2 in 1 charger",
      "Two Rivers fishing reel",
    ])
      expect([title, unitCount(title)]).toEqual([title, 1]);
  });
});

describe("conditionFromTitle: what a title says when the site doesn't", () => {
  test("plain signs of new", () => {
    for (const title of [
      "Milwaukee M12 CP3.0 Battery NEW",
      "Brand new sealed M12 battery",
      "Garmin Fenix 8 - new in box",
      "Sony a7 IV body (new)",
      "Fenix 8 NIB",
      "Brand new, never used Fenix 8",
    ])
      expect([title, conditionFromTitle(title)]).toEqual([title, "new"]);
  });

  test("a title that starts with New and a brand the catalog knows is new", () => {
    const brands = ["Garmin", "New Balance", "Black+Decker"];
    for (const title of [
      "New Garmin Fenix 8 51mm",
      "new garmin fenix 8",
      "2 New Garmin chargers",
      "NEW GARMIN FENIX 8",
      "New Black & Decker drill",
      "New New Balance 990v5",
    ])
      expect([title, conditionFromTitle(title, brands)]).toEqual([title, "new"]);
    for (const title of [
      "New Balance 990v5 size 10",
      "Like new Garmin Fenix 8",
      "Practically new Garmin Fenix 8",
      "New Garmin Fenix 8, used twice",
      "Band for new Garmin Fenix 8",
      "New Garminator toy",
      "New Sony a7 IV",
    ])
      expect([title, conditionFromTitle(title, brands)]).toEqual([title, "used"]);
  });

  test("anything else is used, and a brand word isn't a sign", () => {
    for (const title of [
      "New Balance 990v5 size 10",
      "NEW BALANCE 990",
      "Like new M12 battery",
      "Like brand new Fenix 8",
      "Fenix 8, never used",
      "New open box Fenix 8",
      "NEW OTHER Fenix 8",
      "M12 CP3.0 battery",
    ])
      expect([title, conditionFromTitle(title)]).toEqual([title, "used"]);
  });
});

describe("isWantedAd: someone buying, on a classifieds site", () => {
  const ad = (title: string, price: number | null = 500) => isWantedAd(title, price);
  test("says so in its words, whatever price it gives", () => {
    for (const title of [
      "We buy tablets",
      "Tablet Buyer - We Buy Tablets & Laptops for Cash",
      "Phone 18 Pro Max Phone Buyer 17 Pro 16 Pro Laptops",
      "Top phone buyer today",
      "Phones 18 17 16 I buy phones",
      "I'll buy your camper",
      "Want To Buy Mountain Bike or Road Bike",
      "Looking to buy a piano",
      "BUYING TRADING CARDS!",
      "\u{1F4B0} CASH FOR CARS \u{1F4B0}",
      "Sell us your phone 16",
      "WANTED Phone 18, 17, 16",
      "Wanted: vintage guitars",
      "*** WANTED: old synths ***",
      "[WTB] mountain bike",
      "WTB: phone 15",
    ])
      expect([title, ad(title)]).toEqual([title, true]);
  });
  test("looking for something, with no real price or as a label", () => {
    for (const title of [
      "Looking for an old board game",
      "LOOKING FOR USED SHELVING in the area",
      "In search of marionette puppets",
      "ISO mountain bike",
    ]) {
      expect([title, ad(title, null), ad(title, 1)]).toEqual([title, true, true]);
      // A book's name opens like that too, and an amplifier "looking for the right person".
      expect([title, ad(title, 20)]).toEqual([title, false]);
    }
    expect(ad("Looking for: a crib")).toBe(true);
    expect(ad("ISO: vintage doll")).toBe(true);
  });
  test("but not someone selling who opens like that", () => {
    for (const title of [
      "Looking for a new home: two bookcases",
      "Looking for good homes, free plants",
      "Looking for trades, mountain bike",
      "Looking for the perfect stocking stuffers?",
      "Looking for a bike? We have 20 in stock",
      "ISO 9001 manual",
      "Isolation transformer",
      "Cat looking for a lap",
    ])
      expect([title, ad(title, 0)]).toEqual([title, false]);
  });
  test('"wanted" elsewhere counts only without a real price', () => {
    for (const title of [
      "Old beer cans wanted",
      "MOTORCYCLES WANTED any condition",
      "Wanted old guitars",
    ]) {
      expect([title, ad(title, null), ad(title, 1)]).toEqual([title, true, true]);
      expect([title, ad(title, 40)]).toEqual([title, false]);
    }
  });
  test("not a buyer's terms, a book, a film, a perfume or a bike part", () => {
    for (const title of [
      "Dresser, buyer pays shipping",
      "Couch - buyer must pick up",
      "Sofa for serious buyers only",
      "Piano free to a good buyer",
      "Local buyer only, dining set",
      "Buyer's Guide to Vintage Watches",
      "Buyer fell through, washer still available",
      "Why We Buy: The Science of Shopping",
      "Everything you want to buy in one box",
      "Buying a Home, 5th edition",
      "Need for Speed Most Wanted PS3",
      "Wanted DVD",
      "Wanted Dead or Alive poster",
      "Azure Wanted by Night eau de toilette",
      "WTB Ranger 29x2.4 tire",
      "WTB Volt saddle",
    ])
      expect([title, ad(title, 20)]).toEqual([title, false]);
    expect(ad("Need for Speed Most Wanted", null)).toBe(false);
    expect(ad("If you didn't get what you wanted for Christmas", 0)).toBe(false);
  });
  test("a search with those words is for them", () => {
    expect(searchesForAds("azure wanted perfume")).toBe(true);
    expect(searchesForAds("looking for a star book")).toBe(true);
    expect(searchesForAds("mountain bike")).toBe(false);
  });
});

describe("offeredFree: the title gives it away", () => {
  test("free itself, not what comes free with it or a name", () => {
    for (const title of ["FREE: Round Dining Table", "Free couch", "couch free", "Desk (free)"])
      expect([title, offeredFree(title)]).toEqual([title, true]);
    for (const title of [
      "Table, free delivery",
      "Tablet with FREE SHIPPING",
      "Free gift with every order",
      "Hands-free lamp",
      "Free People dress",
      "Free-standing shelf",
      "Freezer",
    ])
      expect([title, offeredFree(title)]).toEqual([title, false]);
  });
});
