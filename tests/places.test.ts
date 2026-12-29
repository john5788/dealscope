// SPDX-License-Identifier: AGPL-3.0-or-later
// The embedded US places list (design §6.3): users type a city or ZIP, never coordinates.
import { describe, expect, test } from "bun:test";
import {
  beyondRadius,
  findPlaces,
  type Place,
  placeDistance,
  placeFromZip,
  placeNear,
  toSearchLocation,
} from "../src/domain/places.ts";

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
  test("a neighbourhood that is a ZIP's mailing name is placed by its ZIP areas", () => {
    // Inside Los Angeles or San Diego, so no Census place has these names in California.
    const pasadena = toSearchLocation(findPlaces("Pasadena, CA")[0] as Place, 25);
    expect(beyondRadius("San Ysidro, CA", pasadena)).toBe(true);
    for (const near of ["Tujunga, CA", "Northridge, CA", "Panorama City, CA"])
      expect(beyondRadius(near, pasadena)).toBe(false);
    expect(placeDistance("Tujunga, CA", pasadena)?.miles).toBeCloseTo(12.9, 0);
    // A neighbourhood with no ZIP of its own stays unknown, and so is kept.
    expect(placeDistance("Silver Lake, CA", pasadena)).toBeNull();
  });
  test("a Census place wins over a ZIP with the same name", () => {
    const austin = findPlaces("Austin, TX")[0] as Place;
    expect(placeDistance("Austin, TX", austin)?.miles).toBeCloseTo(0, 0);
  });
});

describe("placeNear: a town named without its state", () => {
  const la = { lat: 34.05, lon: -118.25 };
  const ny = { lat: 40.71, lon: -74.0 };
  test("is the one near the other postings, in any case", () => {
    expect(placeNear("IRVINE", la)?.label).toBe("Irvine, CA");
    expect(placeNear("san diego", la)?.label).toBe("San Diego, CA");
    expect(placeNear("Lancaster Ca", la)?.label).toBe("Lancaster, CA");
    // There's a Stamford in New York state too, farther away.
    expect(placeNear("Stamford", ny)?.label).toBe("Stamford, CT");
  });
  test("a neighbourhood by its mailing name", () => {
    expect(placeNear("Tujunga", la)?.label).toBe("Tujunga, CA");
  });
  test("unknown when none is near: never a guess", () => {
    for (const town of ["inlandempire", "westside-southbay-310", "Anywhere", "Boston", ""])
      expect([town, placeNear(town, la)]).toEqual([town, null]);
  });
});
