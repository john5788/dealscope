// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic normalization (design §7.2 step 1, §16): accents, units, generation markers, MPNs.
import { describe, expect, test } from "bun:test";
import {
  findPhrase,
  normalizeMpns,
  normalizeTitle,
  spellingOf,
  titleTokens,
  unitOf,
  versionsIn,
} from "../src/domain/normalize.ts";

describe("titles", () => {
  test("case and accents", () => {
    expect(normalizeTitle("Garmin fēnix 8")).toBe("garmin fenix 8");
    expect(normalizeTitle("GARMIN FENIX 8")).toBe("garmin fenix 8");
  });

  test("units join their number", () => {
    expect(normalizeTitle("Fenix 8 51 mm")).toBe("fenix 8 51mm");
    expect(normalizeTitle("Fenix 8 51MM")).toBe("fenix 8 51mm");
    expect(normalizeTitle("Fenix 8 (51mm)")).toBe("fenix 8 51mm");
    expect(normalizeTitle('MacBook 13" 256 GB')).toBe("macbook 13in 256gb");
    expect(normalizeTitle("13.3 inch screen")).toBe("13.3in screen");
    expect(normalizeTitle("3.0 inch, 24.30 MP")).toBe("3in 24.3mp");
  });

  test("trademark signs, primes and fractions in one character are read as plain ones", () => {
    expect(normalizeTitle("GeForce RTX\u2122 4070")).toBe("geforce rtx 4070");
    expect(normalizeTitle("Milwaukee M18\u2122 battery")).toBe("milwaukee m18 battery");
    expect(normalizeTitle("TV mount 32-65\u2033")).toBe(normalizeTitle('TV mount 32-65"'));
    expect(normalizeTitle("\u00bd wrench")).toBe(normalizeTitle("1/2 wrench"));
    expect(normalizeTitle("1\u00bc saw")).toBe(normalizeTitle("1 1/4 saw"));
  });

  test("a bare 'in' after a number is not a unit", () => {
    expect(normalizeTitle("Fenix 8 in box")).toBe("fenix 8 in box");
  });

  test("'w/' after a number is 'with', not watts, and a quote before a word opens one", () => {
    expect(normalizeTitle("Fenix 8 w/ box")).toBe("fenix 8 with box");
    expect(normalizeTitle("iPhone 15 W/Case")).toBe("iphone 15 with case");
    expect(normalizeTitle("Fenix 8 w/o charger")).toBe("fenix 8 without charger");
    expect(normalizeTitle("Charger 20 W, 65W")).toBe("charger 20w 65w");
    expect(normalizeTitle('Jordan 4 "Black Cat" 2020')).toBe("jordan 4 black cat 2020");
    expect(normalizeTitle("Air Max 90 “Bacon”")).toBe("air max 90 bacon");
    expect(normalizeTitle('Monitor 27" curved, 32 " flat')).toBe("monitor 27in curved 32in flat");
  });

  test("generation markers all become the same digit", () => {
    const two = [
      "Sony a7 II",
      "Sony A7II",
      "Sony a7 Mark II",
      "Sony a7 Mark Ⅱ",
      "Sony a7 mk2",
      "Sony a7 MKII",
      "Sony A7M2",
      "Sony a7 Mark 2",
    ];
    for (const t of two) expect(normalizeTitle(t)).toBe("sony a7 2");
    expect(normalizeTitle("ILCE-7M2")).toBe("ilce 7 2");
    expect(normalizeTitle("Canon R6 Mark III")).toBe("canon r6 3");
    expect(normalizeTitle("Sony A7RIV")).toBe("sony a7r 4");
    expect(normalizeTitle("Sony a7R V")).toBe("sony a7r 5");
    expect(normalizeTitle("Sony A7SIII")).toBe("sony a7s 3");
    expect(normalizeTitle("Fujifilm X100V")).toBe("fujifilm x100 5");
  });

  test("versions a title writes as versions, not counts", () => {
    const of = (t: string) => [...versionsIn(t)];
    for (const t of ["Canon R6 Mark II", "R6 mk 2", "Sony a7II", "a7 ii", "A7M2", "R6 Mark.II"])
      expect([t, of(t)]).toEqual([t, ["2"]]);
    expect(of("RX100 VII")).toEqual(["7"]);
    expect(of("Quiet Comfort 35ii")).toEqual(["2"]);
    for (const t of ["Canon R6 MII", "Canon R6MII", "Sony a7R mii"])
      expect([t, of(t), titleTokens(t).at(-1)]).toEqual([t, ["2"], "2"]);
    for (const t of ["Nintendo Switch 2 Mii", "Mario Kart 8 Mii", "MIII"])
      expect([t, of(t)]).toEqual([t, []]);
    expect(titleTokens("Switch 2 Mii")).toEqual(["switch", "2", "mii"]);
    expect(titleTokens("Quiet Comfort 35ii")).toEqual(["quiet", "comfort", "35", "2"]);
    expect(titleTokens("5v adapter")).toEqual(["5v", "adapter"]);
    for (const t of [
      "Canon R6 2 batteries",
      "Canon R6 Mark I",
      "iPhone X",
      "MacBook M2 Pro",
      "18V",
    ])
      expect([t, of(t)]).toEqual([t, []]);
  });
  test("things that only look like generation markers are left alone", () => {
    // X is too ambiguous (Fenix 6X is not the tenth generation).
    expect(normalizeTitle("Garmin Fenix 6X Pro")).toBe("garmin fenix 6x pro");
    // A roman numeral needs a model token before it.
    expect(normalizeTitle("Canon EOS R II")).toBe("canon eos r ii");
    expect(normalizeTitle("12V charger")).toBe("12v charger");
    expect(normalizeTitle("Fenix 6 X Pro")).toBe("fenix 6 x pro");
  });

  test("tokens", () => {
    expect(titleTokens("Garmin Fēnix 8 - 51 mm!")).toEqual(["garmin", "fenix", "8", "51mm"]);
    expect(titleTokens("")).toEqual([]);
  });

  test("unit tokens", () => {
    expect(unitOf("51mm")).toEqual({ number: 51, unit: "mm" });
    expect(unitOf("13.3in")).toEqual({ number: 13.3, unit: "in" });
    expect(unitOf("fenix")).toBeNull();
    expect(unitOf("a7")).toBeNull();
  });
});

