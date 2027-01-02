// SPDX-License-Identifier: AGPL-3.0-or-later
// The run executor (design §12, §16 "Runs") against fake sources that return scripted pages and
// errors. No network.

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { listChanges } from "../src/db/repo/changes.ts";
import { setMark } from "../src/db/repo/marks.ts";
import { failInterruptedRuns, getRun, RunInProgressError, startRun } from "../src/db/repo/runs.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { setDefaultMaxPages, setHome, setUserSourceLayer } from "../src/db/repo/settings.ts";
import { getSourceHealth } from "../src/db/repo/source-health.ts";
import { findPlaces, type Place } from "../src/domain/places.ts";
import { checkWithSource, recordAvailabilityCheck } from "../src/services/availability.ts";
import { executeRun, type RunDeps, SearchNotFoundError } from "../src/services/runs.ts";
import { searchResults } from "../src/services/search-results.ts";
import {
  type Source,
  SourceBlocked,
  SourceError,
  SourceNotConfigured,
  type SourcePage,
} from "../src/sources/types.ts";
import { frozenClock, T0, testDb } from "./helpers/db.ts";
import { TEST_ENV } from "./helpers/fake-http.ts";
import { type FakeSource, fakeSource, item, owner, page } from "./helpers/fake-source.ts";

const AUSTIN = findPlaces("Austin, TX")[0] as Place;

let db: Database;
let me: number;
let friend: number;
let fb: FakeSource;
let cl: FakeSource;
let deps: RunDeps;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  fb = fakeSource("facebook");
  cl = fakeSource("craigslist");
  deps = {
    db,
    sources: [fb, cl],
    contextFor: () => ({
      http: { request: () => Promise.reject(new Error("no network")) },
      env: TEST_ENV,
    }),
    owner: owner(),
    now: frozenClock(),
  };
  setHome(db, me, AUSTIN, 30, T0);
});

const newSearch = (userId = me, query = "garmin fenix", params: object = {}) =>
  insertSearch(db, {
    userId,
    kind: "saved",
    name: query,
    query,
    paramsJson: JSON.stringify(params),
    createdBy: "user",
    createdAt: T0,
  });

const run = (searchId: number, userId = me) =>
  executeRun(deps, { userId, searchId, trigger: "ui" });

const states = (searchId: number, userId = me) =>
  Object.fromEntries(
    searchResults(db, userId, searchId).listings.map((l) => [
      `${l.source}:${l.sourceListingId}`,
      l,
    ]),
  );

describe("a run", () => {
  test("first run: everything is new; the run records each source's results", async () => {
    const s = newSearch();
    fb.script = [page(item("f1", 300), item("f2", 250))];
    cl.script = [page(item("c1", 200))];
    const r = await run(s);
    expect(r).toMatchObject({ seq: 1, status: "ok", observed: 3, changes: 3 });
    expect(r.sources.map((x) => [x.source, x.status, x.complete, x.kept])).toEqual([
      ["facebook", "ok", true, 2],
      ["craigslist", "ok", true, 1],
    ]);
    const st = states(s);
    expect(Object.keys(st).sort()).toEqual(["craigslist:c1", "facebook:f1", "facebook:f2"]);
    expect(Object.values(st).every((l) => l.new && l.seen && !l.missing)).toBe(true);
    expect(listChanges(db, me).map((c) => c.kind)).toEqual(["new", "new", "new"]);
    expect(getRun(db, r.runId)?.status).toBe("ok");
  });

  test("second run in the same second: new, missing and price changes by seq", async () => {
    const s = newSearch();
    fb.script = [page(item("f1", 300), item("f2", 250))];
    cl.script = [page(item("c1", 200))];
    await run(s);
    fb.script = [page(item("f1", 280), item("f3", 100))];
    cl.script = [page(item("c1", 220))];
    const r = await run(s);
    expect(r.seq).toBe(2);
    const st = states(s);
    expect(st["facebook:f1"]).toMatchObject({
      new: false,
      seen: true,
      currentPrice: 280,
      droppedThisRun: true,
    });
    expect(st["facebook:f2"]).toMatchObject({
      new: false,
      seen: false,
      missing: true,
      currentPrice: 250,
    });
    expect(st["facebook:f3"]).toMatchObject({ new: true, seen: true });
    expect(st["craigslist:c1"]).toMatchObject({
      droppedThisRun: false,
      currentPrice: 220,
      firstPrice: 200,
    });
    const changes = listChanges(db, me).filter((c) => c.runId === r.runId);
    expect(changes.map((c) => [c.kind, c.oldValue, c.newValue])).toEqual([
      ["price_drop", 300, 280],
      ["new", null, 100],
      ["price_rise", 200, 220],
    ]);
  });

  test("a third run with no changes writes no changes", async () => {
    const s = newSearch();
    fb.script = [page(item("f1", 300))];
    await run(s);
    fb.script = [page(item("f1", 300))];
    expect((await run(s)).changes).toBe(0);
  });

  test("someone else's search can't be run or read", async () => {
    const s = newSearch(friend);
    await expect(run(s, me)).rejects.toBeInstanceOf(SearchNotFoundError);
    expect(() => searchResults(db, me, s)).toThrow(SearchNotFoundError);
  });
});

