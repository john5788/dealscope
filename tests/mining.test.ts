// SPDX-License-Identifier: AGPL-3.0-or-later
// Catalog mining over synthetic eBay samples (design §7.2, §16).
import { describe, expect, test } from "bun:test";
import { bestSplit } from "../src/catalog/clusters.ts";
import { type MinedModel, mineSample, type SampleItem } from "../src/catalog/mining.ts";
import { canonSample, garminSample, sonySample } from "./fixtures/catalog/samples.ts";

const byKey = (models: MinedModel[]) => Object.fromEntries(models.map((m) => [m.key, m]));
const axesOf = (m: MinedModel | undefined) => {
  const out: Record<string, string[]> = {};
  for (const a of m?.axes ?? []) out[a.axis] = [...(out[a.axis] ?? []), a.value];
  for (const v of Object.values(out)) v.sort();
  return out;
};

describe("Garmin Fenix sample", () => {
  const r = mineSample(garminSample().items);
  const m = byKey(r.models);

  test("Fenix 7, 8, 8 Pro and 9 Pro are separate models; nothing else", () => {
    expect(Object.keys(m).sort()).toEqual([
      "garmin|fenix|7",
      "garmin|fenix|8",
      "garmin|fenix|8 pro",
      "garmin|fenix|9 pro",
    ]);
    expect(m["garmin|fenix|8 pro"]).toMatchObject({
      brand: "garmin",
      family: "fenix",
      model: "8 pro",
      series: "8",
      displayName: "Garmin Fenix 8 Pro",
    });
    expect(m["garmin|fenix|8"]?.displayName).toBe("Garmin Fenix 8");
  });

  test("mislabeled and family-only Model fields are outvoted by their titles", () => {
    // 50 Fenix 8s, 3 labeled "Fenix 7", 3 labeled just "Fenix"; the 2 bands are not watches.
    expect(m["garmin|fenix|8"]?.support).toBe(56);
    expect(m["garmin|fenix|7"]?.support).toBe(12);
  });

  test("axes come from item specifics and titles, when the price moves with them", () => {
    // Size is split across "Size" and "Case Size" (one axis, in one unit); the display is named
    // by the few "Display Type" fields but counted from titles; sapphire is only in titles.
    expect(axesOf(m["garmin|fenix|8"])).toEqual({
      "display type": ["amoled", "solar"],
      sapphire: ["sapphire"],
      size: ["47mm", "51mm"],
    });
    expect(
      Object.fromEntries(m["garmin|fenix|8"]?.axes.map((a) => [a.axis, a.origin]) ?? []),
    ).toEqual({ "display type": "ebay_field", sapphire: "title", size: "ebay_field" });
    expect(axesOf(m["garmin|fenix|8 pro"])).toEqual({
      "display type": ["amoled", "microled"],
      size: ["47mm", "51mm"],
    });
    // One size and one display: nothing to choose between. Color never counts, and package
    // dimensions ("51 x 51 x 15 mm") aren't sizes.
    expect(axesOf(m["garmin|fenix|7"])).toEqual({});
  });

  test("edition words in Model fields don't make models, and a family name isn't an alias", () => {
    // "Garmin Fenix 8 AMOLED Sapphire Edition": "amoled" wanders around the titles.
    expect(r.models.some((x) => x.key.includes("amoled") || x.key.includes("sapphire"))).toBe(
      false,
    );
    expect(m["garmin|fenix|8"]?.aliases).toEqual(["fenix 8"]);
  });

  test("MPNs anchor a model and its axes; placeholders never do", () => {
    expect(m["garmin|fenix|8"]?.mpns).toContainEqual({
      mpn: "0100290510",
      axes: { "display type": "amoled", sapphire: "sapphire", size: "51mm" },
    });
    const all = r.models.flatMap((x) => x.mpns.map((p) => p.mpn));
    expect(all).not.toContain("DOESNOTAPPLY");
    expect(all.some((x) => x.startsWith("VARIES"))).toBe(false);
  });

  test("accessories are left out by category, and by words learned from that category", () => {
    expect(r.excluded).toEqual({ offCategory: 10, accessory: 2 });
    expect(r.accessoryWords).toContain("band");
    expect(r.accessoryWords).not.toContain("fenix");
    expect(r.accessoryWords).not.toContain("for");
  });
});

