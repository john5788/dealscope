// SPDX-License-Identifier: AGPL-3.0-or-later
// Milestone 4 acceptance (build plan §3):
//   1. mining the synthetic Garmin and camera samples produces the expected models and axes
//   2. the four design-review cases classify correctly
//   3. a "Fenix 8 51mm sapphire" want matches a listing found by another user's broad "garmin"
//      search
// Everything goes through the real eBay source (fake HTTP) and the real run executor.
import { expect, test } from "bun:test";
import { aliasesOf, axesOf, listModels } from "../src/db/repo/catalog.ts";
import { listChanges } from "../src/db/repo/changes.ts";
import { getClassifications } from "../src/db/repo/classifications.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { lookupCatalog } from "../src/services/catalog.ts";
import { classifyListings } from "../src/services/classification.ts";
import { executeRun } from "../src/services/runs.ts";
import { createWant, wantMatches } from "../src/services/wants.ts";
import { ebay } from "../src/sources/ebay.ts";
import { canonSample, garminSample, sonySample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ebayCatalogRoute } from "./helpers/ebay-catalog.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

test("milestone 4: catalog, classification and wants", async () => {
  const { db, owner: me, friend } = testDb();
  const { http } = fakeHttp(
    ebayCatalogRoute({
      "garmin fenix": garminSample(),
      "garmin fenix 8": garminSample(),
      "sony a7": sonySample(),
      "canon r6": canonSample(),
    }),
  );
  const deps = { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(T0) };

  // 1. Mining. A second Fenix sample (as a want on a provisional model would ask for) makes the
  // well-supported models established.
  for (const phrase of ["garmin fenix", "sony a7", "canon r6", "garmin fenix 8"]) {
    await lookupCatalog(deps, phrase);
  }
  const catalog = Object.fromEntries(
    listModels(db).map((m) => {
      const axes: Record<string, string[]> = {};
      for (const a of axesOf(db, m.id)) axes[a.axis] = [...(axes[a.axis] ?? []), a.value];
      return [m.key, { status: m.status, axes, aliases: aliasesOf(db, m.id) }];
    }),
  );
  expect(Object.keys(catalog).sort()).toEqual([
    "canon|r6|",
    "canon|r6|2",
    "canon|r6|3",
    "garmin|fenix|7",
    "garmin|fenix|8",
    "garmin|fenix|8 pro",
    "garmin|fenix|9 pro",
    "sony|a7r|2",
    "sony|a7|",
    "sony|a7|2",
    "sony|a7|3",
    "sony|a7|5",
  ]);
  expect(catalog["garmin|fenix|8"]).toEqual({
    status: "established",
    axes: { "display type": ["amoled", "solar"], sapphire: ["sapphire"], size: ["47mm", "51mm"] },
    aliases: ["fenix 8"],
  });
  expect(catalog["garmin|fenix|8 pro"]?.axes).toEqual({
    "display type": ["amoled", "microled"],
    size: ["47mm", "51mm"],
  });
  for (const key of ["sony|a7|", "sony|a7|2", "sony|a7|3", "canon|r6|", "canon|r6|2"]) {
    expect(catalog[key]?.axes).toEqual({ configuration: ["body", "kit"] });
  }
  expect(catalog["sony|a7|2"]?.aliases).toContain("ilce 7 2");
  // New models found from the data stay provisional.
  for (const key of ["garmin|fenix|9 pro", "sony|a7|5", "canon|r6|3"]) {
    expect(catalog[key]?.status).toBe("provisional");
  }

  // 2. The four design-review cases.
  let n = 0;
  const listing = (title: string, source = "facebook") => {
    n++;
    return upsertListing(
      db,
      {
        source,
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
  const cases = {
    "Garmin Fenix 8 51mm": listing("Garmin Fenix 8 51mm"),
    "Garmin Fenix 8 51mm AMOLED": listing("Garmin Fenix 8 51mm AMOLED"),
    "Garmin Fenix 8 Pro 51mm": listing("Garmin Fenix 8 Pro 51mm"),
    "Garmin Fenix 8 Pro 2 51mm MicroLED": listing("Garmin Fenix 8 Pro 2 51mm MicroLED"),
  };
  classifyListings(db, Object.values(cases), T0);
  const keyOf = (id: number | null) => listModels(db).find((m) => m.id === id)?.key ?? null;
  const got = Object.fromEntries(
    Object.entries(cases).map(([title, id]) => {
      const c = getClassifications(db, [id]).get(id);
      return [
        title,
        {
          model: keyOf(c?.modelId ?? null),
          axes: c?.axes,
          uncertain: c?.flags.includes("uncertain"),
        },
      ];
    }),
  );
  expect(got).toEqual({
    "Garmin Fenix 8 51mm": { model: "garmin|fenix|8", axes: { size: "51mm" }, uncertain: false },
    "Garmin Fenix 8 51mm AMOLED": {
      model: "garmin|fenix|8",
      axes: { "display type": "amoled", size: "51mm" },
      uncertain: false,
    },
    "Garmin Fenix 8 Pro 51mm": {
      model: "garmin|fenix|8 pro",
      axes: { size: "51mm" },
      uncertain: false,
    },
    "Garmin Fenix 8 Pro 2 51mm MicroLED": {
      model: "garmin|fenix|8 pro",
      axes: { "display type": "microled", size: "51mm" },
      uncertain: true,
    },
  });

  // 3. My want; my friend's broad search finds the listing.
  const want = createWant(
    db,
    me,
    { spec: "Fenix 8 51mm sapphire", targetPrice: 600, createdBy: "agent" },
    T0,
  );
  expect(want).toMatchObject({ temporary: false, lookup: null });
  const cl = fakeSource("craigslist");
  cl.script = [
    page(
      item("g1", 580, "Garmin Fenix 8 51mm Sapphire AMOLED - like new"),
      item("g2", 520, "Garmin Fenix 8 47mm sapphire"),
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
  // The run noted the new match in my change log. (The review-case listings above, with the lens
  // unknown, were noted as likely matches when the want was created.)
  expect(
    listChanges(db, me).filter((c) => c.kind === "want_match" && c.runId === r.runId),
  ).toMatchObject([{ wantId: want.wantId, listingId: found, newValue: 580 }]);
  // My friend never sees my want, and I never see their search query.
  expect(listChanges(db, friend).some((c) => c.kind === "want_match")).toBe(false);
});
