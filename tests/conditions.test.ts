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