describe("paging, dedupe and filters", () => {
  test("follows cursors up to the page limit; duplicates across pages count once", async () => {
    const s = newSearch();
    fb.script = [
      { listings: [item("f1", 1), item("f2", 2)], nextCursor: "p2" },
      { listings: [item("f2", 2), item("f3", 3)], nextCursor: "p3" },
      { listings: [item("f4", 4)], nextCursor: "p4" },
      { listings: [item("f5", 5)] },
    ];
    const r = await run(s);
    expect(fb.queries.map((q) => q.cursor)).toEqual([undefined, "p2", "p3"]);
    expect(r.sources[0]).toMatchObject({
      pages: 3,
      fetched: 5,
      duplicates: 1,
      kept: 4,
      complete: true,
    });
  });

  test("the owner's page limit wins over the user's", async () => {
    deps.owner = owner({ facebook: { maxPages: 1 } });
    setDefaultMaxPages(db, me, 3, T0);
    const s = newSearch();
    fb.script = [{ listings: [item("f1", 1)], nextCursor: "p2" }];
    const r = await run(s);
    expect(fb.queries).toHaveLength(1);
    expect(r.sources[0]?.notes).toContain("pages limited to 1 by the owner");
  });

  test("operators: sources get positive terms; titles are filtered after, and counted", async () => {
    const s = newSearch(me, 'garmin fenix -band +"fenix 8"');
    fb.script = [
      page(
        item("f1", 1, "Garmin Fenix 8 51mm"),
        item("f2", 2, "Garmin Fenix 8 band"),
        item("f3", 3, "Garmin Fenix 7"),
      ),
    ];
    const r = await run(s);
    expect(fb.queries[0]?.text).toBe("garmin fenix fenix 8");
    expect(r.sources[0]).toMatchObject({ fetched: 3, filteredByQuery: 2, kept: 1 });
    expect(Object.keys(states(s))).toEqual(["facebook:f1"]);
  });

  test("price range: sent to sources and applied after; a listing without a price is kept", async () => {
    const s = newSearch(me, "garmin fenix", { priceMin: 100, priceMax: 400 });
    fb.script = [page(item("f1", 50), item("f2", 200), item("f3", 500), item("f4", null))];
    const r = await run(s);
    expect(fb.queries[0]).toMatchObject({ priceMin: 100, priceMax: 400 });
    expect(r.sources[0]).toMatchObject({ outsidePriceRange: 2, kept: 2 });
    expect(Object.keys(states(s)).sort()).toEqual(["facebook:f2", "facebook:f4"]);
  });

  test("a page with nothing within the radius doesn't end the search: later ones may have some", async () => {
    fb.local = true;
    const s = newSearch();
    const at = (id: string, location: string) => ({ ...item(id, 200), location });
    const next = (p: ReturnType<typeof page>) => ({ ...p, nextCursor: "more" });
    fb.script = [
      next(page(at("f1", "Round Rock, TX"), at("f2", "Dallas, TX"))),
      next(page(at("f3", "Dallas, TX"), at("f4", "Houston, TX"))),
      next(page(at("f5", "Round Rock, TX"))),
    ];
    const r = await run(s);
    expect(r.sources[0]).toMatchObject({ pages: 3, outsideRadius: 3, kept: 2, complete: true });
  });

  test("a local site's listings beyond the radius are dropped; places it can't find are kept", async () => {
    fb.local = true;
    const s = newSearch();
    const at = (id: string, location: string | null) => ({ ...item(id, 200), location });
    fb.script = [
      page(
        at("f1", "Round Rock, TX"),
        at("f2", "Dallas, TX"),
        at("f3", "Houston, Texas"),
        at("f4", "north of town"),
        at("f5", null),
      ),
    ];
    const r = await run(s);
    expect(r.sources[0]).toMatchObject({ outsideRadius: 2, kept: 3 });
    expect(Object.keys(states(s)).sort()).toEqual(["facebook:f1", "facebook:f4", "facebook:f5"]);
  });
});

