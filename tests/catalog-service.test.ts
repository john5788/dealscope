// SPDX-License-Identifier: AGPL-3.0-or-later
// Storing and maintaining the catalog of specific products (design §7.2, §16 "Catalog integrity";
// docs/design/specific-products.md §3).

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import {
  aliasesOf,
  catalogVersion,
  codesOf,
  getModel,
  getModelByKey,
  insertModel,
  lastSampleAt,
  loadCatalog,
  resolveModelId,
} from "../src/db/repo/catalog.ts";
import { getClassifications, staleListings } from "../src/db/repo/classifications.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { getWant } from "../src/db/repo/wants.ts";
import { CLASSIFY_RULES } from "../src/domain/classify.ts";
import {
  addProductByHand,
  applyMining,
  findProduct,
  lookupCatalog,
} from "../src/services/catalog.ts";
import {
  CatalogError,
  catalogReport,
  deleteModel,
  lineFor,
  listNewModels,
  listRejectedModels,
  mergeModels,
  modelDetails,
  moveModelLine,
  recheckAllListings,
  rejectModel,
  renameModel,
  restoreModel,
  restoreRejected,
  searchCatalog,
  splitModel,
  undoMerge,
} from "../src/services/catalog-admin.ts";
import { addClaim } from "../src/services/claims.ts";
import { classifyListings, reclassifyStale } from "../src/services/classification.ts";
import { addModelNote } from "../src/services/market.ts";
import { createWant } from "../src/services/wants.ts";
import { ebay } from "../src/sources/ebay.ts";
import { batterySample, garminSample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { ebayCatalogRoute } from "./helpers/ebay-catalog.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";

const T1 = "2026-12-14T10:00:00.000Z";
const T2 = "2026-12-15T10:00:00.000Z";

const HO = "code:48111865";
const XC = "code:48111860";
const TWO = "code:48111862";
const KIT = "code:48591862S";

function mineInto(db: Database, sample = batterySample(), at = T0, query = "milwaukee m18 6.0") {
  return applyMining(
    db,
    mineSample(sample.items),
    { query, items: sample.items.length, details: sample.details },
    at,
  );
}

let listingNo = 0;
function listing(db: Database, title: string, extra: { mpn?: string } = {}): number {
  listingNo++;
  const id = upsertListing(
    db,
    {
      source: "craigslist",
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
  classifyListings(db, [id], T0);
  return id;
}

const idOf = (db: Database, key: string) => getModelByKey(db, key)?.id ?? 0;
const productKey = (db: Database, listingId: number) => {
  const id = getClassifications(db, [listingId]).get(listingId)?.modelId;
  const live = id ? resolveModelId(db, id) : null;
  return live ? (getModel(db, live)?.key ?? null) : null;
};

describe("seller names common across the line", () => {
  test("a narrow lookup's seller name that most of the line's listings fit isn't stored", () => {
    const { db } = testDb();
    mineInto(db);
    // Listings Dealscope already sorted to the line's products, by part number.
    for (let i = 0; i < 12; i++)
      listing(db, `Milwaukee M18 18V Batteries 48-11-${i % 2 ? "1865" : "1860"} lot ${i}`);
    const forge = {
      key: "code:48111813",
      brand: "milwaukee",
      line: { key: "milwaukee|m18", name: "Milwaukee M18" },
      displayName: "Milwaukee M18 FORGE 12.0 Battery",
      aliases: ["batteries 18v", "forge 12.0"],
      codes: ["48111813"],
      support: 6,
    };
    applyMining(
      db,
      { products: [forge], productCategories: [], excluded: { offCategory: 0, accessory: 0 } },
      { query: "milwaukee m18 forge", items: 6, details: 6 },
      T1,
    );
    // "batteries 18v" fits every M18 battery; "forge 12.0" is this one's.
    expect(aliasesOf(db, idOf(db, "code:48111813"))).toEqual(["forge 12.0"]);
  });

  test("a model name is the single item's, however many 2-pack and kit listings have it", () => {
    const { db } = testDb();
    const product = (code: string, displayName: string, aliases: string[] = []) => ({
      key: `code:${code}`,
      brand: "acme",
      line: { key: "acme|z12", name: "Acme Z12" },
      displayName,
      aliases,
      codes: [code],
      support: 6,
    });
    const learn = (...products: ReturnType<typeof product>[]) =>
      applyMining(
        db,
        { products, productCategories: [], excluded: { offCategory: 0, accessory: 0 } },
        { query: "acme z12", items: 6, details: 6 },
        T1,
      );
    const pack = product("51200042", "Acme Z12 XC 4.0 Battery 2-Pack");
    const kit = product("51600040", "Acme Z12 4.0 Starter Kit");
    const big = product("51200060", "Acme Z12 High Output 6.0 Battery");
    learn(pack, kit, big);
    for (let i = 0; i < 8; i++) {
      listing(db, `Acme Z12 XC4.0 Battery 2-Pack 51-20-0042 lot ${i}`);
      listing(db, `Acme Z12 XC4.0 Starter Kit 51-60-0040 lot ${i}`);
      listing(db, `Acme Z12 HO6.0 Battery 51-20-0060 lot ${i}`);
      listing(db, `Acme Z12 HO6.0 Battery 51-20-0060 box ${i}`);
    }
    // "ho6.0" is the other single item's name, whatever this sample says.
    const single = product("51200040", "Acme Z12 4.0 Battery", ["xc4.0", "ho6.0"]);
    learn(single);
    expect(aliasesOf(db, idOf(db, single.key))).toEqual(["xc4.0"]);
  });

  test("a product stored with its 2-pack's part number doesn't learn the 2-pack's names", () => {
    const { db } = testDb();
    const mined = (code: string, displayName: string, aliases: string[], codes = [code]) => ({
      key: `code:${code}`,
      brand: "acme",
      line: { key: "acme|z12", name: "Acme Z12" },
      displayName,
      aliases,
      codes,
      support: 6,
    });
    const learn = (...products: ReturnType<typeof mined>[]) =>
      applyMining(
        db,
        { products, productCategories: [], excluded: { offCategory: 0, accessory: 0 } },
        { query: "acme z12", items: 6, details: 6 },
        T1,
      );
    const both = ["51200040", "51200042"];
    learn(mined("51200040", "Acme Z12 4.0 Battery", [], both));
    const id = idOf(db, "code:51200040");
    const pack = mined("51200042", "Acme Z12 XC4.0 Battery 2-Pack", ["battery 2 pack"]);
    const r = learn(pack, mined("51200040", "Acme Z12 XC4.0 Battery", ["xc4.0"]));
    expect(r.created).toEqual([]);
    expect(r.ids.get(pack.key)).toBe(id);
    expect(aliasesOf(db, id)).toEqual(["xc4.0"]);
    // A 2-pack whose stored name doesn't say so still learns it, when it's the only one.
    learn(mined("51200062", "Acme Z12 6.0 Battery", []));
    learn(mined("51200062", "Acme Z12 6.0 Battery 2-Pack", ["6.0 2 pack"]));
    expect(aliasesOf(db, idOf(db, "code:51200062"))).toEqual(["6.0 2 pack"]);
  });
});

describe("storing a sample", () => {
  test("products arrive provisional, with part numbers, barcodes, names and a line", () => {
    const { db } = testDb();
    const v0 = catalogVersion(db);
    const r = mineInto(db);
    expect(r.created.sort()).toEqual([HO, XC, TWO, KIT].sort());
    expect(catalogVersion(db)).toBe(v0 + 1);
    const ho = getModelByKey(db, HO);
    expect(ho).toMatchObject({
      status: "provisional",
      line: { key: "milwaukee|m18", name: "Milwaukee M18" },
    });
    expect(codesOf(db, ho?.id ?? 0)).toEqual(["48111865", "G45242999865"]);
    expect(aliasesOf(db, idOf(db, TWO)).length).toBeGreaterThan(0);
    // Only plain facts: the sample's size is recorded, no prices or per-product counts anywhere.
    const sample = db.query("SELECT query, items, details FROM catalog_samples").get();
    expect(sample).toEqual({
      query: "milwaukee m18 6.0",
      items: batterySample().items.length,
      details: batterySample().details,
    });
  });

  test("mining the same sample again changes nothing once it's settled", () => {
    const { db } = testDb();
    mineInto(db);
    const v = catalogVersion(db);
    expect(mineInto(db, batterySample(), T1).changed).toBe(true); // established now: see below
    const again = mineInto(db, batterySample(), T2);
    expect(again).toMatchObject({ created: [], established: [], changed: false });
    expect(catalogVersion(db)).toBe(v + 1);
  });

  test("a product seen again with enough listings becomes established", () => {
    const { db } = testDb();
    mineInto(db);
    const second = mineInto(db, batterySample(), T1);
    expect(second.established).toEqual([HO]);
    expect(getModelByKey(db, XC)?.status).toBe("provisional");
    // Local listings sorted into the product count toward it, too.
    for (let i = 0; i < 3; i++) listing(db, "Milwaukee 48-11-1860 battery");
    expect(mineInto(db, batterySample(), T2).established).toEqual([XC]);
  });

  test("the key is unique: creating the same product twice finds the first", () => {
    const { db } = testDb();
    const m = { key: "code:ZP4000", brand: "acme", line: null, displayName: "Acme Zap 4" };
    const a = insertModel(db, m, T0);
    const b = insertModel(db, { ...m, displayName: "Other" }, T0);
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    expect(db.query("SELECT COUNT(*) AS n FROM catalog_models").get()).toEqual({ n: 1 });
  });

  test("a product with a known part number is that product, whatever a sample calls it", () => {
    const { db } = testDb();
    const hand = addProductByHand(
      db,
      { brand: "Milwaukee", name: "M18 HO 6.0 battery", partNumber: "48-11-1865" },
      T0,
    );
    mineInto(db, batterySample(), T1);
    expect(getModelByKey(db, HO)?.id).toBe(hand.modelId);
    expect(codesOf(db, hand.modelId)).toEqual(["48111865", "G45242999865"]);
    // The owner's name stays; the line comes from eBay.
    expect(getModel(db, hand.modelId)).toMatchObject({
      displayName: "Milwaukee M18 HO 6.0 battery",
      line: { key: "milwaukee|m18", name: "Milwaukee M18" },
    });
  });

  test("a rejected product stays rejected when a sample finds it again", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const kit = idOf(db, KIT);
    rejectModel(db, owner, kit, T1);
    mineInto(db, batterySample(), T2);
    expect(getModelByKey(db, KIT)?.status).toBe("rejected");
    expect(loadCatalog(db).models.some((m) => m.id === kit)).toBe(false);
  });
});

describe("lookups", () => {
  test("through the eBay source: sample, mine, store, reclassify", async () => {
    const { db } = testDb();
    const id = listing(db, "Milwaukee 48-11-1865 battery, like new");
    const { http, requests } = fakeHttp(
      ebayCatalogRoute({ "milwaukee m18 6.0 battery": batterySample() }),
    );
    const r = await lookupCatalog(
      { db, ebay: { source: ebay, ctx: ctx(http) }, now: () => new Date(T0) },
      "Milwaukee M18 6.0 battery",
    );
    expect(r).toMatchObject({
      method: "ebay",
      query: "milwaukee m18 6.0 battery",
      sampled: batterySample().items.length,
      reclassified: 1,
    });
    expect(r.created).toContain(HO);
    expect(r.models[0]?.id).toBe(idOf(db, HO));
    expect(productKey(db, id)).toBe(HO);
    // Item details only for the first 100 items at most, as the design asks.
    expect(requests.filter((q) => q.url.includes("/item/")).length).toBeLessThanOrEqual(100);
  });

  test("without eBay keys, enough marketplace titles make a weaker, title-only product", async () => {
    const { db } = testDb();
    mineInto(db);
    const ids = [1, 2, 3, 4, 5].map(() => listing(db, "Milwaukee M12 Hackzall, barely used"));
    const few = await lookupCatalog({ db, ebay: null, now: () => new Date(T1) }, "m12 sawzall");
    expect(few).toMatchObject({ method: "titles", sampled: 0, created: [] });
    const r = await lookupCatalog({ db, ebay: null, now: () => new Date(T1) }, "m12 hackzall");
    const key = "name:milwaukee|m12 hackzall";
    expect(r).toMatchObject({ method: "titles", sampled: 5, created: [key] });
    expect(getModelByKey(db, key)).toMatchObject({
      status: "provisional",
      displayName: "Milwaukee M12 Hackzall",
      line: null,
    });
    expect(productKey(db, ids[0] as number)).toBe(key);
    expect(r.models.map((m) => m.displayName)).toEqual(["Milwaukee M12 Hackzall"]);
    // Looking it up again creates nothing, but still says which products the sample named.
    const again = await lookupCatalog({ db, ebay: null, now: () => new Date(T2) }, "m12 hackzall");
    expect(again.created).toEqual([]);
    expect(again.models.map((m) => m.displayName)).toEqual(["Milwaukee M12 Hackzall"]);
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

describe("adding a product by hand", () => {
  test("it starts provisional with its line and part number, and reclassifies listings", () => {
    const { db } = testDb();
    const l = listing(db, "Milwaukee 48-11-1865 battery");
    const r = addProductByHand(
      db,
      {
        brand: "Milwaukee",
        name: "M18 High Output XC6.0 battery",
        line: "M18",
        partNumber: "48-11-1865",
      },
      T1,
    );
    expect(r).toMatchObject({
      key: HO,
      displayName: "Milwaukee M18 High Output XC6.0 battery",
      created: true,
    });
    expect(getModelByKey(db, HO)).toMatchObject({
      status: "provisional",
      line: { key: "milwaukee|m18", name: "Milwaukee M18" },
    });
    expect(codesOf(db, r.modelId)).toEqual(["48111865"]);
    expect(aliasesOf(db, r.modelId)).toEqual(["m18 high output xc6.0 battery"]);
    expect(r.reclassified).toBeGreaterThanOrEqual(1);
    expect(productKey(db, l)).toBe(HO);
    // Not a sample: a lookup for the product isn't held off.
    expect(lastSampleAt(db, "milwaukee m18 6.0")).toBeNull();
  });

  test("without a part number, a name it can be found by again", () => {
    const { db } = testDb();
    const r = addProductByHand(db, { brand: "Acme", name: "Acme Zap 4 drill" }, T0);
    expect(r).toMatchObject({ key: "name:acme|zap 4 drill", displayName: "Acme Zap 4 drill" });
    expect(findProduct(db, { brand: "acme", name: "zap 4 drill" })?.modelId).toBe(r.modelId);
  });

  test("adding one the catalog has finds it; one word alone or a rejected product is refused", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const again = addProductByHand(
      db,
      { brand: "milwaukee", name: "battery 6.0", partNumber: "48 11 1865" },
      T1,
    );
    expect(again).toMatchObject({ modelId: idOf(db, HO), created: false, reclassified: 0 });
    expect(() => addProductByHand(db, { brand: "Milwaukee", name: "M18" }, T1)).toThrow(
      /whole product line/,
    );
    expect(() => addProductByHand(db, { brand: "Garmin", name: "Fenix" }, T1)).toThrow(
      /not just its range/,
    );
    expect(() =>
      addProductByHand(db, { brand: "Acme", name: "Zap 4", partNumber: "n/a" }, T1),
    ).toThrow(/part number/);
    rejectModel(db, owner, idOf(db, KIT), T1);
    expect(() =>
      addProductByHand(
        db,
        { brand: "Milwaukee", name: "M18 starter kit", partNumber: "48-59-1862S" },
        T2,
      ),
    ).toThrow(/rejected/);
  });

  test("finding is exact: by part number, or by the name it was added under", () => {
    const { db } = testDb();
    mineInto(db);
    expect(findProduct(db, { brand: "x", name: "y", partNumber: "48-11-1862" })?.key).toBe(TWO);
    expect(findProduct(db, { brand: "Milwaukee", name: "M18 6.0 battery" })).toBeNull();
  });
});

describe("rejected products", () => {
  test("listed for the owner, restorable, and reported by a lookup instead of learned again", async () => {
    const { db, owner } = testDb();
    mineInto(db);
    const ids = [1, 2, 3, 4, 5].map(() => listing(db, "Milwaukee M12 Hackzall"));
    await lookupCatalog({ db, ebay: null, now: () => new Date(T1) }, "m12 hackzall");
    const key = "name:milwaukee|m12 hackzall";
    const id = idOf(db, key);
    rejectModel(db, owner, id, T1);
    expect(listRejectedModels(db).map((m) => m.id)).toEqual([id]);
    expect(productKey(db, ids[0] as number)).toBeNull();
    const again = await lookupCatalog({ db, ebay: null, now: () => new Date(T2) }, "m12 hackzall");
    expect(again.models).toEqual([]);
    expect(again.rejected.map((m) => m.id)).toEqual([id]);
    restoreRejected(db, owner, id, T2);
    expect(getModelByKey(db, key)?.status).toBe("provisional");
    expect(listRejectedModels(db)).toEqual([]);
    expect(productKey(db, ids[0] as number)).toBe(key);
    expect(() => restoreRejected(db, owner, id, T2)).toThrow(CatalogError);
  });

  test("re-checking every listing is the owner's, and counts what it re-checked", () => {
    const { db, owner, friend } = testDb();
    // Listed before the catalog knew them: re-checking sorts them in.
    listing(db, "Milwaukee M18 XC6.0 2 pack");
    listing(db, "Milwaukee 48-11-1865");
    mineInto(db);
    expect(recheckAllListings(db, owner, T1)).toBe(2);
    expect(() => recheckAllListings(db, friend, T1)).toThrow(CatalogError);
  });

  test("a listing classified under older rules is stale, so an upgrade sorts it again", () => {
    const { db } = testDb();
    mineInto(db);
    const l = listing(db, "Milwaukee 48-11-1865");
    // As a release before the rules version was stored left it.
    expect(staleListings(db, catalogVersion(db))).toEqual([]);
    db.run("UPDATE classifications SET flags_json = json_remove(flags_json, '$.rules')");
    expect(staleListings(db, catalogVersion(db))).toEqual([l]);
    reclassifyStale(db, T1);
    expect(staleListings(db, catalogVersion(db))).toEqual([]);
    expect(
      db
        .query<{ r: number }, [number]>(
          "SELECT json_extract(flags_json, '$.rules') AS r FROM classifications WHERE listing_id = ?",
        )
        .get(l)?.r,
    ).toBe(CLASSIFY_RULES);
    expect(productKey(db, l)).toBe(HO);
  });
});

describe("deleting a product", () => {
  test("it's gone with its names, codes, merged duplicates and claims; listings are re-checked", () => {
    const { db, owner, friend } = testDb();
    mineInto(db);
    const two = idOf(db, TWO);
    const dup = addProductByHand(db, { brand: "Milwaukee", name: "M18 2 pack X1" }, T0).modelId;
    mergeModels(db, owner, dup, two, T0);
    const l = listing(db, "Milwaukee 48-11-1862 two batteries");
    const other = listing(db, "Milwaukee batteries");
    addClaim(db, friend, { listingId: other, attr: "model", value: String(two), by: "user" }, T0);
    expect(productKey(db, l)).toBe(TWO);

    const r = deleteModel(db, owner, two, T1);
    expect(r.deleted.sort()).toEqual([two, dup].sort());
    expect(getModelByKey(db, TWO)).toBeNull();
    expect(aliasesOf(db, two)).toEqual([]);
    expect(codesOf(db, two)).toEqual([]);
    expect(productKey(db, l)).not.toBe(TWO);
    expect(
      db
        .query("SELECT COUNT(*) AS n FROM claims WHERE withdrawn_at IS NULL AND attr = 'model'")
        .get(),
    ).toEqual({ n: 0 });
    expect(r.claimsWithdrawn).toBe(1);
    // Nothing remembers it: mining the same sample learns it again.
    mineInto(db, batterySample(), T2);
    expect(getModelByKey(db, TWO)?.status).toBe("provisional");
  });

  test("refused while a want or a price note uses it, and only for the owner", () => {
    const { db, owner, friend } = testDb();
    mineInto(db);
    const ho = idOf(db, HO);
    const kit = idOf(db, KIT);
    createWant(db, owner, { productIds: [ho], createdBy: "user" }, T0);
    expect(() => deleteModel(db, owner, ho, T1)).toThrow(/used by 1 want/);
    addModelNote(db, owner, { modelId: kit, kind: "issue", body: "Chargers fail" }, T0);
    expect(() => deleteModel(db, owner, kit, T1)).toThrow(/used by 1 price note/);
    expect(() => deleteModel(db, friend, ho, T1)).toThrow(CatalogError);
    expect(getModelByKey(db, HO)).not.toBeNull();
  });
});

describe("owner tools", () => {
  test("members can't change the catalog", () => {
    const { db, friend } = testDb();
    mineInto(db);
    const id = idOf(db, KIT);
    expect(() => rejectModel(db, friend, id, T1)).toThrow(CatalogError);
    expect(() => renameModel(db, friend, id, "x", T1)).toThrow(CatalogError);
    expect(() => moveModelLine(db, friend, id, null, T1)).toThrow(CatalogError);
    expect(() => catalogReport(db, friend)).toThrow(CatalogError);
  });

  test("merge re-points everything, old references keep resolving, and undo restores it", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const ho = idOf(db, HO);
    const two = idOf(db, TWO);
    const l = listing(db, "Milwaukee 48-11-1862 batteries");
    const want = createWant(db, owner, { productIds: [two], createdBy: "user" }, T0);

    const record = mergeModels(db, owner, two, ho, T1);
    expect(resolveModelId(db, two)).toBe(ho);
    expect(getWant(db, owner, want.wantId)?.productIds).toEqual([ho]);
    expect(codesOf(db, ho)).toContain("48111862");
    expect(productKey(db, l)).toBe(HO);
    expect(record.classifications).toEqual([l]);

    undoMerge(db, owner, record, T2);
    expect(resolveModelId(db, two)).toBe(two);
    expect(getWant(db, owner, want.wantId)?.productIds).toEqual([two]);
    expect(codesOf(db, ho)).not.toContain("48111862");
    expect(productKey(db, l)).toBe(TWO);
  });

  test("split moves part numbers to a new product in the same line", () => {
    const { db, owner } = testDb();
    mineInto(db, garminSample(), T0, "garmin fenix 8");
    const f47 = idOf(db, "code:0100290400");
    const l = listing(db, "Garmin 010-02904-01 watch");
    expect(productKey(db, l)).toBe("code:0100290400");
    const r = splitModel(
      db,
      owner,
      f47,
      { codes: ["010-02904-01"], displayName: "Garmin Fenix 8 47mm AMOLED Black" },
      T1,
    );
    expect(getModel(db, r.modelId)).toMatchObject({
      key: "code:0100290401",
      line: { key: "garmin|fenix 8", name: "Garmin Fenix 8" },
    });
    expect(productKey(db, l)).toBe("code:0100290401");
    expect(codesOf(db, f47)).toEqual(["0100290400"]);
    expect(() =>
      splitModel(db, owner, f47, { codes: ["010-02904-00"], displayName: "x" }, T1),
    ).toThrow("at least one part number");
    expect(() =>
      splitModel(db, owner, f47, { codes: ["010-99999-00"], displayName: "x" }, T1),
    ).toThrow("own part numbers");
  });

  test("rename, and move to another line, an existing one or a new one", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const kit = idOf(db, KIT);
    expect(renameModel(db, owner, kit, "  Milwaukee M18 HO   starter kit ", T1)).toContain(
      "Starter Kit",
    );
    expect(getModel(db, kit)?.displayName).toBe("Milwaukee M18 HO starter kit");
    const kits = lineFor(db, "milwaukee", "Milwaukee M18 Kits");
    expect(kits).toEqual({ key: "milwaukee|m18 kits", name: "Milwaukee M18 Kits" });
    expect(moveModelLine(db, owner, kit, kits, T1)?.key).toBe("milwaukee|m18");
    expect(getModel(db, kit)?.line).toEqual(kits);
    // The same words find the existing line, keeping its name.
    expect(lineFor(db, "milwaukee", "m18")).toEqual({
      key: "milwaukee|m18",
      name: "Milwaukee M18",
    });
    expect(lineFor(db, "milwaukee", "")).toBeNull();
    expect(() => lineFor(db, "milwaukee", "Milwaukee")).toThrow(CatalogError);
  });

  test("a rename sorts listings again: its name is how titles match it", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const kit = idOf(db, KIT);
    listing(db, "Milwaukee M18 Zorblat");
    const before = catalogVersion(db);
    renameModel(db, owner, kit, "Milwaukee M18 Zorblat starter kit", T1);
    expect(catalogVersion(db)).toBeGreaterThan(before);
    // Every listing is sorted against the catalog as it is now.
    expect(staleListings(db, catalogVersion(db))).toEqual([]);
    // The same name again changes nothing.
    const now = catalogVersion(db);
    renameModel(db, owner, kit, "Milwaukee M18 Zorblat starter kit", T1);
    expect(catalogVersion(db)).toBe(now);
  });

  test("reject and restore reclassify", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const two = idOf(db, TWO);
    const l = listing(db, "Milwaukee M18 XC6.0 2 pack");
    expect(productKey(db, l)).toBe(TWO);
    const was = rejectModel(db, owner, two, T1);
    expect(was).toBe("provisional");
    expect(productKey(db, l)).not.toBe(TWO);
    restoreModel(db, owner, two, was as "provisional", T2);
    expect(productKey(db, l)).toBe(TWO);
  });

  test("the catalog check report finds shared names and listings that could be several", () => {
    const { db, owner } = testDb();
    mineInto(db);
    const ho = idOf(db, HO);
    const xc = idOf(db, XC);
    db.run("INSERT INTO catalog_aliases (model_id, alias) VALUES (?, 'red battery')", [ho]);
    db.run("INSERT INTO catalog_aliases (model_id, alias) VALUES (?, 'red battery')", [xc]);
    const l = listing(db, "Milwaukee M18 6.0 battery");
    const r = catalogReport(db, owner);
    expect(r.overlappingAliases).toEqual([
      {
        alias: "red battery",
        models: [
          { id: Math.min(ho, xc), key: ho < xc ? HO : XC },
          { id: Math.max(ho, xc), key: ho < xc ? XC : HO },
        ],
      },
    ]);
    expect(r.ambiguousListings).toEqual([{ listingId: l, title: "Milwaukee M18 6.0 battery" }]);
  });

  test("new products list, product details and catalog search", () => {
    const { db } = testDb();
    mineInto(db);
    listing(db, "Milwaukee 48-59-1862S starter kit");
    const fresh = listNewModels(db);
    expect(fresh.find((m) => m.key === KIT)?.examples).toEqual([
      "Milwaukee 48-59-1862S starter kit",
    ]);
    expect(modelDetails(db, idOf(db, HO))).toMatchObject({
      partNumbers: ["48111865"],
      barcodes: ["45242999865"],
    });
    // By part number, as sellers write it, or by line.
    expect(searchCatalog(db, "48-11-1865").map((m) => m.key)).toEqual([HO]);
    expect(
      searchCatalog(db, "m18")
        .map((m) => m.key)
        .sort(),
    ).toEqual([HO, XC, TWO, KIT].sort());
    // Words in any order, one cut short as it's typed.
    expect(searchCatalog(db, "pk outp").map((m) => m.key)).toEqual([TWO]);
    expect(searchCatalog(db, "outp pk").map((m) => m.key)).toEqual([TWO]);
    // No text: every product that isn't rejected, by line, then name.
    const all = searchCatalog(db).map((m) => m.displayName);
    expect(all).toEqual([...all].sort((a, b) => a.localeCompare(b)));
  });
});

describe("reclassification after a catalog change", () => {
  test("listings classified before a product existed are found stale by version", () => {
    const { db } = testDb();
    const l = listing(db, "Milwaukee 48-11-1865 battery");
    expect(productKey(db, l)).toBeNull();
    mineInto(db, batterySample(), T1);
    // applyMining alone doesn't reclassify; lookupCatalog does.
    expect(getClassifications(db, [l]).get(l)?.catalogVersion).toBeLessThan(catalogVersion(db));
  });
});
