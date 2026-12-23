// SPDX-License-Identifier: AGPL-3.0-or-later
// Storing and maintaining the catalog (design §7.2, §16 "Catalog integrity").

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import {
  aliasesOf,
  axesOf,
  catalogVersion,
  getModelByKey,
  insertModel,
  lastSampleAt,
  loadCatalog,
  mpnsOf,
  resolveModelId,
} from "../src/db/repo/catalog.ts";
import { getClassifications } from "../src/db/repo/classifications.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { getWant } from "../src/db/repo/wants.ts";
import {
  addModelByHand,
  applyMining,
  findModelByName,
  lookupCatalog,
} from "../src/services/catalog.ts";
import {
  CatalogError,
  catalogReport,
  deleteModel,
  listNewModels,
  listRejectedModels,
  mergeModels,
  recheckAllListings,
  rejectModel,
  restoreModel,
  restoreRejected,
  searchCatalog,
  splitModel,
  undoMerge,
} from "../src/services/catalog-admin.ts";
import { addClaim } from "../src/services/claims.ts";
import { classifyListings } from "../src/services/classification.ts";
import { addModelNote } from "../src/services/market.ts";
import { createWant } from "../src/services/wants.ts";
import { ebay } from "../src/sources/ebay.ts";
import { garminSample, sonySample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ebayCatalogRoute } from "./helpers/ebay-catalog.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";

const T1 = "2026-12-14T10:00:00.000Z";
const T2 = "2026-12-15T10:00:00.000Z";

function mineInto(db: Database, sample = garminSample(), at = T0, query = "garmin fenix") {
  return applyMining(
    db,
    mineSample(sample.items),
    { query, items: sample.items.length, details: sample.details },
    at,
  );
}

let listingNo = 0;
function listing(
  db: Database,
  title: string,
  source = "craigslist",
  extra: { mpn?: string } = {},
): number {
  listingNo++;
  return upsertListing(
    db,
    {
      source,
      sourceListingId: `L${listingNo}`,
      url: `https://example.test/${listingNo}`,
      title,
      imageUrl: null,
      location: null,
      condition: "used",
      seller: null,
      mpn: extra.mpn ?? null,
      category: null,
      rawJson: null,
    },
    T0,
  );
}

const modelKey = (db: Database, listingId: number) => {
  const id = getClassifications(db, [listingId]).get(listingId)?.modelId;
  return id
    ? (loadCatalog(db).models.find((m) => m.id === resolveModelId(db, id))?.key ?? null)
    : null;
};

describe("storing a sample", () => {
  test("models arrive provisional, with aliases, axes and MPNs; the version moves on", () => {
    const { db } = testDb();
    const v0 = catalogVersion(db);
    const r = mineInto(db);
    expect(r.created.sort()).toEqual([
      "garmin|fenix|7",
      "garmin|fenix|8",
      "garmin|fenix|8 pro",
      "garmin|fenix|9 pro",
    ]);
    expect(catalogVersion(db)).toBe(v0 + 1);
    const f8 = getModelByKey(db, "garmin|fenix|8");
    expect(f8).toMatchObject({ status: "provisional", displayName: "Garmin Fenix 8", series: "8" });
    expect(aliasesOf(db, f8?.id ?? 0)).toEqual(["fenix 8"]);
    expect(axesOf(db, f8?.id ?? 0).map((a) => `${a.axis}=${a.value}`)).toEqual([
      "display type=amoled",
      "display type=solar",
      "sapphire=sapphire",
      "size=47mm",
      "size=51mm",
    ]);
    expect(mpnsOf(db, f8?.id ?? 0).map((m) => m.mpn)).toContain("0100290510");
    // Only plain facts: the sample's size is recorded, no prices or per-model counts anywhere.
    const sample = db.query("SELECT query, items, details FROM catalog_samples").get();
    expect(sample).toEqual({ query: "garmin fenix", items: 99, details: garminSample().details });
  });

  test("mining the same sample again changes nothing", () => {
    const { db } = testDb();
    mineInto(db);
    const v = catalogVersion(db);
    expect(mineInto(db, garminSample(), T1).changed).toBe(true); // established now: see below
    const again = mineInto(db, garminSample(), T2);
    expect(again).toMatchObject({ created: [], established: [], changed: false });
    expect(catalogVersion(db)).toBe(v + 1);
  });

  test("a model seen again with enough listings becomes established", () => {
    const { db } = testDb();
    mineInto(db);
    const second = mineInto(db, garminSample(), T1);
    // Fenix 8 (56 listings) and 7 (12) on top of... 12 is short of 15 without local listings.
    expect(second.established.sort()).toEqual(["garmin|fenix|8"]);
    expect(getModelByKey(db, "garmin|fenix|7")?.status).toBe("provisional");
    // Local listings classified to the model count toward it, too.
    const ids = [1, 2, 3].map(() => listing(db, "Garmin Fenix 7 47mm solar"));
    classifyListings(db, ids, T1);
    expect(mineInto(db, garminSample(), T2).established).toEqual(["garmin|fenix|7"]);
  });

  test("the canonical key is unique: creating the same model twice finds the first", () => {
    const { db } = testDb();
    const m = {
      key: "acme|zap|4",
      brand: "acme",
      family: "zap",
      model: "4",
      series: "4",
      displayName: "Acme Zap 4",
    };
    const a = insertModel(db, m, T0);
    const b = insertModel(db, { ...m, displayName: "Other" }, T0);
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    expect(db.query("SELECT COUNT(*) AS n FROM catalog_models").get()).toEqual({ n: 1 });
  });

  test("a rejected model stays rejected when a sample finds it again", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const f9 = getModelByKey(db, "garmin|fenix|9 pro")?.id ?? 0;
    rejectModel(db, owner, f9, T1);
    mineInto(db, garminSample(), T2);
    expect(getModelByKey(db, "garmin|fenix|9 pro")?.status).toBe("rejected");
    expect(loadCatalog(db).models.some((m) => m.id === f9)).toBe(false);
  });
});

