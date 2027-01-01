// SPDX-License-Identifier: AGPL-3.0-or-later
// What sources get from the instance config: they can't read config.ts themselves (design §4).

import { type CraigslistSettings, limitRegions } from "../sources/craigslist.ts";
import { type EbaySettings, limitMarketplaces } from "../sources/ebay.ts";
import { createHttpClient } from "../sources/http.ts";
import type { SourceContext, SourceEnv, SourceName } from "../sources/types.ts";

/** The parts of the loaded config this needs (structural, so services don't import config.ts). */
export interface SourceConfigInput {
  instance: {
    sources: {
      facebook: { enabled: boolean; max_pages: number; doc_id: string };
      craigslist: { enabled: boolean; max_regions: number };
      offerup: { enabled: boolean; max_pages: number };
      ebay: { enabled: boolean; max_pages: number; marketplace_ids: string[] };
    };
  };
  secrets: { ebayClientId?: string; ebayClientSecret?: string };
}

export function sourceEnv(config: SourceConfigInput): SourceEnv {
  const { ebayClientId, ebayClientSecret } = config.secrets;
  return {
    facebook: { docId: config.instance.sources.facebook.doc_id },
    ebay:
      ebayClientId && ebayClientSecret
        ? {
            clientId: ebayClientId,
            clientSecret: ebayClientSecret,
            marketplaceIds: config.instance.sources.ebay.marketplace_ids,
          }
        : undefined,
  };
}

/** The owner's layer for one source (design §6.3). */
export interface OwnerSourceLimits {
  enabled: boolean;
  /** Requests per run. For Craigslist a page is a region. */
  maxPages: number;
  /** Caps options the owner limits, e.g. Craigslist's region count. */
  limitOptions?: (options: unknown) => { options: unknown; notes: string[] };
}

export type OwnerLimits = Record<SourceName, OwnerSourceLimits>;

export function ownerLimits(config: SourceConfigInput): OwnerLimits {
  const s = config.instance.sources;
  return {
    facebook: { enabled: s.facebook.enabled, maxPages: s.facebook.max_pages },
    craigslist: {
      enabled: s.craigslist.enabled,
      maxPages: s.craigslist.max_regions,
      limitOptions: (o) => limitRegions(s.craigslist.max_regions)(o as CraigslistSettings),
    },
    offerup: { enabled: s.offerup.enabled, maxPages: s.offerup.max_pages },
    ebay: {
      enabled: s.ebay.enabled,
      maxPages: s.ebay.max_pages,
      limitOptions: (o) => limitMarketplaces(s.ebay.marketplace_ids)(o as EbaySettings),
    },
  };
}

/**
 * The gap between one source's requests. The marketplaces' pages get the polite default (1.5 s).
 * eBay is an official API with its own published call limits, so a short gap is enough: a catalog
 * lookup (a search plus about 100 item details) takes about 25 seconds instead of minutes, using
 * the same number of calls.
 */
const MIN_INTERVAL_MS: Partial<Record<SourceName, number>> = { ebay: 250 };

/**
 * Requests to one source that may be going at once: one, except for eBay's API, where one slow
 * answer would hold up every search and every price waiting behind it. The gap above still holds.
 */
const CONCURRENT: Partial<Record<SourceName, number>> = { ebay: 3 };

/**
 * One HTTP client per source, kept for the life of the process so its pacing holds across runs.
 * Pass a function for the source settings to pick up the owner's edits as they happen.
 */
export function createSourceContexts(
  env: SourceEnv | (() => SourceEnv),
  hooks: {
    onRequest?: (name: SourceName) => void;
    usedUpUntil?: (name: SourceName, until: string) => void;
  } = {},
): (name: SourceName) => SourceContext {
  const clients = new Map<SourceName, SourceContext["http"]>();
  return (name) => {
    let http = clients.get(name);
    if (!http) {
      const onRequest = hooks.onRequest;
      const minIntervalMs = MIN_INTERVAL_MS[name];
      const concurrent = CONCURRENT[name];
      http = createHttpClient({
        source: name,
        ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
        ...(concurrent !== undefined ? { concurrent } : {}),
        ...(onRequest ? { onRequest: () => onRequest(name) } : {}),
      });
      clients.set(name, http);
    }
    return {
      http,
      env: typeof env === "function" ? env() : env,
      usedUpUntil: (until) => hooks.usedUpUntil?.(name, until),
    };
  };
}
