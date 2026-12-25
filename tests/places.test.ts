// SPDX-License-Identifier: AGPL-3.0-or-later
// The embedded US places list (design §6.3): users type a city or ZIP, never coordinates.
import { describe, expect, test } from "bun:test";
import { beyondRadius, findPlaces, placeFromZip, toSearchLocation } from "../src/domain/places.ts";

describe("findPlaces", () => {
  test("a city name, with its ZIP and coordinates", () => {
    const [austin] = findPlaces("Austin, TX");
    expect(austin).toMatchObject({ label: "Austin, TX", city: "Austin", state: "TX" });
    expect(austin?.zip).toMatch(/^787\d\d$/);
    expect(austin?.lat).toBeCloseTo(30.3, 0);
    expect(austin?.lon).toBeCloseTo(-97.75, 0);
  });

  test("the state can follow with or without a comma, in any case", () => {
    expect(findPlaces("austin tx")[0]?.label).toBe("Austin, TX");
    expect(findPlaces("AUSTIN,tx")[0]?.label).toBe("Austin, TX");
  });

  test("the same name in several states lists each, larger places first", () => {
    const springfields = findPlaces("springfield", 20).filter((p) => p.city === "Springfield");
    const states = springfields.map((p) => p.state);
    expect(states).toContain("IL");
    expect(states).toContain("MO");
    expect(states).toContain("MA");
    expect(new Set(states).size).toBe(states.length);
  });

  test("prefix matching for autocomplete; an exact name ranks first", () => {
    const results = findPlaces("Liberty Hi", 5);
    expect(results.map((p) => p.label)).toContain("Liberty Hill, TX");
    expect(findPlaces("Austin", 3)[0]?.city).toBe("Austin");
  });

  test("legal suffixes are gone from names (no 'Austin city', no 'CDP')", () => {
    expect(findPlaces("Austin", 50).some((p) => /\b(city|CDP)$/.test(p.city))).toBe(false);
  });

  test("accents and punctuation don't matter", () => {
    expect(findPlaces("St. Louis, MO")[0]?.label).toBe("St. Louis, MO");
    expect(findPlaces("st louis mo")[0]?.label).toBe("St. Louis, MO");
  });

  test("a ZIP code resolves to its area, named after the nearest place", () => {
    const [z] = findPlaces("78701");
    expect(z).toMatchObject({
      zip: "78701",
      city: "Austin",
      state: "TX",
      label: "78701 (Austin, TX)",
    });
    expect(z?.lat).toBeCloseTo(30.27, 1);
  });

  test("nothing found, or nothing typed", () => {
    expect(findPlaces("Qxzzyville")).toEqual([]);
    expect(findPlaces("   ")).toEqual([]);
    expect(findPlaces("00000")).toEqual([]);
  });

  test("the limit applies", () => {
    expect(findPlaces("San", 7)).toHaveLength(7);
  });
});

describe("placeFromZip and toSearchLocation", () => {
  test("ZIP lookup", () => {
    expect(placeFromZip("78701")?.city).toBe("Austin");
    expect(placeFromZip("abc")).toBeNull();
  });
  test("a place plus a radius in miles is a search location", () => {
    const [austin] = findPlaces("Austin, TX");
    if (!austin) throw new Error("no Austin");
    expect(toSearchLocation(austin, 25)).toEqual({ ...austin, radiusMiles: 25 });
  });
});

describe("beyondRadius", () => {
  const here = toSearchLocation(
    placeFromZip("92691") as NonNullable<ReturnType<typeof placeFromZip>>,
    25,
  );
  test("a place whose nearest edge is past the radius", () => {
    for (const far of ["San Diego, CA", "Victorville, CA", "Fallbrook, CA", "Round Rock, Texas"])
      expect(beyondRadius(far, here)).toBe(true);
    for (const near of ["Irvine, CA", "Lake Forest, CA", "Santa Ana, California"])
      expect(beyondRadius(near, here)).toBe(false);
  });
  test("a place it can't find is never beyond", () => {
    expect(beyondRadius("Irvine area", here)).toBe(false);
    expect(beyondRadius("Nowhere, CA", here)).toBe(false);
  });
});
