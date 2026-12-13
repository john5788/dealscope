// SPDX-License-Identifier: AGPL-3.0-or-later
// Live source checks (design §16): one tiny real query per source. Run only with
// `bun run test:live`, never in CI. Milestone 2 accepts when Facebook and Craigslist return results.
//
// Location: DEALSCOPE_LIVE_LOCATION (a city or ZIP), default "Austin, TX" (a public city centre,
// not anyone's home). eBay runs only when DEALSCOPE_EBAY_CLIENT_ID and _SECRET are set, in the
// environment or in dev-home/.env.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDotenv } from "../../src/config.ts";
import { nearest, type SearchLocation } from "../../src/domain/location.ts";
import { findPlaces } from "../../src/domain/places.ts";
import { craigslist, fetchRegions } from "../../src/sources/craigslist.ts";
import { ebay } from "../../src/sources/ebay.ts";
import { facebook } from "../../src/sources/facebook.ts";
import { createHttpClient } from "../../src/sources/http.ts";
import { offerup } from "../../src/sources/offerup.ts";
import { testSource } from "../../src/sources/test-source.ts";
import type { SourceContext, SourceEnv } from "../../src/sources/types.ts";
import { REPO_ROOT } from "../helpers/tmp.ts";

const LIVE = process.env.DEALSCOPE_LIVE === "1";
const QUERY = process.env.DEALSCOPE_LIVE_QUERY ?? "garmin";
const place = findPlaces(process.env.DEALSCOPE_LIVE_LOCATION ?? "Austin, TX")[0];
const location: SearchLocation | null = place ? { ...place, radiusMiles: 25 } : null;

// eBay keys: the environment first, then dev-home/.env (live tests only; the unit tests never
// read the developer's .env).
function devHomeSecrets(): Record<string, string> {
  const file = join(REPO_ROOT, "dev-home", ".env");
  return existsSync(file) ? parseDotenv(readFileSync(file, "utf8")) : {};
}
const secrets = { ...devHomeSecrets(), ...process.env };
const ebayKeys =
  secrets.DEALSCOPE_EBAY_CLIENT_ID && secrets.DEALSCOPE_EBAY_CLIENT_SECRET
    ? {
        clientId: secrets.DEALSCOPE_EBAY_CLIENT_ID,
        clientSecret: secrets.DEALSCOPE_EBAY_CLIENT_SECRET,
        marketplaceId: "EBAY_US",
      }
    : undefined;
const env: SourceEnv = {
  facebook: { docId: process.env.DEALSCOPE_FACEBOOK_DOC_ID ?? "7111939778879383" },
  ebay: ebayKeys,
};
const ctxFor = (source: string, minIntervalMs = 2000): SourceContext => ({
  http: createHttpClient({ source, minIntervalMs }),
  env,
});

const T = 90_000;

describe.skipIf(!LIVE)("live sources", () => {
  test("the location resolved", () => {
    expect(location).not.toBeNull();
  });

  test(
    "Craigslist: regions, a search near the location, and an availability check",
    async () => {
      const ctx = ctxFor("craigslist");
      const regions = await fetchRegions(ctx);
      expect(regions.length).toBeGreaterThan(100);
      const near = nearest(location ?? { lat: 0, lon: 0 }, regions, 1)[0];
      expect(near).toBeDefined();
      const r = await testSource(craigslist, ctx, {
        text: QUERY,
        location,
        settings: { regions: [near?.hostname] },
      });
      console.log(
        "craigslist",
        near?.hostname,
        r.status,
        r.count,
        r.sample.map((s) => `${s.title} (${s.price})`),
      );
      expect(r.status).toBe("ok");
      const first = r.sample[0];
      if (first) {
        const check = await craigslist.check?.(
          { sourceListingId: first.sourceListingId, title: first.title, url: first.url },
          ctx,
        );
        console.log("craigslist check", check);
        expect(check?.result).toBe("live");
      }
    },
    T,
  );

  test(
    "Facebook: a search near the location, and an availability check",
    async () => {
      const ctx = ctxFor("facebook");
      const r = await testSource(facebook, ctx, { text: QUERY, location });
      console.log(
        "facebook",
        r.status,
        r.count,
        r.message ?? "",
        r.sample.map((s) => `${s.title} (${s.price})`),
      );
      expect(r.status).toBe("ok");
      const first = r.sample[0];
      if (first) {
        const check = await facebook.check?.(
          { sourceListingId: first.sourceListingId, title: first.title, url: first.url },
          ctx,
        );
        console.log("facebook check", check);
        expect(check?.result).toBe("live");
      }
    },
    T,
  );

  test(
    "OfferUp: a search near the location",
    async () => {
      const r = await testSource(offerup, ctxFor("offerup"), { text: QUERY, location });
      console.log(
        "offerup",
        r.status,
        r.count,
        r.message ?? "",
        r.sample.map((s) => `${s.title} (${s.price})`),
      );
      expect(["ok", "blocked"]).toContain(r.status); // blocked is reported, never worked around
    },
    T,
  );

  test.skipIf(!ebayKeys)(
    "eBay: search, comps and a catalog sample with production keys",
    async () => {
      const ctx = ctxFor("ebay", 300);
      const r = await testSource(ebay, ctx, { text: QUERY, location });
      console.log(
        "ebay",
        r.status,
        r.count,
        r.message ?? "",
        r.sample.map((s) => `${s.title} (${s.price})`),
      );
      expect(r.status).toBe("ok");
      const comps = await ebay.comps({ text: QUERY, condition: "used", limit: 20 }, ctx);
      expect(comps.length).toBeGreaterThan(0);
      const sample = await ebay.catalogSample({ text: QUERY, items: 5, details: 2 }, ctx);
      console.log(
        "ebay catalog",
        sample
          .slice(0, 2)
          .map((s) => ({ title: s.title, mpn: s.mpn, aspects: Object.keys(s.aspects).length })),
      );
      expect(sample.length).toBeGreaterThan(0);
      expect(JSON.stringify(sample)).not.toMatch(/"seller"|username|feedback/i);
    },
    T,
  );
});
