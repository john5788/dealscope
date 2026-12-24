// SPDX-License-Identifier: AGPL-3.0-or-later
// Synthetic eBay catalog samples (see README.md). Invented data, built deterministically.
import type { CatalogItem } from "../../../src/sources/ebay.ts";
import type { ListingCondition } from "../../../src/sources/types.ts";

interface Category {
  id: string;
  path: string;
}

/** One specific product's listings in a sample, or accessories that come up in the search. */
interface Row {
  n: number;
  titles: string[];
  brand: string;
  /** eBay Model field values, cycled; undefined leaves the field out. */
  models?: (string | undefined)[];
  /** Part numbers in the MPN field, cycled; null leaves it out. */
  mpns?: (string | null)[];
  /** The listing's own barcode, cycled; null leaves it out. */
  gtins?: (string | null)[];
  /** eBay product ids, cycled; null for a listing not linked to one. */
  epids?: (string | null)[];
  /** eBay's product data for each ePID. */
  products?: Record<string, { title: string; mpns: string[]; gtins: string[] }>;
  /** Extra item specifics cycled per item, e.g. colours; "" leaves it out. */
  cycle?: Record<string, string[]>;
  price: number;
  condition?: ListingCondition;
  category: Category;
  /** How many of this row's items come without item details (beyond the details limit). */
  bare?: number;
}

export interface Sample {
  items: CatalogItem[];
  /** The first `details` items carry item details. */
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
      const gtin = row.gtins ? at(row.gtins, k) : null;
      const epid = row.epids ? at(row.epids, k) : null;
      const aspects: Record<string, string> = { Brand: row.brand };
      if (model !== undefined) aspects.Model = model;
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
        gtins: gtin ? [gtin] : [],
        epid,
        product: epid ? (row.products?.[epid] ?? null) : null,
      };
      if (k >= row.n - (row.bare ?? 0)) {
        // Summaries only: no item specifics, part numbers or product data; the ePID stays.
        bare.push({
          ...item,
          categoryPath: null,
          mpn: null,
          aspects: {},
          gtins: [],
          product: null,
        });
      } else {
        detailed.push(item);
      }
    }
  }
  return { items: [...shuffle(detailed, r), ...shuffle(bare, r)], details: detailed.length };
}

// ------------------------------------------------------------------------- Milwaukee batteries

const TOOL_BATTERIES: Category = {
  id: "42232",
  path: "Home & Garden|Tools & Workshop Equipment|Power Tools|Power Tool Batteries",
};
const TOOL_CHARGERS: Category = {
  id: "42233",
  path: "Home & Garden|Tools & Workshop Equipment|Power Tools|Power Tool Chargers",
};

/**
 * "milwaukee m18 6.0 battery": the High Output XC6.0 under two ePIDs, the plain XC6.0, the High
 * Output 2-pack, the starter kit, and accessories (an adapter phrased "for", chargers filed in
 * their own category). Model fields vary as they do live: "M18", the full product line, the
 * part number.
 */
