// SPDX-License-Identifier: AGPL-3.0-or-later
// Where prices live and how long things last (design §5.1, §5.3): the listing owns its price
// history, searches only link to listings, and the daily cleanup archives what nobody uses and
// prunes what nothing needs. Fake sources, no network.
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { listingPrices, searchSpans, upsertListing } from "../src/db/repo/listings.ts";
import { listMarks, setMark } from "../src/db/repo/marks.ts";
import { newestRunId } from "../src/db/repo/runs.ts";
import { deleteSearchRow, getSearch, insertSearch } from "../src/db/repo/searches.ts";
import { setHome, setUserSourceLayer } from "../src/db/repo/settings.ts";
import { getWant } from "../src/db/repo/wants.ts";
import { findPlaces, type Place } from "../src/domain/places.ts";
import { cleanup } from "../src/services/cleanup.ts";
import { executeRun, type RunDeps } from "../src/services/runs.ts";
import { searchResults } from "../src/services/search-results.ts";
import { createWant, restoreWant, wantMatches } from "../src/services/wants.ts";
import { T0, testDb } from "./helpers/db.ts";
import { TEST_ENV } from "./helpers/fake-http.ts";
import { type FakeSource, fakeSource, item, owner, page } from "./helpers/fake-source.ts";

const AUSTIN = findPlaces("Austin, TX")[0] as Place;
const DAY = 24 * 3600_000;
const later = (days: number) => new Date(Date.parse(T0) + days * DAY);

let db: Database;
let me: number;
let friend: number;
let fb: FakeSource;
let deps: RunDeps;
let clock = later(0);

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  fb = fakeSource("facebook");
  clock = later(0);
  deps = {
    db,
    sources: [fb],
    contextFor: () => ({
      http: { request: () => Promise.reject(new Error("no network")) },
      env: TEST_ENV,
    }),
    owner: owner(),
    now: () => clock,
    availabilityPass: false,
  };
  setHome(db, me, AUSTIN, 30, T0);
  setHome(db, friend, AUSTIN, 30, T0);
});

const newSearch = (userId = me, query = "garmin fenix") =>
  insertSearch(db, {
    userId,
    kind: "saved",
    name: query,
    query,
    createdBy: "user",
    createdAt: clock.toISOString(),
  });

const run = (searchId: number, userId = me, trigger: "ui" | "schedule" = "ui") =>
  executeRun(deps, { userId, searchId, trigger });

const listingId = (sourceId: string) =>
  db
    .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
    .get(sourceId)?.id as number;

const count = (sql: string) => db.query<{ n: number }, []>(sql).get()?.n ?? 0;

describe("prices belong to the listing", () => {
  test("deleting one search keeps the prices another search shows", async () => {
    const mine = newSearch(me);
    const theirs = newSearch(friend);
    fb.script = [page(item("a", 54.99)), page(item("a", 54.99))];
    await run(mine, me);
    await run(theirs, friend);
    deleteSearchRow(db, me, mine);
    const r = searchResults(db, friend, theirs).listings;
    expect(r.map((l) => l.currentPrice)).toEqual([54.99]);
    expect(listingPrices(db, listingId("a")).map((p) => p.price)).toEqual([54.99]);
  });

  test("the history gets a row when the price or shipping changes, not on every sighting", async () => {
    const s = newSearch();
    fb.script = [
      page(item("a", 300)),
      page(item("a", 300)),
      page({ ...item("a", 300), shipping: 0 }),
      page({ ...item("a", 280), shipping: 0 }),
    ];
    for (let i = 0; i < 4; i++) await run(s);
    const history = listingPrices(db, listingId("a"));
    expect(history.map((p) => [p.price, p.shipping ?? null])).toEqual([
      [300, null],
      [300, 0],
      [280, 0],
    ]);
    expect(searchResults(db, me, s).listings[0]).toMatchObject({
      currentPrice: 280,
      firstPrice: 300,
      firstSeq: 1,
      lastSeq: 4,
      droppedThisRun: true,
    });
  });

  test("the run-id counter never goes back, even when the newest runs are deleted", async () => {
    const a = newSearch();
    const b = newSearch(me, "garmin epix");
    fb.script = [page(item("a", 1)), page(item("b", 1))];
    await run(a);
    await run(b);
    const newest = newestRunId(db);
    deleteSearchRow(db, me, b);
    expect(newestRunId(db)).toBe(newest);
  });
});

