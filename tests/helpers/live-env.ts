// SPDX-License-Identifier: AGPL-3.0-or-later
// Settings for live tests only (`bun run test:live`): eBay keys from the environment, then from
// dev-home/.env. Unit tests never read the developer's .env.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDotenv } from "../../src/config.ts";
import { createHttpClient } from "../../src/sources/http.ts";
import type { SourceContext, SourceEnv } from "../../src/sources/types.ts";
import { REPO_ROOT } from "./tmp.ts";

export const LIVE = process.env.DEALSCOPE_LIVE === "1";

function devHomeSecrets(): Record<string, string> {
  const file = join(REPO_ROOT, "dev-home", ".env");
  return existsSync(file) ? parseDotenv(readFileSync(file, "utf8")) : {};
}

const secrets = { ...devHomeSecrets(), ...process.env };

export const ebayKeys =
  secrets.DEALSCOPE_EBAY_CLIENT_ID && secrets.DEALSCOPE_EBAY_CLIENT_SECRET
    ? {
        clientId: secrets.DEALSCOPE_EBAY_CLIENT_ID,
        clientSecret: secrets.DEALSCOPE_EBAY_CLIENT_SECRET,
        marketplaceIds: ["EBAY_US"],
      }
    : undefined;

export const liveEnv: SourceEnv = {
  facebook: { docId: process.env.DEALSCOPE_FACEBOOK_DOC_ID ?? "7111939778879383" },
  ebay: ebayKeys,
};

export const liveCtx = (source: string, minIntervalMs = 2000): SourceContext => ({
  http: createHttpClient({ source, minIntervalMs }),
  env: liveEnv,
});
