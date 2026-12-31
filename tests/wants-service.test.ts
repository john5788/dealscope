// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants, claims and scratch searches through the services (design §7.1, §7.3, §7.4, §16;
// docs/design/specific-products.md §3.4).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { getModelByKey } from "../src/db/repo/catalog.ts";
import { listChanges } from "../src/db/repo/changes.ts";
import { insertCheck, upsertListing } from "../src/db/repo/listings.ts";
import { finishRun, startRun } from "../src/db/repo/runs.ts";
import { getSearch, listSearches } from "../src/db/repo/searches.ts";
import { getWant } from "../src/db/repo/wants.ts";
import { applyMining } from "../src/services/catalog.ts";
import { addClaim, ClaimError, resolveAttribute, withdrawClaim } from "../src/services/claims.ts";
import { classifyListings } from "../src/services/classification.ts";
import { scoreListings } from "../src/services/ranking.ts";
import { results } from "../src/services/results.ts";
import {
  createSearch,
  promoteSearch,
  SearchError,
  searchToWant,
} from "../src/services/searches.ts";
import {
  archiveWant,
  createWant,
  editWant,
  setWantQueries,
  WantError,
  wantFromListing,
  wantLevelsForListing,
  wantMatchCounts,
  wantMatches,
  wantResults,
} from "../src/services/wants.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { sight, T0, testDb } from "./helpers/db.ts";

const T1 = "2026-12-14T10:00:00.000Z";
let db: Database;
let me: number;
let friend: number;
let f47: number;
let f51: number;
let f47s: number;
let n = 0;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  // Two samples: the Fenix 8 47mm and 51mm AMOLED are established; the rest stay provisional.
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix 8", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
  f47 = getModelByKey(db, "code:0100290400")?.id ?? 0;
  f51 = getModelByKey(db, "code:0100290500")?.id ?? 0;
  f47s = getModelByKey(db, "code:0100290600")?.id ?? 0;
});