describe("lookups", () => {
  test("through the eBay source: sample, mine, store, reclassify", async () => {
    const { db } = testDb();
    const id = listing(db, "Sony A7II body only");
    const { http, requests } = fakeHttp(ebayCatalogRoute({ "sony a7": sonySample() }));
    const r = await lookupCatalog(
      { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(T0) },
      "Sony a7",
    );
    expect(r).toMatchObject({ method: "ebay", query: "sony a7", sampled: 78, reclassified: 1 });
    expect(r.created).toContain("sony|a7|2");
    expect(modelKey(db, id)).toBe("sony|a7|2");
    // Item details only for the first 100 items at most, as the design asks.
    expect(requests.filter((q) => q.url.includes("/item/")).length).toBeLessThanOrEqual(100);
  });

  test("without eBay keys, enough marketplace titles make a weaker, title-only model", async () => {
    const { db } = testDb();
    mineInto(db);
    const ids = [1, 2, 3, 4, 5].map(() => listing(db, "Garmin Fenix 9 Pro 2 47mm"));
    const few = await lookupCatalog({ db, ebay: null, now: () => new Date(T1) }, "fenix 10");
    expect(few).toMatchObject({ method: "titles", sampled: 0, created: [] });
    const r = await lookupCatalog({ db, ebay: null, now: () => new Date(T1) }, "fenix 9 pro 2");
    expect(r).toMatchObject({ method: "titles", sampled: 5, created: ["garmin|fenix|9 pro 2"] });
    expect(getModelByKey(db, "garmin|fenix|9 pro 2")).toMatchObject({
      status: "provisional",
      displayName: "Garmin Fenix 9 Pro 2",
    });
    expect(modelKey(db, ids[0] as number)).toBe("garmin|fenix|9 pro 2");
    expect(r.models.map((m) => m.displayName)).toEqual(["Garmin Fenix 9 Pro 2"]);
    // Looking it up again creates nothing, but still says which products the sample named.
    const again = await lookupCatalog({ db, ebay: null, now: () => new Date(T2) }, "fenix 9 pro 2");
    expect(again.created).toEqual([]);
    expect(again.models.map((m) => m.displayName)).toEqual(["Garmin Fenix 9 Pro 2"]);
  });

  test("nothing is created from a phrase the evidence doesn't support", async () => {
    const { db } = testDb();
    const { http } = fakeHttp(ebayCatalogRoute({}));
    const r = await lookupCatalog(
      { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(T0) },
      "fenix 8 pro 2",
    );
    expect(r).toMatchObject({ created: [], changed: false });
  });
});

