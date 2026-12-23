// SPDX-License-Identifier: AGPL-3.0-or-later
// Milestone 13 acceptance (build plan §3; docs/design/specific-products.md §5), with milestone 4's
// want case restated for lines:
//   1. lookups for batteries, cameras and watches produce one product per part number, in lines
//   2. marketplace titles are that product, or "one of" the products they could be
//   3. a want for "any Garmin Fenix 8" matches a listing found by another user's broad "garmin"
//      search
// Everything goes through the real eBay source (fake HTTP) and the real run executor.
import { expect, test } from "bun:test";
import { codesOf, listModels } from "../src/db/repo/catalog.ts";
import { listChanges } from "../src/db/repo/changes.ts";
import { getClassifications } from "../src/db/repo/classifications.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { lookupCatalog } from "../src/services/catalog.ts";
import { classifyListings } from "../src/services/classification.ts";
import { executeRun } from "../src/services/runs.ts";
import { createWant, wantMatches } from "../src/services/wants.ts";
import { ebay } from "../src/sources/ebay.ts";
import { batterySample, garminSample, sonySample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ebayCatalogRoute } from "./helpers/ebay-catalog.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

test("milestone 13: one catalog entry per specific product", async () => {
  const { db, owner: me, friend } = testDb();
  const { http } = fakeHttp(
    ebayCatalogRoute({
      "milwaukee m18 6.0 battery": batterySample(),
      "sony a7 iv": sonySample(),
      "garmin fenix 8": garminSample(),
    }),
  );
  const deps = { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(T0) };
  // A second Fenix sample, as a want on a provisional product asks for, makes the well-supported
  // products established.
  for (const phrase of [
    "milwaukee m18 6.0 battery",
    "sony a7 iv",
    "garmin fenix 8",
    "garmin fenix 8",
  ]) {
    await lookupCatalog(deps, phrase);
  }
  const products = listModels(db);
  const byCode = (code: string) => products.find((m) => codesOf(db, m.id).includes(code));

  // 1a. Batteries: four products, all in the line Milwaukee M18, none called "M18" alone.
  const batteries = ["48111865", "48111860", "48111862", "48591862S"].map(byCode);
  expect(new Set(batteries.map((b) => b?.id)).size).toBe(4);
  for (const b of batteries) {
    expect(b?.line).toEqual({ key: "milwaukee|m18", name: "Milwaukee M18" });
    expect(b?.displayName).not.toMatch(/^Milwaukee M18$/);
  }

  // 1b. Cameras: the body under two ePIDs and one barcode is one product; the kit is another.
  const body = byCode("ILCE7M4B");
  expect(byCode("G27242900004")?.id).toBe(body?.id as number);
  expect(byCode("ILCE7M4K")?.id).not.toBe(body?.id as number);

  // 1c. Watches: "Fenix 8 51mm AMOLED", its two colours merged.
  const f51 = byCode("0100290500");
  expect(f51?.displayName).toBe("Garmin fenix 8 51mm AMOLED GPS Watch");
  expect(byCode("0100290501")?.id).toBe(f51?.id as number);

  // 2. Marketplace titles.
  let n = 0;
  const listing = (title: string) => {
    n++;
    return upsertListing(
      db,
      {
        source: "facebook",
        sourceListingId: `A${n}`,
        url: `https://example.test/a/${n}`,
        title,
        imageUrl: null,
        location: null,
        condition: "used",
        seller: null,
        mpn: null,
        category: null,
        rawJson: null,
      },
      T0,
    );
  };
  const vague = listing("Milwaukee M18 6.0 battery");
  const exact = listing("Milwaukee 48-11-1865 battery");
  classifyListings(db, [vague, exact], T0);
  const classes = getClassifications(db, [vague, exact]);
  expect(classes.get(vague)).toMatchObject({ modelId: null, line: "milwaukee|m18" });
  const ids = (xs: readonly (number | undefined)[]) => [...xs].sort((a, b) => (a ?? 0) - (b ?? 0));
  expect(ids(classes.get(vague)?.candidates ?? [])).toEqual(
    ids([batteries[0]?.id, batteries[1]?.id, batteries[2]?.id]),
  );
  expect(classes.get(exact)?.modelId).toBe(batteries[0]?.id as number);

  // 3. My want for any Fenix 8; my friend's broad search finds one.
  const want = createWant(
    db,
    me,
    { spec: "Garmin Fenix 8", targetPrice: 700, createdBy: "agent" },
    T0,
  );
  expect(want).toMatchObject({ temporary: false, queries: ["fenix 8", "fenix8"] });
  const cl = fakeSource("craigslist");
  cl.script = [
    page(
      item("g1", 680, "Garmin Fenix 8 51mm AMOLED - like new"),
      item("g2", 450, "Garmin Fenix 7 47mm"),
      item("g3", 25, "Silicone band 22mm for Garmin Fenix 8"),
      item("g4", 199, "Garmin Instinct 2"),
    ),
  ];
  const friendsSearch = insertSearch(db, {
    userId: friend,
    kind: "saved",
    name: "garmin",
    query: "garmin",
    createdBy: "user",
    createdAt: T0,
  });
  const r = await executeRun(fakeDeps(db, [cl]), {
    userId: friend,
    searchId: friendsSearch,
    trigger: "ui",
  });
  expect(r.status).toBe("ok");

  const found =
    db.query<{ id: number }, []>("SELECT id FROM listings WHERE source_listing_id = 'g1'").get()
      ?.id ?? -1;
  const matches = wantMatches(db, me, want.wantId);
  expect(matches.filter((m) => m.level === "match").map((m) => m.listingId)).toEqual([found]);
  // The run noted the new match in my change log.
  expect(
    listChanges(db, me).filter((c) => c.kind === "want_match" && c.runId === r.runId),
  ).toMatchObject([{ wantId: want.wantId, listingId: found, newValue: 680 }]);
  // My friend never sees my want, and I never see their search query.
  expect(listChanges(db, friend).some((c) => c.kind === "want_match")).toBe(false);
});
