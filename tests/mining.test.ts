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