function listing(title: string): number {
  n++;
  const id = upsertListing(
    db,
    {
      source: "facebook",
      sourceListingId: `W${n}`,
      url: `https://example.test/w/${n}`,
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
  classifyListings(db, [id], T0);
  return id;
}

describe("creating wants", () => {
  test("from plain words: the product, and generated searches", () => {
    const w = createWant(
      db,
      me,
      { spec: "Fenix 8 51mm AMOLED", targetPrice: 600, createdBy: "agent" },
      T0,
    );
    expect(w).toMatchObject({
      temporary: false,
      queries: ["fenix 8 51mm amoled", "fenix8 51mm amoled"],
    });
    expect(getWant(db, me, w.wantId)).toMatchObject({
      name: "Fenix 8 51mm AMOLED",
      productIds: [f51],
      line: null,
      targetPrice: 600,
      createdBy: "agent",
    });
    const searches = listSearches(db, me, { wantId: w.wantId });
    expect(searches.map((s) => [s.kind, s.query])).toEqual([
      ["want", "fenix 8 51mm amoled"],
      ["want", "fenix8 51mm amoled"],
    ]);
    // Wants are personal.
    expect(getWant(db, friend, w.wantId)).toBeNull();
  });

  test("words that fit several products want any of them; a line's name wants the line", () => {
    const both = createWant(db, me, { spec: "Fenix 8 47mm", createdBy: "user" }, T0);
    expect(getWant(db, me, both.wantId)?.productIds).toEqual([f47, f47s]);
    const line = createWant(db, me, { spec: "Garmin Fenix 8", createdBy: "user" }, T0);
    expect(getWant(db, me, line.wantId)).toMatchObject({ productIds: [], line: "garmin|fenix 8" });
    expect(line.queries).toEqual(["fenix 8", "fenix8"]);
  });

  test("products and lines are checked against the catalog", () => {
    expect(() => createWant(db, me, { productIds: [99999], createdBy: "user" }, T0)).toThrow(
      WantError,
    );
    expect(() => createWant(db, me, { line: "garmin|venu 3", createdBy: "user" }, T0)).toThrow(
      "Unknown product line",
    );
    expect(() => createWant(db, me, { createdBy: "user" }, T0)).toThrow("Say what you want");
    const named = createWant(db, me, { productIds: [f51, f47], createdBy: "user" }, T0);
    expect(getWant(db, me, named.wantId)?.name).toBe(
      "Garmin fenix 8 51mm AMOLED GPS Watch or Garmin fenix 8 47mm AMOLED GPS Watch",
    );
  });

  test("words the catalog doesn't know make a temporary want that matches on text", () => {
    const w = createWant(db, me, { spec: "Fenix 8 Pro 2", createdBy: "user" }, T0);
    expect(w).toMatchObject({ temporary: true, queries: ["Fenix 8 Pro 2"] });
    expect(getWant(db, me, w.wantId)).toMatchObject({
      productIds: [],
      line: null,
      textFilter: "Fenix 8 Pro 2",
    });
  });

  test("a line want covers every product in the line", () => {
    const w = createWant(db, me, { line: "garmin|fenix 8", createdBy: "user" }, T0);
    const big = listing("Garmin Fenix 8 51mm AMOLED");
    const solar = listing("Garmin Fenix 8 47mm Solar");
    listing("Garmin Fenix 7 47mm");
    expect(wantMatches(db, me, w.wantId)).toEqual([
      { listingId: big, level: "match", reasons: [] },
      { listingId: solar, level: "likely", reasons: ["the product is still being learned"] },
    ]);
  });

  test("a want on a provisional product asks for another catalog sample", () => {
    expect(createWant(db, me, { productIds: [f51], createdBy: "user" }, T0).lookup).toBeNull();
    expect(createWant(db, me, { productIds: [f47s], createdBy: "user" }, T0).lookup).toBe(
      "Garmin fenix 8 47mm Solar GPS Watch",
    );
  });

  test("want this kind: the listing's product, some of the products it could be, or its line", () => {
    const one = listing("Garmin Fenix 8 51mm AMOLED");
    const w = wantFromListing(db, me, one, { createdBy: "user" }, T0);
    expect(getWant(db, me, w.wantId)?.productIds).toEqual([f51]);
    const either = listing("Garmin Fenix 8 47mm");
    const all = wantFromListing(db, me, either, { createdBy: "user" }, T0);
    expect(getWant(db, me, all.wantId)?.productIds).toEqual([f47, f47s]);
    const chosen = wantFromListing(db, me, either, { productIds: [f47s], createdBy: "user" }, T0);
    expect(getWant(db, me, chosen.wantId)?.productIds).toEqual([f47s]);
    expect(() =>
      wantFromListing(db, me, either, { productIds: [f51], createdBy: "user" }, T0),
    ).toThrow("Choose from the products this listing could be");
    const line = wantFromListing(db, me, either, { wholeLine: true, createdBy: "user" }, T0);
    expect(getWant(db, me, line.wantId)?.line).toBe("garmin|fenix 8");
    const unknown = listing("Garmin Venu 3");
    expect(() => wantFromListing(db, me, unknown, { createdBy: "user" }, T0)).toThrow(
      "doesn't know this listing's product",
    );
  });

  test("also searches a product's part number, as its listings write it", () => {
    // Nothing shows how its part number is written: no query for the stored form.
    expect(createWant(db, me, { productIds: [f51], createdBy: "user" }, T0).queries).toEqual([
      "fenix 8 51mm amoled",
      "fenix8 51mm amoled",
    ]);
    listing("Garmin Fenix 8 51mm AMOLED 010-02905-00 smartwatch");
    listing("Garmin fenix 8 AMOLED 51mm (010-02905-00)");
    expect(createWant(db, me, { productIds: [f51], createdBy: "user" }, T0).queries).toEqual([
      "fenix 8 51mm amoled",
      "010-02905-00",
      "fenix8 51mm amoled",
    ]);
  });

  test("edits re-check products; queries can be replaced, deleting the old searches", () => {
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    expect(() => editWant(db, me, w.wantId, { productIds: [424242] }, T1)).toThrow(WantError);
    expect(() => editWant(db, me, w.wantId, { productIds: [] }, T1)).toThrow(
      "needs products, a product line, or words",
    );
    expect(
      editWant(db, me, w.wantId, { productIds: [f51, f47], targetPrice: 550 }, T1),
    ).toMatchObject({ productIds: [f51, f47], targetPrice: 550 });
    expect(editWant(db, me, w.wantId, { line: "garmin|fenix 8" }, T1).line).toBe("garmin|fenix 8");
    const T2 = "2026-12-15T10:00:00.000Z";
    setWantQueries(db, me, w.wantId, ["fenix 8", "fenix 8 51mm amoled"], T2);
    // Its queries are part of the want: changing them changes it.
    expect(getWant(db, me, w.wantId)?.updatedAt).toBe(T2);
    expect(listSearches(db, me, { wantId: w.wantId }).map((s) => s.query)).toEqual([
      "fenix 8 51mm amoled",
      "fenix 8",
    ]);
    // The search for the query it no longer has is deleted, not kept archived.
    expect(listSearches(db, me, { wantId: w.wantId, includeArchived: true })).toHaveLength(2);
  });
});

describe("matches", () => {
  test("relevance in a want's view is the title against its products' names", () => {
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    listing("Garmin Fenix 8 51mm AMOLED");
    listing("Garmin Fenix 8 smartwatch");
    const [exact, vague] = wantResults(db, me, w.wantId, T1);
    expect(exact?.parts[0]?.label).toContain("with what the want is for");
    expect(exact?.parts[0]?.points ?? 0).toBeGreaterThan(vague?.parts[0]?.points ?? 0);
  });

  test("a listing tells the want's level only when the want's results draw on it", () => {
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    // One of its products, perhaps: among its results, and likely in get_listing.
    const maybe = listing("Garmin Fenix 8 smartwatch");
    expect(wantMatches(db, me, w.wantId).map((m) => m.listingId)).toContain(maybe);
    expect(wantLevelsForListing(db, me, maybe).map((l) => l.level)).toEqual(["likely"]);
    // Only the line, found by no search of the want's: in neither.
    const lineOnly = listing("Garmin Fenix 8 2024 model");
    expect(wantMatches(db, me, w.wantId).map((m) => m.listingId)).not.toContain(lineOnly);
    expect(wantLevelsForListing(db, me, lineOnly)).toEqual([]);
  });

  test("a later version than the one wanted is listed, after its matches", () => {
    const later = listing("Garmin Fenix 8 Mark II 47mm AMOLED GPS Watch");
    const exact = listing("Garmin Fenix 8 47mm AMOLED GPS Watch");
    const w = createWant(db, me, { productIds: [f47], createdBy: "user" }, T0);
    const [search] = listSearches(db, me, { wantId: w.wantId });
    const run = startRun(db, search?.id ?? 0, "ui", T0);
    for (const id of [later, exact]) sight(db, { runId: run.id, listingId: id, price: 500 });
    expect(wantMatches(db, me, w.wantId)).toEqual([
      { listingId: exact, level: "match", reasons: [] },
      {
        listingId: later,
        level: "likely",
        reasons: ["a later version of the product"],
        later: true,
      },
    ]);
  });

  test("and after the likely ones, when the product is still provisional", () => {
    db.run("UPDATE catalog_models SET status = 'provisional' WHERE id = ?", [f47]);
    // The later version is closer to the want's words and cheaper, so it scores higher.
    const later = listing("Garmin Fenix 8 Mark II 47mm AMOLED GPS Watch");
    const plain = listing("Garmin Fenix 8 47mm AMOLED");
    const w = createWant(db, me, { productIds: [f47], createdBy: "user" }, T0);
    const [search] = listSearches(db, me, { wantId: w.wantId });
    const run = startRun(db, search?.id ?? 0, "ui", T0);
    sight(db, { runId: run.id, listingId: later, price: 300 });
    sight(db, { runId: run.id, listingId: plain, price: 700 });
    expect(wantMatches(db, me, w.wantId).map((m) => [m.listingId, m.level])).toEqual([
      [plain, "likely"],
      [later, "likely"],
    ]);
    const scored = wantResults(db, me, w.wantId, T0);
    expect(scored.map((m) => m.listingId)).toEqual([plain, later]);
    expect(scored[1]?.score).toBeGreaterThan(scored[0]?.score as number);
    for (const sort of ["score", "price_asc", "price_desc"] as const)
      expect([
        sort,
        results(db, me, { wantId: w.wantId, sort }, T0).items.map((i) => i.listingId),
      ]).toEqual([sort, [plain, later]]);
    // A want for the whole line takes both alike.
    const line = createWant(db, me, { line: "garmin|fenix 8", createdBy: "user" }, T0);
    expect(wantMatches(db, me, line.wantId).some((m) => m.later)).toBe(false);
  });

  test("levels over the shared pool, matches first; new matches are noted once", () => {
    const exact = listing("Garmin Fenix 8 51mm AMOLED");
    const someFenix = listing("Garmin Fenix 8 watch");
    const small = listing("Garmin Fenix 8 47mm AMOLED");
    const band = listing("Silicone band for Garmin Fenix 8 51mm");
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    expect(wantMatches(db, me, w.wantId)).toEqual([
      { listingId: exact, level: "match", reasons: [] },
      { listingId: someFenix, level: "likely", reasons: ["could be one of 4 products"] },
    ]);
    void small;
    void band;
    // Creating the want noted both, for its user only.
    const rows = listChanges(db, me).filter((c) => c.kind === "want_match");
    expect(rows.map((c) => [c.wantId, c.listingId])).toEqual([
      [w.wantId, exact],
      [w.wantId, someFenix],
    ]);
    expect(listChanges(db, friend)).toEqual([]);
  });

  test("a listing of unknown product whose title rules out the wanted one isn't a likely match", () => {
    // No Fenix 8 is 43mm, so the classifier knows the line but not the product.
    const other = listing("Garmin Fenix 8 43mm watch");
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    const levels = new Map(wantMatches(db, me, w.wantId).map((m) => [m.listingId, m.level]));
    expect(levels.has(other)).toBe(false);
    // A whole-line want still takes it.
    const line = createWant(db, me, { line: "garmin|fenix 8", createdBy: "user" }, T0);
    expect(wantMatches(db, me, line.wantId).find((m) => m.listingId === other)?.level).toBe(
      "likely",
    );
  });

  test("the latest sighting's shipping reaches the score and the results", () => {
    const free = listing("Garmin Fenix 8 51mm AMOLED");
    const paid = listing("Garmin Fenix 8 51mm AMOLED black");
    const s = createSearch(
      db,
      me,
      { query: "garmin fenix 8", kind: "saved", createdBy: "user" },
      T0,
    );
    const run = startRun(db, s.id, "ui", T1);
    sight(db, { runId: run.id, listingId: free, price: 500, shipping: 0 });
    sight(db, { runId: run.id, listingId: paid, price: 500, shipping: 12.5 });
    finishRun(db, run.id, "ok", [], T1);
    const scores = scoreListings(db, me, [free, paid], { query: null, now: T1 });
    expect(scores.get(free)?.parts.map((p) => p.label)).toContain("free shipping");
    expect(scores.get(paid)?.parts.map((p) => p.label)).not.toContain("free shipping");
    const items = results(db, me, { searchId: s.id }, T1).items;
    expect(Object.fromEntries(items.map((i) => [i.listingId, i.shipping]))).toEqual({
      [free]: 0,
      [paid]: 12.5,
    });
  });

  test("a max price hides what's over it everywhere the want shows; under it again, it's back", () => {
    const cheap = listing("Garmin Fenix 8 51mm AMOLED");
    const dear = listing("Garmin Fenix 8 51mm AMOLED Sapphire edition");
    const s = createSearch(
      db,
      me,
      { query: "garmin fenix 8", kind: "saved", createdBy: "user" },
      T0,
    );
    const priced = (id: number, price: number) => {
      const run = startRun(db, s.id, "ui", T1);
      sight(db, { runId: run.id, listingId: id, price });
      finishRun(db, run.id, "ok", [], T1);
    };
    priced(cheap, 520);
    priced(dear, 1099);
    const w = createWant(db, me, { productIds: [f51], maxPrice: 600, createdBy: "user" }, T1);
    expect(wantMatches(db, me, w.wantId).map((m) => m.listingId)).toEqual([cheap]);
    // Not noted as a new match while it's over.
    const noted = () =>
      listChanges(db, me)
        .filter((c) => c.kind === "want_match")
        .map((c) => c.listingId);
    expect(noted()).toEqual([cheap]);
    // Its price drops under the max: it's in the want.
    priced(dear, 579);
    expect(wantMatches(db, me, w.wantId).map((m) => m.listingId)).toEqual([cheap, dear]);
  });

  test("a gone listing leaves the want's results, as it leaves the counts", () => {
    const up = listing("Garmin Fenix 8 51mm AMOLED");
    const sold = listing("Garmin Fenix 8 51mm AMOLED");
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    insertCheck(db, {
      listingId: sold,
      checkedAt: T1,
      result: "gone",
      method: "page",
      detail: null,
      afterRunId: null,
    });
    expect(wantResults(db, me, w.wantId, T1).map((r) => r.listingId)).toEqual([up]);
    const all = wantResults(db, me, w.wantId, T1, undefined, { includeGone: true });
    expect(all.map((r) => r.listingId).sort()).toEqual([up, sold].sort());
  });

  test("so does an auction whose end has passed, without a check", () => {
    const up = listing("Garmin Fenix 8 51mm AMOLED");
    const over = listing("Garmin Fenix 8 51mm AMOLED");
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    db.run("UPDATE listings SET source = 'ebay', raw_json = ? WHERE id = ?", [
      JSON.stringify({ buyingOptions: ["AUCTION"], itemEndDate: T1 }),
      over,
    ]);
    expect(wantMatchCounts(db, me, w.wantId, T0).match).toBe(2);
    expect(wantMatchCounts(db, me, w.wantId, T1).match).toBe(1);
    expect(wantResults(db, me, w.wantId, T1).map((r) => r.listingId)).toEqual([up]);
    // What's kept of an archived want doesn't count it either.
    expect(archiveWant(db, me, w.wantId, T1)).toMatchObject({ status: "archived" });
    expect(getWant(db, me, w.wantId)?.snapshot).toMatchObject({ matches: 1 });
  });

  test("a claim that it's no catalog product takes it out of the want", () => {
    const id = listing("Garmin Fenix 8 51mm AMOLED");
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    expect(wantMatches(db, me, w.wantId).map((m) => m.listingId)).toEqual([id]);
    addClaim(db, me, { listingId: id, attr: "model", value: "none", by: "user" }, T1);
    expect(wantMatches(db, me, w.wantId)).toEqual([]);
  });

  test("your claim settles which product it is, and is noted as a new match", () => {
    const id = listing("Garmin Fenix 8 watch");
    const w = createWant(db, me, { productIds: [f51], createdBy: "user" }, T0);
    expect(wantMatches(db, me, w.wantId)[0]?.level).toBe("likely");
    addClaim(db, me, { listingId: id, attr: "model", value: String(f51), by: "user" }, T1);
    expect(wantMatches(db, me, w.wantId)[0]).toEqual({
      listingId: id,
      level: "match",
      reasons: [],
    });
  });
});

describe("claims", () => {
  test("only which product it is; an assistant needs evidence; only your own can be withdrawn", () => {
    const id = listing("Garmin Fenix 8 watch");
    expect(() =>
      addClaim(db, me, { listingId: id, attr: "size", value: "51mm", by: "user" }, T1),
    ).toThrow('use attr "model"');
    expect(() =>
      addClaim(db, me, { listingId: id, attr: "model", value: String(f51), by: "agent" }, T1),
    ).toThrow("need evidence");
    const c = addClaim(
      db,
      me,
      {
        listingId: id,
        attr: "model",
        value: String(f51),
        by: "agent",
        evidence: "the back of the case says 51mm",
      },
      T1,
    );
    expect(() => withdrawClaim(db, friend, c, T1)).toThrow(ClaimError);
    withdrawClaim(db, me, c, T1);
    expect(() => withdrawClaim(db, me, c, T1)).toThrow(ClaimError);
  });

  test("a claim names a live product, by id or key, or none", () => {
    const venu = listing("Garmin Venu 3");
    expect(() =>
      addClaim(db, me, { listingId: venu, attr: "model", value: "code:NOPE", by: "user" }, T1),
    ).toThrow("Unknown product");
    addClaim(db, me, { listingId: venu, attr: "model", value: "code:0100290500", by: "user" }, T1);
    addClaim(db, me, { listingId: venu, attr: "model", value: "none", by: "user" }, T1);
  });

  test("only the owner resolves disputes", () => {
    const id = listing("Garmin Fenix 8 watch");
    expect(() =>
      resolveAttribute(db, friend, { listingId: id, attr: "model", value: String(f47) }, T1),
    ).toThrow("Only the owner");
    expect(
      resolveAttribute(db, me, { listingId: id, attr: "model", value: String(f47) }, T1),
    ).toBeGreaterThan(0);
  });
});

describe("scratch searches", () => {
  test("expire in a week unless promoted", () => {
    const s = createSearch(
      db,
      me,
      { query: "fenix 8 -band", kind: "scratch", createdBy: "agent" },
      T0,
    );
    expect(s).toMatchObject({
      kind: "scratch",
      expires_at: "2026-12-20T10:00:00.000Z",
      created_by: "agent",
    });
    expect(promoteSearch(db, me, s.id)).toMatchObject({ kind: "saved", expires_at: null });
    expect(() => promoteSearch(db, me, s.id)).toThrow(SearchError);
    expect(() =>
      createSearch(db, me, { query: "-band", kind: "saved", createdBy: "user" }, T0),
    ).toThrow(SearchError);
  });

  test("a scratch search can become a want", () => {
    const s = createSearch(
      db,
      me,
      { query: "fenix 8 51mm amoled -band", kind: "scratch", createdBy: "agent" },
      T0,
    );
    const w = searchToWant(db, me, s.id, "agent", T1);
    expect(getWant(db, me, w.wantId)?.productIds).toEqual([f51]);
    expect(getSearch(db, me, s.id)?.archived_at).toBe(T1);
    expect(w.archived).toBe(true);
  });

  test("a saved search can become a want too, and stays in the sidebar", () => {
    const s = createSearch(db, me, { query: "fenix 8", kind: "saved", createdBy: "user" }, T0);
    const w = searchToWant(db, me, s.id, "user", T1);
    expect(getWant(db, me, w.wantId)?.line).toBe("garmin|fenix 8");
    expect(getSearch(db, me, s.id)?.archived_at).toBeNull();
    expect(w.archived).toBe(false);
  });
});
