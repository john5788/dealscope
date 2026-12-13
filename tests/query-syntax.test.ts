// SPDX-License-Identifier: AGPL-3.0-or-later
// Search operators (reference notes §6).
import { describe, expect, test } from "bun:test";
import {
  matchesTitle,
  parseQuery,
  QuerySyntaxError,
  scoringText,
} from "../src/domain/query-syntax.ts";

describe("parseQuery", () => {
  test("signs, quoted phrases and the text sent to sources", () => {
    const q = parseQuery('garmin -nuvi -gps +vivosmart "heart rate" -"apple watch"');
    expect(q.text).toBe("garmin vivosmart heart rate");
    expect(q.required).toEqual(["vivosmart", "heart rate"]);
    expect(q.excluded).toEqual(["nuvi", "gps", "apple watch"]);
    expect(q.hasFilters).toBe(true);
    expect(q.raw).toBe('garmin -nuvi -gps +vivosmart "heart rate" -"apple watch"');
  });

  test("a plain query has no filters and matches anything", () => {
    const q = parseQuery("garmin fenix 7 x-large");
    expect(q.text).toBe("garmin fenix 7 x-large");
    expect(q.hasFilters).toBe(false);
    expect(matchesTitle(q, "anything at all")).toBe(true);
  });

  test("stray signs and punctuation-only terms are ignored", () => {
    expect(parseQuery("garmin - + fenix").text).toBe("garmin fenix");
    expect(parseQuery("garmin ... fenix").text).toBe("garmin fenix");
  });

  test("only exclusions is an error", () => {
    expect(() => parseQuery("-nuvi -gps")).toThrow(QuerySyntaxError);
    expect(() => parseQuery("   ")).toThrow(QuerySyntaxError);
  });

  test("an unclosed quote runs to the end; inner whitespace collapses", () => {
    const q = parseQuery('fenix +"heart   rate');
    expect(q.required).toEqual(["heart rate"]);
    expect(q.text).toBe("fenix heart rate");
  });

  test("duplicates are removed, keeping first-seen order", () => {
    const q = parseQuery("+fenix -gps +fenix -gps");
    expect(q.required).toEqual(["fenix"]);
    expect(q.excluded).toEqual(["gps"]);
  });

  test("scoringText falls back to the raw query when it can't parse", () => {
    expect(scoringText("garmin -gps")).toBe("garmin");
    expect(scoringText("-nuvi")).toBe("-nuvi");
  });
});

describe("matchesTitle", () => {
  const q = parseQuery("garmin -gps +vivosmart");
  test("case and punctuation are ignored", () => {
    expect(matchesTitle(q, "Garmin Vivosmart-4 tracker")).toBe(true);
  });
  test("exclusion is a substring match", () => {
    expect(matchesTitle(q, "Garmin Vivosmart with GPSMAP mount")).toBe(false);
  });
  test("a missing required term fails", () => {
    expect(matchesTitle(q, "Garmin Forerunner")).toBe(false);
  });
  test("phrases match across punctuation", () => {
    expect(matchesTitle(parseQuery('"heart rate"'), "Heart-Rate strap")).toBe(true);
  });
  test("accents are ignored", () => {
    expect(matchesTitle(parseQuery("+fenix"), "Garmin fēnix 8")).toBe(true);
  });
});