describe("the daily cleanup", () => {
  test("links not seen for 30 days lapse, and listings nothing needs go with their history", async () => {
    const s = newSearch();
    fb.script = [page(item("a", 100), item("b", 100))];
    await run(s);
    // Days later only "a" is still around.
    clock = later(20);
    fb.script = [page(item("a", 90))];
    await run(s);
    clock = later(45);
    const r = cleanup(db, clock);
    expect(r).toMatchObject({ linksLapsed: 1, listingsPruned: 1 });
    expect(searchSpans(db, s).map((x) => x.listingId)).toEqual([listingId("a")]);
    expect(listingId("b")).toBeUndefined();
    expect(count("SELECT COUNT(*) AS n FROM listing_prices")).toBe(2);
  });

  test("a saved or compared listing stays while it's been seen in the last 30 days", async () => {
    const s = newSearch();
    fb.script = [page(item("a", 100), item("b", 100))];
    await run(s);
    setMark(db, me, listingId("a"), { verdict: "saved", by: "user", at: T0 });
    deleteSearchRow(db, me, s);
    clock = later(10);
    expect(cleanup(db, clock).listingsPruned).toBe(1);
    expect(listingId("a")).toBeDefined();
    clock = later(31);
    expect(cleanup(db, clock).listingsPruned).toBe(1);
    expect(listingId("a")).toBeUndefined();
  });

  test("runs older than 30 days go, but each search keeps its newest", async () => {
    const s = newSearch();
    fb.script = [page(item("a", 1)), page(item("a", 1)), page(item("a", 1))];
    await run(s);
    await run(s);
    clock = later(40);
    await run(s);
    clock = later(80);
    expect(cleanup(db, clock).runsPruned).toBe(2);
    expect(count("SELECT COUNT(*) AS n FROM runs")).toBe(1);
    expect(searchResults(db, me, s).latestRun?.seq).toBe(3);
  });

  test("a saved search unused for 90 days is archived and lets go of its links; scheduled runs don't count", async () => {
    const s = newSearch();
    fb.script = [page(item("a", 1)), page(item("a", 1))];
    await run(s);
    clock = later(60);
    await run(s, me, "schedule");
    clock = later(91);
    const r = cleanup(db, clock);
    expect(r.searchesArchived).toBe(1);
    expect(getSearch(db, me, s)?.archived_at).toBe(clock.toISOString());
    expect(searchSpans(db, s)).toEqual([]);
  });

  test("a run you start counts as a use; a busy search is left for another day", async () => {
    const s = newSearch();
    fb.script = [page(item("a", 1)), page(item("a", 1))];
    await run(s);
    clock = later(60);
    await run(s, me, "ui");
    clock = later(91);
    expect(cleanup(db, clock).searchesArchived).toBe(0);
    clock = later(200);
    expect(cleanup(db, clock, () => true).searchesArchived).toBe(0);
    expect(cleanup(db, clock).searchesArchived).toBe(1);
  });
});

describe("marks", () => {
  test("a mark with everything cleared is gone, not listed as marked", async () => {
    const s = newSearch();
    fb.script = [page(item("a", 100))];
    await run(s);
    const id = listingId("a");
    setMark(db, me, id, { verdict: "saved", targetPrice: 80, by: "user", at: T0 });
    setMark(db, me, id, { verdict: null, by: "user", at: T0 });
    expect(listMarks(db, me).map((m) => m.listingId)).toEqual([id]);
    setMark(db, me, id, { targetPrice: null, by: "user", at: T0 });
    expect(listMarks(db, me)).toEqual([]);
  });
});

describe("archived wants", () => {
  test("archived with a snapshot; its searches go; restore rebuilds them", async () => {
    const w = createWant(
      db,
      me,
      { spec: "garmin fenix words", createdBy: "user" },
      clock.toISOString(),
    );
    fb.script = [page(item("a", 200, "Garmin Fenix words 200")), page(item("b", 150))];
    await run(w.searchIds[0] as number);
    clock = later(91);
    expect(cleanup(db, clock).wantsArchived).toBe(1);
    const archived = getWant(db, me, w.wantId);
    expect(archived).toMatchObject({ status: "archived", archivedAt: clock.toISOString() });
    expect(archived?.snapshot).toMatchObject({ likely: 1, matches: 0 });
    expect(count("SELECT COUNT(*) AS n FROM searches WHERE want_id IS NOT NULL")).toBe(0);

    const r = restoreWant(db, me, w.wantId, clock.toISOString());
    expect(r.want).toMatchObject({ status: "active", archivedAt: null, snapshot: null });
    expect(r.searchIds.length).toBeGreaterThan(0);
    expect(r.want.lastUsedAt).toBe(clock.toISOString());
  });
});