describe("settings", () => {
  test("home, the user's per-source defaults and the search's overrides are merged and recorded", async () => {
    setUserSourceLayer(db, me, "facebook", { options: { flavor: "spicy" } }, T0);
    setDefaultMaxPages(db, me, 2, T0);
    setUserSourceLayer(db, friend, "facebook", { options: { flavor: "friend" } }, T0);
    const s = newSearch(me, "garmin fenix", {
      condition: "used",
      sources: { facebook: { options: { tags: ["x"] } } },
    });
    const r = await run(s);
    expect(fb.queries[0]).toMatchObject({
      condition: "used",
      location: { label: AUSTIN.label, radiusMiles: 30 },
      settings: { flavor: "spicy", tags: ["x"] },
    });
    expect(cl.queries[0]).toMatchObject({
      location: { radiusMiles: 30 },
      settings: { flavor: "plain" },
    });
    expect(r.sources[0]?.settings).toEqual({
      location: AUSTIN.label,
      radiusMiles: 30,
      condition: "used",
      maxPages: 2,
      options: { flavor: "spicy", tags: ["x"] },
    });
  });

  test("a source turned off by the user or the owner isn't called", async () => {
    setUserSourceLayer(db, me, "facebook", { enabled: false }, T0);
    deps.owner = owner({ craigslist: { enabled: false } });
    fb.script = [page(item("f1", 1))];
    const r = await run(newSearch());
    expect(fb.queries).toHaveLength(0);
    expect(cl.queries).toHaveLength(0);
    expect(r.sources.map((x) => x.status)).toEqual(["disabled", "disabled"]);
    expect(r.status).toBe("failed");
  });

  test("invalid stored options are reported for that source only", async () => {
    setUserSourceLayer(db, me, "facebook", { options: { nope: 1 } }, T0);
    cl.script = [page(item("c1", 1))];
    const r = await run(newSearch());
    expect(r.status).toBe("ok");
    expect(r.sources[0]).toMatchObject({ status: "not_configured" });
    expect(r.sources[0]?.error).toContain("invalid facebook settings");
  });
});