describe("Sony a7 sample", () => {
  const r = mineSample(sonySample().items);
  const m = byKey(r.models);

  test("a7, a7 II, a7 III, a7R II and the new a7 V are kept apart", () => {
    expect(Object.keys(m).sort()).toEqual([
      "sony|a7r|2",
      "sony|a7|",
      "sony|a7|2",
      "sony|a7|3",
      "sony|a7|5",
    ]);
    expect(m["sony|a7|2"]?.displayName).toBe("Sony a7 II");
    expect(m["sony|a7|5"]?.displayName).toBe("Sony a7 V");
  });

  test("the title wins when it's more specific than the Model field", () => {
    // Every a7 II was voted for its title, including the ones whose Model field says "a7".
    expect(m["sony|a7|2"]?.support).toBe(22);
    expect(m["sony|a7|"]?.support).toBe(14);
  });

  test("Model-field spellings that always mean one model become its aliases", () => {
    expect(m["sony|a7|2"]?.aliases).toEqual(expect.arrayContaining(["a7 2", "ilce 7 2"]));
    expect(m["sony|a7|3"]?.aliases).toContain("ilce 7 3");
  });

  test("body vs kit is discovered from price clusters", () => {
    for (const key of ["sony|a7|", "sony|a7|2", "sony|a7|3"]) {
      expect(axesOf(m[key])).toEqual({ configuration: ["body", "kit"] });
      expect(m[key]?.axes.every((a) => a.origin === "price_cluster")).toBe(true);
    }
    expect(axesOf(m["sony|a7r|2"])).toEqual({});
  });

  test("a junk MPN shared by several models is rejected; real ones carry the configuration", () => {
    const all = r.models.flatMap((x) => x.mpns.map((p) => p.mpn));
    expect(all).not.toContain("ALPHAA7II");
    expect(m["sony|a7|2"]?.mpns).toEqual(
      expect.arrayContaining([
        { mpn: "ILCE7M2", axes: { configuration: "body" } },
        { mpn: "ILCE7M2K", axes: { configuration: "kit" } },
      ]),
    );
  });

  test("lenses and batteries are other categories", () => {
    expect(r.excluded.offCategory).toBe(14);
  });
});

describe("Canon R6 sample", () => {
  const r = mineSample(canonSample().items);
  const m = byKey(r.models);
  test("R6, R6 Mark II and the new R6 Mark III", () => {
    expect(Object.keys(m).sort()).toEqual(["canon|r6|", "canon|r6|2", "canon|r6|3"]);
    expect(m["canon|r6|2"]?.displayName).toBe("Canon R6 Mark II");
    expect(axesOf(m["canon|r6|"])).toEqual({ configuration: ["body", "kit"] });
    expect(axesOf(m["canon|r6|2"])).toEqual({ configuration: ["body", "kit"] });
  });
});

