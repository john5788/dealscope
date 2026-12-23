// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants, claims and scratch searches through the services (design §7.1, §7.3, §7.4, §16).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { getModelByKey } from "../src/db/repo/catalog.ts";
import { listChanges } from "../src/db/repo/changes.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { getSearch, listSearches } from "../src/db/repo/searches.ts";
import { getWant } from "../src/db/repo/wants.ts";
import { applyMining } from "../src/services/catalog.ts";
import { addClaim, ClaimError, resolveAttribute, withdrawClaim } from "../src/services/claims.ts";
import { classifyListings } from "../src/services/classification.ts";
import {
  createSearch,
  promoteSearch,
  SearchError,
  searchToWant,
} from "../src/services/searches.ts";
import {
  createWant,
  editWant,
  setWantQueries,
  WantError,
  wantFromListing,
  wantMatches,
} from "../src/services/wants.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";

const T1 = "2026-12-14T10:00:00.000Z";
let db: Database;
let me: number;
let friend: number;
let f8: number;
let n = 0;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  // Two samples: the Fenix 8 is established; the 8 Pro, 9 Pro and 7 stay provisional.
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
  f8 = getModelByKey(db, "garmin|fenix|8")?.id ?? 0;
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
  test("from plain words: the model, its constraints, and generated searches", () => {
    const w = createWant(
      db,
      me,
      { spec: "Fenix 8 51mm sapphire", targetPrice: 600, createdBy: "agent" },
      T0,
    );
    expect(w).toMatchObject({
      temporary: false,
      queries: ["fenix 8", "fenix 8 sapphire", "fenix 8 51mm", "fenix8"],
    });
    expect(getWant(db, me, w.wantId)).toMatchObject({
      name: "Fenix 8 51mm sapphire",
      modelId: f8,
      scope: "model",
      constraints: { sapphire: "sapphire", size: "51mm" },
      targetPrice: 600,
      createdBy: "agent",
    });
    const searches = listSearches(db, me, { wantId: w.wantId });
    expect(searches.map((s) => [s.kind, s.query])).toEqual([
      ["want", "fenix 8"],
      ["want", "fenix 8 sapphire"],
      ["want", "fenix 8 51mm"],
      ["want", "fenix8"],
    ]);
    // Wants are personal.
    expect(getWant(db, friend, w.wantId)).toBeNull();
  });

  test("constraints are checked against the model, and the error says what's known", () => {
    expect(() =>
      createWant(db, me, { modelId: f8, constraints: { size: "52mm" }, createdBy: "user" }, T0),
    ).toThrow('"52mm" isn\'t a known size for Garmin Fenix 8. Known: 47mm, 51mm.');
    expect(() =>
      createWant(db, me, { modelId: f8, constraints: { band: "nylon" }, createdBy: "user" }, T0),
    ).toThrow("Known axes: display type, sapphire, size");
    expect(() => createWant(db, me, { modelId: 99999, createdBy: "user" }, T0)).toThrow(WantError);
  });

  test("words the catalog doesn't know make a temporary want that matches on text", () => {
    const w = createWant(db, me, { spec: "Fenix 8 Pro 2", createdBy: "user" }, T0);
    expect(w).toMatchObject({ temporary: true, queries: ["Fenix 8 Pro 2"] });
    expect(getWant(db, me, w.wantId)).toMatchObject({ modelId: null, textFilter: "Fenix 8 Pro 2" });
  });

  test("series wants cover every Fenix 8 model", () => {
    const w = createWant(db, me, { modelId: f8, scope: "series", createdBy: "user" }, T0);
    expect(w.queries).toEqual(["fenix 8", "fenix8"]);
    const f8l = listing("Garmin Fenix 8 47mm");
    const pro = listing("Garmin Fenix 8 Pro 47mm");
    listing("Garmin Fenix 7 47mm");
    expect(wantMatches(db, me, w.wantId)).toEqual([
      { listingId: f8l, level: "match", reasons: [] },
      { listingId: pro, level: "likely", reasons: ["the model is provisional"] },
    ]);
  });

  test("a want on a provisional model asks for another catalog sample", () => {
    expect(createWant(db, me, { spec: "Fenix 8 51mm", createdBy: "user" }, T0).lookup).toBeNull();
    expect(createWant(db, me, { spec: "Fenix 8 Pro", createdBy: "user" }, T0).lookup).toBe(
      "garmin fenix 8 pro",
    );
  });

  test("want this kind: from a listing's model and the axis values you see", () => {
    const id = listing("Garmin Fenix 8 47mm AMOLED");
    const w = wantFromListing(db, me, id, { createdBy: "user" }, T0);
    expect(getWant(db, me, w.wantId)?.constraints).toEqual({
      "display type": "amoled",
      size: "47mm",
    });
    const unknown = listing("Garmin Venu 3");
    expect(() => wantFromListing(db, me, unknown, { createdBy: "user" }, T0)).toThrow(
      "doesn't know this listing's model",
    );
  });

  test("edits re-check constraints; queries can be replaced, archiving the old searches", () => {
    const w = createWant(db, me, { spec: "Fenix 8 51mm", createdBy: "user" }, T0);
    expect(() =>
      editWant(db, me, w.wantId, { constraints: { "display type": "oled" } }, T1),
    ).toThrow(WantError);
    expect(
      editWant(
        db,
        me,
        w.wantId,
        { constraints: { "Display Type": "AMOLED" }, targetPrice: 550 },
        T1,
      ),
    ).toMatchObject({
      constraints: { "display type": "amoled" },
      targetPrice: 550,
    });
    setWantQueries(db, me, w.wantId, ["fenix 8", "fenix 8 sapphire 51mm"], T1);
    expect(listSearches(db, me, { wantId: w.wantId }).map((s) => s.query)).toEqual([
      "fenix 8",
      "fenix 8 sapphire 51mm",
    ]);
    expect(listSearches(db, me, { wantId: w.wantId, includeArchived: true })).toHaveLength(4);
  });
});