describe("failures are isolated", () => {
  test("one source fails: the run is partial, health is recorded, its listings are unchecked", async () => {
    const s = newSearch();
    fb.script = [page(item("f1", 1))];
    cl.script = [page(item("c1", 1))];
    await run(s);
    fb.script = [new SourceError("facebook: HTTP 500")];
    cl.script = [page()];
    const r = await run(s);
    expect(r.status).toBe("partial");
    expect(r.sources[0]).toMatchObject({
      status: "error",
      complete: false,
      error: "facebook: HTTP 500",
    });
    expect(getSourceHealth(db, "facebook")).toMatchObject({
      status: "degraded",
      consecutive_failures: 1,
      last_error: "facebook: HTTP 500",
    });
    expect(getSourceHealth(db, "craigslist")).toMatchObject({
      status: "ok",
      consecutive_failures: 0,
    });
    const st = states(s);
    expect(st["facebook:f1"]).toMatchObject({ unchecked: true, missing: false });
    expect(st["craigslist:c1"]).toMatchObject({ unchecked: false, missing: true });
  });

  test("a failure after some pages keeps what came back, but the source isn't complete", async () => {
    const s = newSearch();
    fb.script = [{ listings: [item("f1", 1)], nextCursor: "p2" }, new SourceError("boom")];
    const r = await run(s);
    expect(r.status).toBe("partial");
    expect(r.sources[0]).toMatchObject({ pages: 1, kept: 1, complete: false });
    expect(states(s)["facebook:f1"]).toMatchObject({ seen: true, new: true });
  });

  test("a site fails partway: the others finish, and what it didn't get to isn't missing or gone", async () => {
    const s = newSearch();
    fb.script = [{ listings: [item("f1", 300)], nextCursor: "p2" }, page(item("f2", 310))];
    cl.script = [page(item("c1", 320), item("c2", 330))];
    await run(s);
    const secondRun = async (facebook: FakeSource["script"]) => {
      fb.script = facebook;
      cl.script = [page(item("c1", 290), item("c3", 340))];
      return run(s);
    };
    const r = await secondRun([
      { listings: [item("f1", 280), item("f3", 350)], nextCursor: "p2" },
      new SourceError("facebook: HTTP 500"),
    ]);
    expect(r.status).toBe("partial");
    expect(r.sources.map((x) => [x.source, x.status, x.complete])).toEqual([
      ["facebook", "error", false],
      ["craigslist", "ok", true],
    ]);
    const st = states(s);
    // Both sites' finds are in, Facebook's first page too.
    expect(Object.keys(st).sort()).toEqual([
      "craigslist:c1",
      "craigslist:c2",
      "craigslist:c3",
      "facebook:f1",
      "facebook:f2",
      "facebook:f3",
    ]);
    expect(st["facebook:f2"]).toMatchObject({ unchecked: true, missing: false });
    expect(st["craigslist:c2"]).toMatchObject({ unchecked: false, missing: true });
    const logged = listChanges(db, me).filter((c) => c.runId === r.runId);
    expect(logged.map((c) => [c.kind, c.oldValue, c.newValue])).toContainEqual([
      "price_drop",
      300,
      280,
    ]);
    expect(logged.filter((c) => c.kind === "gone" || c.kind === "back")).toEqual([]);
    // Once its pause is over and it answers again, the one it hadn't got to is neither new nor back.
    deps.now = () => new Date(Date.parse(T0) + 24 * 3600_000);
    const again = await secondRun([page(item("f1", 280), item("f2", 310), item("f3", 350))]);
    expect(again.status).toBe("ok");
    expect(states(s)["facebook:f2"]).toMatchObject({ unchecked: false, missing: false });
    expect(listChanges(db, me).filter((c) => c.runId === again.runId)).toEqual([]);
  });

  test("blocked three runs in a row: the source is marked blocked", async () => {
    const s = newSearch();
    for (let i = 0; i < 3; i++) {
      // Each failure pauses it (1 h, doubling): the next run comes after the pause.
      deps.now = frozenClock(new Date(Date.parse(T0) + i * 24 * 3600_000).toISOString());
      fb.script = [new SourceBlocked("facebook: login wall")];
      cl.script = [page(item("c1", 1))];
      await run(s);
    }
    expect(getSourceHealth(db, "facebook")).toMatchObject({
      status: "blocked",
      consecutive_failures: 3,
    });
    expect(fb.queries).toHaveLength(3);
  });

  test("a paused source is skipped by every run, asked for or not, until a success clears it", async () => {
    const s = newSearch();
    fb.script = [new SourceError("HTTP 429")];
    cl.script = [page(item("c1", 1))];
    await run(s);
    fb.script = [page(item("f1", 1))];
    cl.script = [page(item("c1", 1))];
    const again = await run(s);
    expect(fb.queries).toHaveLength(1);
    expect(again.sources.find((r) => r.source === "facebook")).toMatchObject({
      status: "skipped",
      error: expect.stringContaining("paused until"),
    });
    // After the pause, it's tried again; a success clears the record.
    deps.now = frozenClock(new Date(Date.parse(T0) + 3600_000 + 1000).toISOString());
    cl.script = [page(item("c1", 1))];
    await run(s);
    expect(fb.queries).toHaveLength(2);
    expect(getSourceHealth(db, "facebook")).toMatchObject({ consecutive_failures: 0 });
  });

  test("every source fails: the run failed, writes nothing, and the latest run stays the last good one", async () => {
    const s = newSearch();
    fb.script = [page(item("f1", 1))];
    await run(s);
    fb.script = [new SourceError("down")];
    cl.script = [new SourceBlocked("blocked")];
    const r = await run(s);
    expect(r).toMatchObject({ status: "failed", observed: 0 });
    expect(r.error).toContain("no source could search");
    const res = searchResults(db, me, s);
    expect(res.latestRun?.seq).toBe(1);
    expect(res.listings[0]).toMatchObject({ seen: true, new: true });
    expect(getSourceHealth(db, "craigslist")?.consecutive_failures).toBe(1);
  });

  test("a source that isn't set up is skipped without hurting the run or its health", async () => {
    fb.script = [new SourceNotConfigured("facebook: set a search location")];
    cl.script = [page(item("c1", 1))];
    const r = await run(newSearch());
    expect(r.status).toBe("ok");
    expect(r.sources[0]).toMatchObject({
      status: "not_configured",
      error: "facebook: set a search location",
    });
    expect(getSourceHealth(db, "facebook")).toBeNull();
  });

  test("a bug fails the run and surfaces the error", async () => {
    const s = newSearch();
    deps.contextFor = () => {
      throw new TypeError("bug");
    };
    await expect(run(s)).rejects.toThrow("bug");
    expect(getRun(db, 1)).toMatchObject({ status: "failed" });
  });
});

