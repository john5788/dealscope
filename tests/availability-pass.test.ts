// SPDX-License-Identifier: AGPL-3.0-or-later
// The availability pass after each run, checks on demand, and pre-warming (design §5.2, §12).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { listChanges } from "../src/db/repo/changes.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { giveFeedbackAndCheck } from "../src/services/feedback.ts";
import { executeRun, type RunDeps } from "../src/services/runs.ts";
import { searchResults } from "../src/services/search-results.ts";
import type { Availability, ListingRef } from "../src/sources/types.ts";
import { T0, testDb } from "./helpers/db.ts";
import { type FakeSource, fakeDeps, fakeSource, item, owner, page } from "./helpers/fake-source.ts";

let db: Database;
let me: number;
let friend: number;
let cl: FakeSource;
let checked: string[];
let verdicts: Map<string, Availability | Error>;

beforeEach(() => {
  ({ db, owner: me, friend } = testDb());
  cl = fakeSource("craigslist");
  checked = [];
  verdicts = new Map();
  cl.capabilities = new Set(["search", "availability"]);
  cl.check = async (ref: ListingRef) => {
    checked.push(ref.sourceListingId);
    const v = verdicts.get(ref.sourceListingId) ?? { result: "live", detail: "page found" };
    if (v instanceof Error) throw v;
    return v;
  };
});

const search = (userId = me) =>
  insertSearch(db, {
    userId,
    kind: "saved",
    name: "garmin",
    query: "garmin",
    createdBy: "user",
    createdAt: T0,
  });
const ids = (...names: string[]) => names.map((n) => item(n, 100, `Garmin Fenix ${n}`));
const run = (s: number, extra: Partial<RunDeps> = {}, userId = me) =>
  executeRun(fakeDeps(db, [cl], extra), { userId, searchId: s, trigger: "ui" });
const states = (s: number, userId = me) =>
  Object.fromEntries(searchResults(db, userId, s).listings.map((l) => [l.sourceListingId, l]));
const listingId = (sourceId: string) =>
  db
    .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
    .get(sourceId)?.id ?? -1;

describe("the pass after a run", () => {
  test("behind an answer it waits until the runs are done, and for a site with room", async () => {
    const s = search();
    cl.script = [page(...ids("a", "b")), page(...ids("a")), page(...ids("a"))];
    await run(s);
    const left: (() => Promise<unknown>)[] = [];
    let room = false;
    const behind = () =>
      executeRun(fakeDeps(db, [cl], { later: (work) => left.push(work), hasRoom: () => room }), {
        userId: me,
        searchId: s,
        trigger: "agent",
        background: true,
      });
    await behind();
    expect(checked).toEqual([]);
    await left.shift()?.();
    expect(checked).toEqual([]); // the site has had its share
    room = true;
    await behind();
    await left.shift()?.();
    expect(checked).toEqual(["b"]);
  });

  test("checks this search's missing listings: live stays missing (still up), gone is gone, unknown is neither", async () => {
    const s = search();
    cl.script = [page(...ids("a", "b", "c", "d")), page(...ids("a"))];
    await run(s);
    expect(checked).toEqual([]); // nothing missing yet
    verdicts.set("c", { result: "gone", detail: "deleted" });
    verdicts.set("d", new Error("timeout"));
    const r = await run(s);
    expect(r.availability).toEqual({ checked: 3, live: 1, gone: 1, unknown: 1 });
    expect(checked).toEqual(["b", "c", "d"]);
    const st = states(s);
    expect(st.b).toMatchObject({ missing: true, stillUp: true, gone: false });
    expect(st.c).toMatchObject({ missing: false, gone: true });
    expect(st.d).toMatchObject({ missing: true, stillUp: false, gone: false });
    expect(
      listChanges(db, me)
        .filter((c) => c.kind === "gone")
        .map((c) => c.listingId),
    ).toEqual([listingId("c")]);
  });

  test("gone is gone everywhere: a friend's search shows it too, and it isn't checked again", async () => {
    const mine = search();
    const theirs = search(friend);
    cl.script = [page(...ids("a", "b")), page(...ids("a", "b")), page(...ids("a"))];
    await run(mine);
    await run(theirs, {}, friend);
    verdicts.set("b", { result: "gone", detail: "deleted" });
    await run(mine);
    expect(states(theirs, friend).b?.gone).toBe(true);
    checked = [];
    cl.script = [page(...ids("a"))];
    await run(mine);
    expect(checked).toEqual([]);
  });

  test("at most ten, oldest-seen first, skipping hidden ones", async () => {
    const s = search();
    const names = Array.from({ length: 13 }, (_, i) => `n${String(i).padStart(2, "0")}`);
    // n00–n05 last seen in run 1; n06–n12 last seen in run 2; run 3 sees none of them.
    cl.script = [
      page(...ids(...names.slice(0, 6))),
      page(...ids(...names.slice(6))),
      page(...ids("x")),
    ];
    await run(s, { availabilityPass: false });
    await run(s, { availabilityPass: false });
    db.run(
      "INSERT INTO search_hides (search_id, listing_id, hidden_at, by) VALUES (?, ?, ?, 'user')",
      [s, listingId("n01"), T0],
    );
    const r = await run(s);
    expect(r.availability.checked).toBe(10);
    expect(checked).toEqual(["n00", "n02", "n03", "n04", "n05", "n06", "n07", "n08", "n09", "n10"]);
  });

  test("sources that can't check, or that the owner turned off, are skipped", async () => {
    const s = search();
    cl.script = [page(...ids("a", "b")), page(...ids("a"))];
    await run(s);
    const r = await run(s, { owner: owner({ craigslist: { enabled: false } }) });
    // Turned off, the source wasn't searched (so nothing is missing) and nothing was checked.
    expect(r.availability.checked).toBe(0);
    const noCheck = fakeSource("craigslist");
    noCheck.script = [page(...ids("a"))];
    const r2 = await executeRun(fakeDeps(db, [noCheck]), {
      userId: me,
      searchId: s,
      trigger: "ui",
    });
    expect(r2.availability.checked).toBe(0);
  });

  test("a failed run checks nothing", async () => {
    const s = search();
    cl.script = [page(...ids("a", "b")), new Error("down")];
    await run(s);
    const r = await run(s);
    expect(r.status).toBe("failed");
    expect(checked).toEqual([]);
  });
});

describe("checks on demand and pre-warming", () => {
  test("'already sold' feedback checks the listing right away", async () => {
    const s = search();
    cl.script = [page(...ids("a"))];
    await run(s);
    verdicts.set("a", { result: "gone", detail: "deleted" });
    const r = await giveFeedbackAndCheck(
      { db, sources: [cl], contextFor: fakeDeps(db, [cl]).contextFor },
      me,
      { listingId: listingId("a"), reasons: ["sold"], by: "user" },
      T0,
    );
    expect(r.check).toEqual({ checked: 1, live: 0, gone: 1, unknown: 0 });
    expect(states(s).a?.gone).toBe(true);
  });

  test("new listings' thumbnails are handed over for pre-warming", async () => {
    const s = search();
    const withImage = (n: string) => ({
      ...item(n, 100),
      imageUrl: `https://images.craigslist.org/${n}.jpg`,
    });
    cl.script = [page(withImage("a"), item("b", 100)), page(withImage("a"), withImage("c"))];
    const got: string[][] = [];
    await run(s, { prewarmImages: (urls) => got.push(urls) });
    await run(s, { prewarmImages: (urls) => got.push(urls) });
    expect(got).toEqual([
      ["https://images.craigslist.org/a.jpg"],
      ["https://images.craigslist.org/c.jpg"],
    ]);
  });
});
