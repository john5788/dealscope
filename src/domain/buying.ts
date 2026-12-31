// SPDX-License-Identifier: AGPL-3.0-or-later
// How an eBay listing can be bought: auction, Buy It Now, Best Offer. Read from what's kept of its
// item summary (design §7.7), which each run refreshes. Other sources are plain sales.

export type BuyingFormat = "auction" | "buy_it_now" | "best_offer";

export interface Buying {
  formats: BuyingFormat[];
  /** An auction's highest bid so far. */
  currentBid: number | null;
  bids: number | null;
  /** When the listing ends (auctions especially). */
  endsAt: string | null;
}

const FORMAT_OF: Record<string, BuyingFormat> = {
  AUCTION: "auction",
  FIXED_PRICE: "buy_it_now",
  BEST_OFFER: "best_offer",
};
const ORDER: BuyingFormat[] = ["auction", "buy_it_now", "best_offer"];

function money(v: unknown): number | null {
  const n = Number((v as { value?: unknown } | null)?.value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** An eBay listing's buying formats, or null for other sources or when they're unknown. */
export function buyingOf(source: string, rawJson: string | null | undefined): Buying | null {
  if (source !== "ebay" || !rawJson) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return null;
  }
  const options = Array.isArray(raw.buyingOptions) ? raw.buyingOptions : [];
  const formats = ORDER.filter((f) => options.some((o) => FORMAT_OF[String(o)] === f));
  if (formats.length === 0) return null;
  const bids = Number(raw.bidCount);
  const end = typeof raw.itemEndDate === "string" ? raw.itemEndDate : null;
  return {
    formats,
    currentBid: money(raw.currentBidPrice),
    bids: Number.isInteger(bids) && bids >= 0 ? bids : null,
    endsAt: end && !Number.isNaN(Date.parse(end)) ? end : null,
  };
}

/**
 * Only an auction, with no Buy It Now: its price is the current bid, not what it will sell for,
 * so it says nothing about the deal yet.
 */
export function isAuctionOnly(b: Buying | null): boolean {
  return !!b && b.formats.includes("auction") && !b.formats.includes("buy_it_now");
}

/** Its end has passed: nobody can bid on it or buy it now. A new end date makes it live again. */
export function hasEnded(b: Buying | null, now: string): boolean {
  return !!b?.endsAt && Date.parse(b.endsAt) <= Date.parse(now);
}
