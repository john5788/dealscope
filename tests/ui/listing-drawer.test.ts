// SPDX-License-Identifier: AGPL-3.0-or-later
// The listing drawer's first guess at a product's brand, name and part number, from its title.
import { describe, expect, test } from "bun:test";
import { productGuess } from "../../src/ui/views/listing-drawer.ts";

describe("productGuess", () => {
  test("the first word, then the next few", () => {
    expect(productGuess("Garmin Fenix 8 47mm AMOLED, like new")).toEqual({
      brand: "Garmin",
      name: "Fenix 8 47mm",
      partNumber: "",
    });
    expect(productGuess("DJI Osmo Pocket 3 Creator Combo")).toEqual({
      brand: "DJI",
      name: "Osmo Pocket 3",
      partNumber: "",
    });
  });
  test("a word that looks like a part number is the part number", () => {
    expect(productGuess("Milwaukee 48-11-1865 M18 High Output battery")).toEqual({
      brand: "Milwaukee",
      name: "M18 High Output",
      partNumber: "48-11-1865",
    });
    expect(productGuess("Sony WH-1000XM5 headphones")).toEqual({
      brand: "Sony",
      name: "headphones",
      partNumber: "WH-1000XM5",
    });
  });
});
