// SPDX-License-Identifier: AGPL-3.0-or-later
// How an eBay listing can be bought, from what's kept of its item summary.
import { describe, expect, test } from "bun:test";
import { buyingOf, hasEnded, isAuctionOnly } from "../src/domain/buying.ts";

describe("buyingOf", () => {
  test("eBay's formats, bids and end, in a fixed order", () => {
    const b = buyingOf(
      "ebay",
      JSON.stringify({
        buyingOptions: ["BEST_OFFER", "AUCTION"],
        currentBidPrice: { value: "212.50", currency: "USD" },
        bidCount: 7,
        itemEndDate: "2026-12-24T18:00:00.000Z",
      }),
    );
    expect(b).toEqual({
      formats: ["auction", "best_offer"],
      currentBid: 212.5,
      bids: 7,
      endsAt: "2026-12-24T18:00:00.000Z",
    });
    expect(isAuctionOnly(b)).toBe(true);
  });

  test("Buy It Now alongside an auction isn't auction-only", () => {
    const b = buyingOf("ebay", JSON.stringify({ buyingOptions: ["AUCTION", "FIXED_PRICE"] }));
    expect(b?.formats).toEqual(["auction", "buy_it_now"]);
    expect(isAuctionOnly(b)).toBe(false);
  });

  test("one whose end has passed has ended; with no known end, it hasn't", () => {
    const ends = (itemEndDate?: string) =>
      buyingOf("ebay", JSON.stringify({ buyingOptions: ["AUCTION"], itemEndDate }));
    const now = "2026-12-24T18:00:00.000Z";
    expect(hasEnded(ends("2026-12-24T17:59:00.000Z"), now)).toBe(true);
    expect(hasEnded(ends(now), now)).toBe(true);
    expect(hasEnded(ends("2026-12-24T18:01:00.000Z"), now)).toBe(false);
    expect(hasEnded(ends(), now)).toBe(false);
    expect(hasEnded(null, now)).toBe(false);
  });

  test("other sources, missing data and bad JSON give nothing", () => {
    expect(buyingOf("facebook", JSON.stringify({ buyingOptions: ["AUCTION"] }))).toBeNull();
    expect(buyingOf("ebay", null)).toBeNull();
    expect(buyingOf("ebay", "{not json")).toBeNull();
    expect(buyingOf("ebay", JSON.stringify({}))).toBeNull();
    expect(isAuctionOnly(null)).toBe(false);
  });
});
