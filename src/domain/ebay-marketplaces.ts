// SPDX-License-Identifier: AGPL-3.0-or-later
// The eBay sites (marketplaces) Dealscope can search. Both are US sites that price in dollars;
// other sites need currency handling first, so they are not offered.

export const EBAY_MARKETPLACES = ["EBAY_US", "EBAY_MOTORS_US"] as const;
export type EbayMarketplace = (typeof EBAY_MARKETPLACES)[number];

export const EBAY_MARKETPLACE_LABELS: Record<EbayMarketplace, string> = {
  EBAY_US: "eBay US (ebay.com)",
  EBAY_MOTORS_US: "eBay Motors US",
};