describe("small cases", () => {
  const item = (title: string, model: string | null, price: number, extra = {}): SampleItem => ({
    title,
    price,
    condition: "used",
    categoryId: "1",
    categoryPath: "Things",
    mpn: null,
    aspects: model ? { Brand: "Acme", Model: model, ...extra } : {},
  });

  test("filler words and short number prefixes never become a model's names", () => {
    const r = mineSample([
      ...[1, 2, 3, 4].map(() => item("Acme Zap 4 battery", "Zap 4", 100)),
      ...[1, 2, 3, 4].map(() => item("Acme battery for Zap 4", "For Zap 4", 100)),
      ...[1, 2, 3].map(() => item("Acme 48 11 battery Zap 4", "48 11", 100)),
    ]);
    const aliases = r.models.flatMap((m) => m.aliases);
    expect(aliases).not.toContain("for");
    expect(aliases).not.toContain("48 11");
    expect(aliases).not.toContain("for zap 4");
  });

  test("a model needs at least three listings", () => {
    const r = mineSample([
      item("Acme Zap 3", "Zap 3", 100),
      item("Acme Zap 3", "Zap 3", 100),
      item("Acme Zap 4", "Zap 4", 150),
      item("Acme Zap 4", "Zap 4", 150),
      item("Acme Zap 4", "Zap 4", 150),
    ]);
    expect(r.models.map((x) => x.key)).toEqual(["acme|zap|4"]);
  });

  test("items without item specifics vote with their titles", () => {
    const r = mineSample([
      item("Acme Zap 4", "Zap 4", 150),
      item("Acme Zap 4", "Zap 4", 150),
      item("Acme Zap 4", "Zap 4", 150),
      item("Acme zap4 used", null, 150),
      item("Something else", null, 150),
    ]);
    expect(r.models[0]?.support).toBe(4);
  });

  test("a word after the model is identity only when the price moves with it", () => {
    const zaps = (model: string, price: number) =>
      [1, 2, 3].map(() => item(`Acme ${model}`, model, price));
    const pro = mineSample([...zaps("Zap 4", 150), ...zaps("Zap 4 Pro", 300)]);
    expect(pro.models.map((x) => x.key).sort()).toEqual(["acme|zap|4", "acme|zap|4 pro"]);
    const watch = mineSample([...zaps("Zap 4", 150), ...zaps("Zap 4 Watch", 155)]);
    expect(watch.models.map((x) => x.key)).toEqual(["acme|zap|4"]);
  });

  test("...and only when titles put it right after the model, not anywhere", () => {
    const plain = [1, 2, 3, 4].map(() => item("Acme Zap 4 64gb", "Zap 4", 150));
    const gold = [
      item("Acme Zap 4 Gold", "Zap 4 Gold", 300),
      item("Acme Gold Zap 4", "Zap 4 Gold", 300),
      item("Acme Zap 4 64gb gold", "Zap 4 Gold", 310),
      item("Acme Zap 4 in gold", "Zap 4 Gold", 305),
    ];
    const r = mineSample([...plain, ...gold]);
    expect(r.models.map((x) => x.key)).toEqual(["acme|zap|4"]);
    // It still predicts the price, so it becomes a variant of the Zap 4 (here, through the
    // price clusters).
    expect(axesOf(r.models[0])).toEqual({ configuration: ["gold"] });
  });

  test("colors never make axes", () => {
    const zaps = [
      ...[1, 2, 3].map(() => item("Acme Zap 4", "Zap 4", 100, { Color: "Black" })),
      ...[1, 2, 3].map(() => item("Acme Zap 4", "Zap 4", 140, { Color: "Red" })),
    ];
    expect(axesOf(mineSample(zaps).models[0])).toEqual({});
  });

  test("for-parts listings don't shape prices", () => {
    const r = mineSample([
      ...[1, 2, 3].map(() => item("Acme Zap 4 body", "Zap 4", 100)),
      ...[1, 2, 3].map(() => item("Acme Zap 4 kit", "Zap 4", 140)),
      ...[1, 2, 3].map(() => ({
        ...item("Acme Zap 4 parts", "Zap 4", 10),
        condition: "for_parts",
      })),
    ]);
    expect(axesOf(r.models[0])).toEqual({ configuration: ["body", "kit"] });
  });
});

describe("price clusters", () => {
  test("two clear groups split between them", () => {
    const s = bestSplit([100, 105, 98, 102, 150, 148, 155, 152]);
    expect(s?.threshold).toBeGreaterThanOrEqual(105);
    expect(s?.threshold).toBeLessThan(148);
    expect(s?.ratio).toBeGreaterThan(1.4);
  });
  test("one group: no split worth having", () => {
    const s = bestSplit([100, 102, 104, 106, 108, 110]);
    expect(s === null || s.betweenShare < 0.75 || s.ratio < 1.2).toBe(true);
  });
});