describe("one run per search at a time", () => {
  test("a second run while one is going is refused", async () => {
    const s = newSearch();
    let release: (p: SourcePage) => void = () => {};
    fb.script = [() => new Promise<SourcePage>((r) => (release = r))];
    const first = run(s);
    await expect(run(s)).rejects.toBeInstanceOf(RunInProgressError);
    release(page(item("f1", 1)));
    expect((await first).status).toBe("ok");
    expect((await run(s)).seq).toBe(2);
  });

  test("runs left running by a crash are failed at startup", () => {
    const s = newSearch();
    startRun(db, s, "ui", T0);
    expect(failInterruptedRuns(db, T0)).toBe(1);
    expect(startRun(db, s, "ui", T0).seq).toBe(2);
  });
});

describe("change log", () => {
  test("price changes reach everyone following the listing; 'new' stays per search", async () => {
    const mine = newSearch(me);
    const theirs = newSearch(friend);
    fb.script = [page(item("f1", 300))];
    await run(theirs, friend);
    fb.script = [page(item("f1", 250))];
    const r = await run(mine);
    const mineNow = listChanges(db, me).filter((c) => c.runId === r.runId);
    const friendNow = listChanges(db, friend).filter((c) => c.runId === r.runId);
    // New to my search; I wasn't following it before, so the drop isn't news to me.
    expect(mineNow.map((c) => c.kind)).toEqual(["new"]);
    expect(friendNow.map((c) => [c.kind, c.searchId, c.oldValue, c.newValue])).toEqual([
      ["price_drop", theirs, 300, 250],
    ]);
    // My friend's search now shows the newer price from my run.
    expect(states(theirs, friend)["facebook:f1"]).toMatchObject({
      currentPrice: 250,
      priceDropOverall: true,
    });
  });

  test("target met is written once, when the price crosses the target", async () => {
    const s = newSearch();
    fb.script = [page(item("f1", 700))];
    await run(s);
    const id = searchResults(db, me, s).listings[0]?.listingId as number;
    setMark(db, me, id, { targetPrice: 600, by: "user", at: T0 });
    fb.script = [page(item("f1", 590))];
    await run(s);
    fb.script = [page(item("f1", 580))];
    await run(s);
    expect(
      listChanges(db, me)
        .filter((c) => c.kind === "target_met")
        .map((c) => c.newValue),
    ).toEqual([590]);
    expect(states(s)["facebook:f1"]).toMatchObject({ targetPrice: 600, targetMet: true });
  });

  test("a passed listing's mark doesn't make a follower; a saved one does", async () => {
    const s = newSearch();
    fb.script = [page(item("f1", 700))];
    await run(s);
    const id = searchResults(db, me, s).listings[0]?.listingId as number;
    setMark(db, friend, id, { verdict: "saved", by: "user", at: T0 });
    fb.script = [page(item("f1", 650))];
    await run(s);
    expect(listChanges(db, friend).map((c) => [c.kind, c.searchId])).toEqual([
      ["price_drop", null],
    ]);
    setMark(db, friend, id, { verdict: "passed", by: "user", at: T0 });
    fb.script = [page(item("f1", 600))];
    await run(s);
    expect(listChanges(db, friend)).toHaveLength(1);
  });

  test("gone: written when a check confirms it, to every follower; back when it reappears", async () => {
    const s = newSearch();
    const theirs = newSearch(friend);
    fb.script = [page(item("f1", 300))];
    await run(s);
    fb.script = [page(item("f1", 300))];
    await run(theirs, friend);
    fb.script = [page()];
    await run(s);
    const id = searchResults(db, me, s).listings[0]?.listingId as number;
    expect(states(s)["facebook:f1"]).toMatchObject({ missing: true, gone: false });

    expect(
      recordAvailabilityCheck(db, id, { result: "unknown", detail: "timeout" }, "page", T0)
        .becameGone,
    ).toBe(false);
    expect(
      recordAvailabilityCheck(db, id, { result: "gone", detail: "404" }, "page", T0).becameGone,
    ).toBe(true);
    expect(
      recordAvailabilityCheck(db, id, { result: "gone", detail: "404" }, "page", T0).becameGone,
    ).toBe(false);
    expect(states(s)["facebook:f1"]).toMatchObject({ missing: false, gone: true });
    expect(listChanges(db, me).filter((c) => c.kind === "gone")).toHaveLength(1);
    expect(
      listChanges(db, friend)
        .filter((c) => c.kind === "gone")
        .map((c) => c.searchId),
    ).toEqual([theirs]);

    fb.script = [page(item("f1", 280))];
    const r = await run(s);
    expect(states(s)["facebook:f1"]).toMatchObject({ gone: false, seen: true });
    const back = (u: number) =>
      listChanges(db, u)
        .filter((c) => c.runId === r.runId)
        .map((c) => c.kind);
    expect(back(me).sort()).toEqual(["back", "price_drop"]);
    expect(back(friend).sort()).toEqual(["back", "price_drop"]);
  });

  test("a check that throws is unknown, never gone", async () => {
    const src: Source<unknown> = {
      ...fakeSource("craigslist"),
      check: () => Promise.reject(new SourceError("HTTP 500")),
    } as Source<unknown>;
    const ref = { sourceListingId: "c1", url: "https://example.test/c1", title: "x" };
    const ctx = deps.contextFor("craigslist");
    expect(await checkWithSource(src, ctx, ref)).toEqual({
      result: "unknown",
      detail: "check failed: HTTP 500",
    });
    const noCheck = fakeSource("offerup") as Source<unknown>;
    expect((await checkWithSource(noCheck, ctx, ref)).result).toBe("unknown");
  });
});

test("eBay rows never keep a seller, whatever a source returns", async () => {
  const eb = fakeSource("ebay");
  deps.sources = [eb];
  eb.script = [page({ ...item("e1", 10), seller: "someone" })];
  await run(newSearch());
  expect(db.query("SELECT seller FROM listings").all()).toEqual([{ seller: null }]);
});