describe("the radius on a local site", () => {
  test("earlier finds now outside the radius leave the search; each find has its distance", async () => {
    fb.local = true;
    const s = insertSearch(db, {
      userId: me,
      kind: "saved",
      name: "fenix",
      query: "garmin fenix",
      // A wide radius first, then the user's own 30 miles.
      paramsJson: JSON.stringify({ sources: { facebook: { radiusMiles: 300 } } }),
      createdBy: "user",
      createdAt: T0,
    });
    const at = (id: string, location: string | null) => ({ ...item(id, 200), location });
    fb.script = [
      page(at("near", "Round Rock, TX"), at("far", "Dallas, TX"), at("where", "north of town")),
      page(at("near", "Round Rock, TX")),
    ];
    await run(s);
    expect(searchSpans(db, s)).toHaveLength(3);
    db.run("UPDATE searches SET params_json = '{}' WHERE id = ?", [s]);
    const r = await run(s);
    expect(r.sources[0]?.outsideRadius).toBe(1);
    const left = searchResults(db, me, s)
      .listings.map((l) => l.sourceListingId)
      .sort();
    expect(left).toEqual(["near", "where"]);
    const d = db
      .query<{ d: number | null }, [number, number]>(
        "SELECT distance_miles AS d FROM search_listings WHERE search_id = ? AND listing_id = ?",
      )
      .get(s, listingId("near"))?.d;
    expect(d).toBeGreaterThan(10);
    expect(d).toBeLessThan(25);
  });

  test("a find the run drops that the search had before counts once", async () => {
    fb.local = true;
    const s = insertSearch(db, {
      userId: me,
      kind: "saved",
      name: "fenix",
      query: "garmin fenix",
      paramsJson: JSON.stringify({ sources: { facebook: { radiusMiles: 300 } } }),
      createdBy: "user",
      createdAt: T0,
    });
    const at = (id: string, location: string) => ({ ...item(id, 200), location });
    fb.script = [
      page(at("near", "Round Rock, TX"), at("far", "Dallas, TX")),
      page(at("near", "Round Rock, TX"), at("far", "Dallas, TX")),
    ];
    await run(s);
    db.run("UPDATE searches SET params_json = '{}' WHERE id = ?", [s]);
    const r = await run(s);
    expect(r.sources[0]).toMatchObject({ fetched: 2, kept: 1, outsideRadius: 1 });
  });

  test("a site whose settings ask for everything keeps listings however far", async () => {
    // Craigslist's "within my radius" off ("any"): the whole region, with distances.
    fb.local = true;
    fb.keepsBeyondRadius = (o) => o.flavor === "any";
    const at = (id: string, location: string) => ({ ...item(id, 200), location });
    const search = (flavor: string) =>
      insertSearch(db, {
        userId: me,
        kind: "saved",
        name: flavor,
        query: "garmin fenix",
        paramsJson: JSON.stringify({ sources: { facebook: { options: { flavor } } } }),
        createdBy: "user",
        createdAt: T0,
      });
    fb.script = [
      page(at("near", "Round Rock, TX"), at("far", "Dallas, TX")),
      page(at("near", "Round Rock, TX"), at("far", "Dallas, TX")),
    ];
    const any = search("any");
    expect((await run(any)).sources[0]).toMatchObject({ kept: 2, outsideRadius: 0 });
    const d = db
      .query<{ d: number | null }, [number, number]>(
        "SELECT distance_miles AS d FROM search_listings WHERE search_id = ? AND listing_id = ?",
      )
      .get(any, listingId("far"))?.d;
    expect(d).toBeGreaterThan(150);
    const within = search("plain");
    expect((await run(within)).sources[0]).toMatchObject({ kept: 1, outsideRadius: 1 });
  });

  test("a want keeps far Craigslist listings only when its settings ask for the whole region", () => {
    const w = createWant(db, me, { spec: "garmin fenix words", createdBy: "user" }, T0);
    const far = upsertListing(
      db,
      {
        source: "craigslist",
        sourceListingId: "cl-far",
        url: "https://example.test/cl-far",
        title: "Garmin Fenix words",
        imageUrl: null,
        location: "Dallas, TX",
        condition: "used",
        seller: null,
        mpn: null,
        category: null,
        rawJson: null,
      },
      T0,
    );
    const shown = () => wantMatches(db, me, w.wantId).some((m) => m.listingId === far);
    setUserSourceLayer(db, me, "craigslist", { options: { withinRadius: true } }, T0);
    expect(shown()).toBe(false);
    setUserSourceLayer(db, me, "craigslist", { options: { withinRadius: false } }, T0);
    expect(shown()).toBe(true);
  });

  test("a want leaves out what a wider search found beyond its own radius", async () => {
    fb.local = true;
    const w = createWant(db, me, { spec: "garmin fenix words", createdBy: "user" }, T0);
    const wide = insertSearch(db, {
      userId: me,
      kind: "saved",
      name: "wide",
      query: "garmin fenix",
      paramsJson: JSON.stringify({ sources: { facebook: { radiusMiles: 300 } } }),
      createdBy: "user",
      createdAt: T0,
    });
    const at = (id: string, location: string) => ({
      ...item(id, 200, "Garmin Fenix words"),
      location,
    });
    fb.script = [
      page(at("near", "Round Rock, TX"), at("far", "Dallas, TX"), at("where", "uptown")),
    ];
    await run(wide);
    const ids = wantMatches(db, me, w.wantId).map((m) => m.listingId);
    expect(ids.sort()).toEqual([listingId("near"), listingId("where")].sort());
  });
});