describe("matches", () => {
  test("levels over the shared pool, matches first; new matches are noted once", () => {
    const exact = listing("Garmin Fenix 8 51mm sapphire");
    const lensUnknown = listing("Garmin Fenix 8 51mm");
    const small = listing("Garmin Fenix 8 47mm sapphire");
    const band = listing("Silicone band for Garmin Fenix 8");
    const w = createWant(db, me, { spec: "Fenix 8 51mm sapphire", createdBy: "user" }, T0);
    expect(wantMatches(db, me, w.wantId)).toEqual([
      { listingId: exact, level: "match", reasons: [] },
      { listingId: lensUnknown, level: "likely", reasons: ["sapphire unknown"] },
    ]);
    void small;
    void band;
    // Creating the want noted both, for its user only.
    const rows = listChanges(db, me).filter((c) => c.kind === "want_match");
    expect(rows.map((c) => [c.wantId, c.listingId])).toEqual([
      [w.wantId, exact],
      [w.wantId, lensUnknown],
    ]);
    expect(listChanges(db, friend)).toEqual([]);
  });

  test("your claim changes your matches, and is noted as a new match", () => {
    const id = listing("Garmin Fenix 8 51mm");
    const w = createWant(db, me, { spec: "Fenix 8 51mm sapphire", createdBy: "user" }, T0);
    expect(wantMatches(db, me, w.wantId)[0]?.level).toBe("likely");
    addClaim(db, me, { listingId: id, attr: "sapphire", value: "Sapphire", by: "user" }, T1);
    expect(wantMatches(db, me, w.wantId)[0]).toEqual({
      listingId: id,
      level: "match",
      reasons: [],
    });
  });
});

describe("claims", () => {
  test("values are checked; an assistant needs evidence; only your own can be withdrawn", () => {
    const id = listing("Garmin Fenix 8 51mm");
    expect(() =>
      addClaim(db, me, { listingId: id, attr: "display type", value: "oled", by: "user" }, T1),
    ).toThrow("Known: amoled, solar");
    expect(() =>
      addClaim(db, me, { listingId: id, attr: "display type", value: "amoled", by: "agent" }, T1),
    ).toThrow("need evidence");
    const c = addClaim(
      db,
      me,
      {
        listingId: id,
        attr: "display type",
        value: "amoled",
        by: "agent",
        evidence: "photo shows the AMOLED face",
      },
      T1,
    );
    expect(() => withdrawClaim(db, friend, c, T1)).toThrow(ClaimError);
    withdrawClaim(db, me, c, T1);
    expect(() => withdrawClaim(db, me, c, T1)).toThrow(ClaimError);
  });

  test("a model claim names a live model; an unknown listing model blocks axis claims", () => {
    const venu = listing("Garmin Venu 3");
    expect(() =>
      addClaim(db, me, { listingId: venu, attr: "size", value: "47mm", by: "user" }, T1),
    ).toThrow("Claim the model first");
    expect(() =>
      addClaim(db, me, { listingId: venu, attr: "model", value: "nope|x|1", by: "user" }, T1),
    ).toThrow("Unknown model");
    addClaim(db, me, { listingId: venu, attr: "model", value: "garmin|fenix|8", by: "user" }, T1);
    addClaim(db, me, { listingId: venu, attr: "size", value: "47mm", by: "user" }, T1);
  });

  test("only the owner resolves disputes", () => {
    const id = listing("Garmin Fenix 8 51mm");
    expect(() =>
      resolveAttribute(db, friend, { listingId: id, attr: "display type", value: "solar" }, T1),
    ).toThrow("Only the owner");
    expect(
      resolveAttribute(db, me, { listingId: id, attr: "display type", value: "solar" }, T1),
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
      { query: "fenix 8 51mm -band", kind: "scratch", createdBy: "agent" },
      T0,
    );
    const w = searchToWant(db, me, s.id, "agent", T1);
    expect(getWant(db, me, w.wantId)?.constraints).toEqual({ size: "51mm" });
    expect(getSearch(db, me, s.id)?.archived_at).toBe(T1);
    expect(w.archived).toBe(true);
  });

  test("a saved search can become a want too, and stays in the sidebar", () => {
    const s = createSearch(db, me, { query: "fenix 8 51mm", kind: "saved", createdBy: "user" }, T0);
    const w = searchToWant(db, me, s.id, "user", T1);
    expect(getWant(db, me, w.wantId)?.constraints).toEqual({ size: "51mm" });
    expect(getSearch(db, me, s.id)?.archived_at).toBeNull();
    expect(w.archived).toBe(false);
  });
});
