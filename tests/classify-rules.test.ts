// SPDX-License-Identifier: AGPL-3.0-or-later
// CLASSIFY_RULES is what makes startup sort every listing again (design §7.3): a change to what
// classify() or titleRulesOut() decide must bump it, or listings no run sees keep the old answer.
// This pins a fingerprint of their answers for a fixed set of titles to the rules version. When
// it fails because the answers changed on purpose, bump CLASSIFY_RULES and record the new
// fingerprint here.
import { describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import {
  type Catalog,
  type CatalogModel,
  CLASSIFY_RULES,
  classify,
  indexCatalog,
  titleRulesOut,
} from "../src/domain/classify.ts";
import { batterySample, garminSample, sonySample } from "./fixtures/catalog/samples.ts";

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

const samples = [batterySample(), sonySample(), garminSample()];
const catalog = catalogFrom(...samples);
const index = indexCatalog(catalog);

/** Every title the samples hold, and some that have tripped the rules before. */
const titles = [
  ...new Set([
    ...samples.flatMap((s) => s.items.map((i) => i.title)),
    'Milwaukee M18 FUEL 1/2" High Torque Impact Wrench',
    'Milwaukee M18 3" cut off tool',
    "Milwaukee M18 6-Tool Combo Kit",
    "Sony Camera Made for AI, 48MP Sensor",
    "Milwaukee M18 6 Pack of blades",
    "Milwaukee M18 5.0 6.0 and 2.0 batteries",
    "Milwaukee M18 6.0Ah battery 2PK",
    "Milwaukee M18 XC6.0 battery 48-11-1850",
    "Garmin Fenix 8 Pro 51mm",
    "Garmin Fenix 8 Sapphire 47mm",
    "Sony a7 III body",
    "Sony A7R3 body",
    "Battery Pack for M18",
    "2X M18 USB Power Source for Milwaukee 18V Battery Charger",
    "Milwaukee M18 REDLITHIUM HIGHOUTPUT XC6.0 Battery",
    "Milwaukee M18 Red Lithium High Output 6.0 battery",
    "Milwaukee M18 battery pack 5. 0Ah",
    "Garmin Fenix 8 Solar watch",
    "Milwaukee M18 High Output 6.0 battery",
    "Storage rack for 6 Milwaukee M18 batteries",
    "Dining Table for 6 with Bench",
    "Side table $35, two for $59",
    "Dining Table by a Danish Designer for Ikea, 1990s",
    "PS games $10 each, $50 for all 5",
    "Milwaukee M18 XC6.0 Battery with Charger Starter Kit",
    "Milwaukee M18 XC High Output 6.0 Ah Battery + Bag + Charger Kit",
    "Fat Tire Electric Bike for Adult 1000W",
    "Building Set for 14+ Block 10353",
    "For the Gods! Factory Sealed Family Board Game",
    "Milwaukee M18 High Output XC6.0 Battery (48-11-1865) & Charger Kit",
    "Milwaukee M18 FUEL Hammer Drill Driver Kit w/ 6.0Ah Battery",
    "Board Game for Date Night & Romance (2-4 PLAYERS)",
    "Garmin Fenix 8 Mark II 47mm AMOLED",
    "Garmin Fenix 8pro 51mm",
    "Garmin Fenix 8ii 47mm AMOLED",
    "Garmin Fenix 8 47mm AMOLED BOX ONLY",
    "Milwaukee M18 Charger + XC6.0 Battery Kit 48-11-1865",
    "Garmin Fenix 8 w/ box 47mm AMOLED",
    'Garmin Fenix 8 "Sapphire Solar" 51mm',
    "Milwaukee M18™ REDLITHIUM™ XC5.0 Battery 48-11-1850",
    "Garmin™ Fenix™ 8 51mm AMOLED",
    "Straight Leg Jeans 34x32 Fits 33x31 Button Fly",
    "Straight Leg Jeans Tag 34x32 Fits 34x29.5 Button Fly",
    "Table and Chairs Set for 4, Dining Table M3 Chairs",
    "King Mattress Available for pickup Tuesday 10/27",
    "Work Jeans 34x32 $15 each or both for 35",
    "Tonneau Cover for Pickup Ford F150",
  ]),
].sort();

function fingerprint(): string {
  const answers = titles.map((title) => {
    const c = classify({ title, description: null, mpn: null, condition: "used" }, index);
    const out = catalog.models.filter((m) => titleRulesOut({ title, mpn: null }, m.id, index));
    return [title, c.modelId, c.candidates, c.line, c.flags, out.map((m) => m.id)];
  });
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(answers)).digest("hex").slice(0, 16);
}

describe("the classify rules version", () => {
  test("changes whenever what the rules decide changes", () => {
    expect({ rules: CLASSIFY_RULES, answers: fingerprint() }).toEqual({
      rules: 33,
      answers: "ce6c146a07715644",
    });
  });
});
