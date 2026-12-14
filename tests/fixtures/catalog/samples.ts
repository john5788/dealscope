// SPDX-License-Identifier: AGPL-3.0-or-later
// Synthetic eBay catalog samples (see README.md). Invented data, built deterministically.
import type { CatalogItem } from "../../../src/sources/ebay.ts";
import type { ListingCondition } from "../../../src/sources/types.ts";

interface Category {
  id: string;
  path: string;
}

interface Row {
  n: number;
  titles: string[];
  /** eBay Model field values, cycled; undefined leaves the field out. */
  models?: (string | undefined)[];
  aspects?: Record<string, string>;
  /** Cycled; null leaves the MPN out. */
  mpns?: (string | null)[];
  price: number;
  condition?: ListingCondition;
  category: Category;
  brand?: string;
  /** How many of this row's items come without item specifics (beyond the details limit). */
  bare?: number;
  /** Extra aspects cycled per item, e.g. colors that don't move price; "" leaves it out. */
  cycle?: Record<string, string[]>;
}

export interface Sample {
  items: CatalogItem[];
  /** The first `details` items carry item specifics. */
  details: number;
}

/** mulberry32: a tiny seeded PRNG, so the samples are the same on every run. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], r: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

const at = <T>(xs: readonly T[], i: number): T => xs[i % xs.length] as T;

function build(prefix: number, rows: Row[], seed: number): Sample {
  const r = rng(seed);
  const detailed: CatalogItem[] = [];
  const bare: CatalogItem[] = [];
  let id = 0;
  for (const row of rows) {
    for (let k = 0; k < row.n; k++) {
      id++;
      const model = row.models ? at(row.models, k) : undefined;
      const mpn = row.mpns ? at(row.mpns, k) : null;
      const aspects: Record<string, string> = { Brand: row.brand ?? "Garmin" };
      if (model !== undefined) aspects.Model = model;
      Object.assign(aspects, row.aspects ?? {});
      for (const [name, values] of Object.entries(row.cycle ?? {})) {
        const v = at(values, k);
        if (v) aspects[name] = v;
      }
      if (mpn) aspects.MPN = mpn;
      const item: CatalogItem = {
        itemId: `v1|${prefix}${String(id).padStart(6, "0")}|0`,
        title: at(row.titles, k),
        price: Math.round(row.price * (1 + (r() - 0.5) * 0.06)),
        condition: row.condition ?? "used",
        categoryId: row.category.id,
        categoryPath: row.category.path,
        mpn,
        aspects,
      };
      if (k >= row.n - (row.bare ?? 0)) {
        bare.push({ ...item, categoryPath: null, mpn: null, aspects: {} });
      } else {
        detailed.push(item);
      }
    }
  }
  return { items: [...shuffle(detailed, r), ...shuffle(bare, r)], details: detailed.length };
}

// ------------------------------------------------------------------------------- Garmin Fenix

const SMART_WATCHES: Category = {
  id: "178893",
  path: "Jewelry & Watches|Watches, Parts & Accessories|Watches|Smart Watches",
};
const WATCH_BANDS: Category = {
  id: "98624",
  path: "Jewelry & Watches|Watches, Parts & Accessories|Watch Accessories|Watch Bands",
};

/**
 * Shaped like the real Fenix listings (December 2026 live probe): the size is in "Size" or "Case
 * Size" (sometimes as package dimensions), display and sapphire are only in titles, "Display
 * Type" is filled on a few items, and some Model fields carry edition words.
 */
function fenix8(
  size: string,
  display: string,
  lens: "Sapphire" | "Glass",
  n: number,
  price: number,
  mpn: string,
): Row {
  const s = lens === "Sapphire" ? " Sapphire" : "";
  return {
    n,
    titles: [
      `Garmin Fenix 8 ${size}mm ${display}${s}`,
      `Garmin fēnix 8 - ${size} mm, ${display}${s ? ", Sapphire" : ""} GPS Watch`,
      `FENIX 8 ${size}MM ${display.toUpperCase()}${s.toUpperCase()} multisport`,
    ],
    models: [
      "Fenix 8",
      "Garmin Fenix 8",
      "fēnix 8",
      `Fenix 8 ${size}mm`,
      lens === "Sapphire" ? `Garmin Fenix 8 ${display} Sapphire Edition` : `Fenix 8 ${display}`,
    ],
    cycle: {
      Color: ["Black", "Gray"],
      Size: [`${size} mm`, "", `${size} x ${size} x 15 mm`, ""],
      "Case Size": ["", `${size}mm`, "", ""],
      "Display Type": [display, "", "", "", ""],
    },
    mpns: [mpn, null, mpn, "Does Not Apply", mpn, null],
    price,
    category: SMART_WATCHES,
    bare: Math.floor(n / 4),
  };
}

