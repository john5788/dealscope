// SPDX-License-Identifier: AGPL-3.0-or-later
// The availability pass after each run, checks on demand, and pre-warming (design §5.2, §12).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { listChanges } from "../src/db/repo/changes.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import { addRequest } from "../src/db/repo/usage.ts";
import { giveFeedbackAndCheck } from "../src/services/feedback.ts";
import { executeRun, type RunDeps } from "../src/services/runs.ts";
import { searchResults } from "../src/services/search-results.ts";
import { actingUser, countingRequests, meterRequest } from "../src/services/usage.ts";
import type { Availability, ListingRef } from "../src/sources/types.ts";
import { T0, testDb } from "./helpers/db.ts";
import { type FakeSource, fakeDeps, fakeSource, item, owner, page } from "./helpers/fake-source.ts";
import { opsWorld } from "./helpers/ops.ts";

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
      executeRun(
        fakeDeps(db, [cl], { later: (work) => left.push(work), room: () => (room ? 1 : 0) }),
        {
          userId: me,
          searchId: s,
          trigger: "agent",
          background: true,
        },
      );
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
    expect(r.availability).toEqual({ checked: 3, live: 1, gone: 1, unknown: 1, pending: 0 });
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

  test("one found still up isn't checked again within the hour, and the rest get their turn", async () => {
    const s = search();
    const names = Array.from({ length: 13 }, (_, i) => `n${String(i).padStart(2, "0")}`);
    cl.script = [page(...ids(...names)), ...Array.from({ length: 5 }, () => page(...ids("x")))];
    verdicts.set("n01", new Error("timeout"));
    let minutes = 0;
    const go = async (at: number) => {
      minutes = at;
      checked = [];
      await run(s, { now: () => new Date(Date.parse(T0) + minutes * 60_000) });
      return checked;
    };
    expect(await go(0)).toEqual([]);
    expect(await go(1)).toEqual(names.slice(0, 10));
    // The three not checked yet, then the one whose check failed.
    expect(await go(10)).toEqual(["n10", "n11", "n12", "n01"]);
    expect(await go(30)).toEqual(["n01"]);
    // Over an hour on, the longest ago first: n10 to n12 aren't due yet.
    expect(await go(62)).toEqual([...names.slice(0, 10).filter((n) => n !== "n01"), "n01"]);
  });

  test("one seen again since its check, then missing, is checked at once", async () => {
    const s = search();
    cl.script = [
      page(...ids("a", "b")),
      page(...ids("a")),
      page(...ids("a", "b")),
      page(...ids("a")),
    ];
    for (let i = 0; i < 4; i++) await run(s);
    expect(checked).toEqual(["b", "b"]);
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

describe("checks on a site that refuses fast requests", () => {
  /** A search with five of Facebook's listings missing once it's run again, each check one request. */
  function facebookWorld(used: number) {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const fb = w.facebook;
    fb.capabilities = new Set(["search", "availability"]);
    fb.pace = { perHour: 15, perRun: (pages) => pages + 1 };
    fb.script = [page(...ids("a", "b", "c", "d", "e", "f")), page(...ids("a")), page(...ids("a"))];
    const asked: string[] = [];
    const users: number[] = [];
    let onCheck = () => {};
    fb.check = async (ref: ListingRef) => {
      addRequest(w.db, "facebook", actingUser(), T0);
      asked.push(ref.sourceListingId);
      users.push(actingUser());
      onCheck();
      return { result: "gone", detail: "deleted" };
    };
    const s = insertSearch(w.db, {
      userId: w.owner.userId,
      kind: "saved",
      name: "garmin",
      query: "garmin",
      createdBy: "user",
      createdAt: T0,
    });
    for (let i = 0; i < used; i++) addRequest(w.db, "facebook", 0, T0);
    const settled = async () => {
      await w.env.queue.idle();
      await Bun.sleep(20);
    };
    return { w, s, asked, users, settled, during: (f: () => void) => (onCheck = f) };
  }
  type Ran = { availability: { checked: number; gone: number; pending: number } };

  test("a run someone asked for answers first, and says how many it has still to check", async () => {
    const { w, s, asked, users, settled } = facebookWorld(0);
    await w.call("run_search", w.ownerAgent, { searchId: s });
    await settled();
    expect(asked).toEqual([]);
    const r = await w.call<Ran>("run_search", w.ownerAgent, { searchId: s });
    expect(r.availability).toMatchObject({ checked: 0, gone: 0, pending: 5 });
    expect(asked.length).toBeLessThan(5); // not waited for
    await settled();
    expect(asked).toEqual(["b", "c", "d", "e", "f"]);
    expect(new Set(users)).toEqual(new Set([w.owner.userId])); // counted as theirs
    const later = searchResults(w.db, w.owner.userId, s).listings.filter((l) => l.gone);
    expect(later).toHaveLength(5);
  });

  for (const trigger of ["ui", "agent", "schedule"] as const)
    test(`the checks after a run (${trigger}) stop at the site's share`, async () => {
      const { w, s, asked, settled } = facebookWorld(12);
      const job = { userId: w.owner.userId, searchId: s, trigger };
      await w.env.queue.run(job);
      await settled();
      await w.env.queue.run(job);
      await settled();
      expect(asked).toEqual(["b", "c", "d"]);
      // None left: none are promised.
      expect((await w.env.queue.run(job)).availability.pending).toBe(0);
    });

  test("no more are promised than the site has room for, and another site has the rest", async () => {
    const two = fakeSource("facebook");
    two.script = [page(...ids("f1", "f2", "f3")), page()];
    two.capabilities = new Set(["search", "availability"]);
    two.check = cl.check as NonNullable<typeof cl.check>;
    cl.script = [page(...ids("c1", "c2")), page()];
    const s = search();
    const left: (() => Promise<unknown>)[] = [];
    let room = 2;
    let now = new Date(T0);
    const go = () =>
      executeRun(
        fakeDeps(db, [two, cl], {
          later: (work) => left.push(work),
          room: (x) => (x.name === "facebook" ? room : Number.POSITIVE_INFINITY),
          now: () => now,
        }),
        { userId: me, searchId: s, trigger: "ui" },
      );
    await go();
    await left.shift()?.();
    expect((await go()).availability.pending).toBe(4);
    await left.shift()?.();
    expect(checked.toSorted()).toEqual(["c1", "c2", "f1", "f2"]);
    // Used up by the time they're due: only the other site's.
    checked = [];
    now = new Date(Date.parse(T0) + 2 * 3600_000);
    await go();
    room = 0;
    await left.shift()?.();
    expect(checked.toSorted()).toEqual(["c1", "c2"]);
  });

  test("they stop when a run starts, whose requests have the room first", async () => {
    const { w, s, asked, settled, during } = facebookWorld(0);
    const job = { userId: w.owner.userId, searchId: s, trigger: "ui" } as const;
    await w.env.queue.run(job);
    await settled();
    let again: Promise<unknown> | undefined;
    let atEnd: string[] = [];
    during(() => {
      if (asked.length !== 2) return;
      again = w.env.queue.run(job).then(() => {
        atEnd = [...asked];
      });
    });
    await w.env.queue.run(job);
    while (!again) await Bun.sleep(1);
    await again;
    expect(atEnd).toEqual(["b", "c"]);
    await settled();
    expect(asked).toEqual(["b", "c", "d", "e", "f"]); // the next run's checks have the rest
  });

  test("requests are counted for the log, by site", async () => {
    const send = (n: string) => meterRequest(db, n, { hourly: 0, daily: 0 }, new Date(T0));
    const { result, requests } = await countingRequests(async () => {
      send("facebook");
      await Promise.all([Bun.sleep(1).then(() => send("ebay")), send("facebook")]);
      return "done";
    });
    send("facebook"); // not within it
    expect(result).toBe("done");
    expect(requests).toEqual({ facebook: 2, ebay: 1 });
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
