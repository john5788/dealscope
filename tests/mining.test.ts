// SPDX-License-Identifier: AGPL-3.0-or-later
// Catalog mining over synthetic eBay samples: one product per part number (design §7.2, §16;
// docs/design/specific-products.md §3.2).
import { describe, expect, test } from "bun:test";
import { type MinedProduct, mineSample, type SampleItem } from "../src/catalog/mining.ts";
import { batterySample, garminSample, sonySample } from "./fixtures/catalog/samples.ts";

const byCode = (products: MinedProduct[], code: string) =>
  products.find((p) => p.codes.includes(code));

describe("Milwaukee batteries", () => {
  const r = mineSample(batterySample().items);
  const ho = byCode(r.products, "48111865");
  const xc = byCode(r.products, "48111860");
  const twoPack = byCode(r.products, "48111862");
  const kit = byCode(r.products, "48591862S");

  test("each part number is its own product: single, plain XC6.0, 2-pack, starter kit", () => {
    expect(r.products.length).toBe(4);
    for (const p of [ho, xc, twoPack, kit]) expect(p).toBeDefined();
    expect(new Set([ho, xc, twoPack, kit]).size).toBe(4);
  });

  test("two ePIDs with one part number are one product, with its barcode", () => {
    expect(ho?.codes).toEqual(["48111865", "G45242999865"]);
    // The ePIDs are only how listings were joined; the key is the part number.
    expect(ho?.key).toBe("code:48111865");
  });

  test("all four are in the line Milwaukee M18, and none is called M18 alone", () => {
    for (const p of [ho, xc, twoPack, kit]) {
      expect(p?.line).toEqual({ key: "milwaukee|m18", name: "Milwaukee M18" });
      expect(p?.displayName).not.toBe("Milwaukee M18");
    }
  });

  test("names come from eBay's product titles, else the listings", () => {
    expect(ho?.displayName).toBe(
      "Milwaukee M18 REDLITHIUM HIGH OUTPUT XC6.0 Battery Pack 48-11-1865",
    );
    expect(kit?.displayName).toContain("Starter Kit");
  });

  test("accessories are left out by category and by phrasing", () => {
    // Chargers are filed in their own category; the adapters say "for Milwaukee M18".
    expect(r.excluded).toEqual({ offCategory: 10, accessory: 8 });
  });

  test("listings without details join by the part number in their title", () => {
    // 30 listed; 22 with details, and of the 8 without, the two titles with "48-11-1865".
    expect(ho?.support).toBeGreaterThan(22);
  });
});

describe("Sony a7 IV", () => {
  const r = mineSample(sonySample().items);
  const body = byCode(r.products, "ILCE7M4B");
  const kit = byCode(r.products, "ILCE7M4K");

  test("the body is one product: two ePIDs, two part number spellings, one barcode", () => {
    expect(body?.codes).toEqual(["G27242900004", "ILCE7M4", "ILCE7M4B"]);
    expect(body?.displayName).toBe("Sony Alpha a7 IV 33MP Mirrorless Camera Black (Body Only)");
  });

  test("the kit is a separate product with its own part number", () => {
    expect(kit).toBeDefined();
    expect(kit).not.toBe(body);
    expect(kit?.displayName).toContain("28-70mm");
  });

  test("the a7 III that comes up is its own product, in the same line", () => {
    const iii = byCode(r.products, "ILCE7M3");
    expect(iii).toBeDefined();
    expect(iii?.line?.key).toBe(body?.line?.key as string);
  });

  test("batteries phrased for the camera aren't products", () => {
    expect(byCode(r.products, "NPFZ100")).toBeUndefined();
  });
});