export function garminSample(): Sample {
  return build(
    11,
    [
      fenix8("51", "AMOLED", "Sapphire", 12, 760, "010-02905-10"),
      fenix8("51", "AMOLED", "Glass", 8, 660, "010-02905-00"),
      fenix8("47", "AMOLED", "Sapphire", 8, 670, "010-02904-10"),
      fenix8("47", "AMOLED", "Glass", 8, 570, "010-02904-00"),
      fenix8("51", "Solar", "Sapphire", 8, 800, "010-02907-10"),
      fenix8("47", "Solar", "Glass", 6, 610, "010-02906-00"),
      // The Model field says Fenix 7; the title (and the price) say Fenix 8.
      {
        n: 3,
        titles: ["Garmin Fenix 8 47mm AMOLED"],
        models: ["Fenix 7"],
        aspects: { Size: "47 mm" },
        price: 575,
        category: SMART_WATCHES,
      },
      // A family-only Model field.
      {
        n: 3,
        titles: ["Garmin Fenix 8 51mm Solar Sapphire"],
        models: ["Fenix"],
        aspects: { Size: "51 mm", "Display Type": "Solar" },
        price: 800,
        category: SMART_WATCHES,
      },
      {
        n: 8,
        titles: ["Garmin Fenix 8 Pro 51mm MicroLED Sapphire", "Garmin fēnix 8 Pro - 51mm MicroLED Sapphire"],
        models: ["Fenix 8 Pro", "Garmin Fenix 8 Pro"],
        aspects: { Size: "51 mm" },
        cycle: { "Display Type": ["MicroLED", ""] },
        mpns: ["010-03100-10", null],
        price: 1150,
        category: SMART_WATCHES,
        bare: 2,
      },
      {
        n: 6,
        titles: ["Garmin Fenix 8 Pro 47mm AMOLED Sapphire", "Garmin fēnix 8 Pro 47 mm AMOLED Sapphire"],
        models: ["Fenix 8 Pro", "Garmin Fenix 8 Pro"],
        aspects: { Size: "47 mm" },
        cycle: { "Display Type": ["AMOLED", ""] },
        mpns: ["010-03100-00", null],
        price: 1000,
        category: SMART_WATCHES,
        bare: 1,
      },
      // A model nobody added: found from the data.
      {
        n: 5,
        titles: ["Garmin Fenix 9 Pro 51mm MicroLED", "Garmin fēnix 9 Pro 51 mm"],
        models: ["Fenix 9 Pro"],
        aspects: { Size: "51 mm" },
        price: 1250,
        category: SMART_WATCHES,
        bare: 1,
      },
      {
        n: 12,
        titles: ["Garmin Fenix 7 Sapphire Solar 47mm", "Garmin fenix 7 47mm Solar watch"],
        models: ["Fenix 7", "Garmin Fenix 7"],
        aspects: { Size: "47 mm" },
        mpns: ["010-02540-21", null, "Varies by configuration"],
        price: 350,
        category: SMART_WATCHES,
        bare: 3,
      },
      // Accessories in their own category...
      {
        n: 10,
        titles: [
          "Garmin QuickFit 22mm Silicone Band for Fenix 8",
          "Replacement silicone band strap for Garmin Fenix 7 / 8 22mm",
        ],
        models: ["QuickFit 22", undefined],
        price: 35,
        category: WATCH_BANDS,
        bare: 3,
      },
      // ...and two that were listed in the watch category anyway.
      {
        n: 2,
        titles: ["Garmin Fenix 8 silicone band 22mm"],
        models: ["Fenix 8"],
        price: 30,
        category: SMART_WATCHES,
      },
    ],
    1,
  );
}

// ------------------------------------------------------------------------------------ cameras

const DIGITAL_CAMERAS: Category = { id: "31388", path: "Cameras & Photo|Digital Cameras" };
const LENSES: Category = { id: "3323", path: "Cameras & Photo|Lenses & Filters|Lenses" };
const BATTERIES: Category = {
  id: "15200",
  path: "Cameras & Photo|Camera & Photo Accessories|Batteries",
};

