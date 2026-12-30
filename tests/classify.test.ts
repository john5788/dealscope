// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifying listings against the catalog of specific products (design §7.3, §16;
// docs/design/specific-products.md §3.3).
import { describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import {
  type Catalog,
  type CatalogModel,
  type Classification,
  classify,
  codesIn,
  indexCatalog,
  otherDashedCodes,
  ownThings,
  titleRulesOut,
} from "../src/domain/classify.ts";
import { batterySample, garminSample, sonySample } from "./fixtures/catalog/samples.ts";

/** A catalog built the way the service builds it: mined products, ids in order. */
function catalogFrom(...samples: ReturnType<typeof garminSample>[]): Catalog {
  const models: CatalogModel[] = [];
  const codes = new Map<string, number>();
  for (const s of samples) {
    for (const m of mineSample(s.items).products) {
      const id = models.length + 1;
      models.push({
        id,
        key: m.key,
        brand: m.brand,
        line: m.line,
        displayName: m.displayName,
        status: m.support >= 10 ? "established" : "provisional",
        aliases: m.aliases,
      });
      for (const c of m.codes) codes.set(c, id);
    }
  }
  return { version: 1, models, codes };
}

const catalog = catalogFrom(batterySample(), sonySample(), garminSample());
const index = indexCatalog(catalog);
const idOf = (code: string) => catalog.codes.get(code) ?? -1;
const run = (title: string, extra: Partial<Parameters<typeof classify>[0]> = {}) =>
  classify({ title, description: null, mpn: null, condition: "used", ...extra }, index);
const product = (c: Classification) => c.modelId;
const oneOf = (c: Classification) => [...c.candidates].sort((a, b) => a - b);
const ids = (...codes: string[]) => codes.map(idOf).sort((a, b) => a - b);

const HO = "48111865";
const XC = "48111860";
const TWO = "48111862";
const KIT = "48591862S";

describe("ownThings: what the catalog knows a search's brand for", () => {
  const made = (brand: string, line: string, names: string[]): Catalog => ({
    version: 1,
    models: names.map((displayName, i) => ({
      id: i + 1,
      key: `k${i}`,
      brand,
      line: { key: `${brand}|${line.toLowerCase()}`, name: line },
      displayName,
      status: "provisional",
      aliases: [],
    })),
    codes: new Map(),
  });
  const tools = made("acme", "Acme Z18", ["Z18 5.0 Battery", "Z18 Battery Pack", "Z18 Drill"]);
  test("most of its products are that, named by the brand or the line", () => {
    expect(ownThings("acme z18 battery", tools).has("batteri")).toBe(true);
    expect(ownThings("z18 batteries", tools).has("batteri")).toBe(true);
    expect(ownThings("acme drill", tools).has("drill")).toBe(false);
    expect(ownThings("other battery", tools).size).toBe(0);
  });
  test("not what they come with, nor from a product or two", () => {
    const watches = made("acme", "Acme Run 8", [
      "Run 8 47mm with Black Band",
      "Run 8 51mm w/ Band",
      "Run 8 43mm with Band",
    ]);
    expect(ownThings("acme run 8 band", watches).has("band")).toBe(false);
    const two = made("acme", "Acme Z18", ["Z18 5.0 Battery", "Z18 Battery Pack"]);
    expect(ownThings("acme z18 battery", two).size).toBe(0);
  });
});

describe("batteries (the acceptance cases)", () => {
  test("a part number in the title is exactly that product", () => {
    const c = run("Milwaukee 48-11-1865 battery");
    expect(product(c)).toBe(idOf(HO));
    expect(c.matched).toBe(HO);
    expect(c.confidence).toBeGreaterThanOrEqual(0.7);
  });

  test("'M18 6.0 battery' is one of the 6.0 batteries, in the M18 line", () => {
    const c = run("Milwaukee M18 6.0 battery");
    expect(product(c)).toBeNull();
    expect(oneOf(c)).toEqual(ids(HO, XC, TWO));
    expect(c.flags).toContain("ambiguous");
    expect(c.line).toBe("milwaukee|m18");
  });

  test("words that only a sibling has count against a product", () => {
    expect(product(run("Milwaukee M18 XC6.0 2 pack"))).toBe(idOf(TWO));
    expect(product(run("Milwaukee M18 starter kit"))).toBe(idOf(KIT));
    expect(oneOf(run("Milwaukee M18 High Output 6.0 battery"))).toEqual(ids(HO, TWO));
  });

  test("a whole number alone is a fraction or a count, not a capacity", () => {
    for (const title of [
      "Milwaukee M18 FUEL 6-1/2 in. Circular Saw (Tool Only)",
      "Milwaukee M18 6-Tool Combo Kit",
      "Milwaukee M18 6 Pack of blades",
    ]) {
      const c = run(title);
      expect([title, product(c), c.candidates]).toEqual([title, null, []]);
      expect(c.line).toBe("milwaukee|m18");
    }
    // A bare decimal is the capacity. A unit their names never state ("XC6.0", no "Ah") isn't
    // enough: 6" could be a size as well.
    expect(oneOf(run("Milwaukee M18 6.0 battery"))).toEqual(ids(HO, XC, TWO));
    expect(oneOf(run("Milwaukee M18 6ah battery"))).toEqual([]);
  });

  test("a different capacity is no product, only the line", () => {
    const c = run("Milwaukee M18 5.0 battery");
    expect(product(c)).toBeNull();
    expect(c.candidates).toEqual([]);
    expect(c.line).toBe("milwaukee|m18");
  });

  test("a part number that differs in more than the letter at its end is another product", () => {
    expect(KIT).toBe("48591862S");
    // Every other word fits the kit, but it's the charger's own part number.
    expect(product(run("Milwaukee M18 starter kit 48-59-1812"))).toBeNull();
    // Sellers leave the letter off.
    expect(product(run("Milwaukee M18 starter kit 48-59-1862"))).toBe(idOf(KIT));
  });

  test("the listing's MPN or description can say which", () => {
    expect(product(run("Milwaukee M18 6.0 battery", { mpn: "48-11-1860" }))).toBe(idOf(XC));
    expect(
      product(run("Milwaukee M18 6.0 battery", { description: "Model 48-11-1862, both work" })),
    ).toBe(idOf(TWO));
  });
});

describe("cameras", () => {
  test("body and kit apart by what the title says", () => {
    expect(product(run("Sony a7 IV body"))).toBe(idOf("ILCE7M4B"));
    expect(product(run("Sony a7 IV with 28-70 kit lens"))).toBe(idOf("ILCE7M4K"));
  });

  test("either spelling of the body's part number, or its barcode", () => {
    expect(product(run("Sony ILCE-7M4/B"))).toBe(idOf("ILCE7M4B"));
    expect(product(run("Sony a7 IV 027242900004"))).toBe(idOf("ILCE7M4B"));
  });

  test("another generation in the same line is never this one", () => {
    expect(product(run("Sony a7 III body"))).toBe(idOf("ILCE7M3"));
    expect(oneOf(run("Sony a7 III body"))).toEqual([]);
  });
});

describe("watches", () => {
  test("size and display pick the product; colours don't matter", () => {
    expect(product(run("Garmin Fenix 8 51mm AMOLED"))).toBe(idOf("0100290500"));
    expect(product(run("Garmin Fēnix 8 - 47 mm, Solar, Black"))).toBe(idOf("0100290600"));
  });

  test("a band named in a watch's title doesn't make it a band", () => {
    const c = run("Garmin Fenix 8 51 mm AMOLED GPS Smartwatch - Black/Pebble Gray Silicone Band");
    expect(product(c)).toBe(idOf("0100290500"));
    expect(c.flags).not.toContain("accessory");
  });

  test("a size alone leaves the displays open; the line alone leaves everything open", () => {
    expect(oneOf(run("Garmin Fenix 8 47mm"))).toEqual(ids("0100290400", "0100290600"));
    const any = run("Garmin Fenix 8");
    expect(any.candidates.length).toBe(4);
    expect(any.line).toBe("garmin|fenix 8");
  });

  test("a size the product doesn't come in rules it out", () => {
    const c = run("Garmin Fenix 8 49mm AMOLED");
    expect(product(c)).toBeNull();
    expect(c.candidates).toEqual([]);
  });

  test("a provisional product is labeled and less confident", () => {
    const c = run("Garmin Fenix 8 43mm AMOLED");
    expect(product(c)).toBe(idOf("0100290300"));
    expect(c.flags).toContain("provisional");
    expect(c.confidence).toBeLessThanOrEqual(0.7);
  });

  test("an unknown product is nothing, with the line when the title names it", () => {
    const c = run("Garmin Venu 3");
    expect(product(c)).toBeNull();
    expect(c.line).toBeNull();
  });
});

describe("a sibling's edition or part number rules a product out", () => {
  // A line whose catalog lacks some editions, as after a lookup: no 47mm Pro, no 47mm Solar.
  const line = { key: "garmin|fenix 8", name: "Garmin Fenix 8" };
  const named = (id: number, displayName: string): CatalogModel => ({
    id,
    key: `k${id}`,
    brand: "garmin",
    line,
    displayName,
    status: "established",
    aliases: [],
  });
  const models = [
    named(1, "Garmin fenix 8 47mm AMOLED Sapphire 010-02904-20"),
    named(2, "Garmin fenix 8 51mm AMOLED Sapphire 010-02905-20"),
    named(3, "Garmin Fenix 8 Pro 51mm AMOLED Sapphire Multisport 010-03199-00"),
    named(4, "Garmin Fenix 8 51mm Solar Sapphire Titanium 010-02907-10"),
  ];
  const codes = new Map([
    ["0100290420", 1],
    ["0100290520", 2],
    ["0100319900", 3],
    ["0100290710", 4],
  ]);
  const idx = indexCatalog({ version: 1, models, codes });
  const modelOf = (title: string, mpn: string | null = null) =>
    classify({ title, description: null, mpn, condition: null }, idx).modelId;

  test("an edition right after the line that the product doesn't have", () => {
    expect(modelOf("Garmin Fenix 8 Pro AMOLED Edition 47mm Gray")).toBeNull();
    expect(modelOf("Garmin Fenix 8 47mm Solar Sapphire Titanium")).toBeNull();
    expect(modelOf("Garmin Fenix 8 47mm AMOLED Sapphire")).toBe(1);
    // Later words are often description: a sibling's name having them doesn't make another product.
    expect(modelOf("Garmin Fenix 8 47mm AMOLED Sapphire Titanium")).toBe(1);
  });

  test("a product whose own edition the title doesn't say", () => {
    // "Multisport" is only in the Pro's name, but the title never says "Pro".
    expect(modelOf("Garmin Fenix 8 AMOLED 51mm SAPPHIRE MULTISPORT GPS")).toBe(2);
    expect(modelOf("Garmin Fenix 8 Pro 51mm AMOLED Sapphire")).toBe(3);
  });

  test("a sibling's part number, in the title or the part-number field", () => {
    expect(modelOf("Garmin fenix 8 47mm AMOLED Sapphire", "010-02904-00")).toBeNull();
    expect(modelOf("Garmin fenix 8 47mm AMOLED Sapphire 010-03198-00")).toBeNull();
    expect(modelOf("Garmin fenix 8 47mm AMOLED Sapphire", "010-02904-20")).toBe(1);
  });
});

describe("a sibling with a longer name", () => {
  const line = { key: "garmin|fenix 8", name: "Garmin Fenix 8" };
  const named = (id: number, displayName: string): CatalogModel => ({
    id,
    key: `k${id}`,
    brand: "garmin",
    line,
    displayName,
    status: "established",
    aliases: [],
  });
  const idx = indexCatalog({
    version: 1,
    models: [
      named(1, "Garmin fenix 8 51mm AMOLED Sapphire Titanium"),
      named(2, "Garmin Fenix 8 AMOLED 51mm"),
      named(3, "Garmin fenix 8 47mm AMOLED Sapphire GPS Smartwatch Titanium"),
      named(4, "Garmin Fenix 8 Pro 51mm AMOLED Sapphire Adventure Graphite"),
    ],
    codes: new Map(),
  });
  const of = (title: string) =>
    classify({ title, description: null, mpn: null, condition: null }, idx);

  test("is still a rival when the title says as much for it, unless it leaves out its edition", () => {
    // "Sapphire" is one of three words for 1 and one of five for 3: too little of 3 to win, but no
    // reason to pick 1. The Pro's name has "sapphire" too, but the title never says "Pro".
    const c = of("Garmin Fenix 8 Sapphire");
    expect(c.modelId).toBeNull();
    expect(c.candidates).toEqual([1, 3]);
  });

  test("isn't a rival on words the title has for it alone", () => {
    const cameras = { key: "acme|z5", name: "Acme Z5" };
    const camera = (id: number, displayName: string): CatalogModel => ({
      ...named(id, displayName),
      brand: "acme",
      line: cameras,
    });
    const z5 = indexCatalog({
      version: 1,
      models: [
        camera(1, "Acme Z5 Body Black 33MP Mirrorless"),
        camera(2, "Acme Z5 Kit 28-70mm Lens Strap Card Bag"),
      ],
      codes: new Map(),
    });
    // "Lens" is one of the kit's words, but in "Interchangeable Lens Camera" it describes the body.
    const title = "Acme Z5 Interchangeable Lens Camera Body";
    expect(classify({ title, description: null, mpn: null, condition: null }, z5).modelId).toBe(1);
  });
});

describe("a product whose edition the title leaves out", () => {
  // The Fenix 8 catalog as one owner had it: no name has "Sapphire" right after the line.
  const line = { key: "garmin|fenix 8", name: "Garmin Fenix 8" };
  const named = (id: number, displayName: string, aliases: string[] = []): CatalogModel => ({
    id,
    key: `k${id}`,
    brand: "garmin",
    line,
    displayName,
    status: "established",
    aliases,
  });
  const idx = indexCatalog({
    version: 1,
    models: [
      named(1, "Garmin fenix 8 51mm AMOLED Sapphire Titanium 010-02905-20"),
      named(2, "Garmin Fenix 8 AMOLED 51mm 010-02905-00"),
      named(3, "Garmin Fenix 8 Pro AMOLED Sapphire 51mm Adventure 010-03199-10", ["graphite"]),
      named(4, "Garmin Fenix 8 Pro 51mm AMOLED Sapphire (010-03199-00)", ["multisport"]),
      named(5, "Garmin fenix 8 51mm Solar Sapphire DLC Titanium 010-02907-10"),
      named(6, "Garmin fenix 8 47mm AMOLED Sapphire Titanium", [
        "fenix 8 47mm",
        "8 47mm amoled",
        "47mm amoled sapphire",
      ]),
    ],
    codes: new Map(),
  });
  const of = (title: string) =>
    classify({ title, description: null, mpn: null, condition: null }, idx);

  test("isn't it, whatever word comes after the line", () => {
    // Neither "Pro" nor "Solar" anywhere: the 51mm AMOLED Sapphire.
    expect(of("Garmin Fenix 8 Sapphire 51mm AMOLED Carbon Gray with Silicone Band").modelId).toBe(
      1,
    );
    expect(of("Garmin Fenix 8 Sapphire 51mm *FACE ONLY*").modelId).toBe(1);
    expect(of("Garmin Fenix 8 51mm Sapphire Titanium GPS Watch").modelId).toBe(1);
    // Past a word no name has: "GPS" tells nothing apart.
    expect(of("Garmin Fenix 8 GPS AMOLED Sapphire 51mm GPS / New Band Gray").modelId).toBe(1);
    // Without a size, the 47mm is as likely.
    expect(of("Garmin Fenix 8 Sapphire").candidates).toEqual([1, 6]);
    expect(of("Garmin Fenix 8 Pro 51mm Sapphire").candidates.toSorted()).toEqual([3, 4]);
  });

  test("written as two words is still said", () => {
    const z5 = { key: "acme|z5", name: "Acme Z5" };
    const camera = (id: number, displayName: string): CatalogModel => ({
      ...named(id, displayName),
      brand: "acme",
      line: z5,
    });
    const acme = indexCatalog({
      version: 1,
      models: [
        camera(1, "Acme Z5 51mm Black Titanium"),
        camera(2, "Acme Z5 51mm Silver"),
        camera(3, "Acme Z5 Multisport 51mm Titanium"),
      ],
      codes: new Map(),
    });
    const title = "Acme Z5 Titanium Multi Sport";
    expect(classify({ title, description: null, mpn: null, condition: null }, acme).modelId).toBe(
      3,
    );
  });
});

describe("titleRulesOut: what a want asks of a title whose product isn't known", () => {
  const rulesOut = (title: string, code: string) =>
    titleRulesOut({ title, mpn: null }, idOf(code), index);
  test("another capacity or a sibling's part number rules a product out", () => {
    expect(rulesOut("Milwaukee M18 5.0 battery", HO)).toBe(true);
    expect(rulesOut("Milwaukee M18 battery 48-11-1860", HO)).toBe(true);
  });
  test("a title that says nothing against it doesn't", () => {
    expect(rulesOut("Milwaukee M18 battery", HO)).toBe(false);
    expect(rulesOut("Milwaukee M18 6.0 battery", HO)).toBe(false);
  });
  test("a title offering several capacities, its own among them, doesn't", () => {
    expect(rulesOut("Milwaukee M18 5.0 6.0 and 2.0 batteries", HO)).toBe(false);
    expect(rulesOut("Milwaukee M18 5.0 and 2.0 batteries", HO)).toBe(true);
    // Classifying stays strict: a lot of sizes isn't the one battery.
    expect(product(run("Milwaukee M18 5.0 6.0 and 2.0 batteries"))).toBeNull();
  });
  test("an unknown product id rules nothing out", () => {
    expect(titleRulesOut({ title: "anything 5.0", mpn: null }, 424242, index)).toBe(false);
  });
});

describe("a line whose names give capacities with a unit (M12 … 3.0Ah CP3.0)", () => {
  const line = { key: "milwaukee|m12", name: "Milwaukee M12" };
  const names: [string, string][] = [
    ["Milwaukee M12 12V REDLITHIUM 2.0Ah CP2.0 Battery Pack", "48112420"],
    ["Milwaukee M12 12V REDLITHIUM 4.0Ah XC4.0 Battery Pack", "48112440"],
    ["Milwaukee M12 12V REDLITHIUM 3.0Ah CP3.0 Battery Pack", "48112430"],
    ["Milwaukee M12 12V REDLITHIUM 1.5Ah CP1.5 Battery Pack", "48112401"],
  ];
  const models: CatalogModel[] = names.map(([displayName], i) => ({
    id: i + 1,
    key: `m12-${i + 1}`,
    brand: "milwaukee",
    line,
    displayName,
    status: "established",
    aliases: [],
  }));
  const m12 = indexCatalog({
    version: 1,
    models,
    codes: new Map(names.map(([, code], i) => [code, i + 1])),
  });
  const CP3 = 3;
  const sort = (title: string) =>
    classify({ title, description: null, mpn: null, condition: "used" }, m12).modelId;
  const out = (title: string) =>
    models.filter((m) => titleRulesOut({ title, mpn: null }, m.id, m12)).map((m) => m.id);

  test("a fraction beside the shared 12V isn't the 3.0Ah", () => {
    expect(sort('Milwaukee 2457-20 M12 12V 3/8" Inch Cordless Ratchet (Tool Only)')).toBeNull();
    expect(sort('Milwaukee 2407-20 M12 12V Cordless 3/8" Drill With Battery')).toBeNull();
    expect(sort("Milwaukee M12 12V 3.0Ah battery")).toBe(CP3);
  });

  test("only the line known, and what it's for named: an accessory", () => {
    const flags = (title: string) =>
      classify({ title, description: null, mpn: null, condition: "used" }, m12).flags;
    expect(
      flags("2X M12 USB Power Source for Milwaukee 12V Battery Charger Portable Power Supply"),
    ).toContain("accessory");
    expect(flags("M12 battery adapter for M12")).toContain("accessory");
    // The battery itself, said again for what it fits; and "for" naming nothing of the line.
    expect(flags("Milwaukee M12 3.0Ah Battery Pack for M12 tools")).not.toContain("accessory");
    expect(flags("Milwaukee M12 drill, perfect for weekend projects")).not.toContain("accessory");
  });

  test("a size in another unit isn't the capacity", () => {
    expect(sort('Milwaukee 2554-20 M12 FUEL 1/2" Stubby Impact Wrench')).toBeNull();
    expect(sort('Milwaukee 2522-20 M12 FUEL 3" Compact Cut Off Tool')).toBeNull();
    expect(sort('Milwaukee M12 1.5" hole saw')).toBeNull();
    // The unit its name states is.
    expect(sort("Milwaukee M12 3.0Ah battery")).toBe(CP3);
  });

  test("another capacity written with its unit rules the product out", () => {
    expect(out("4 Pack Milwaukee M12 B6 M12 12V 6.0Ah RedLithium-Ion Battery")).toEqual([
      1, 2, 3, 4,
    ]);
  });

  test("a charger's part number beside the wanted capacity doesn't rule it out", () => {
    expect(out("Milwaukee M12 CP3.0 & CP1.5 batteries with charger 48-59-2401")).toEqual([1, 2]);
    // Without its own word for it, the other part number still does: an XC3.0 is another battery.
    expect(out("Milwaukee M12 battery 48-59-2401")).toContain(CP3);
    expect(out("Milwaukee M12 XC3.0 battery 48-11-2402")).toContain(CP3);
    expect(out("Milwaukee M12 REDLITHIUM XC 3.0Ah 48-11-2412")).toContain(CP3);
  });
});

describe("a title that says no edition at all", () => {
  // Two 3.0s, each named with a word sellers often leave out, and a kit that isn't named "battery".
  const line = { key: "milwaukee|m12", name: "Milwaukee M12" };
  const model = (id: number, displayName: string, aliases: string[] = []): CatalogModel => ({
    id,
    key: `k${id}`,
    brand: "milwaukee",
    line,
    displayName,
    status: "established",
    aliases,
  });
  const CP3 = 3;
  const XC3 = 4;
  const index = indexCatalog({
    version: 1,
    models: [
      model(1, "Milwaukee M12 Lithium-Ion Battery Red (48-11-2420)", ["cp2.0", "2ah"]),
      model(2, "Milwaukee M12 High Output XC5.0 Lithium-Ion Battery Pack (48-11-2450)"),
      model(CP3, "Milwaukee M12 REDLITHIUM 3.0 12V 3Ah Lithium-Ion Battery 48-11-2430", ["cp3.0"]),
      model(XC3, "Milwaukee M12 XC 3.0 Battery Pack 12V 3.0Ah 36Wh 48-11-2402"),
      model(5, "Milwaukee 48-59-2450B M12 XC5.0 High Output Charger Kit"),
    ],
    codes: new Map(),
  });
  const of = (title: string) =>
    classify({ title, description: null, mpn: null, condition: null }, index);
  const out = (title: string, id: number) => titleRulesOut({ title, mpn: null }, id, index);

  test("could be any product of the size it states, in whatever order it's written", () => {
    expect(of("Milwaukee M12 3.0 battery").candidates.toSorted()).toEqual([CP3, XC3]);
    expect(of("Milwaukee M12 Battery 3.0").candidates.toSorted()).toEqual([CP3, XC3]);
    expect(out("Milwaukee M12 Battery 3.0", CP3)).toBe(false);
    expect(out("Milwaukee M12 12-Volt 3.0Ah Lithium-Ion Compact Battery", CP3)).toBe(false);
  });

  test("a seller name of the product's own says which it is", () => {
    expect(of("Milwaukee M12 CP3.0 battery").modelId).toBe(CP3);
  });

  test("naming a sibling's edition anywhere, another size or no size still rules it out", () => {
    expect(out("Milwaukee M12 Lithium-Ion XC 3.0 battery", CP3)).toBe(true);
    expect(out("Milwaukee M12 XC3.0 battery", CP3)).toBe(true);
    expect(of("Milwaukee M12 XC3.0 REDLITHIUM battery").modelId).toBe(XC3);
    expect(out("Milwaukee M12 Battery 5.0", CP3)).toBe(true);
    // The 12V every one of them is says nothing: a tool isn't the battery.
    expect(out("Milwaukee M12 12V Lithium-Ion Cordless Ratchet", CP3)).toBe(true);
  });

  test("isn't the only edition learned in that size so far, nor one a plain sibling shares", () => {
    const fenix = (id: number, displayName: string) => ({
      ...model(id, displayName),
      brand: "garmin",
      line: { key: "garmin|fenix 8", name: "Garmin Fenix 8" },
    });
    const watches = [
      fenix(1, "Garmin Fenix 8 47mm AMOLED Sapphire"),
      fenix(2, "Garmin Fenix 8 43mm Steel"),
      fenix(3, "Garmin Fenix 8 Pro 51mm AMOLED Sapphire"),
    ];
    const title = "Garmin Fenix 8 AMOLED 51mm";
    const sort = (models: CatalogModel[]) =>
      classify(
        { title, description: null, mpn: null, condition: null },
        indexCatalog({ version: 1, models, codes: new Map() }),
      ).modelId;
    expect(sort(watches)).toBeNull();
    const plain = [...watches, fenix(4, "Garmin Fenix 8 51mm AMOLED Sapphire")];
    expect(sort(plain)).toBe(4);
    const idx = indexCatalog({ version: 1, models: plain, codes: new Map() });
    expect(titleRulesOut({ title, mpn: null }, 3, idx)).toBe(true);
  });

  test("the same capacity in another series is a sibling, run together or apart", () => {
    const packs = indexCatalog({
      version: 1,
      models: [
        ...index.catalog.models,
        model(6, "Milwaukee M12 REDLITHIUM XC3.0 12V 3.0Ah Li-Ion Battery 2-Pack 48-11-2412"),
        model(7, "Milwaukee 48-11-2460 M12 XC 12V 6.0 Ah Extended Capacity Lithium-Ion Battery"),
      ],
      codes: new Map(),
    });
    const sort = (title: string) =>
      classify({ title, description: null, mpn: null, condition: null }, packs).modelId;
    // Not the XC3.0 2-pack, though it says REDLITHIUM, 3.0 and 2-pack.
    expect(sort("Milwaukee M12 REDLITHIUM CP3.0 Battery 2-pack")).toBe(CP3);
    expect(sort("Milwaukee M12 REDLITHIUM XC3.0 Battery 2-pack")).toBe(6);
    expect(titleRulesOut({ title: "Milwaukee M12 CP3.0 battery", mpn: null }, 6, packs)).toBe(true);
    // A lot with both may have either.
    const both = "Milwaukee M12 CP3.0 and XC3.0 batteries";
    expect(titleRulesOut({ title: both, mpn: null }, 6, packs)).toBe(false);
    // "XC6.0" says the "XC" of a name that writes them apart.
    expect(sort("Milwaukee M12 XC6.0 battery")).toBe(7);
  });

  test("a capacity typed with a space after its point is read", () => {
    expect(of("M12 12V Lithium-Ion XC Extended Capacity Battery Pack 6. 0Ah").modelId).toBeNull();
    expect(out("M12 High Output Battery Pack 6. 0Ah", 2)).toBe(true);
    expect(out("M12 High Output Battery Pack 5. 0Ah", 2)).toBe(false);
  });
});

describe("learning more of a line doesn't loosen what's known", () => {
  // A line with single items, then the same with another size and two kits, whose names say what's
  // in them ("XC6.0 Starter Kit") and not what each thing is ("Battery").
  const inLine =
    (brand: string, name: string) =>
    (id: number, displayName: string, aliases: string[] = []): CatalogModel => ({
      id,
      key: `k${id}`,
      brand,
      line: { key: `${brand}|${name.toLowerCase()}`, name },
      displayName,
      status: "established",
      aliases,
    });
  const m12 = inLine("milwaukee", "Milwaukee M12");
  const CP2 = 1;
  const CP3 = 3;
  const XC3 = 4;
  const XC5 = 5;
  const XC6 = 6;
  const KIT6 = 7;
  const singles = [
    m12(CP2, "Milwaukee M12 Lithium-Ion Battery Red (48-11-2420)", ["cp2.0", "2ah"]),
    m12(2, "Milwaukee M12 12V 1.5Ah Red Lithium-Ion Battery (48-11-2411)"),
    m12(CP3, "Milwaukee M12 REDLITHIUM 3.0 12V 3Ah Lithium-Ion Battery 48-11-2430", ["cp3.0"]),
    m12(XC3, "Milwaukee M12 XC 3.0 Battery Pack 12V 3.0Ah 36Wh 48-11-2402"),
    m12(XC5, "Milwaukee M12 High Output XC5.0 Lithium-Ion Battery Pack (48-11-2450)"),
  ];
  const learned = [
    ...singles,
    m12(XC6, "Milwaukee 48-11-2460 M12 XC 12V 6.0 Ah Extended Capacity Lithium-Ion Battery", [
      "6ah",
    ]),
    m12(KIT6, "Milwaukee M12 REDLITHIUM XC6.0 Starter Kit 48-59-2462"),
    m12(8, "Milwaukee 48-59-2450P M12 High Output Dual XC5.0 Kit"),
  ];
  const indexOf = (models: CatalogModel[]) =>
    indexCatalog({ version: 1, models, codes: new Map() });
  const sorter = (models: CatalogModel[]) => {
    const index = indexOf(models);
    return (title: string) =>
      classify({ title, description: null, mpn: null, condition: null }, index);
  };
  const of = sorter(learned);

  test("a title with no size isn't one of the sizes, however many of its words it has", () => {
    for (const title of [
      "Milwaukee M12 and M18 12-Volt/18-Volt Lithium-Ion Multi-Voltage Battery Charger",
      "Milwaukee M12 12-Volt Lithium-Ion Cordless Reciprocating Saw (Tool-Only)",
      "2 Pack 12V Replacement Battery Pack compatible with Milwaukee M12",
    ])
      expect([title, of(title).modelId]).toEqual([title, null]);
    // Nor a watch, whose names give sizes too, by its other words.
    const fenix = inLine("garmin", "Garmin Fenix 8");
    const watch = sorter([
      fenix(1, "Garmin Fenix 8 47mm AMOLED Sapphire"),
      fenix(2, "Garmin Fenix 8 51mm Solar Titanium"),
    ]);
    expect(watch("Garmin Fenix 8 Solar Titanium watch").modelId).toBeNull();
    expect(watch("Garmin Fenix 8 51mm Solar watch").modelId).toBe(2);
    expect(watch("Garmin Fenix 8 Solar Titanium 51").modelId).toBe(2);
  });

  test("a size that tells generations apart isn't asked of a title that says the generation", () => {
    const a7 = inLine("sony", "Sony Alpha a7");
    const camera = sorter([
      a7(1, "Sony Alpha a7 IV 33MP Mirrorless Camera (Body Only)"),
      a7(2, "Sony Alpha a7 III 24.2MP Mirrorless Camera (Body Only)"),
    ]);
    expect(camera("Sony a7 IV body").modelId).toBe(1);
  });

  test("kits don't make a word of the single items an edition of one of them", () => {
    // "Lithium-Ion" is in most of the batteries' names, and in no kit's.
    expect(sorter(singles)("Milwaukee M12, 2ah batteries.").modelId).toBe(CP2);
    const kits = [
      m12(9, "Milwaukee 48-59-2450B M12 XC5.0 High Output Charger Kit"),
      m12(10, "Milwaukee M12 CP2.0 Starter Kit 48-59-2420"),
      m12(11, "Milwaukee M12 XC3.0 Starter Kit 48-59-2432"),
    ];
    expect(sorter([...learned, ...kits])("Milwaukee M12, 2ah batteries.").modelId).toBe(CP2);
  });

  test("a kit is a kit only when the title says so", () => {
    expect(of("Two Milwaukee M12 6.0 Ah REDLITHIUM-ION Batteries").modelId).not.toBe(KIT6);
    expect(of("Milwaukee M12 REDLITHIUM XC6.0 Starter Kit").modelId).toBe(KIT6);
    // With only the kit learned, a battery like the one in it isn't the kit.
    const kitOnly = learned.filter((m) => m.id !== XC6);
    expect(sorter(kitOnly)("Milwaukee M12 REDLITHIUM XC6.0 battery").modelId).toBeNull();
    // A lens kit is said by the lens, a size no body comes in.
    const a7 = inLine("sony", "Sony a7 IV");
    const camera = sorter([
      a7(1, "Sony a7 IV Mirrorless Camera Body"),
      a7(2, "Sony a7 IV Mirrorless Camera 28-70mm Lens Kit"),
    ]);
    expect(camera("Sony a7 IV with 28-70mm").modelId).toBe(2);
  });

  test("nor is a single item what's in a kit, when the title says kit and what else is in it", () => {
    for (const title of [
      "Milwaukee M12 2X CP2.0 2.0 Ah Batteries + FUEL Bag + Charger Starter Kit Genuine",
      "Milwaukee M12 REDLITHIUM CP3.0 Battery with Charger Starter Kit",
      "Milwaukee M12 CP3.0 battery & charger bundle",
    ])
      expect([title, of(title).modelId, of(title).candidates]).toEqual([title, null, []]);
    // The kit, once it's learned, also when the title writes its "XC5.0" apart.
    const kit5 = m12(9, "Milwaukee 48-59-2450B M12 XC5.0 High Output Charger Kit", ["charger kit"]);
    const title = "Milwaukee M12 XC High Output 5.0 Ah Battery Pack with Charger Starter Kit";
    expect(of(title).modelId).not.toBe(XC5);
    expect(sorter([...learned, kit5])(title).modelId).toBe(9);
    // Something else in it but no kit, a kit with nothing else, or only its box: still the item.
    for (const same of [
      "Milwaukee M12 REDLITHIUM CP3.0 battery with charger",
      "Milwaukee M12 REDLITHIUM CP3.0 battery kit",
      "Milwaukee M12 REDLITHIUM CP3.0 battery kit with box and papers",
    ])
      expect([same, of(same).modelId]).toEqual([same, CP3]);
  });

  test("nor is it by its own part number, when the title calls it a kit of what kits have", () => {
    const kit6 = m12(
      KIT6,
      "Milwaukee M12 REDLITHIUM XC6.0 Battery & Charger Starter Kit 48-59-2462",
    );
    const drill = m12(20, "Milwaukee 3404-22 M12 FUEL 1/2 in. Hammer Drill Driver");
    const models = [...learned.filter((m) => m.id !== KIT6), kit6, drill];
    const index = indexCatalog({
      version: 1,
      models,
      codes: new Map([
        ["48112420", CP2],
        ["48592462", KIT6],
        ["340422", 20],
      ]),
    });
    const by = (title: string, mpn: string | null = null) =>
      classify({ title, description: null, mpn, condition: null }, index).modelId;
    for (const title of [
      "Milwaukee M12 2 Pack CP2.0 12V X2 2.0Ah Battery OEM (48-11-2420) & Charger Kit",
      "Milwaukee M12 12V 2.0Ah Battery & Charger Kit (48-11-2420)",
      "Milwaukee M12 CP2.0 2.0Ah Battery (48-11-2420) Charger Charging Kit w/ FUEL Bag",
      "Milwaukee M12 CP2.0 Battery Starter Kit 48-11-2420",
      // The other item first, by name or by its number alone.
      "Milwaukee M12 Charger 48-59-2401 + 48-11-2420 2.0Ah Battery Kit CP2.0 12V Tested",
      "Milwaukee M12 Charger & CP2.0 2.0Ah Battery Kit 48-11-2420",
      "Milwaukee M12 48-59-2401 + 48-11-2420 Battery Kit",
      // Another item's number too, by the kit's own.
      "Milwaukee M12 Inflator 2475-20 Kit XC6.0 Battery Charger 48-59-2462",
    ])
      expect([title, by(title)]).toEqual([title, null]);
    expect(by("Milwaukee M12 CP2.0 Battery & Charger Kit", "48-11-2420")).toBeNull();
    // Its number still says it's the item, or the kit, when the title does or says nothing else.
    expect(by("Milwaukee M12 CP2.0 Battery 48-11-2420")).toBe(CP2);
    expect(by("Milwaukee M12 CP2.0 Battery with charger 48-11-2420")).toBe(CP2);
    expect(by("Milwaukee M12 Battery Kit 48-11-2420")).toBe(CP2);
    expect(by("Milwaukee M12 XC6.0 Battery & Charger Kit 48-59-2462")).toBe(KIT6);
    // What a drill's number is sold as: a kit of the drill, whatever else is in it.
    for (const title of [
      "Milwaukee 3404-22 M12 FUEL Hammer Drill Kit with 2 Batteries & Charger",
      "Milwaukee M12 FUEL Drill Driver Kit 3404-22 Battery Charger Bag",
    ])
      expect([title, by(title)]).toEqual([title, 20]);
  });

  test("a kit of another item with the product in it isn't the product, nor its kit", () => {
    const kit4 = m12(9, "Milwaukee M12 4.0 Battery, Charger Bag Kit 48-59-2440B Lithium");
    const sort = sorter([...learned, kit4]);
    for (const title of [
      "Milwaukee M12 FUEL 12V Brushless 1/4 in. Hex Impact Driver Kit w/ 2.0Ah Battery",
      'New Milwaukee FUEL 1/2" Hammer Drill Driver M12 kit 2.0',
      "Milwaukee M12 3-Plane Laser Level Kit with One 4.0 Ah Battery, Charger",
      "Milwaukee M12 Kit with 2.0Ah Red Battery",
    ])
      expect([title, sort(title).modelId]).toEqual([title, null]);
    expect(sort("Milwaukee M12 4.0Ah Battery and Charger Kit").modelId).toBe(9);
    // "ONE+ 18V" joins nothing, and what sort of kit it is says nothing of what's in it.
    const ryobi = inLine("ryobi", "Ryobi ONE+");
    const one = sorter([ryobi(1, "Ryobi ONE+ 18V Cordless 1/2 in. Drill Driver")]);
    expect(one("Ryobi ONE+ 18V Cordless 1/2 in. Drill Driver Kit").modelId).toBe(1);
    expect(one("Ryobi ONE+ 18V Drill Driver Compact Kit").modelId).toBe(1);
    const plane = sorter([inLine("revell", "Revell P-51")(1, "Revell P-51 Mustang 1/32 Plane")]);
    expect(plane("Revell P-51 Mustang 1/32 Plane Model Kit").modelId).toBe(1);
  });

  test("a title that says two are in a kit is the kit that has two", () => {
    const DUAL = 8;
    const one = m12(9, "Milwaukee 48-59-2450B M12 XC5.0 High Output Charger Kit", ["charger kit"]);
    const sort = sorter([...learned, one]);
    for (const title of [
      "Milwaukee M12 REDLITHIUM HIGH OUTPUT XC5.0 Kit 2 Batteries + Charger",
      "Milwaukee M12 REDLITHIUM High Output XC5.0 5Ah Batteries (2) with Charger Kit",
      "Milwaukee M12 High Output XC5.0 2-Pack Kit w/ Charger",
      "Milwaukee M12 High Output Kit, Two XC5.0 Batteries and Charger",
    ])
      expect([title, sort(title).modelId]).toEqual([title, DUAL]);
    expect(sort("Milwaukee M12 High Output XC5.0 Battery and Charger Kit").modelId).toBe(9);
    // Without a kit that says so, the count may just be missing from the one known.
    const alone = sorter([...singles, one]);
    expect(alone("Milwaukee M12 High Output XC5.0 Charger Kit 2 Batteries").modelId).toBe(9);
  });

  test("a line's name without its first words needs the brand or one of them", () => {
    const camera = sorter([
      inLine("canon", "Canon EOS R6")(1, "Canon EOS R6 Mirrorless Camera Body"),
      inLine("sony", "Sony Alpha a7")(2, "Sony Alpha a7 Mirrorless Camera"),
      inLine("milwaukee", "Milwaukee M12")(3, "Milwaukee M12 Battery"),
    ]);
    // Another maker's, whatever words of the product's it has.
    for (const title of [
      "2007 Yamaha R6",
      "2017-2023 YAMAHA R6 FAIRINGS BRAND NEW SET",
      "Yamaha YZF R6 body kit",
      "R6 2009",
      "Audi A7 body kit",
    ])
      expect([title, camera(title)]).toEqual([
        title,
        expect.objectContaining({ modelId: null, candidates: [], line: null }),
      ]);
    for (const title of ["Canon R6 body", "Canon mirrorless camera R6 body", "EOS camera R6 body"])
      expect([title, camera(title).modelId]).toEqual([title, 1]);
    expect(camera("Sony a7 camera").modelId).toBe(2);
    expect(camera("Alpha mirrorless a7 camera").modelId).toBe(2);
    // One word long, it leaves nothing out.
    expect(camera("M12 battery").line).toBe("milwaukee|milwaukee m12");
  });

  test("the box alone isn't what came in it", () => {
    const camera = sorter([inLine("canon", "Canon EOS R6")(1, "Canon EOS R6 Camera Body")]);
    for (const title of ["USED Canon EOS R6 Body BOX ONLY", "Canon EOS R6 Body - Empty Box"])
      expect([title, camera(title).flags.includes("accessory")]).toEqual([title, true]);
    expect(camera("Canon EOS R6 Body in box only used once").flags).not.toContain("accessory");
  });

  test("a later version isn't the model without one, known or not", () => {
    const R6 = 1;
    const R6II = 2;
    const r6 = inLine("canon", "Canon EOS R6")(R6, "Canon EOS R6 Mirrorless Camera Body");
    const bose = inLine("bose", "Bose QuietComfort 35");
    const qc = bose(3, "Bose QuietComfort 35 Wireless Headphones");
    const a7 = inLine("sony", "Sony Alpha a7")(4, "Sony Alpha a7 Mirrorless Camera");
    const only = sorter([r6, qc, a7]);
    for (const title of [
      "Canon EOS R6 Mark II Mirrorless Camera Body",
      "Canon EOS R6 II Mirrorless Camera Body",
      "Canon EOS R6 mk3 Mirrorless Camera Body",
      "Canon R6 MII Mirrorless Camera Body",
      "Bose QuietComfort 35 II Wireless Headphones",
      "Bose QuietComfort 35 Series II Wireless Headphones",
      "Sony A7M2 Mirrorless Camera",
      "Sony a7III Mirrorless Camera",
    ])
      expect([title, only(title).modelId, only(title).candidates]).toEqual([title, null, []]);
    // The first of them, and a count.
    for (const title of [
      "Canon EOS R6 Mirrorless Camera Body",
      "Canon EOS R6 Mark I Mirrorless Camera Body",
      "Canon EOS R6 2 Batteries Mirrorless Camera Body",
    ])
      expect([title, only(title).modelId]).toEqual([title, R6]);
    // The later one, once it's known, in a line of its own; and a name that says its version itself.
    const mark2 = inLine("canon", "Canon EOS R6 Mark II");
    const both = sorter([r6, mark2(R6II, "Canon EOS R6 Mark II Mirrorless Camera Body")]);
    expect(both("Canon EOS R6 Mark II Body Only").modelId).toBe(R6II);
    expect(both("Canon EOS R6 Body Only").modelId).toBe(R6);
  });

  test("a product whose own name says what comes with it may be called a kit", () => {
    const r6 = inLine("canon", "Canon EOS R6");
    const LENS = 2;
    const camera = sorter([
      r6(1, "Canon EOS R6 Mark II 24.2MP Mirrorless Camera Body"),
      r6(LENS, "Canon EOS R6 Mark II 24.2MP Mirrorless Camera with 24-105mm Lens"),
    ]);
    expect(camera("Canon EOS R6 Mark II kit with 24-105mm lens").modelId).toBe(LENS);
    expect(camera("Canon EOS R6 Mark II Camera with 24-105mm III Lens Kit").modelId).toBe(LENS);
    // With more than that, it's another kit.
    expect(camera("Canon EOS R6 Mark II with 24-105mm Lens + Tripod Kit").modelId).toBeNull();
    const tools = inLine("black decker", "Black+Decker 20V MAX");
    const drill = sorter([tools(1, "Black+Decker 20V MAX LDX120 Drill Driver")]);
    expect(drill("BLACK+DECKER 20V MAX LDX120 Drill Driver Kit").modelId).toBe(1);
  });

  test("the line's usual word before an edition isn't another edition", () => {
    expect(of("Milwaukee M12 REDLITHIUM XC6.0 12V 6.0Ah Battery 2-Pack").modelId).toBe(XC6);
    expect(of("Milwaukee M12 Red Lithium XC 6.0 Extended Capacity Battery").modelId).toBe(XC6);
    expect(of("Milwaukee M12 REDLITHIUM XC6.0 Battery Pack Red").modelId).toBe(XC6);
    expect(of("Milwaukee M12 REDLITHIUM XC3.0 Battery").modelId).toBe(XC3);
    expect(of("Milwaukee M12 REDLITHIUM HIGH OUTPUT XC5.0 Battery").modelId).toBe(XC5);
    // Most of this line is a Pro, but that's no way to describe the one that isn't.
    const iphone = inLine("apple", "Apple iPhone 15");
    const phone = sorter([
      iphone(1, "Apple iPhone 15 Pro 128GB (Unlocked)"),
      iphone(2, "Apple iPhone 15 Pro 256GB (Unlocked)"),
      iphone(3, "Apple iPhone 15 Pro Max 512GB (Unlocked)"),
      iphone(4, "Apple iPhone 15 Factory Unlocked 128GB"),
    ]);
    expect(phone("Apple iPhone 15 Pro Factory Unlocked 128GB").modelId).toBe(1);
  });

  test("a capacity the name writes with its unit rules out another written without", () => {
    expect(of("M12 xc 4.0 battery").modelId).toBeNull();
    const index = indexOf(learned);
    expect(titleRulesOut({ title: "M12 xc 4.0 battery", mpn: null }, XC6, index)).toBe(true);
    expect(of("M12 xc 6.0 battery").modelId).toBe(XC6);
  });
});

describe("a line with a single item, its 2-pack and kits with it", () => {
  const inLine =
    (brand: string, name: string) =>
    (id: number, displayName: string, aliases: string[] = []): CatalogModel => ({
      id,
      key: `k${id}`,
      brand,
      line: { key: `${brand}|${name.toLowerCase()}`, name },
      displayName,
      status: "established",
      aliases,
    });
  const sorter = (models: CatalogModel[], codes: [string, number][] = []) => {
    const index = indexCatalog({ version: 1, models, codes: new Map(codes) });
    return {
      of: (title: string) =>
        classify({ title, description: null, mpn: null, condition: null }, index).modelId,
      out: (title: string, id: number) => titleRulesOut({ title, mpn: null }, id, index),
    };
  };
  const m12 = inLine("milwaukee", "Milwaukee M12");
  const CP3 = 3;
  const XC4 = 19;
  const KIT4 = 21;
  const PACK4 = 22;
  const others = [
    m12(1, "Milwaukee M12 Lithium-Ion Battery Red (48-11-2420)", ["cp2.0", "2ah"]),
    m12(CP3, "Milwaukee M12 REDLITHIUM 3.0 12V 3Ah Lithium-Ion Battery 48-11-2430", ["cp3.0"]),
    m12(8, "Milwaukee M12 XC 3.0 Battery Pack 12V 3.0Ah 36Wh 48-11-2402"),
    m12(9, "Milwaukee M12 High Output XC5.0 Lithium-Ion Battery Pack (48-11-2450)"),
  ];
  const single = (aliases: string[]) =>
    m12(XC4, "Milwaukee M12 4.0 RedLithium Extended Capacity Battery Pack (48-11-2440)", aliases);
  const kits = [
    m12(20, "Milwaukee Tool 48-59-2440 M12 Redlithium Xc4.0 Starter Kit"),
    m12(KIT4, "Milwaukee M12 4.0 Battery, Charger Bag Kit 48-59-2440B"),
  ];
  const codes: [string, number][] = [
    ["48112420", 1],
    ["48112430", CP3],
    ["48112402", 8],
    ["48112450", 9],
    ["48112440", XC4],
    ["48592440", 20],
    ["48592440B", KIT4],
    ["48112442", PACK4],
  ];

  test("a word after a bare number is the edition, not the number's unit", () => {
    // Its name says "4.0 RedLithium", and nothing of "XC".
    const { of } = sorter([...others, single([]), ...kits], codes);
    expect(of("Milwaukee M12 REDLITHIUM XC4.0 12V 4.0Ah Li-Ion Battery Pack Black")).toBe(XC4);
  });

  test("a model name is said by its letters and the size it stands for, in two places", () => {
    const { of } = sorter([...others, single(["xc4.0"]), ...kits], codes);
    expect(of("Milwaukee M12 12-Volt Lithium-Ion XC Extended Capacity Battery Pack 4.0Ah")).toBe(
      XC4,
    );
    expect(of("Milwaukee M12 REDLITHIUM CP 4.0Ah")).not.toBe(8);
  });

  test("what a kit has in it isn't an edition a single item lacks", () => {
    const { out } = sorter([...others, single(["xc4.0"]), ...kits], codes);
    expect(out("Milwaukee M12 Charger + CP3.0 & CP1.5 Batteries", CP3)).toBe(false);
  });

  test("a title with another item's part number isn't surely the product, nor its kit", () => {
    const { of } = sorter([...others, single(["xc4.0"]), ...kits], codes);
    for (const title of [
      "Milwaukee M12 ROVER LED Flood Light 2367-20 + XC4.0 Battery + Charger",
      "Milwaukee 2520-21XC M12 FUEL HACKZALL Kit w/ XC4.0 Battery, Charger",
      "Milwaukee 2560-20 M12 FUEL Extended Reach Ratchet with XC4.0 Battery",
    ])
      expect([title, of(title)]).toEqual([title, null]);
    // The product's own part number cut short isn't another item's.
    const fenix = inLine("garmin", "Garmin Fenix 8");
    const watch = sorter(
      [fenix(1, "Garmin Fenix 8 47mm AMOLED Sapphire"), fenix(2, "Garmin Fenix 8 51mm Solar")],
      [
        ["0100290420", 1],
        ["0100290710", 2],
      ],
    );
    expect(watch.of("Garmin Fenix 8 47mm AMOLED Sapphire 010-02904")).toBe(1);
  });

  test("a 2-pack is the 2-pack only when the title says how many", () => {
    const { of } = sorter(
      [
        ...others,
        single(["xc4.0"]),
        ...kits,
        m12(PACK4, "Milwaukee M12 XC 4.0Ah 12V Battery 2-Pack 48-11-2442"),
      ],
      codes,
    );
    expect(of("Milwaukee M12 XC 4.0Ah 12V Battery")).toBe(XC4);
    expect(of("Milwaukee M12 REDLITHIUM XC 4.0Ah 12V Battery 2-Pack")).toBe(PACK4);
    const hue = inLine("philips", "Philips Hue");
    const bulb = sorter([
      hue(1, "Philips Hue White Ambiance 60W Smart LED Bulb"),
      hue(2, "Philips Hue White A19 60W Smart Bulb 4-Pack"),
    ]);
    expect(bulb.of("Philips Hue White A19 60W smart bulb")).not.toBe(2);
    expect(bulb.of("Philips Hue White A19 60W smart bulbs, 4 pack")).toBe(2);
  });
});

describe("words written run together or apart", () => {
  // One product's name says "Red Lithium", its siblings' and the sellers' "REDLITHIUM".
  const line = { key: "milwaukee|m12", name: "Milwaukee M12" };
  const model = (id: number, displayName: string, aliases: string[]): CatalogModel => ({
    id,
    key: `k${id}`,
    brand: "milwaukee",
    line,
    displayName,
    status: "established",
    aliases,
  });
  const index = indexCatalog({
    version: 1,
    models: [
      model(1, "Milwaukee M12 Lithium-Ion Battery Red (48-11-2420)", ["cp2.0", "2ah"]),
      model(2, "Milwaukee M12 REDLITHIUM 2.5Ah Battery 48-11-2425", ["2.5ah"]),
      model(3, "Milwaukee M12 REDLITHIUM 3.0 12V 3Ah Lithium-Ion Battery 48-11-2430", ["cp3.0"]),
    ],
    codes: new Map(),
  });
  const id = (title: string) =>
    classify({ title, description: null, mpn: null, condition: null }, index).modelId;

  test("a word run together is the product's own, not another edition of the line", () => {
    expect(id("Milwaukee M12 REDLITHIUM CP2.0 Battery")).toBe(1);
    expect(id("M12 REDLITHIUM 2.0 Compact Battery")).toBe(1);
    expect(id("Milwaukee M12 Red Lithium CP2.0 battery")).toBe(1);
    expect(id("Milwaukee M12 Red Lithium 3.0 battery")).toBe(3);
  });

  test("a word run onto the line's number is the next word", () => {
    const phone = (n: number, displayName: string, name: string): CatalogModel => ({
      ...model(n, displayName, []),
      brand: name.split(" ")[0]?.toLowerCase() ?? "",
      line: { key: name.toLowerCase(), name },
    });
    const phones = indexCatalog({
      version: 1,
      models: [
        phone(1, "Apple iPhone 15 Pro Max 256GB", "Apple iPhone 15"),
        phone(2, "Apple iPhone 15 128GB", "Apple iPhone 15"),
        phone(3, "Samsung Galaxy S24 Ultra 256GB", "Samsung Galaxy S24"),
      ],
      codes: new Map(),
    });
    const of = (title: string) =>
      classify({ title, description: null, mpn: null, condition: null }, phones).modelId;
    expect(of("iPhone 15pro max 256GB silver")).toBe(1);
    expect(of("iphone15pro max 256GB")).toBe(1);
    expect(of("Samsung Galaxy S24ultra 256GB")).toBe(3);
    expect(of("iPhone 14pro max 256GB")).toBeNull();
    expect(of("iPhone 15e 128GB")).toBeNull();
  });
});

describe("part numbers in text", () => {
  test("hyphenated, slashed or long codes count; sizes, words and model names don't", () => {
    expect(codesIn("Milwaukee 48-11-1865 battery")).toContain("48111865");
    expect(codesIn("Sony ILCE-7M4/B body")).toContain("ILCE7M4");
    expect(codesIn("Garmin Fenix 8 47mm AMOLED")).toEqual([]);
    expect(codesIn("Sony a7 IV 28-70mm")).toEqual([]);
    // A count isn't a code: it would tie every 2-pack, of any product, together.
    expect(codesIn("Milwaukee M12 CP3.0 2-Pack 2PK 48-11-2430")).toEqual(["48112430"]);
  });

  test("another item's hyphenated part number marks a kit or bundle; the product's own doesn't", () => {
    const battery = new Set(["48112420"]);
    expect(
      otherDashedCodes("Milwaukee M12 FUEL Impact Driver 3453-20 w/ CP2.0 Battery", battery),
    ).toEqual(["345320"]);
    expect(otherDashedCodes("M12 CP2.0 Battery 48-11-2420 + Charger 48-59-2401", battery)).toEqual([
      "48592401",
    ]);
    expect(
      otherDashedCodes(
        "Garmin Fenix 8 51mm 010-02905-00 with band 010-13111-00",
        new Set(["0100290500"]),
      ),
    ).toEqual(["0101311100"]);
    // The product's own, a seller's prefix on it, sizes, voltages and years aren't another item.
    expect(otherDashedCodes("M12 REDLITH CP2.0 BATT MLW48-11-2420", battery)).toEqual([]);
    expect(otherDashedCodes("Milwaukee 48-11-2420 12-Volt M12 CP2.0 Battery", battery)).toEqual([]);
    expect(
      otherDashedCodes("Sony a7 IV 28-70mm Kit 2024-2025 model", new Set(["ILCE7M4"])),
    ).toEqual([]);
    expect(otherDashedCodes("Ratchet 1/2-20 thread", battery)).toEqual([]);
  });
});

describe("names that can't identify a product", () => {
  test('a saved name like "for" or "48 11" is ignored, so it can\'t claim every title', () => {
    const zap: CatalogModel = {
      id: 1,
      key: "name:acme|zap",
      brand: "acme",
      line: null,
      displayName: "Acme Zap",
      status: "provisional",
      aliases: ["zap", "for", "48 11", "48 11 1865", "for zap 4"],
    };
    const idx = indexCatalog({ version: 1, models: [zap], codes: new Map([["48111865", 1]]) });
    const modelOf = (title: string) =>
      classify({ title, description: null, mpn: null, condition: null }, idx).modelId;
    expect(modelOf("Garmin quickfit 26mm band for fenix , epix ..")).toBeNull();
    expect(modelOf("Garmin Fenix 6X Sapphire (Trade for ?)")).toBeNull();
    expect(modelOf("Size 48 11 jacket")).toBeNull();
    expect(modelOf("Acme 48-11-1865 battery")).toBe(1);
    expect(modelOf("Acme Zap battery")).toBe(1);
    expect(
      classify({ title: "Battery for Zap 4", description: null, mpn: null, condition: null }, idx)
        .flags,
    ).toContain("accessory");
  });
});

describe("accessories, by how they're phrased", () => {
  test("what's for a number of people isn't for a product", () => {
    for (const title of [
      "Dining Table for 6 people",
      "Expandable Dining Table for 6 or 8 - Priced for Fast Sale",
      "Dining Table for 6 * Table, Chairs & Bench",
      "Dining table for 6 with chairs",
      "Round Dining Table for 4-6, Walnut",
      "Patio Set for 4, 47.2-Inch Table",
      "Good for 4-10 People, extendable table",
      "Tent for up to 8 persons",
      'Mountain Bike, Fits Riders 60"+, Teal',
      "Dome Tent, Fits 2 Queen Beds",
      "Board game for 2-4 players",
      "Puzzle for 3 to 5 year olds",
    ])
      expect([title, run(title).flags]).toEqual([title, []]);
  });

  test("nor is who or what age it's for, whatever number comes later", () => {
    for (const title of [
      "20-Inch Girls Mountain Bike For Age 7-12 Years",
      'URLIFE 20" 3.0 Fat Tire Electric Bike for Adult 1000W 48V13AH Electric Bicycle',
      '24" Pink Mountain Bike, 7-Speed, V-Brake for Ages 10-17',
      "Mountain Bike for Teenagers Girls, 21 Speeds",
      "1350-Piece Modular City Hospital Set - Ideal Gift for Ages 10+",
      "Flower Bouquet Set for 14+ Zonecytd Block",
      "High Chair for Babies & Toddlers 6",
      "Tent for 100 Guests",
      "The Ultimate Couple's Board Game for Date Night & Romance (2-4 PLAYERS)",
    ])
      expect([title, run(title).flags]).toEqual([title, []]);
    for (const title of ["Case for iPhone 15+", "Kids seat for Trek FX3", "Kit for 14 + 15 Pro"])
      expect([title, run(title).flags]).toEqual([title, ["accessory"]]);
  });

  test('a title that starts with "For" is one only when it names a product', () => {
    for (const title of [
      "For the Gods! Factory Sealed Family Board Game Night",
      "For Whom the Bell Tolls hardcover",
    ])
      expect([title, run(title).flags]).toEqual([title, []]);
    for (const title of [
      "For Milwaukee Battery Holder",
      "For iPhone 15 Clear Case",
      "For Garmin Fenix 8 Silicone Band",
      "For Milwaukee 18V 48-11-1865 Battery",
    ])
      expect([title, run(title).flags.includes("accessory")]).toEqual([title, true]);
  });

  test("nor is a decade a model, or a price for all of them", () => {
    for (const title of [
      "Dining Table by a Danish Designer for Ikea, 1990s",
      "Console Table by a Studio for Zanotta, Italy, 1970s",
      "Murano lamp for Mazzega 60s",
      "PS games $10 each, $50 for all 5",
    ])
      expect([title, run(title).flags]).toEqual([title, []]);
    expect(run("Wall rack for Ikea 1990s KX4").flags).toEqual(["accessory"]);
  });
  test("nor is what's sold for a price", () => {
    for (const title of ["Side table $35 ea. or two for $59", "Folding cart (2 for $1,200)"])
      expect([title, run(title).flags]).toEqual([title, []]);
  });

  test("a product after the number still is", () => {
    for (const title of [
      "Storage rack for 6 Milwaukee M18 batteries",
      "Seats for 4 M3",
      "Case for iPhone 15",
      "Filter for V11",
      "Case for 15 Pro Max",
      "Band for 6 7 8",
    ])
      expect([title, run(title).flags]).toEqual([title, ["accessory"]]);
  });
  test("an item for a product is an accessory, whatever it is", () => {
    for (const t of [
      "Silicone band for Garmin Fenix 8",
      "For Garmin Fenix 8 screen protector",
      "22mm Quickfit Watch Bands for Garmin Fenix 8 47mm",
      "Black And Red 51MM ISABAKE TPU Case Cover For Garmin Fenix 8 Solar",
      "Silicone band compatible with Garmin Fenix 8",
      // Products the catalog doesn't know: the product is named after "for".
      "USB charging cable for Sony WH-1000XM5 headphones",
      "2PCS Tempered Glass Film For DJI Osmo Pocket 4P/4/3 Remote Viewfinder",
      "For DJI Osmo Pocket 4P/4/3 Quick Release Folding Sunshade Sun Hood Shield",
      "Rear rack fits Trek FX 3 hybrid bike",
      // No number after "for", but a family the catalog knows.
      "Garmin quickfit 26mm band for fenix , epix ..",
    ]) {
      expect({ t, flags: run(t).flags }).toMatchObject({
        flags: expect.arrayContaining(["accessory"]),
      });
    }
  });
  test("a product described with its parts, extras or condition is not", () => {
    for (const t of [
      "Garmin Fenix 8 51 mm AMOLED GPS Smartwatch - Black/Pebble Gray Silicone Band",
      "Garmin Fenix 8 Pro AMOLED Edition 47mm Gray (GPS) Green Black Magnetic Band",
      "Garmin Fenix 8 51mm with extra band and charger",
      "Garmin Fenix 8 51mm titanium case sapphire",
      "Garmin Fenix 8 for parts or repair",
      "Garmin Fenix 8 for sale, 47mm",
      "Sony a7 IV kit with 28-70mm lens",
      "Trek FX 3 hybrid bike with rear rack and fenders",
    ]) {
      expect({ t, flags: run(t).flags }).not.toMatchObject({
        flags: expect.arrayContaining(["accessory"]),
      });
    }
  });
  test("a number later in the title isn't what it's for", () => {
    for (const t of [
      "2015 Honda Fit EX Hatchback 4D",
      "Honda Fit 2007",
      "Nike Mens Dri-Fit Tee 727-980",
      "Plaid Suit Jacket for Men 1 Piece Notched Lapel",
      "Blu-ray movies, 3 for $10",
      "An Eye for an Eye 1981 Blu-ray",
      "Building Set for Adults 10334",
    ]) {
      expect({ t, flags: run(t).flags }).not.toMatchObject({
        flags: expect.arrayContaining(["accessory"]),
      });
    }
    expect(run("Roof spoiler wing for 2006-2011 sedan").flags).toContain("accessory");
    expect(run("Headlights For 2009 2010 2011 2012 Ford F150").flags).toContain("accessory");
  });
  test("numbers that line up aren't read as a list of models it fits", () => {
    // Real products, with their model and part numbers side by side.
    for (const t of [
      "Sony Alpha a7 IV a7IV 33MP Mirrorless Camera Body",
      "Sony a7 IV 4K 60p Touchscreen LCD Full-Frame Mirrorless Camera",
      "Milwaukee M18 High Output Li-Ion Battery Pack, 6.0Ah 18V, 48-11-1865",
      "Garmin Fenix 8 47mm AMOLED, 2 bands",
      "DJI Mini 4 Pro Fly More Combo",
    ]) {
      expect({ t, flags: run(t).flags }).not.toMatchObject({
        flags: expect.arrayContaining(["accessory"]),
      });
    }
    // An accessory phrased only as a list gets through: people and the assistant prune those.
    expect(run("Garmin Fenix 8/7/6/5 Series Charger Dock").flags).not.toContain("accessory");
    // Phrased with "for", it's still an accessory.
    expect(run("Charger Dock for Garmin Fenix 8/7/6/5").flags).toContain("accessory");
  });
  test("without that phrasing, nothing is guessed from words", () => {
    // Some accessories get through; the search's own rules and the person's marks handle them.
    expect(run("Garmin Fenix 8 silicone band").flags).not.toContain("accessory");
  });
});

describe("the only product known in its line", () => {
  const made = (brand: string, items: [line: string, name: string, code: string][]) => {
    const models: CatalogModel[] = items.map(([line, displayName, code], i) => ({
      id: i + 1,
      key: `code:${code}`,
      brand,
      line: { key: `${brand}|${line.toLowerCase()}`, name: `${brand} ${line}` },
      displayName,
      status: "provisional",
      aliases: [],
    }));
    const at = indexCatalog({
      version: 1,
      models,
      codes: new Map(items.map(([, , code], i) => [code, i + 1])),
    });
    return (title: string) =>
      classify({ title, description: null, mpn: null, condition: "used" }, at);
  };
  const cells: [string, string, string][] = [
    ["Z12", "Acme Z12 XC4.0 Lithium-Ion Battery Pack", "40112440"],
    ["Z12", "Acme Z12 CP2.0 Lithium-Ion Battery Pack", "40112420"],
  ];

  test("a kit is one only when the title says so and gives its capacity", () => {
    const sort = made("acme", [
      ...cells,
      ["Z18", "Acme 40-59-1852B Z18 18 V Li-Ion XC5.0 Starter Kit Black", "40591852B"],
    ]);
    for (const title of [
      "Acme Z18 FUEL 18V Lithium-Ion Brushless Cordless 6-1/2 in. Circular Saw (Tool-Only)",
      "Acme Z18 18-Volt 2 Gal. Lithium-Ion Cordless Wet/Dry Vacuum (Vacuum-Only)",
      "Acme Z18 FUEL 18V Brushless Hammer Drill and Impact Driver Combo Kit (2-Tool)",
      "Acme Z18 XC 5.0 Battery",
      "Z18 18-Volt 5.0 Ah Lithium-Ion XC Extended Capacity Battery Pack",
    ]) {
      const c = sort(title);
      expect({ title, id: c.modelId, candidates: c.candidates }).toEqual({
        title,
        id: null,
        candidates: [],
      });
      expect(c.line).toBe("acme|z18");
    }
    for (const title of [
      "Acme Z18 REDLITHIUM XC5.0 Starter Kit",
      "Acme Z18 XC5.0 2 Batteries & Charger Kit",
      "Acme Z18 X2 2 Pack Battery Charger 40-59-1852B",
    ])
      expect({ title, id: sort(title).modelId }).toEqual({ title, id: 3 });
  });

  test("nor are items on their own one of several kits", () => {
    const sort = made("acme", [
      ["Z18", "Acme Z18 XC5.0 Starter Kit 18V Lithium-Ion", "40591852B"],
      ["Z18", "Acme Z18 XC6.0 Starter Kit 18V Lithium-Ion", "40591862B"],
    ]);
    const saw = sort("Acme Z18 FUEL 18V Lithium-Ion Circular Saw (Tool-Only)");
    expect([saw.modelId, saw.candidates]).toEqual([null, []]);
    expect(sort("Acme Z18 XC6.0 battery").modelId).toBeNull();
    expect(sort("Acme Z18 XC6.0 Starter Kit").modelId).toBe(2);
  });

  test("a capacity the brand's other lines come in several of must be in the title", () => {
    const sort = made("acme", [
      ...cells,
      ["Z18", "Acme Z18 18V XC5.0 Lithium-Ion Battery Pack", "40111850"],
    ]);
    expect(sort("Acme Z18 FUEL 18V Lithium-Ion Circular Saw").modelId).toBeNull();
    expect(sort("Acme Z18 18V Lithium-Ion Battery Pack").modelId).toBeNull();
    expect(sort("Acme Z18 XC5.0 battery").modelId).toBe(3);
  });

  test("a figure sellers leave out isn't asked for", () => {
    const sort = made("canon", [
      ["EOS R6", "Canon EOS R6 Mark II 24.2MP Mirrorless Camera Body", "5666C002"],
      ["EOS R6", "Canon EOS R6 Mark II 24.2MP Mirrorless Camera with 24-105mm Lens", "5666C011"],
      ["EOS R10", "Canon EOS R10 24.2MP 4K Mirrorless Camera Body", "5331C002"],
    ]);
    for (const title of [
      "Canon EOS R10 Mirrorless Camera - Black",
      "Canon EOS R10 Mirrorless Digital Camera with RF-S 18-150mm IS STM Lens",
    ])
      expect({ title, id: sort(title).modelId }).toEqual({ title, id: 3 });
  });
});

describe("what a title is for, when it isn't an accessory", () => {
  const flagged = (title: string) => run(title).flags.includes("accessory");
  const bare = indexCatalog({ version: 1, models: [], codes: new Map() });
  const unknown = (title: string) =>
    classify({ title, description: null, mpn: null, condition: null }, bare).flags.includes(
      "accessory",
    );

  test('a brand named only after "for" is another maker\'s, whatever part number it gives', () => {
    const c = run("M18 9.0Ah Battery 2 Pack for Milwaukee 18V Cordless Tools 48-11-1865");
    expect(c.modelId).toBe(idOf(HO));
    expect(c.flags).toContain("accessory");
    expect(flagged("M18 battery compatible with Milwaukee tools 48-11-1865")).toBe(true);
    expect(flagged("Milwaukee M18 6.0 Battery for Milwaukee tools 48-11-1865")).toBe(false);
    expect(flagged("M18 Milwaukee battery for sale 48-11-1865")).toBe(false);
  });

  test("an age, a count, fans and an anniversary aren't models", () => {
    for (const title of [
      "LEGO Ideas Family Tree 21346 for 18+ aged",
      "Puzzle Game for 3 Year Old Boys",
      "LEGO Icons Model Car Set for F1 Fans 10353",
      "LEGO Villain Icons for Disney 100th 43227 Set",
      "Reusable Filter for Coffee 3 Pack",
    ])
      expect({ title, accessory: unknown(title) }).toEqual({ title, accessory: false });
    for (const title of [
      "Clear Case for iPhone 15 Pack of 2",
      "Screen Protector for iPhone 15 3 Pack",
      "Case for Apple 10th Gen Tablet",
      "Light Kit for F1 Car 10353",
    ])
      expect({ title, accessory: unknown(title) }).toEqual({ title, accessory: true });
  });
});

describe("wanted ads on classifieds sites", () => {
  const ad = (title: string, price: number | null) =>
    classify(
      { title, description: null, mpn: null, condition: "used", classified: { price } },
      indexCatalog(catalog),
    );
  test("someone buying sells no product: none, and no line", () => {
    const title = "We buy Milwaukee M18 High Output XC6.0 batteries 48-11-1865";
    expect(ad(title, 40)).toMatchObject({
      modelId: null,
      candidates: [],
      line: null,
      flags: ["wanted_ad"],
    });
    // eBay takes no such ads: there, the words are part of an item's name.
    expect(run(title).modelId).not.toBeNull();
  });
  test("a listing for sale is read as before", () => {
    const title = "Milwaukee M18 High Output XC6.0 battery 48-11-1865, buyer must pick up";
    expect(ad(title, 90)).toEqual(run(title));
  });
});
