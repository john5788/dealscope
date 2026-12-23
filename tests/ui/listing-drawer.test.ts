// SPDX-License-Identifier: AGPL-3.0-or-later
// The listing drawer's first guess at a product's brand and model, from its title.
import { describe, expect, test } from "bun:test";
import { productGuess } from "../../src/ui/views/listing-drawer.ts";

describe("productGuess", () => {
  test("the first word, then words up to the first with a digit", () => {
    expect(productGuess("Garmin Fenix 8 47mm AMOLED, like new")).toEqual({
      brand: "Garmin",
      name: "Fenix 8",
    });
    expect(productGuess("DJI Osmo Pocket 3 Creator Combo")).toEqual({
      brand: "DJI",
      name: "Osmo Pocket 3",
    });
    expect(productGuess("Sony WH-1000XM5 headphones")).toEqual({
      brand: "Sony",
      name: "WH-1000XM5",
    });
  });
  test("without an early number, the next two words", () => {
    expect(productGuess("Garmin Instinct Solar Tactical")).toEqual({
      brand: "Garmin",
      name: "Instinct Solar",
    });
  });
});