export function batterySample(): Sample {
  const ho = "Milwaukee M18 REDLITHIUM HIGH OUTPUT XC6.0 Battery Pack - 48-11-1865";
  return build(
    3,
    [
      {
        n: 30,
        bare: 8,
        brand: "Milwaukee",
        titles: [
          "Milwaukee M18 HIGH OUTPUT XC6.0 Battery 48-11-1865",
          "Milwaukee 48-11-1865 M18 6.0Ah High Output Battery",
          "NEW Milwaukee M18 REDLITHIUM High Output XC 6.0 Ah battery",
          "Milwaukee M18 High Output 6.0 Battery Pack",
        ],
        models: ["M18", "M18 REDLITHIUM HIGH OUTPUT XC6.0", "48-11-1865", undefined],
        mpns: ["48-11-1865", null, "48111865", "48-11-1865"],
        gtins: ["045242999865", null],
        epids: ["8001865", "8001866", null],
        products: {
          "8001865": { title: ho, mpns: ["48-11-1865"], gtins: ["045242999865"] },
          "8001866": { title: ho, mpns: ["48111865"], gtins: [] },
        },
        price: 120,
        category: TOOL_BATTERIES,
      },
      {
        n: 15,
        bare: 4,
        brand: "Milwaukee",
        titles: [
          "Milwaukee M18 REDLITHIUM XC6.0 Battery 48-11-1860",
          "Milwaukee 48-11-1860 M18 XC 6.0Ah battery",
          "Milwaukee M18 XC6.0 Extended Capacity Battery",
        ],
        models: ["M18", "M18 REDLITHIUM XC6.0"],
        mpns: ["48-11-1860", null],
        epids: ["8001860", null],
        products: {
          "8001860": {
            title: "Milwaukee M18 REDLITHIUM XC6.0 Extended Capacity Battery - 48-11-1860",
            mpns: ["48-11-1860"],
            gtins: ["045242999860"],
          },
        },
        price: 95,
        category: TOOL_BATTERIES,
      },
      {
        n: 10,
        bare: 2,
        brand: "Milwaukee",
        titles: [
          "Milwaukee M18 HIGH OUTPUT XC6.0 Battery 2 Pack 48-11-1862",
          "Milwaukee 48-11-1862 M18 High Output 6.0 two pack",
        ],
        models: ["M18", "M18 HIGH OUTPUT XC6.0 2-Pack"],
        mpns: ["48-11-1862"],
        epids: ["8001862", null],
        products: {
          "8001862": {
            title: "Milwaukee M18 REDLITHIUM HIGH OUTPUT XC6.0 Battery Pack (2 Pk) - 48-11-1862",
            mpns: ["48-11-1862"],
            gtins: [],
          },
        },
        price: 210,
        category: TOOL_BATTERIES,
      },
      {
        n: 6,
        brand: "Milwaukee",
        titles: [
          "Milwaukee M18 High Output 6.0 Starter Kit 48-59-1862S with charger",
          "Milwaukee 48-59-1862S M18 HO XC6.0 starter kit",
        ],
        models: ["M18 Starter Kit"],
        mpns: ["48-59-1862S"],
        price: 170,
        category: TOOL_BATTERIES,
      },
      {
        n: 8,
        brand: "Generic",
        titles: [
          "Battery adapter for Milwaukee M18 to DeWalt 20V",
          "Wall mount holder for Milwaukee M18 6.0 battery (4 pack)",
        ],
        models: ["Adapter"],
        mpns: ["MIL-ADPT-01", null],
        price: 18,
        category: TOOL_BATTERIES,
      },
      {
        n: 10,
        brand: "Milwaukee",
        titles: ["Milwaukee M18 Rapid Charger 48-59-1808", "Milwaukee M12 M18 charger 48-59-1812"],
        models: ["M18 Charger"],
        mpns: ["48-59-1808", "48-59-1812"],
        price: 60,
        category: TOOL_CHARGERS,
      },
    ],
    1865,
  );
}

// ---------------------------------------------------------------------------- Sony a7 cameras

const MIRRORLESS: Category = {
  id: "31388",
  path: "Cameras & Photo|Digital Cameras",
};
const CAMERA_BATTERIES: Category = {
  id: "48515",
  path: "Cameras & Photo|Camera, Drone & Photo Accessories|Batteries",
};

/**
 * "sony a7 iv": the body under two ePIDs and two spellings of its part number with one barcode,
 * the kit with its own part number, the a7 III body (it comes up too), and batteries phrased
 * "for Sony".
 */
