// SPDX-License-Identifier: AGPL-3.0-or-later
// What sources get from the instance config: they can't read config.ts themselves (design §4).
import type { SourceEnv } from "../sources/types.ts";

/** The parts of the loaded config this needs (structural, so services don't import config.ts). */
export interface SourceConfigInput {
  instance: { sources: { facebook: { doc_id: string }; ebay: { marketplace_id: string } } };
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
            marketplaceId: config.instance.sources.ebay.marketplace_id,
          }
        : undefined,
  };
}
