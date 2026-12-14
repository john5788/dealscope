// SPDX-License-Identifier: AGPL-3.0-or-later
// Fake sources for run tests: scripted pages and errors, every query recorded. No network.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { RunDeps } from "../../src/services/runs.ts";
import type { OwnerLimits } from "../../src/services/sources.ts";
import type {
  RawListing,
  Source,
  SourceName,
  SourcePage,
  SourceQuery,
} from "../../src/sources/types.ts";
import { frozenClock } from "./db.ts";
import { TEST_ENV } from "./fake-http.ts";

export const fakeSettings = z
  .object({ flavor: z.string().default("plain"), tags: z.array(z.string()).default([]) })
  .strict();
export type FakeSettings = z.infer<typeof fakeSettings>;

export type Step = SourcePage | Error | (() => Promise<SourcePage>);

export interface FakeSource extends Source<FakeSettings> {
  /** Pages (or errors) to return, one per call, consumed in order. */
  script: Step[];
  queries: SourceQuery<FakeSettings>[];
}

export function fakeSource(name: SourceName): FakeSource {
  const src: FakeSource = {
    name,
    displayName: name,
    capabilities: new Set(["search", "paging"]),
    settings: fakeSettings,
    configured: () => ({ ok: true }),
    script: [],
    queries: [],
    async search(q) {
      src.queries.push(q);
      const step = src.script.shift() ?? { listings: [] };
      if (step instanceof Error) throw step;
      if (typeof step === "function") return step();
      return step;
    },
  };
  return src;
}

export function item(id: string, price: number | null, title = `Garmin Fenix ${id}`): RawListing {
  return {
    sourceListingId: id,
    url: `https://example.test/item/${id}`,
    title,
    price,
    shipping: null,
    currency: "USD",
    imageUrl: null,
    location: "Austin, TX",
    condition: "used",
    seller: null,
    raw: { id },
  };
}

export const page = (...listings: RawListing[]): SourcePage => ({ listings });

export const owner = (over: Partial<Record<SourceName, Partial<OwnerLimits[SourceName]>>> = {}) =>
  Object.fromEntries(
    (["facebook", "craigslist", "offerup", "ebay"] as const).map((n) => [
      n,
      { enabled: true, maxPages: 3, ...over[n] },
    ]),
  ) as OwnerLimits;

/** Run deps over the given fake sources, with a frozen clock. */
export function fakeDeps(
  db: Database,
  sources: FakeSource[],
  extra: Partial<RunDeps> = {},
): RunDeps {
  return {
    db,
    sources,
    contextFor: () => ({
      http: { request: () => Promise.reject(new Error("no network")) },
      env: TEST_ENV,
    }),
    owner: owner(),
    now: frozenClock(),
    ...extra,
  };
}
