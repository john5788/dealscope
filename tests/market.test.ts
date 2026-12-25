// SPDX-License-Identifier: AGPL-3.0-or-later
// Market observations, product notes and feedback rules (design §7.5, §7.9, §16).
import { describe, expect, test } from "bun:test";
import {
  feedbackPatterns,
  friendWarnings,
  isFactual,
  warningTexts,
} from "../src/domain/feedback.ts";
import {
  boundsFrom,
  isLive,
  type MarketObservation,
  type ModelNote,
  pricedToGo,
  scamWarnings,
  sellerQuestions,
  timingAdvice,
  visibleTo,
} from "../src/domain/market.ts";

const NOW = "2026-12-15T00:00:00.000Z";
const daysAgo = (d: number) => new Date(Date.parse(NOW) - d * 86400000).toISOString();

const obs = (
  kind: MarketObservation["kind"],
  over: Partial<MarketObservation> = {},
): MarketObservation => ({
  id: 1,
  reportedBy: 1,
  kind,
  modelId: 2,
  scope: "product",
  listingId: null,
  price: null,
  priceLow: null,
  priceHigh: null,
  count: null,
  condition: null,
  periodStart: null,
  periodEnd: null,
  expiresAt: null,
  sourceLabel: null,
  evidence: null,
  confidence: 0.8,
  visibility: "shared",
  createdAt: daysAgo(1),
  retiredAt: null,
  ...over,
});
const note = (kind: ModelNote["kind"], body: string, structured: unknown = null): ModelNote => ({
  id: 1,
  reportedBy: 2,
  modelId: 2,
  scope: "product",
  kind,
  body,
  structured,
  sourceLabel: null,
  evidence: null,
  confidence: 0.8,
  visibility: "shared",
  createdAt: daysAgo(1),
  retiredAt: null,
});

describe("observations", () => {
  test("age out, expire and retire", () => {
    expect(isLive(obs("sold", { price: 500 }), NOW)).toBe(true);
    expect(isLive(obs("sold", { createdAt: daysAgo(300) }), NOW)).toBe(false);
    expect(isLive(obs("event", { expiresAt: daysAgo(1) }), NOW)).toBe(false);
    expect(isLive(obs("sold", { retiredAt: daysAgo(1) }), NOW)).toBe(false);
    // A sale's age counts from the end of its period, not when it was reported.
    expect(isLive(obs("sold", { createdAt: daysAgo(1), periodEnd: daysAgo(290) }), NOW)).toBe(
      false,
    );
  });

  test("private items reach only their reporter", () => {
    expect(visibleTo(obs("sold", { visibility: "private", reportedBy: 1 }), 1)).toBe(true);
    expect(visibleTo(obs("sold", { visibility: "private", reportedBy: 1 }), 2)).toBe(false);
    expect(visibleTo(obs("sold"), 2)).toBe(true);
  });

  test("bounds: the newest retail and trade-in, the lowest low and highest high", () => {
    const b = boundsFrom(
      [
        obs("retail", { price: 699, createdAt: daysAgo(30) }),
        obs("retail", { price: 649, createdAt: daysAgo(2) }),
        obs("trade_in", { price: 200 }),
        obs("bound", { priceLow: 120 }),
        obs("bound", { priceLow: 150, priceHigh: 900 }),
        obs("sold", { price: 50 }),
      ],
      NOW,
    );
    expect(b).toEqual({ retail: 649, tradeIn: 200, low: 120, high: 900 });
  });

  test("timing advice from events, supply and regional notes", () => {
    const advice = timingAdvice(
      [
        obs("event", { evidence: "Fenix 9 announced", expiresAt: daysAgo(-20) }),
        obs("supply", { evidence: "tons of 47mms listed lately" }),
        obs("regional", { evidence: "cheaper in the Inland Empire than LA" }),
        obs("event", { evidence: "old news", expiresAt: daysAgo(3) }),
      ],
      NOW,
    );
    expect(advice).toEqual([
      "prices may drop soon: Fenix 9 announced",
      "plenty of supply: tons of 47mms listed lately",
      "try a wider area: cheaper in the Inland Empire than LA",
    ]);
  });

  test("priced to go: under a reported fast-selling price", () => {
    const v = obs("velocity", { priceHigh: 500, evidence: "under $500 these go within a day" });
    expect(pricedToGo(480, [v], NOW)).toBe("priced to go (under $500 these go within a day)");
    expect(pricedToGo(520, [v], NOW)).toBeNull();
  });
});

