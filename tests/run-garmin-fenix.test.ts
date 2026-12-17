// SPDX-License-Identifier: AGPL-3.0-or-later
// Milestone 3 acceptance: a "garmin fenix" search run twice through the real Craigslist and
// Facebook sources, against recorded (synthetic) responses that change between the runs.
import { expect, test } from "bun:test";
import { buildConfig } from "../src/config.ts";
import { listChanges } from "../src/db/repo/changes.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { setHome, setUserSourceLayer } from "../src/db/repo/settings.ts";
import { findPlaces, type Place } from "../src/domain/places.ts";
import { executeRun } from "../src/services/runs.ts";
import { searchResults } from "../src/services/search-results.ts";
import { ownerLimits } from "../src/services/sources.ts";
import type { HttpRequest } from "../src/sources/http.ts";
import { SOURCE_NAMES, SOURCES } from "../src/sources/registry.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ctx, fakeHttp, fixture } from "./helpers/fake-http.ts";

test("garmin fenix, run twice: new, missing and price changes", async () => {
  const { db, owner: me } = testDb();
  setHome(db, me, findPlaces("Austin, TX")[0] as Place, 25, T0);
  setUserSourceLayer(db, me, "craigslist", { options: { regions: ["austin"] } }, T0);

  // The owner turned OfferUp and eBay off on this instance; Facebook and Craigslist remain.
  const config = buildConfig(
    "[sources.offerup]\nenabled = false\n[sources.ebay]\nenabled = false\n",
    {},
  );
  let runNo = 1;
  const { http, requests } = fakeHttp((req: HttpRequest) => {
    if (req.url.startsWith("https://www.craigslist.org/search/area/austin?")) {
      return { body: fixture("runs", `craigslist-run${runNo}.html`) };
    }
    if (req.url === "https://www.facebook.com/api/graphql/") {
      return { body: fixture("runs", `facebook-run${runNo}.json`) };
    }
    if (req.url.startsWith("https://www.facebook.com/marketplace/")) {
      return { body: fixture("facebook", "token-page.html") };
    }
    return undefined;
  });
  const deps = {
    db,
    sources: SOURCE_NAMES.map((n) => SOURCES[n]),
    contextFor: () => ctx(http),
    owner: ownerLimits(config),
    now: () => new Date(T0),
    // This test is about new, missing and price changes; the availability pass has its own tests.
    availabilityPass: false,
  };
  const searchId = insertSearch(db, {
    userId: me,
    kind: "saved",
    name: "Fenix",
    query: "garmin fenix",
    createdBy: "user",
    createdAt: T0,
  });
  const view = () =>
    Object.fromEntries(
      searchResults(db, me, searchId).listings.map((l) => [`${l.source}:${l.sourceListingId}`, l]),
    );

  const first = await executeRun(deps, { userId: me, searchId, trigger: "ui" });
  expect(first).toMatchObject({ seq: 1, status: "ok", observed: 5 });
  expect(first.sources.map((s) => [s.source, s.status])).toEqual([
    ["facebook", "ok"],
    ["craigslist", "ok"],
    ["offerup", "disabled"],
    ["ebay", "disabled"],
  ]);
  expect(Object.values(view()).every((l) => l.new && l.seen)).toBe(true);
  // Sources got the plain query; nothing went to OfferUp or eBay.
  expect(requests.some((r) => r.url.includes("offerup") || r.url.includes("ebay"))).toBe(false);

  runNo = 2;
  const second = await executeRun(deps, { userId: me, searchId, trigger: "ui" });
  expect(second).toMatchObject({ seq: 2, status: "ok", observed: 5 });

  const v = view();
  const pick = (f: (l: (typeof v)[string]) => boolean) =>
    Object.keys(v)
      .filter((k) => f(v[k] as (typeof v)[string]))
      .sort();
  expect(pick((l) => l.new)).toEqual([
    "craigslist:FenixE00000000000005",
    "facebook:910000000000003",
  ]);
  expect(pick((l) => l.missing)).toEqual([
    "craigslist:FenixB00000000000002",
    "facebook:910000000000002",
  ]);
  expect(pick((l) => l.seen && !l.new)).toEqual([
    "craigslist:FenixA00000000000001",
    "craigslist:FenixC00000000000003",
    "facebook:910000000000001",
  ]);
  expect(v["craigslist:FenixA00000000000001"]).toMatchObject({
    currentPrice: 380,
    firstPrice: 420,
    droppedThisRun: true,
    priceDropOverall: true,
  });
  expect(v["facebook:910000000000001"]).toMatchObject({
    currentPrice: 375,
    droppedThisRun: false,
    priceDropOverall: false,
  });
  expect(v["craigslist:FenixC00000000000003"]).toMatchObject({
    currentPrice: 700,
    droppedThisRun: false,
  });
  expect(Object.values(v).some((l) => l.gone)).toBe(false);

  const changes = listChanges(db, me)
    .filter((c) => c.runId === second.runId)
    .map((c) => [c.kind, c.oldValue, c.newValue]);
  expect(changes).toEqual([
    ["price_rise", 350, 375],
    ["new", null, 650],
    ["price_drop", 420, 380],
    ["new", null, 520],
  ]);
});
