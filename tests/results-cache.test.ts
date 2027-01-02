// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranked results kept for the next call (design §11): every write that could change them is counted, by
// the database itself; what only notes that they were read isn't; and the clock ends them too.
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { addAliases, bumpCatalogVersion, insertModel } from "../src/db/repo/catalog.ts";
import { NOT_IN_RESULTS, resultsVersion } from "../src/db/version.ts";
import { KEEP_MS, remember } from "../src/services/remember.ts";
import { results } from "../src/services/results.ts";
import { T0, testDb } from "./helpers/db.ts";
import { item, page } from "./helpers/fake-source.ts";
import { opsWorld } from "./helpers/ops.ts";

const later = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
const tablesOf = (db: Database) =>
  db
    .query<{ name: string }, []>(
      "SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((t) => t.name);

describe("the version results are kept under", () => {
  test("every table counts, or is listed as one results don't depend on", () => {
    const { db } = testDb();
    resultsVersion(db);
    const counted = new Set(
      db
        .query<{ t: string }, []>("SELECT DISTINCT tbl_name AS t FROM temp.sqlite_schema")
        .all()
        .map((r) => r.t),
    );
    const tables = tablesOf(db);
    expect(tables.filter((t) => !counted.has(t) && !NOT_IN_RESULTS.has(t))).toEqual([]);
    // The list names only tables there are, and none that's counted.
    expect([...NOT_IN_RESULTS].filter((t) => !tables.includes(t) || counted.has(t))).toEqual([]);
  });

  test("a deleted user's rows count, though only the user was deleted", () => {
    const { db, friend } = testDb();
    const before = resultsVersion(db);
    db.run("DELETE FROM user_settings WHERE user_id = ?", [friend]);
    const after = resultsVersion(db);
    expect(after).not.toBe(before);
    db.run("DELETE FROM users WHERE id = ?", [friend]);
    expect(resultsVersion(db)).not.toBe(after);
  });

  test("nothing is kept inside a transaction, and an undone one leaves the version as it was", () => {
    const { db, owner } = testDb();
    const before = resultsVersion(db);
    expect(() =>
      db.transaction(() => {
        db.run("UPDATE user_settings SET radius_miles = 9 WHERE user_id = ?", [owner]);
        expect(resultsVersion(db)).toBeNull();
        expect(remember(db, ["x"], T0, () => ({ value: 1, size: 1 }))).toBe(1);
        throw new Error("undo");
      })(),
    ).toThrow("undo");
    expect(resultsVersion(db)).toBe(before);
    expect(remember(db, ["x"], T0, () => ({ value: 2, size: 1 }))).toBe(2);
  });
});

describe("remember", () => {
  /** How many times the work was done for these calls, at these times. */
  const worked = (times: number[], ends: string[] = []) => {
    const { db } = testDb();
    let n = 0;
    for (const ms of times)
      remember(db, ["k"], later(ms), () => {
        n++;
        return { value: n, size: 1, ends };
      });
    return n;
  };

  test("an answer is kept for a while, less with an auction, and never past its end", () => {
    expect(worked([0, KEEP_MS - 1])).toBe(1);
    expect(worked([0, KEEP_MS])).toBe(2);
    // An auction that ends in an hour: 5 minutes. In a day: as long as any. In 5 minutes: one.
    expect(worked([0, 5 * 60_000 - 1], [later(3600_000)])).toBe(1);
    expect(worked([0, 5 * 60_000], [later(3600_000)])).toBe(2);
    expect(worked([0, KEEP_MS - 1], [later(24 * 3600_000)])).toBe(1);
    expect(worked([0, 60_000], [later(5 * 60_000)])).toBe(2);
    expect(worked([0, 5_000, 10_000], [later(10_000)])).toBe(2);
    // One that ended already says nothing about when this answer does.
    expect(worked([0, KEEP_MS - 1], [later(-10_000)])).toBe(1);
    // A clock set back.
    expect(worked([0, -1])).toBe(2);
  });

  test("the least recently used go first when there are too many listings", () => {
    const { db } = testDb();
    const done: string[] = [];
    const ask = (k: string, size: number) =>
      remember(db, [k], T0, () => {
        done.push(k);
        return { value: k, size };
      });
    ask("a", 9_000);
    ask("b", 9_000);
    ask("a", 9_000);
    ask("c", 9_000);
    ask("a", 9_000);
    ask("b", 9_000);
    expect(done).toEqual(["a", "b", "c", "b"]);
  });
});

test("kept results are what ranking now would give, after every kind of write", async () => {
  const w = opsWorld({ sources: [] });
  w.env.sources = [w.facebook];
  const model = insertModel(
    w.db,
    {
      key: "code:1",
      brand: "garmin",
      line: { key: "garmin|fenix", name: "Garmin Fenix" },
      displayName: "Garmin Fenix 8",
      status: "established",
    },
    T0,
  ).id;
  const found = () =>
    page(...[300, 250, 400, 150].map((p, i) => item(`${i}`, p, "Garmin Fenix 8")));
  w.facebook.script = [found()];
  const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
  const want = await w.call<{ want: { id: number } }>("create_want", w.owner, {
    productIds: [model],
  });
  await w.call("run_search", w.owner, { searchId: s.id });
  const views = [{ searchId: s.id }, { wantId: want.want.id }, {}];
  const at = (q: object) => results(w.db, w.owner.userId, q, T0, w.env.rankingWeights());
  const kept = () => views.map(at);
  // Inside a transaction nothing kept is used.
  const fresh = () => w.db.transaction(() => views.map(at))();
  const ids = at({ searchId: s.id }).items.map((i) => i.listingId);
  const [a, b, c, d] = ids as [number, number, number, number];

  // The same row, not one like it: it was kept.
  const row = at({ searchId: s.id }).items[0];
  expect(at({ searchId: s.id }).items[0]).toBe(row as NonNullable<typeof row>);

  const writes: [string, object][] = [
    ["mark_listing", { listingId: a, verdict: "saved" }],
    ["mark_listing", { listingId: b, targetPrice: 200 }],
    ["give_feedback", { listingId: b, vote: 1 }],
    ["add_note", { listingId: b, body: "nice" }],
    ["hide_listing", { searchId: s.id, listingIds: [c] }],
    ["mark_wrong_product", { searchId: s.id, listingIds: [d] }],
    ["add_claim", { listingId: a, attr: "model", value: "none", evidence: "a strap" }],
    ["update_want", { wantId: want.want.id, maxPrice: 260 }],
    ["update_search", { searchId: s.id, query: "garmin strap" }],
  ];
  for (const [op, input] of writes) {
    const before = JSON.stringify(kept());
    await w.call(op, w.owner, input);
    const after = JSON.stringify(kept());
    expect([op, after]).toEqual([op, JSON.stringify(fresh())]);
    expect([op, after !== before]).toEqual([op, true]);
  }
  // A run, and the catalog.
  w.facebook.script = [page(item("0", 99, "Garmin Fenix 8"))];
  await w.call("run_search", w.owner, { searchId: s.id });
  expect(kept()).toEqual(fresh());
  addAliases(w.db, model, ["fenix eight"]);
  bumpCatalogVersion(w.db, T0);
  expect(kept()).toEqual(fresh());

  // Reading them, which notes that the search was used, leaves them kept.
  const version = resultsVersion(w.db);
  await w.call("get_results", w.ownerAgent, { searchId: s.id });
  await w.call("find_deals", w.ownerAgent, { refresh: false });
  expect(resultsVersion(w.db)).toBe(version);
  // The friend has their own.
  await expect(w.call("get_results", w.friend, { searchId: s.id })).rejects.toThrow(
    "No such search",
  );
});
