// SPDX-License-Identifier: AGPL-3.0-or-later
// Condition signals from titles and descriptions (design §7.6): kept apart from product identity.
import { describe, expect, test } from "bun:test";
import { extractConditionSignals } from "../src/domain/conditions.ts";

const signals = (title: string, description: string | null = null, condition = "used") =>
  extractConditionSignals({ title, description, condition }).map((s) =>
    s.value === null ? s.signal : `${s.signal}=${s.value}`,
  );

describe("condition signals", () => {
  test("for parts", () => {
    expect(signals("Garmin Fenix 7 for parts, not working")).toEqual(["for_parts"]);
    expect(signals("Fenix 7 - broken, won't turn on")).toEqual(["for_parts"]);
    expect(signals("Sony a7 II sold as-is")).toEqual(["for_parts"]);
    expect(signals("Fenix 7", null, "for_parts")).toEqual(["for_parts"]);
  });

  test("damaged and bad condition", () => {
    expect(signals("Fenix 8 cracked screen")).toEqual(["damaged"]);
    expect(signals("Fenix 8", "Some water damage on the back")).toEqual(["damaged"]);
    expect(signals("Fenix 8 heavy wear, deep scratches")).toEqual(["bad_condition"]);
  });

  test("negations don't count", () => {
    expect(signals("Fenix 8, no scratches, no cracks, not broken")).toEqual([]);
    expect(signals("Fenix 8 never damaged")).toEqual([]);
  });

  test("one no covers a whole list", () => {
    expect(signals("Bike frame, no dents or cracks")).toEqual([]);
    expect(signals("Phone, no scratches, cracks, or dents")).toEqual([]);
    expect(signals("Alternator", "The part has not been altered, opened or damaged.")).toEqual([]);
    // But a list of what's missing doesn't cover what's wrong.
    expect(signals("Tablet, no box, cracked screen")).toEqual(["damaged"]);
    expect(signals("Laptop, no charger and broken hinge")).toEqual(["for_parts"]);
  });

  test("words that mean something else in ordinary titles", () => {
    for (const title of [
      "Red Dead Redemption 2 PS4 disc",
      "Estwing dead blow hammer 2 lb",
      "Denim jacket dead stock 1980s",
      "Leather boots, nicely broken in, size 10",
      "Baseball glove broken-in",
      "Stereo receiver, no power cord",
    ])
      expect(signals(title)).toEqual([]);
    expect(signals("Laptop is dead")).toEqual(["for_parts"]);
    expect(signals("Drill with a dead battery")).toEqual(["for_parts"]);
    expect(signals("Amplifier, no power")).toEqual(["for_parts"]);
    expect(signals("Watch broken in two places")).toEqual(["for_parts"]);
  });

  test("a new item sold as is isn't for parts", () => {
    expect(signals("Camera body, sold as is", null, "new")).toEqual([]);
    expect(signals("Camera body", "New in box. Sold as is.", "new")).toEqual([]);
    expect(signals("Camera body", "New, but it doesn't work.", "new")).toEqual(["for_parts"]);
    expect(signals("Camera body", "Sold as is.", "used")).toEqual(["for_parts"]);
  });

  test("a store's policies in a description aren't about the item", () => {
    for (const policy of [
      "All items come with a 30 day DOA (dead on arrival) warranty, except AS-IS items.",
      "Software, movies, batteries, and AS-IS items cannot be returned. No exceptions!",
      "If an item arrives damaged, contact us before leaving feedback.",
      "In the unlikely event that your item is lost or damaged, we will send another.",
      "No refund is given for any broken or missing part.",
      "Returned items found to be damaged are charged 20%.",
      "All parts are sold as is unless stated.",
      "Free returns, with the exception of items listed as for parts.",
      "Ideal for replacing old, damaged, or worn wheels.",
      "Fits your cracked screen.",
      "It is mostly used for repair work.",
    ])
      expect([policy, signals("Fenix 7", policy)]).toEqual([policy, []]);
  });

  test("what a seller says of the item itself still counts, beside their policies", () => {
    for (const said of [
      "Sold as is, no returns.",
      "SOLD AS IS, WITH NO CLAIMS OR RETURNS!",
      "Being sold for parts or buyer repair only.",
      "It does not work. If you have questions, ask before buying.",
      "Broken hinge. Returns are accepted within 30 days.",
      "If an item arrives damaged, contact us. This one is for parts only.",
    ])
      expect([said, signals("Fenix 7", said)]).toEqual([said, ["for_parts"]]);
    expect(signals("Fenix 7", "The glass is cracked, no warranty.")).toEqual(["damaged"]);
  });

  test("shutter count, with thousands", () => {
    expect(signals("Sony a7 III body, shutter count 12,345")).toEqual(["shutter_count=12345"]);
    expect(signals("Canon R6 only 15k shutter")).toEqual(["shutter_count=15000"]);
    expect(signals("Canon R6", "About 8,200 actuations")).toEqual(["shutter_count=8200"]);
  });

  test("battery health", () => {
    expect(signals("iPhone 13 battery health 87%")).toEqual(["battery=87"]);
    expect(signals("Fenix 7", "92% battery")).toEqual(["battery=92"]);
  });

  test("bundled extras", () => {
    expect(signals("Fenix 8 with box and charger")).toEqual(["bundle"]);
    expect(signals("Sony a7 III + extra batteries")).toEqual(["bundle"]);
  });

  test("each signal once; title signals are more confident than description ones", () => {
    const s = extractConditionSignals({
      title: "Fenix 7 cracked",
      description: "Cracked glass, damaged band",
      condition: "used",
    });
    expect(s).toHaveLength(1);
    expect(s[0]?.confidence).toBeGreaterThan(
      extractConditionSignals({ title: "Fenix 7", description: "cracked", condition: "used" })[0]
        ?.confidence ?? 1,
    );
  });

  test("nothing to say", () => {
    expect(signals("Garmin Fenix 8 51mm AMOLED sapphire")).toEqual([]);
  });
});
