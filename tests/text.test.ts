// SPDX-License-Identifier: AGPL-3.0-or-later
// Price and text helpers (reference notes §7, with the review decisions in §13).
import { describe, expect, test } from "bun:test";
import {
  ACCESSORY_TERMS,
  isAccessoryMismatch,
  isModelTokenMismatch,
  modelMismatch,
  normalizeText,
  parsePrice,
  titleSimilarity,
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

describe("accessory terms", () => {
  test("band is included; kit and lens are not (camera configuration axis)", () => {
    expect(ACCESSORY_TERMS.has("band")).toBe(true);
    expect(ACCESSORY_TERMS.has("strap")).toBe(true);
    for (const t of ["kit", "kits", "lens"]) expect(ACCESSORY_TERMS.has(t)).toBe(false);
  });
});

describe("isAccessoryMismatch", () => {
  const cases: [string, string, boolean][] = [
    ["Sony WH-1000XM5 headphones", "USB charging cable for Sony WH-1000XM5 headphones", true],
    ["DJI OSMO Pocket 4P", "Split Filter for DJI Osmo Pocket 4P", true],
    ["DJI OSMO Pocket 4P", "Genuine Osmo Pocket 4P(Pro) Vlog Combo Accessories", true],
    [
      "DJI OSMO Pocket 4P",
      "2PCS Tempered Glass Film For DJI Osmo Pocket 4P/4/3 Remote Viewfinder",
      true,
    ],
    [
      "DJI OSMO Pocket 4P",
      "For DJI Osmo Pocket 4P/4/3 Quick Release Folding Sunshade Sun Hood Shield",
      true,
    ],
    ["garmin fenix 3", "Garmin Fenix 3 replacement band", true],
    ["Sony WH-1000XM5 headphones", "Sony WH-1000XM5 wireless noise canceling headphones", false],
    // The camera kit is the product, not an accessory.
    ["sony a7 iii", "Sony a7 III kit with 28-70mm lens", false],
    // "for sale" is not "for <product>".
    ["garmin fenix 8", "Garmin Fenix 8 for sale", false],
    // An accessory term the query itself asks for is fine.
    ["fenix 8 band", "Garmin Fenix 8 silicone band", false],
    // ...unless the title says it's for something else.
    ["garmin band", "Silicone band compatible with Garmin Fenix 8", true],
  ];
  for (const [query, title, expected] of cases) {
    test(`${expected ? "accessory" : "product"}: ${title}`, () => {
      expect(isAccessoryMismatch(query, title)).toBe(expected);
    });
  }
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
  test("tokens split by punctuation still match", () => {
    expect(isModelTokenMismatch("wh-1000xm5", "Sony WH 1000XM5")).toBe(false);
  });
});
