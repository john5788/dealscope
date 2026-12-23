// SPDX-License-Identifier: AGPL-3.0-or-later
// Classifying listings against the catalog (design §7.3, §16).
import { describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import {
  type Catalog,
  type CatalogModel,
  type Classification,
  classify,
  indexCatalog,
} from "../src/domain/classify.ts";
import { garminSample, sonySample } from "./fixtures/catalog/samples.ts";

/** A catalog built the way the service builds it: mined models, ids in key order. */
function catalogFrom(...samples: ReturnType<typeof garminSample>[]): Catalog {
  const models: CatalogModel[] = [];
  const mpns = new Map<string, { modelId: number; axes: Record<string, string> }>();
  for (const s of samples) {
    for (const m of mineSample(s.items).models) {
      const id = models.length + 1;
      models.push({
        id,
        key: m.key,
        brand: m.brand,
        family: m.family,
        model: m.model,
        series: m.series,
        displayName: m.displayName,
        status: m.support >= 10 ? "established" : "provisional",
        aliases: m.aliases,
        axes: m.axes.map(({ axis, value }) => ({ axis, value })),
      });
      for (const p of m.mpns) mpns.set(p.mpn, { modelId: id, axes: p.axes });
    }
  }
  return { version: 1, models, mpns };
}

const catalog = catalogFrom(garminSample(), sonySample());
const index = indexCatalog(catalog);
const keyOf = (c: Classification) => catalog.models.find((m) => m.id === c.modelId)?.key ?? null;
const run = (title: string, extra: Partial<Parameters<typeof classify>[0]> = {}) =>
  classify({ title, description: null, mpn: null, condition: "used", ...extra }, index);

describe("the four design-review cases", () => {
  test("Fenix 8 51mm: the Fenix 8, with the size known and the rest open", () => {
    const c = run("Garmin Fenix 8 51mm");
    expect(keyOf(c)).toBe("garmin|fenix|8");
    expect(c.axes).toEqual({ size: "51mm" });
    expect(c.flags).toEqual([]);
    expect(c.confidence).toBeGreaterThanOrEqual(0.85);
  });

  test("Fenix 8 51mm AMOLED: the same model, one more axis known", () => {
    const c = run("Garmin Fēnix 8 - 51 mm AMOLED");
    expect(keyOf(c)).toBe("garmin|fenix|8");
    expect(c.axes).toEqual({ "display type": "amoled", size: "51mm" });
  });

  test("Fenix 8 Pro 51mm: a different model, because the longest alias wins", () => {
    const c = run("Garmin Fenix 8 Pro 51mm");
    expect(keyOf(c)).toBe("garmin|fenix|8 pro");
    expect(c.axes).toEqual({ size: "51mm" });
    expect(c.flags).toEqual([]);
  });

  test("Fenix 8 Pro 2 51mm MicroLED: the leftover '2' makes it uncertain", () => {
    const c = run("Garmin Fenix 8 Pro 2 51mm MicroLED");
    expect(keyOf(c)).toBe("garmin|fenix|8 pro");
    expect(c.axes).toEqual({ "display type": "microled", size: "51mm" });
    expect(c.flags).toContain("uncertain");
    expect(c.leftover).toEqual(["2"]);
    expect(c.confidence).toBeLessThan(0.7);
  });
});

describe("extraction rules", () => {
  test("spacing and generation spellings don't matter", () => {
    expect(keyOf(run("garmin fenix8 47mm"))).toBe("garmin|fenix|8");
    expect(keyOf(run("Sony Alpha A7M2 body"))).toBe("sony|a7|2");
    expect(keyOf(run("Sony a7 Mark Ⅱ kit"))).toBe("sony|a7|2");
    expect(keyOf(run("Sony A7RII"))).toBe("sony|a7r|2");
    expect(run("Sony a7 II kit with 28-70").axes).toEqual({ configuration: "kit" });
  });

  test("an unknown variant word after the model is uncertain too", () => {
    const c = run("Garmin Fenix 7 Pro Solar");
    expect(keyOf(c)).toBe("garmin|fenix|7");
    expect(c.flags).toContain("uncertain");
    expect(c.leftover).toEqual(["pro"]);
  });

  test("sizes, years and part numbers after the model are not leftovers", () => {
    expect(run("Garmin Fenix 8 47mm 2025").flags).toEqual([]);
  });

  test("two values for one axis: that axis stays unknown", () => {
    const c = run("Garmin Fenix 8 47mm or 51mm");
    expect(c.axes.size).toBeUndefined();
    expect(c.flags).toContain("axis_conflict:size");
  });

  test("the description fills axes the title doesn't give", () => {
    const c = run("Garmin Fenix 8", { description: "The 51mm one, sapphire lens." });
    expect(c.axes).toEqual({ sapphire: "sapphire", size: "51mm" });
  });

  test("a provisional model is labeled and less confident", () => {
    const c = run("Garmin Fenix 9 Pro 51mm");
    expect(keyOf(c)).toBe("garmin|fenix|9 pro");
    expect(c.flags).toContain("provisional");
    expect(c.confidence).toBeLessThan(0.85);
  });

  test("an unknown model creates nothing: no model, the family if it's clear", () => {
    const c = run("Garmin Fenix 10 51mm");
    expect(c.modelId).toBeNull();
    expect(c.family).toBe("garmin|fenix");
    expect(run("Garmin Venu 3").family).toBeNull();
    expect(catalog.models.length).toBe(9);
  });
});

describe("MPNs", () => {
  test("an MPN alone identifies the model and its axes", () => {
    const c = run("Garmin smartwatch, barely used", { mpn: "010-02905-10" });
    expect(keyOf(c)).toBe("garmin|fenix|8");
    expect(c.axes).toEqual({ "display type": "amoled", sapphire: "sapphire", size: "51mm" });
  });
  test("an MPN that agrees raises confidence; one that disagrees is flagged", () => {
    expect(run("Garmin Fenix 8", { mpn: "010-02905-10" }).confidence).toBeGreaterThan(
      run("Garmin Fenix 8").confidence,
    );
    const c = run("Garmin Fenix 7 47mm", { mpn: "010-02905-10" });
    expect(c.flags).toContain("mpn_conflict");
  });
});

describe("names that can't identify a product", () => {
  test('a saved name like "for" or "48 11" is ignored, so it can\'t claim every title', () => {
    const zap: CatalogModel = {
      id: 1,
      key: "acme|zap|",
      brand: "acme",
      family: "zap",
      model: "",
      series: null,
      displayName: "Acme Zap",
      status: "provisional",
      aliases: ["zap", "for", "48 11", "48 11 1865", "for zap 4"],
      axes: [],
    };
    const idx = indexCatalog({ version: 1, models: [zap], mpns: new Map() });
    const modelOf = (title: string) =>
      classify({ title, description: null, mpn: null, condition: null }, idx).modelId;
    expect(modelOf("Garmin quickfit 26mm band for fenix , epix ..")).toBeNull();
    expect(modelOf("Garmin Fenix 6X Sapphire (Trade for ?)")).toBeNull();
    expect(modelOf("Size 48 11 jacket")).toBeNull();
    expect(modelOf("Acme 48-11-1865 battery")).toBe(1);
    expect(modelOf("Acme Zap battery")).toBe(1);
    // A saved "for zap 4" is read as "zap 4", so the battery is still an accessory for it.
    expect(
      classify({ title: "Battery for Zap 4", description: null, mpn: null, condition: null }, idx)
        .flags,
    ).toContain("accessory");
  });
});

describe("accessories, by how they're phrased", () => {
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
      "Sony a7 III kit with 28-70mm lens",
      "Trek FX 3 hybrid bike with rear rack and fenders",
    ]) {
      expect({ t, flags: run(t).flags }).not.toMatchObject({
        flags: expect.arrayContaining(["accessory"]),
      });
    }
  });
  test("a list of the models it fits is an accessory", () => {
    for (const t of [
      "BEFIA 22mm Garmin Fenix 8/7/6/5 Epix Instinct Band Mint Gray",
      "Garmin Fenix 8 7 6 Black and Grey 22mm Quickfit Nylon Bands",
      "Garmin Fenix 8/7/6/5 Series & Venu, Vivoactive, Instinct Charger Dock",
      "EKINGEEK Band Dark Blue 26mm Garmin Fenix 9 8 51mm 7X 6X 5X",
      "Battery grip Canon R5/R6/R7",
      "Clear case iPhone 15/14/13",
    ]) {
      expect({ t, flags: run(t).flags }).toMatchObject({
        flags: expect.arrayContaining(["accessory"]),
      });
    }
    for (const t of [
      "Garmin Fenix 8 47mm AMOLED, 2 bands",
      "Sony a7 III kit with 28-70mm lens",
      "DJI Mini 4 Pro Fly More Combo",
    ]) {
      expect({ t, flags: run(t).flags }).not.toMatchObject({
        flags: expect.arrayContaining(["accessory"]),
      });
    }
  });
  test("without that phrasing, nothing is guessed from words", () => {
    // Some accessories get through; the search's own rules and the person's marks handle them.
    expect(run("Garmin Fenix 8 silicone band").flags).not.toContain("accessory");
  });
});