describe("adding a model by hand", () => {
  test("it keys like mining, starts provisional, and reclassifies listings that name it", () => {
    const { db } = testDb();
    const l = listing(db, "Garmin fēnix 8 47mm AMOLED, like new");
    classifyListings(db, [l], T0);
    const r = addModelByHand(db, { brand: "Garmin", name: "Fenix 8" }, T1);
    expect(r).toMatchObject({
      key: "garmin|fenix|8",
      displayName: "Garmin Fenix 8",
      created: true,
    });
    expect(getModelByKey(db, "garmin|fenix|8")?.status).toBe("provisional");
    expect(aliasesOf(db, r.modelId)).toEqual(["fenix 8"]);
    expect(axesOf(db, r.modelId)).toEqual([]);
    expect(r.reclassified).toBeGreaterThanOrEqual(1);
    expect(modelKey(db, l)).toBe("garmin|fenix|8");
    // Not a sample: a lookup for the product isn't held off.
    expect(lastSampleAt(db, "garmin fenix 8")).toBeNull();
  });

  test("a later lookup fills in the same model instead of adding a second", () => {
    const { db } = testDb();
    const hand = addModelByHand(db, { brand: "Garmin", name: "Garmin Fenix 8" }, T0);
    expect(hand.key).toBe("garmin|fenix|8");
    mineInto(db, garminSample(), T1);
    expect(getModelByKey(db, "garmin|fenix|8")?.id).toBe(hand.modelId);
    expect(axesOf(db, hand.modelId).length).toBeGreaterThan(0);
    expect(loadCatalog(db).models.filter((m) => m.key === "garmin|fenix|8")).toHaveLength(1);
  });

  test("adding one the catalog has finds it; a family word alone or a rejected model is refused", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const again = addModelByHand(db, { brand: "garmin", name: "fenix 8" }, T1);
    expect(again).toMatchObject({ created: false, reclassified: 0 });
    expect(() => addModelByHand(db, { brand: "Garmin", name: "Fenix" }, T1)).toThrow(
      /not just its family/,
    );
    const f9 = getModelByKey(db, "garmin|fenix|9 pro")?.id ?? 0;
    rejectModel(db, owner, f9, T1);
    expect(() => addModelByHand(db, { brand: "Garmin", name: "Fenix 9 Pro" }, T2)).toThrow(
      /rejected/,
    );
  });

  test("finding by brand and name is exact", () => {
    const { db } = testDb();
    mineInto(db);
    expect(findModelByName(db, { brand: "Garmin", name: "Fenix 8" })?.key).toBe("garmin|fenix|8");
    expect(findModelByName(db, { brand: "Garmin", name: "fēnix 8 pro" })?.key).toBe(
      "garmin|fenix|8 pro",
    );
    expect(findModelByName(db, { brand: "Garmin", name: "Fenix 12" })).toBeNull();
  });
});

describe("rejected products", () => {
  test("listed for the owner, restorable, and reported by a lookup instead of learned again", async () => {
    const { db, owner } = testDb();
    mineInto(db);
    const ids = [1, 2, 3, 4, 5].map(() => listing(db, "Garmin Fenix 9 Pro 2 47mm"));
    await lookupCatalog({ db, ebay: null, now: () => new Date(T1) }, "fenix 9 pro 2");
    const id = getModelByKey(db, "garmin|fenix|9 pro 2")?.id ?? 0;
    rejectModel(db, owner, id, T1);
    expect(listRejectedModels(db).map((m) => m.id)).toEqual([id]);
    expect(modelKey(db, ids[0] as number)).not.toBe("garmin|fenix|9 pro 2");
    // A lookup that finds it again says it's rejected, and doesn't bring it back.
    const again = await lookupCatalog({ db, ebay: null, now: () => new Date(T2) }, "fenix 9 pro 2");
    expect(again.models).toEqual([]);
    expect(again.rejected.map((m) => m.id)).toEqual([id]);
    restoreRejected(db, owner, id, T2);
    expect(getModelByKey(db, "garmin|fenix|9 pro 2")?.status).toBe("provisional");
    expect(listRejectedModels(db)).toEqual([]);
    expect(modelKey(db, ids[0] as number)).toBe("garmin|fenix|9 pro 2");
    expect(() => restoreRejected(db, owner, id, T2)).toThrow(CatalogError);
  });

  test("re-checking every listing is the owner's, and counts what it re-checked", () => {
    const { db, owner, friend } = testDb();
    mineInto(db);
    listing(db, "Garmin Fenix 8 51mm");
    listing(db, "Sony a7 III body");
    expect(recheckAllListings(db, owner, T1)).toBe(2);
    expect(() => recheckAllListings(db, friend, T1)).toThrow(CatalogError);
  });
});