export function sonySample(): Sample {
  const body = "Sony Alpha a7 IV 33MP Mirrorless Camera - Black (Body Only)";
  return build(
    4,
    [
      {
        n: 30,
        bare: 8,
        brand: "Sony",
        titles: [
          "Sony Alpha a7 IV Mirrorless Camera Body ILCE-7M4/B",
          "Sony A7 IV body only, low shutter count",
          "Sony a7IV 33MP full frame body",
          "Sony Alpha 7 IV ILCE7M4B camera body",
        ],
        models: ["Sony Alpha a7 IV", "a7 IV", "ILCE-7M4", "Alpha 7 IV"],
        mpns: ["ILCE-7M4/B", "ILCE7M4B", null],
        gtins: ["027242900004", null],
        epids: ["7004001", "7004002", null],
        products: {
          "7004001": { title: body, mpns: ["ILCE-7M4/B"], gtins: ["027242900004"] },
          "7004002": { title: body, mpns: ["ILCE7M4B"], gtins: ["027242900004"] },
        },
        price: 1650,
        category: MIRRORLESS,
      },
      {
        n: 10,
        bare: 2,
        brand: "Sony",
        titles: [
          "Sony Alpha a7 IV with FE 28-70mm lens kit ILCE-7M4K/B",
          "Sony a7 IV kit 28-70 lens",
        ],
        models: ["Sony Alpha a7 IV", "a7 IV"],
        mpns: ["ILCE-7M4K/B", null],
        epids: ["7004010", null],
        products: {
          "7004010": {
            title: "Sony Alpha a7 IV Mirrorless Camera with FE 28-70mm Lens",
            mpns: ["ILCE-7M4K/B"],
            gtins: ["027242900011"],
          },
        },
        price: 1900,
        category: MIRRORLESS,
      },
      {
        n: 8,
        brand: "Sony",
        titles: ["Sony Alpha a7 III body ILCE-7M3/B", "Sony a7 III mirrorless body"],
        models: ["Sony Alpha a7 III", "a7 III"],
        mpns: ["ILCE-7M3/B", null],
        epids: ["7003001", null],
        products: {
          "7003001": {
            title: "Sony Alpha a7 III 24.2MP Mirrorless Camera - Black (Body Only)",
            mpns: ["ILCE-7M3/B"],
            gtins: [],
          },
        },
        price: 1100,
        category: MIRRORLESS,
      },
      {
        n: 8,
        brand: "Sony",
        titles: ["Battery for Sony a7 IV NP-FZ100", "NP-FZ100 battery for Sony Alpha a7 IV a7 III"],
        models: ["NP-FZ100"],
        mpns: ["NP-FZ100"],
        price: 45,
        category: CAMERA_BATTERIES,
      },
    ],
    7004,
  );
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
 * One Fenix 8 size and display, in two colours with their own part numbers. Both colours' sellers
 * use both title styles, and some name the listing's own colour, as in its Color field.
 */
function fenix8(
  size: string,
  display: "AMOLED" | "Solar",
  n: number,
  price: number,
  mpns: [string, string],
  epids: [string, string],
): Row {
  const colours = ["Slate Gray", "Black"];
  const watch = `Garmin Fenix 8 ${size}mm ${display} GPS Watch`;
  const smart = `Garmin fēnix 8 - ${size} mm, ${display}, smartwatch`;
  const plain = `FENIX 8 ${size}MM ${display.toUpperCase()} multisport watch`;
  return {
    n,
    bare: Math.floor(n / 5),
    brand: "Garmin",
    // Cycled with the part numbers below: colour 1, colour 2, no part number.
    titles: [`${watch} - ${colours[0]}`, smart, plain, smart, `${watch} - ${colours[1]}`, plain],
    models: ["Fenix 8", "Garmin Fenix 8", "fēnix 8", `Fenix 8 ${size}mm`],
    cycle: { Color: [...colours, ""], "Case Size": [`${size} mm`, ""] },
    mpns: [mpns[0], mpns[1], null],
    epids: [epids[0], epids[1], null],
    products: {
      [epids[0]]: {
        title: `Garmin fenix 8 ${size}mm ${display} GPS Watch - ${colours[0]}`,
        mpns: [mpns[0]],
        gtins: [],
      },
      [epids[1]]: {
        title: `Garmin fenix 8 ${size}mm ${display} GPS Watch - ${colours[1]}`,
        mpns: [mpns[1]],
        gtins: [],
      },
    },
    price,
    category: SMART_WATCHES,
  };
}

/**
 * "garmin fenix 8": four sizes and displays, each in two colours with their own part numbers (one
 * product each once colours merge), the Fenix 7 that comes up too, and bands in their own
 * category.
 */
export function garminSample(): Sample {
  return build(
    1,
    [
      fenix8("47", "AMOLED", 25, 800, ["010-02904-00", "010-02904-01"], ["6004700", "6004701"]),
      fenix8("51", "AMOLED", 25, 900, ["010-02905-00", "010-02905-01"], ["6005100", "6005101"]),
      fenix8("47", "Solar", 12, 750, ["010-02906-00", "010-02906-01"], ["6004750", "6004751"]),
      fenix8("43", "AMOLED", 8, 700, ["010-02903-00", "010-02903-01"], ["6004300", "6004301"]),
      {
        n: 10,
        brand: "Garmin",
        titles: ["Garmin Fenix 7 Sapphire Solar 47mm", "Garmin fenix 7 47mm watch"],
        models: ["Fenix 7"],
        mpns: ["010-02540-00", null],
        price: 450,
        category: SMART_WATCHES,
      },
      {
        n: 15,
        brand: "Garmin",
        titles: [
          "QuickFit 22 silicone band for Garmin Fenix 8 47mm",
          "Garmin Fenix 8 51mm replacement band 26mm",
        ],
        models: ["QuickFit 22"],
        mpns: ["010-13280-00", null],
        price: 40,
        category: WATCH_BANDS,
      },
    ],
    8008,
  );
}