describe("product notes", () => {
  test("issue notes become questions to ask the seller", () => {
    expect(
      sellerQuestions([
        note("issue", "early Fenix 6 screens delaminate", {
          question: "Any bubbling under the screen?",
        }),
        note("issue", "a7 III over 100k shutter clicks is worth less"),
        note("identify", "the Pro has a flashlight"),
      ]),
    ).toEqual([
      "Any bubbling under the screen?",
      "Ask about: a7 III over 100k shutter clicks is worth less",
    ]);
  });

  test("look-alike letters from another alphabet warn, in any category", () => {
    const warn = (title: string) => scamWarnings({ title, price: 60, source: "ebay" }, []);
    // "Milwaukee" spelled with Cyrillic і and е.
    expect(warn("2 PCS MіІwaukеe 48-11-2460 M12 battery")).toEqual([
      "the title spells words with look-alike letters from another alphabet: often a counterfeit, or a listing dodging filters",
    ]);
    // Sony's own "α7", accented Latin, and a whole word in another alphabet are fine.
    for (const title of [
      "Sony α7RM4 body",
      "Garmin fēnix 8",
      "Café racer helmet",
      "Canon R5 Москва",
    ])
      expect(warn(title)).toEqual([]);
  });

  test("scam_pattern notes warn about matching listings", () => {
    const n = note("scam_pattern", "fake Fenix 8s from new FB accounts with stock photos, ~$150", {
      price_below: 250,
      sources: ["facebook"],
    });
    expect(scamWarnings({ title: "Fenix 8", price: 150, source: "facebook" }, [n])).toEqual([
      "matches a reported scam pattern: fake Fenix 8s from new FB accounts with stock photos, ~$150",
    ]);
    expect(scamWarnings({ title: "Fenix 8", price: 150, source: "craigslist" }, [n])).toEqual([]);
    expect(scamWarnings({ title: "Fenix 8", price: 600, source: "facebook" }, [n])).toEqual([]);
    // A pattern with nothing to match on matches nothing.
    expect(
      scamWarnings({ title: "x", price: 1, source: "facebook" }, [
        note("scam_pattern", "vague", {}),
      ]),
    ).toEqual([]);
  });
});

describe("feedback", () => {
  test("factual reasons inform friends; personal ones never do", () => {
    expect(isFactual("damaged")).toBe(true);
    expect(isFactual("too_expensive")).toBe(false);
    const w = friendWarnings(
      [
        { userId: 2, reasons: ["damaged", "too_expensive"] },
        { userId: 3, reasons: ["damaged"] },
        { userId: 3, reasons: ["damaged", "scam"] }, // Sam's assistant: still Sam
        { userId: 1, reasons: ["for_parts"] }, // mine: not a friend warning
      ],
      1,
    );
    expect(w).toEqual({ damaged: 2, scam: 1 });
    expect(warningTexts(w)).toEqual(["flagged damaged by 2 people", "flagged scam by 1 person"]);
  });

  test("a pattern in your thumbs-down becomes a suggestion, never a rule by itself", () => {
    const down = (signals: string[], flags: string[] = []) => ({
      vote: -1 as const,
      reasons: [],
      signals,
      flags,
    });
    const s = feedbackPatterns(
      [
        down(["for_parts"]),
        down(["for_parts"]),
        down(["for_parts", "damaged"]),
        down([], ["accessory"]),
      ],
      [],
    );
    expect(s).toEqual([
      {
        body: "You usually skip listings for parts",
        rationale: "You gave 👎 to 3 listings for parts.",
        rule: { kind: "signal", signal: "for_parts", adjust: -25 },
      },
    ]);
    // Already suggested (accepted, pending or dismissed): not again.
    expect(
      feedbackPatterns(
        [down(["for_parts"]), down(["for_parts"]), down(["for_parts"])],
        [{ kind: "signal", signal: "for_parts", adjust: -25 }],
      ),
    ).toEqual([]);
  });
});
