// SPDX-License-Identifier: AGPL-3.0-or-later
// Step 6 of a run (design §12): classification, condition signals, catalog lookup suggestions
// and want matches.
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { listChanges } from "../src/db/repo/changes.ts";
import { getClassifications } from "../src/db/repo/classifications.ts";
import { signalsFor } from "../src/db/repo/conditions.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { applyMining } from "../src/services/catalog.ts";
import { executeRun } from "../src/services/runs.ts";
import { createWant } from "../src/services/wants.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { T0, testDb } from "./helpers/db.ts";
import { type FakeSource, fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

let db: Database;
let me: number;
let friend: number;
let cl: FakeSource;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  cl = fakeSource("craigslist");
  const s = garminSample();
  const mined = mineSample(s.items);
  const sample = { query: "garmin fenix 8", items: s.items.length, details: s.details };
  applyMining(db, mined, sample, T0);
  applyMining(db, mined, sample, T0);
});

const search = (userId: number, query: string) =>
  insertSearch(db, { userId, kind: "saved", name: query, query, createdBy: "user", createdAt: T0 });

const keyOf = (listingId: number) => {
  const id = getClassifications(db, [listingId]).get(listingId)?.modelId;
  return db
    .query<{ k: string }, [number]>("SELECT canonical_key AS k FROM catalog_models WHERE id = ?")
    .get(id ?? -1)?.k;
};

const listingId = (sourceId: string) =>
  db
    .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
    .get(sourceId)?.id ?? -1;

describe("step 6", () => {
  test("a run classifies what it observed and records condition signals", async () => {
    cl.script = [
      page(
        item("a", 650, "Garmin Fenix 8 51mm AMOLED"),
        item("b", 120, "Garmin Fenix 7 47mm for parts, cracked screen"),
        item("c", 30, "Garmin Venu 3"),
      ),
    ];
    await executeRun(fakeDeps(db, [cl]), {
      userId: me,
      searchId: search(me, "garmin"),
      trigger: "ui",
    });
    expect(keyOf(listingId("a"))).toBe("code:0100290500");
    expect(getClassifications(db, [listingId("a")]).get(listingId("a"))).toMatchObject({
      line: "garmin|fenix 8",
      candidates: [],
    });
    expect(keyOf(listingId("c"))).toBeUndefined();
    const signals = signalsFor(db, [listingId("b")])
      .get(listingId("b"))
      ?.map((s) => [s.signal, s.source]);
    expect(signals).toEqual([
      ["for_parts", "rules"],
      ["damaged", "rules"],
    ]);
  });

  test("a listing that could be one of several products keeps them as candidates", async () => {
    cl.script = [page(item("e", 700, "Garmin Fenix 8 47mm, great shape"))];
    await executeRun(fakeDeps(db, [cl]), {
      userId: me,
      searchId: search(me, "fenix"),
      trigger: "ui",
    });
    const c = getClassifications(db, [listingId("e")]).get(listingId("e"));
    const keys = (c?.candidates ?? []).map(
      (id) =>
        db
          .query<{ k: string }, [number]>(
            "SELECT canonical_key AS k FROM catalog_models WHERE id = ?",
          )
          .get(id)?.k,
    );
    expect(c?.modelId).toBeNull();
    expect(keys.sort()).toEqual(["code:0100290400", "code:0100290600"]);
    expect(c?.flags).toContain("ambiguous");
  });

  test("a mostly unclassified run suggests a catalog lookup for its words", async () => {
    const asked: string[] = [];
    cl.script = [
      page(...Array.from({ length: 10 }, (_, i) => item(`z${i}`, 100, `Acme Zap 4 #${i}`))),
    ];
    const deps = fakeDeps(db, [cl], { requestCatalogLookup: (p) => asked.push(p) > 0 });
    const r = await executeRun(deps, {
      userId: me,
      searchId: search(me, "acme zap -broken"),
      trigger: "ui",
    });
    expect(r.catalogLookup).toBe("acme zap");
    expect(r.catalogLookupQueued).toBe(true);
    expect(asked).toEqual(["acme zap"]);

    cl.script = [
      page(...Array.from({ length: 10 }, (_, i) => item(`f${i}`, 600, "Garmin Fenix 8 watch"))),
    ];
    const known = await executeRun(fakeDeps(db, [cl]), {
      userId: me,
      searchId: search(me, "fenix"),
      trigger: "ui",
    });
    expect(known.catalogLookup).toBeNull();
  });

  test("want matches are noted for the want's owner, once, with the run and price", async () => {
    const w = createWant(db, friend, { spec: "Fenix 8 51mm", createdBy: "user" }, T0);
    cl.script = [
      page(item("m", 640, "Garmin Fenix 8 51mm AMOLED"), item("x", 300, "Garmin Fenix 7 47mm")),
    ];
    const s = search(me, "garmin");
    const r = await executeRun(fakeDeps(db, [cl]), { userId: me, searchId: s, trigger: "ui" });
    expect(r.wantMatches).toBe(1);
    const rows = listChanges(db, friend).filter((c) => c.kind === "want_match");
    expect(rows).toMatchObject([
      { wantId: w.wantId, listingId: listingId("m"), runId: r.runId, newValue: 640 },
    ]);
    // The searcher hears only about their own search.
    expect(listChanges(db, me).some((c) => c.kind === "want_match")).toBe(false);

    cl.script = [page(item("m", 620, "Garmin Fenix 8 51mm AMOLED"))];
    const again = await executeRun(fakeDeps(db, [cl]), { userId: me, searchId: s, trigger: "ui" });
    expect(again.wantMatches).toBe(0);
  });
});