describe("Garmin Fenix 8", () => {
  const r = mineSample(garminSample().items);

  test("sizes and displays are separate products; colours merge, keeping both part numbers", () => {
    const f8 = r.products.filter((p) => p.line?.key === "garmin|fenix 8");
    expect(f8.map((p) => p.codes.filter((c) => !c.startsWith("G"))).sort()).toEqual([
      ["0100290300", "0100290301"],
      ["0100290400", "0100290401"],
      ["0100290500", "0100290501"],
      ["0100290600", "0100290601"],
    ]);
  });

  test("names lose the colour", () => {
    const p = byCode(r.products, "0100290501");
    expect(p?.displayName).toBe("Garmin fenix 8 51mm AMOLED GPS Watch");
  });

  test("the names sellers use set a product apart from its line", () => {
    const p = byCode(r.products, "0100290600");
    expect(p?.aliases.some((a) => a.includes("solar"))).toBe(true);
  });

  test("the Fenix 7 is its own line; bands are another category", () => {
    expect(byCode(r.products, "0100254000")?.line?.key).toBe("garmin|fenix 7");
    expect(byCode(r.products, "0101328000")).toBeUndefined();
  });
});

describe("small cases", () => {
  const item = (title: string, extra: Partial<SampleItem> = {}): SampleItem => ({
    title,
    price: 100,
    condition: "used",
    categoryId: "1",
    categoryPath: "Things",
    mpn: null,
    ...extra,
    aspects: { Brand: "Acme", ...(extra.aspects ?? {}) },
  });

  test("a product needs three listings, or one with eBay product data and a part number", () => {
    const few = mineSample([
      item("Acme Zap 4", { mpn: "ZP-4000" }),
      item("Acme Zap 4", { mpn: "ZP-4000" }),
    ]);
    expect(few.products).toEqual([]);
    const known = mineSample([
      item("Acme Zap 4", {
        mpn: "ZP-4000",
        epid: "1",
        product: { title: "Acme Zap 4 Drill", mpns: ["ZP-4000"], gtins: [] },
      }),
    ]);
    expect(known.products.map((p) => p.key)).toEqual(["code:ZP4000"]);
  });

  test("listings with no part number, barcode or ePID make no product", () => {
    const r = mineSample(
      [1, 2, 3, 4].map(() => item("Acme Zap 4", { aspects: { Model: "Zap 4" } })),
    );
    expect(r.products).toEqual([]);
  });

  test("a Model field typed as a part number isn't one", () => {
    // "Zap 4" in the MPN field normalizes to ZAP4: a model name, not a part number.
    const r = mineSample(
      [1, 2, 3].map(() => item("Acme Zap 4", { mpn: "Zap 4", aspects: { Model: "Zap 4" } })),
    );
    expect(r.products).toEqual([]);
  });

  test("a code shared by three or more part numbers is a family, not one product", () => {
    const r = mineSample([
      ...[1, 2, 3].map(() => item("Acme Zap 4 small", { mpn: "ZP-4001", epid: "9" })),
      ...[1, 2, 3].map(() => item("Acme Zap 4 medium", { mpn: "ZP-4002", epid: "9" })),
      ...[1, 2, 3].map(() => item("Acme Zap 4 large", { mpn: "ZP-4003", epid: "9" })),
    ]);
    expect(r.products.map((p) => p.codes).sort()).toEqual([["ZP4001"], ["ZP4002"], ["ZP4003"]]);
  });

  test("filler words and part number pieces never become names", () => {
    const r = mineSample([
      ...[1, 2, 3, 4].map(() =>
        item("Acme Zap 4 battery 48-11-1000", { mpn: "48-11-1000", aspects: { Model: "Zap 4" } }),
      ),
    ]);
    const aliases = r.products.flatMap((p) => p.aliases);
    expect(aliases).not.toContain("for");
    expect(aliases.some((a) => /\b(48|11|1000)\b/.test(a))).toBe(false);
  });
});

