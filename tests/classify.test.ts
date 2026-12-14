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

describe("accessories and condition", () => {
  test("accessories for the model are flagged", () => {
    for (const t of [
      "Silicone band for Garmin Fenix 8",
      "For Garmin Fenix 8 screen protector",
      "Garmin Fenix 8 replacement strap 22mm",
      "Garmin Fenix 8 charger cable",
    ]) {
      expect(run(t).flags).toContain("accessory");
    }
  });
  test("the product with extras, a watch case or for parts is not an accessory", () => {
    for (const t of [
      "Garmin Fenix 8 51mm with extra band and charger",
      "Garmin Fenix 8 51mm titanium case sapphire",
      "Garmin Fenix 8 for parts or repair",
    ]) {
      expect(run(t).flags).not.toContain("accessory");
    }
  });
});