describe("deleting a product", () => {
  test("it's gone with its names, merged duplicates and claims; its listings are re-checked", () => {
    const { db, owner, friend } = testDb();
    mineInto(db);
    const f9 = getModelByKey(db, "garmin|fenix|9 pro")?.id ?? 0;
    const dup = addModelByHand(db, { brand: "Garmin", name: "Fenix 9 Pro X1" }, T0).modelId;
    mergeModels(db, owner, dup, f9, T0);
    const l = listing(db, "Garmin Fenix 9 Pro 47mm");
    const other = listing(db, "Garmin smartwatch");
    classifyListings(db, [l, other], T0);
    addClaim(db, friend, { listingId: other, attr: "model", value: String(f9), by: "user" }, T0);
    expect(modelKey(db, l)).toBe("garmin|fenix|9 pro");

    const r = deleteModel(db, owner, f9, T1);
    expect(r.deleted.sort()).toEqual([f9, dup].sort());
    expect(getModelByKey(db, "garmin|fenix|9 pro")).toBeNull();
    expect(aliasesOf(db, f9)).toEqual([]);
    expect(modelKey(db, l)).not.toBe("garmin|fenix|9 pro");
    expect(
      db
        .query("SELECT COUNT(*) AS n FROM claims WHERE withdrawn_at IS NULL AND attr = 'model'")
        .get(),
    ).toEqual({ n: 0 });
    expect(r.claimsWithdrawn).toBe(1);
    // Nothing remembers it: mining the same sample learns it again.
    mineInto(db, garminSample(), T2);
    expect(getModelByKey(db, "garmin|fenix|9 pro")?.status).toBe("provisional");
  });

  test("refused while a want or a price note uses it, and only for the owner", () => {
    const { db, owner, friend } = testDb();
    mineInto(db);
    const f8 = getModelByKey(db, "garmin|fenix|8")?.id ?? 0;
    const f9 = getModelByKey(db, "garmin|fenix|9 pro")?.id ?? 0;
    createWant(db, owner, { modelId: f8, createdBy: "user" }, T0);
    expect(() => deleteModel(db, owner, f8, T1)).toThrow(/used by 1 want/);
    addModelNote(db, owner, { modelId: f9, kind: "issue", body: "Straps crack" }, T0);
    expect(() => deleteModel(db, owner, f9, T1)).toThrow(/used by 1 price note/);
    expect(() => deleteModel(db, friend, f8, T1)).toThrow(CatalogError);
    expect(getModelByKey(db, "garmin|fenix|8")).not.toBeNull();
  });
});