// What live lookups turned up (December 2026): sellers' typos, eBay products attached to the wrong
// edition, listings eBay links only by product ID, and item specifics too noisy to compare.
describe("messy seller data", () => {
  const item = (title: string, extra: Partial<SampleItem> = {}): SampleItem => ({
    title,
    price: 100,
    condition: "used",
    categoryId: "1",
    categoryPath: "Things",
    mpn: null,
    ...extra,
    aspects: { Brand: "Acme", ...(extra.aspects ?? {}) },
  });
  /** A listing the sample fetched no details for: title and ePID only. */
  const bare = (title: string, epid: string): SampleItem => ({ ...item(title), aspects: {}, epid });
  const times = (n: number, make: (k: number) => SampleItem) =>
    Array.from({ length: n }, (_, k) => make(k));
  /** The Zap 8 51mm Sapphire in red: noisy item specifics, one seller's "Carbon Sapphire" colour. */
  const red = times(6, (k) =>
    item(k % 2 ? "Acme Zap 8 51mm Sapphire Red" : "Acme Zap 8 51mm Sapphire", {
      mpn: "ZP-5100",
      gtins: ["012345678905"],
      aspects: { Color: k === 0 ? "Carbon Sapphire" : "Red", Sensors: `GPS ${k}`, "FCC ID": "X1" },
    }),
  );
  /** The same watch in blue, with its own part number and different noise. */
  const blue = times(3, (k) =>
    item(k ? "Acme Zap 8 51mm Sapphire Blue" : "Acme Zap 8 51mm Sapphire smartwatch", {
      mpn: "ZP-5110",
      aspects: { Color: "Blue", "Display Size": "1.4 in" },
    }),
  );

  test("colours merge despite noisy item specifics; a word one seller put in Color stays", () => {
    const r = mineSample([...red, ...blue]);
    expect(r.products.map((p) => p.codes)).toEqual([["G12345678905", "ZP5100", "ZP5110"]]);
    expect(r.products[0]?.displayName).toContain("Sapphire");
    expect(r.products[0]?.displayName).not.toContain("Red");
  });

  test("a name gives the size its listings give, though eBay's product title leaves it out", () => {
    const vague = { title: "Acme 51-20-0060 12V Battery", mpns: ["51-20-0060"], gtins: [] };
    const xc = (title: string, extra: Partial<SampleItem> = {}) =>
      item(title, { mpn: "51-20-0060", ...extra, aspects: { Model: "Z12" } });
    const r = mineSample([
      xc("Acme Z12 XC6.0 Battery 51-20-0060", { product: vague }),
      xc("Acme Z12 12V XC6.0 6.0Ah Battery Pack 51-20-0060"),
      xc("Acme Z12 XC 6.0 Extended Battery 51-20-0060"),
    ]);
    expect(r.products[0]?.displayName).toMatch(/6\.0/);
    // One that does give it is still the name.
    const full = { ...vague, title: "Acme Z12 XC6.0 Lithium Pack" };
    const kept = mineSample([
      xc("Acme Z12 XC6.0 Battery 51-20-0060", { product: full }),
      xc("Acme Z12 12V XC6.0 6.0Ah Battery Pack 51-20-0060"),
    ]);
    expect(kept.products[0]?.displayName).toBe("Acme Z12 XC6.0 Lithium Pack");
  });

  // A single item, its 2-pack and a kit with it, each with its own part number. Sellers write its
  // model name both ways, and eBay's titles leave it out.
  const z12 = (code: string, ebayTitle: string, titles: string[]) =>
    titles.map((title) =>
      item(title, {
        mpn: code,
        product: { title: ebayTitle, mpns: [code], gtins: [] },
        aspects: { Model: "Z12" },
      }),
    );
  const sets = mineSample([
    ...z12("51-20-0040", "Acme Z12 4.0 Lithium Battery Pack", [
      "Acme Z12 XC4.0 Lithium Battery 51-20-0040",
      "Acme Z12 XC 4.0 Lithium Battery 51-20-0040",
      "Genuine Acme Z12 XC4.0 4.0Ah Lithium Battery",
      "Acme Z12 XC 4.0 Lithium Battery New",
    ]),
    ...z12("51-20-0042", "Acme Z12 4.0 Lithium Battery Pack", [
      "Acme Z12 XC4.0 Lithium Battery 2-Pack 51-20-0042",
      "Acme Z12 XC 4.0 Lithium Battery 2-Pack",
      "Acme Z12 XC4.0 Lithium Battery (2 Pack)",
      "Acme Z12 XC 4.0 4.0Ah Lithium Battery 2-Pack New",
    ]),
    ...z12("51-60-0040", "Acme Z12 4.0 Lithium Starter Kit", [
      "Acme Z12 XC4.0 Starter Kit 51-60-0040",
      "Acme Z12 XC4.0 Starter Kit with Charger",
      "Acme Z12 XC 4.0 Starter Kit",
    ]),
  ]);
  const withCode = (code: string) => sets.products.find((p) => p.codes.includes(code));

  test("a 2-pack is its own product, and its name says so", () => {
    expect(withCode("51200040")).toBeDefined();
    expect(withCode("51200040")?.codes).not.toContain("51200042");
    expect(withCode("51200040")?.displayName).not.toMatch(/2.pack/i);
    expect(withCode("51200042")?.displayName).toMatch(/2.pack/i);
  });

  test("a name has the model name its listings give, however they write it", () => {
    expect(withCode("51200040")?.displayName).toMatch(/\bXC ?4\.0/);
    expect(withCode("51200042")?.displayName).toMatch(/\bXC ?4\.0/);
    // A kit is named as a kit.
    expect(withCode("51600040")?.displayName).toBe("Acme Z12 4.0 Lithium Starter Kit");
  });

  test("a model name is the single item's, though its 2-pack's and kit's titles have it too", () => {
    expect(withCode("51200040")?.aliases).toContain("xc4.0");
  });

  test("a word some of one's titles use and none of the other's keeps them apart", () => {
    // Sellers call the Solar a Sapphire too, but only it is ever called Solar.
    const solar = times(5, (k) =>
      item(k < 2 ? "Acme Zap 8 51mm Solar" : "Acme Zap 8 51mm Sapphire", { mpn: "ZP-5200" }),
    );
    const r = mineSample([...red, ...solar]);
    expect(r.products.map((p) => p.codes.filter((c) => !c.startsWith("G"))).sort()).toEqual([
      ["ZP5100"],
      ["ZP5200"],
    ]);
  });

  test("a part number only one listing gives, beside the product's barcode, is a typo", () => {
    const typo = item("Acme Zap 8 43mm 47mm 51mm Sapphire", {
      mpn: "ZP-4100",
      gtins: ["012345678905"],
    });
    const r = mineSample([...red, typo]);
    expect(r.products.map((p) => p.codes)).toEqual([["G12345678905", "ZP5100"]]);
    expect(r.products[0]?.support).toBe(7);
  });

  test("listings eBay links only by product ID join the part number their titles give", () => {
    const linked = [
      bare("Acme Zap 8 51mm Sapphire ZP-5100", "77"),
      bare("acme zap 8 51mm sapphire watch", "77"),
      bare("Acme Zap 8 Sapphire 51mm", "77"),
    ];
    const r = mineSample([...red, ...linked]);
    expect(r.products).toHaveLength(1);
    expect(r.products[0]?.support).toBe(9);
  });

  const pro = times(3, () => item("Acme Zap 8 Pro 47mm", { mpn: "ZP-6000", epid: "5" }));
  const plain = times(3, () => item("Acme Zap 8 47mm", { mpn: "ZP-7000", epid: "6" }));

  test("a listing that gives two editions' part numbers links nothing", () => {
    const both = item("Acme Zap 8 47mm", { mpn: "ZP-6000, ZP-7000" });
    const r = mineSample([...pro, ...plain, both]);
    expect(r.products.map((p) => p.codes).sort()).toEqual([["ZP6000"], ["ZP7000"]]);
  });

  test("an eBay product or barcode attached to two editions links nothing", () => {
    const mixed = [
      ...pro.map((x) => ({ ...x, epid: "9", gtins: ["098765432109"] })),
      ...plain.map((x) => ({ ...x, epid: "9", gtins: ["098765432109"] })),
    ];
    const r = mineSample(mixed);
    expect(r.products.map((p) => p.codes.filter((c) => !c.startsWith("G"))).sort()).toEqual([
      ["ZP6000"],
      ["ZP7000"],
    ]);
  });

  test("a Model field written as a part number is the part number", () => {
    const r = mineSample(
      times(3, () =>
        item("Acme Zap 8 43mm ZP-5300", { mpn: "ZP-5300", aspects: { Model: "ZP-5300" } }),
      ),
    );
    expect(r.products.map((p) => p.codes)).toEqual([["ZP5300"]]);
  });

  test("words sellers sprinkle over every product are no product's name", () => {
    // "GPS Smartwatch" turns up in some titles of every product; "Pro" and "Solar" all or nothing.
    const watch = (k: number, edition: string, mpn: string) =>
      item(`Acme Zap 8 ${edition}47mm${k % 2 ? " GPS Smartwatch" : ""}`, { mpn });
    const r = mineSample([
      ...times(4, (k) => watch(k, "Pro ", "ZP-6000")),
      ...times(4, (k) => watch(k, "", "ZP-7000")),
      ...times(4, (k) => watch(k + 1, "Solar ", "ZP-8000")),
    ]);
    const names = r.products.flatMap((p) => p.aliases);
    expect(names.some((a) => /gps|smartwatch/.test(a))).toBe(false);
    for (const p of r.products) expect(p.displayName).not.toMatch(/GPS|Smartwatch/);
  });

  test("a line is named the way most of the sample writes its brand", () => {
    const lower = times(3, () =>
      item("acme zap 8 47mm", { mpn: "ZP-7000", aspects: { Brand: "acme", Model: "Zap 8" } }),
    );
    const usual = times(4, () =>
      item("Acme Zap 8 Pro 47mm", { mpn: "ZP-6000", aspects: { Model: "Zap 8" } }),
    );
    const r = mineSample([...lower, ...usual]);
    expect(r.products.map((p) => p.line?.name)).toEqual(["Acme Zap 8", "Acme Zap 8"]);
  });

  test("a line only an odd Model field gives isn't lent to a product without one", () => {
    const of = (code: string, title: string, n: number, model?: string) =>
      times(n, () => item(title, { mpn: code, aspects: model ? { Model: model } : {} }));
    const r = mineSample([
      // No Model field, and more listings than the one below: looked at first.
      ...of("ZQB203-2", "Acme Z12 Battery ZQB203-2 2Ah 2-Pack", 5),
      ...of("ZQB203", "Acme Z12 Battery ZQB203 2Ah", 3, "ZQB203-2"),
      ...of("ZQB204", "Acme Z12 Battery ZQB204 4Ah", 3, "Z12"),
      ...of("ZQB206", "Acme Z12 Battery ZQB206 6Ah", 3, "Z12"),
    ]);
    expect(r.products.map((p) => [p.codes[0], p.line?.key]).sort()).toEqual([
      ["ZQB203", "acme|z12"],
      ["ZQB2032", "acme|z12"],
      ["ZQB204", "acme|z12"],
      ["ZQB206", "acme|z12"],
    ]);
  });

  test("a seller's title doesn't move a product out of the line eBay's product names", () => {
    const zap8 = [
      ...times(4, () =>
        item("Acme Zap 8 Pro 47mm", { mpn: "ZP-6000", aspects: { Model: "Zap 8" } }),
      ),
      ...times(4, () =>
        item("Acme Zap 8 Solar 51mm", { mpn: "ZP-7000", aspects: { Model: "Zap 8" } }),
      ),
    ];
    // One seller calls a Zap 6X Pro a "Zap 8"; its part number, Model field and eBay product don't.
    const mislabelled = item("Acme Zap 8 solar 51mm Titanium", {
      mpn: "ZP-0621",
      aspects: { Model: "Zap 6X" },
      product: { title: "Acme Zap 6X Pro 51mm Titanium", mpns: ["ZP-0621"], gtins: [] },
    });
    const r = mineSample([...zap8, mislabelled]);
    expect(byCode(r.products, "ZP0621")?.line?.key).toBe("acme|zap 6x");
    expect(byCode(r.products, "ZP6000")?.line?.key).toBe("acme|zap 8");
  });
});