export function sonySample(): Sample {
  const sony = { brand: "Sony", category: DIGITAL_CAMERAS };
  return build(
    22,
    [
      {
        ...sony,
        n: 8,
        titles: ["Sony Alpha a7 Mirrorless Camera Body Only", "Sony A7 24.3MP Full Frame Body"],
        models: ["Sony Alpha a7", "a7", "ILCE-7"],
        mpns: ["ILCE-7/B", null, "ALPHAA7II"],
        price: 300,
        bare: 2,
      },
      {
        ...sony,
        n: 6,
        titles: ["Sony a7 Kit with FE 28-70mm Lens", "Sony Alpha A7 kit 28-70mm"],
        models: ["Sony Alpha a7", "a7", "ILCE-7"],
        mpns: ["ILCE7K/B", null],
        price: 400,
        bare: 1,
      },
      {
        ...sony,
        n: 12,
        titles: [
          "Sony a7 II Mirrorless Camera Body Only",
          "Sony A7II Body",
          "Sony Alpha a7 Mark II body only - low shutter count",
          "Sony a7 Mark Ⅱ mirrorless body",
        ],
        // "a7": the seller dropped the generation; the title is more specific and wins.
        models: ["a7 II", "Sony Alpha a7 II", "a7", "ILCE-7M2", "Alpha 7 II"],
        mpns: ["ILCE-7M2/B", null, "ALPHAA7II", "ILCE-7M2/B, ILCE7M2"],
        price: 385,
        bare: 2,
      },
      {
        ...sony,
        n: 10,
        titles: ["Sony a7 II with 28-70mm Kit Lens", "Sony A7M2 Kit w/ FE 28-70mm"],
        models: ["a7 II", "Sony Alpha a7 II", "a7", "ILCE-7M2", "Alpha 7 II"],
        mpns: ["ILCE7M2K/B", null, "ILCE-7M2K"],
        price: 500,
        bare: 2,
      },
      {
        ...sony,
        n: 10,
        titles: ["Sony a7 III Body", "Sony A7III Mirrorless Body Only"],
        models: ["a7 III", "Sony A7III", "ILCE-7M3"],
        mpns: ["ILCE-7M3/B", "ALPHAA7II", null],
        price: 900,
        bare: 2,
      },
      {
        ...sony,
        n: 6,
        titles: ["Sony a7 III 28-70mm Kit", "Sony Alpha a7 III kit with lens"],
        models: ["a7 III", "Sony A7III", "ILCE-7M3"],
        mpns: ["ILCE7M3K/B", null],
        price: 1150,
        bare: 1,
      },
      {
        ...sony,
        n: 8,
        titles: ["Sony a7R II Body 42MP", "Sony A7RII body only"],
        models: ["a7R II", "ILCE-7RM2"],
        mpns: ["ILCE-7RM2/B", null],
        price: 600,
        bare: 2,
      },
      {
        ...sony,
        n: 4,
        titles: ["Sony a7 V Body", "Sony Alpha a7 V mirrorless body"],
        models: ["a7 V"],
        price: 2200,
      },
      {
        brand: "Sony",
        category: LENSES,
        n: 8,
        titles: ["Sony FE 28-70mm f/3.5-5.6 OSS Lens for a7 II", "Sony FE 28-70mm OSS zoom lens"],
        models: ["SEL2870"],
        price: 90,
        bare: 2,
      },
      {
        brand: "Sony",
        category: BATTERIES,
        n: 6,
        titles: ["NP-FW50 Battery for Sony a7 II a7R II", "2x NP-FW50 battery charger kit"],
        models: ["NP-FW50"],
        price: 20,
        bare: 2,
      },
    ],
    2,
  );
}

export function canonSample(): Sample {
  const canon = { brand: "Canon", category: DIGITAL_CAMERAS };
  return build(
    33,
    [
      {
        ...canon,
        n: 10,
        titles: ["Canon EOS R6 Body Only", "Canon R6 mirrorless body"],
        models: ["EOS R6", "Canon EOS R6", "R6"],
        mpns: ["5082C002", null],
        price: 1149,
        bare: 2,
      },
      {
        ...canon,
        n: 6,
        titles: ["Canon EOS R6 with RF 24-105mm Kit", "Canon R6 kit 24-105mm"],
        models: ["EOS R6", "Canon EOS R6", "R6"],
        mpns: ["5082C012", null],
        price: 1450,
        bare: 1,
      },
      {
        ...canon,
        n: 10,
        titles: [
          "Canon EOS R6 Mark II Body",
          "Canon R6 II body only",
          "Canon EOS R6 Mark Ⅱ Mirrorless Body",
        ],
        models: ["EOS R6 Mark II", "R6 Mark II", "EOS R6"],
        mpns: ["5666C002", null],
        price: 1695,
        bare: 2,
      },
      {
        ...canon,
        n: 6,
        titles: ["Canon R6 Mark II RF 24-105mm Kit", "Canon EOS R6 Mark II kit 24-105mm"],
        models: ["EOS R6 Mark II", "R6 Mark II"],
        mpns: ["5666C012", null],
        price: 2150,
        bare: 1,
      },
      {
        ...canon,
        n: 4,
        titles: ["Canon EOS R6 Mark III Body"],
        models: ["EOS R6 Mark III"],
        price: 2500,
      },
      {
        brand: "Canon",
        category: LENSES,
        n: 5,
        titles: ["Canon RF 24-105mm f/4 L IS USM lens"],
        models: ["RF 24-105mm"],
        price: 800,
        bare: 1,
      },
    ],
    3,
  );
}