describe("owner tools", () => {
  test("members can't change the catalog", () => {
    const { db, friend } = testDb();
    mineInto(db);
    const id = getModelByKey(db, "garmin|fenix|9 pro")?.id ?? 0;
    expect(() => rejectModel(db, friend, id, T1)).toThrow(CatalogError);
    expect(() => catalogReport(db, friend)).toThrow(CatalogError);
  });

  test("merge re-points everything, old references keep resolving, and undo restores it", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const f8 = getModelByKey(db, "garmin|fenix|8")?.id ?? 0;
    const f9 = getModelByKey(db, "garmin|fenix|9 pro")?.id ?? 0;
    const l = listing(db, "Garmin Fenix 9 Pro 51mm");
    classifyListings(db, [l], T0);
    const want = createWant(db, owner, { modelId: f9, createdBy: "user" }, T0);

    const record = mergeModels(db, owner, f9, f8, T1);
    expect(resolveModelId(db, f9)).toBe(f8);
    expect(getWant(db, owner, want.wantId)?.modelId).toBe(f8);
    expect(aliasesOf(db, f8)).toContain("fenix 9 pro");
    expect(modelKey(db, l)).toBe("garmin|fenix|8");
    expect(record.classifications).toEqual([l]);

    undoMerge(db, owner, record, T2);
    expect(resolveModelId(db, f9)).toBe(f9);
    expect(getWant(db, owner, want.wantId)?.modelId).toBe(f9);
    expect(aliasesOf(db, f8)).not.toContain("fenix 9 pro");
    expect(modelKey(db, l)).toBe("garmin|fenix|9 pro");
  });

  test("split moves aliases to a new model and reclassifies its listings", () => {
    const { db, owner } = testDb();
    mineInto(db, sonySample(), T0, "sony a7");
    const a72 = getModelByKey(db, "sony|a7|2")?.id ?? 0;
    const l = listing(db, "Sony ILCE-7M2 body");
    classifyListings(db, [l], T0);
    expect(modelKey(db, l)).toBe("sony|a7|2");
    const r = splitModel(
      db,
      owner,
      a72,
      { aliases: ["ilce 7 2"], displayName: "Sony ILCE-7M2" },
      T1,
    );
    expect(getModelByKey(db, "sony|ilce|7 2")?.id).toBe(r.modelId);
    expect(modelKey(db, l)).toBe("sony|ilce|7 2");
    expect(axesOf(db, r.modelId).map((a) => a.value)).toEqual(["body", "kit"]);
    expect(() =>
      splitModel(db, owner, a72, { aliases: aliasesOf(db, a72), displayName: "x" }, T1),
    ).toThrow("at least one alias");
  });

  test("reject and restore reclassify", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const f9 = getModelByKey(db, "garmin|fenix|9 pro")?.id ?? 0;
    const l = listing(db, "Garmin Fenix 9 Pro 51mm");
    classifyListings(db, [l], T0);
    const was = rejectModel(db, owner, f9, T1);
    expect(was).toBe("provisional");
    expect(modelKey(db, l)).toBeNull();
    restoreModel(db, owner, f9, was as "provisional", T2);
    expect(modelKey(db, l)).toBe("garmin|fenix|9 pro");
  });

  test("the catalog check report finds overlapping aliases and ambiguous titles", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const f8 = getModelByKey(db, "garmin|fenix|8")?.id ?? 0;
    const f7 = getModelByKey(db, "garmin|fenix|7")?.id ?? 0;
    db.run("INSERT INTO catalog_aliases (model_id, alias) VALUES (?, 'fenix x')", [f8]);
    db.run("INSERT INTO catalog_aliases (model_id, alias) VALUES (?, 'fenix x')", [f7]);
    const l = listing(db, "Garmin Fenix X 47mm");
    classifyListings(db, [l], T1);
    const r = catalogReport(db, owner);
    expect(r.overlappingAliases).toEqual([
      {
        alias: "fenix x",
        models: [
          { id: f7, key: "garmin|fenix|7" },
          { id: f8, key: "garmin|fenix|8" },
        ],
      },
    ]);
    expect(r.ambiguousListings).toEqual([{ listingId: l, title: "Garmin Fenix X 47mm" }]);
  });

  test("new models list and catalog search", () => {
    const { db } = testDb();
    mineInto(db);
    const l = listing(db, "Garmin Fenix 9 Pro");
    classifyListings(db, [l], T0);
    const fresh = listNewModels(db);
    expect(fresh.map((m) => m.key)).toContain("garmin|fenix|9 pro");
    expect(fresh.find((m) => m.key === "garmin|fenix|9 pro")?.examples).toEqual([
      "Garmin Fenix 9 Pro",
    ]);
    expect(
      searchCatalog(db, "fenix 8")
        .map((m) => m.key)
        .sort(),
    ).toEqual(["garmin|fenix|8", "garmin|fenix|8 pro"]);
    // No text: every model that isn't rejected, by name.
    const all = searchCatalog(db).map((m) => m.displayName);
    expect(all).toContain("Garmin Fenix 9 Pro");
    expect(all).toEqual([...all].sort((a, b) => a.localeCompare(b)));
  });
});

describe("reclassification after a catalog change", () => {
  test("listings classified before a model existed pick it up", () => {
    const { db } = testDb();
    const l = listing(db, "Garmin Fenix 8 Pro 51mm MicroLED");
    classifyListings(db, [l], T0);
    expect(modelKey(db, l)).toBeNull();
    mineInto(db, garminSample(), T1);
    // applyMining alone doesn't reclassify; lookupCatalog does. Stale listings are found by version.
    expect(getClassifications(db, [l]).get(l)?.catalogVersion).toBeLessThan(catalogVersion(db));
  });
});