describe("finding a phrase in a title", () => {
  const find = (title: string, phrase: string) =>
    findPhrase(titleTokens(title), titleTokens(phrase));
  test("token runs, ignoring spacing", () => {
    expect(find("garmin fenix 8 51mm", "fenix 8")).toEqual({ start: 1, end: 3 });
    expect(find("garmin fenix8 51mm", "fenix 8")).toEqual({ start: 1, end: 2 });
    expect(find("garmin fenix 8pro", "fenix 8 pro")).toEqual({ start: 1, end: 3 });
  });
  test("never part of a token", () => {
    expect(find("garmin fenix 85", "fenix 8")).toBeNull();
    expect(find("sony a7r 2", "a7 2")).toBeNull();
    expect(find("garmin fenix", "fenix 8")).toBeNull();
  });
});

describe("MPNs", () => {
  test("a count is not a part number, however it's written", () => {
    for (const count of [
      "2PACK",
      "2 Pack",
      "2-Pack",
      "4 Pack",
      "2PK",
      "2PCS",
      "10PCS",
      "Pack of 2",
      "set of 3",
    ])
      expect(normalizeMpns(count)).toEqual([]);
    expect(normalizeMpns("48-11-2411")).toEqual(["48112411"]);
    expect(normalizeMpns("X100F")).toEqual(["X100F"]);
  });
  test("how sellers write a stored part number", () => {
    const texts = ["Milwaukee M12 CP3.0 (48-11-2430)", "M12 battery 48-11-2430", "48 11 2430 lot"];
    expect(spellingOf("48112430", texts)).toEqual({ text: "48-11-2430", count: 2 });
    expect(spellingOf("48112430", ["Milwaukee M12 battery"])).toBeNull();
  });
  test("punctuation and color suffixes are stripped", () => {
    // A word alone, and model names side by side, aren't part numbers: they'd tie unrelated listings.
    for (const x of ["Black", "Wireless Headphones, Black", "M18/M12", "M18 M12", "S22/S23/S24"])
      expect(normalizeMpns(x)).toEqual([]);
    expect(normalizeMpns("WH1000XM5/L")).toEqual(["WH1000XM5"]);
    expect(normalizeMpns("ILCE-7RM2/B")).toEqual(["ILCE7RM2"]);
    expect(normalizeMpns("010-02905-10")).toEqual(["0100290510"]);
    expect(normalizeMpns(" ilce 7m2 ")).toEqual(["ILCE7M2"]);
  });
  test("fields holding two MPNs are split", () => {
    expect(normalizeMpns("ILCE-7M2/B, ILCE7M2K")).toEqual(["ILCE7M2", "ILCE7M2K"]);
    expect(normalizeMpns("010-02905-10 / 010-02905-11")).toEqual(["0100290510", "0100290511"]);
    expect(normalizeMpns("ILCE7M2; ILCE-7M2")).toEqual(["ILCE7M2"]);
  });
  test("placeholders, words and barcodes are not MPNs", () => {
    for (const junk of [
      "Varies by configuration",
      "Does Not Apply",
      "N/A",
      "NA",
      "none",
      "Unbranded",
      "See description",
      "012345678905", // a UPC
      "4548736001234", // an EAN
      "AB",
      null,
      "",
    ]) {
      expect(normalizeMpns(junk)).toEqual([]);
    }
  });
});
