// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived states (design §5.2), built from hand-made runs, sightings, price history and checks.
import { describe, expect, test } from "bun:test";
import {
  crossedTarget,
  type DerivedCheck,
  type DerivedRun,
  isGone,
  latestRun,
  type PricePoint,
  priceChange,
  priceState,
  type SearchSpan,
  searchListingStates,
  targetMet,
} from "../src/domain/derive.ts";

const run = (
  id: number,
  seq: number,
  status: DerivedRun["status"] = "ok",
  completeSources: string[] = ["craigslist", "facebook"],
): DerivedRun => ({ id, seq, status, completeSources });
/** A sighting by a run (its price, when it's a price-history row). */
const obs = (runId: number, listingId: number, price: number | null = 100): PricePoint => ({
  runId,
  listingId,
  price,
});
/** The newest run that saw it: what listings.last_run_id holds. */
const lastRun = (sightings: PricePoint[]) =>
  sightings.length ? Math.max(...sightings.map((o) => o.runId)) : null;
/** A search's links as runs write them: only finished runs record sightings. */
function spansOf(runs: DerivedRun[], sightings: PricePoint[]): SearchSpan[] {
  const seq = new Map(
    runs.filter((r) => r.status === "ok" || r.status === "partial").map((r) => [r.id, r.seq]),
  );
  const out = new Map<number, SearchSpan>();
  for (const o of sightings) {
    const n = seq.get(o.runId);
    if (n === undefined) continue;
    const s = out.get(o.listingId);
    if (!s) out.set(o.listingId, { listingId: o.listingId, firstSeq: n, lastSeq: n });
    else {
      s.firstSeq = Math.min(s.firstSeq, n);
      s.lastSeq = Math.max(s.lastSeq, n);
    }
  }
  return [...out.values()];
}
const check = (
  id: number,
  listingId: number,
  result: DerivedCheck["result"],
  afterRunId: number | null,
): DerivedCheck => ({ id, listingId, result, afterRunId });

describe("latest run", () => {
  test("the highest seq that finished ok or partial", () => {
    expect(latestRun([run(1, 1), run(2, 2, "partial"), run(3, 3, "failed")])?.id).toBe(2);
    expect(latestRun([run(1, 1), run(2, 2, "running")])?.id).toBe(1);
  });
  test("seq decides, not the order given or the id", () => {
    // Ids are only ever increasing in practice, but seq is the rule.
    expect(latestRun([run(9, 2), run(4, 3), run(7, 1)])?.seq).toBe(3);
  });
  test("no finished run: none", () => {
    expect(latestRun([])).toBeNull();
    expect(latestRun([run(1, 1, "failed")])).toBeNull();
  });
});

describe("gone", () => {
  test("the newest conclusive check is gone and no run saw it after", () => {
    expect(isGone([check(1, 7, "gone", 3)], lastRun([obs(2, 7), obs(3, 7)]))).toBe(true);
  });
  test("a sighting in a later run brings it back", () => {
    expect(isGone([check(1, 7, "gone", 3)], lastRun([obs(3, 7), obs(4, 7)]))).toBe(false);
  });
  test("a check recorded before any run: every sighting comes after it", () => {
    expect(isGone([check(1, 7, "gone", null)], lastRun([obs(1, 7)]))).toBe(false);
    expect(isGone([check(1, 7, "gone", null)], lastRun([]))).toBe(true);
  });
  test("a newer live check overrides an older gone", () => {
    expect(isGone([check(1, 7, "gone", 3), check(2, 7, "live", 3)], lastRun([obs(3, 7)]))).toBe(
      false,
    );
  });
  test("unknown checks carry no information: they neither confirm nor clear gone", () => {
    expect(isGone([check(1, 7, "gone", 3), check(2, 7, "unknown", 3)], lastRun([obs(3, 7)]))).toBe(
      true,
    );
    expect(isGone([check(1, 7, "unknown", 3)], lastRun([obs(3, 7)]))).toBe(false);
  });
  test("no checks: never gone, however long it's been missing", () => {
    expect(isGone([], lastRun([obs(1, 7)]))).toBe(false);
  });
});

describe("search listing states", () => {
  const sourceOf = (id: number) => (id >= 100 ? "facebook" : "craigslist");
  const states = (runs: DerivedRun[], sightings: PricePoint[], gone: number[] = []) =>
    Object.fromEntries(
      searchListingStates({
        runs,
        spans: spansOf(runs, sightings),
        sourceOf,
        isGone: (id) => gone.includes(id),
      }).map((s) => [s.listingId, s]),
    );

  test("first run: everything is new and seen", () => {
    const s = states([run(1, 1)], [obs(1, 1), obs(1, 2)]);
    expect(s[1]).toMatchObject({ new: true, seen: true, missing: false, gone: false });
    expect(s[2]).toMatchObject({ new: true, seen: true });
  });

  test("second run: new, still seen, and missing", () => {
    const s = states([run(1, 1), run(2, 2)], [obs(1, 1), obs(1, 2), obs(2, 1), obs(2, 3)]);
    expect(s[1]).toMatchObject({ new: false, seen: true, missing: false, firstSeq: 1, lastSeq: 2 });
    expect(s[2]).toMatchObject({ new: false, seen: false, missing: true, lastSeq: 1 });
    expect(s[3]).toMatchObject({ new: true, seen: true, missing: false });
  });

  test("missing does not mean gone: only a confirmed check makes it gone", () => {
    const s = states([run(1, 1), run(2, 2)], [obs(1, 1), obs(1, 2)], [2]);
    expect(s[1]).toMatchObject({ missing: true, gone: false });
    expect(s[2]).toMatchObject({ missing: false, gone: true });
  });

  test("failed and running runs are ignored", () => {
    const s = states(
      [run(1, 1), run(2, 2, "failed"), run(3, 3, "running")],
      [obs(1, 1), obs(3, 2)],
    );
    expect(s[1]).toMatchObject({ new: true, seen: true });
    expect(s[2]).toBeUndefined();
  });

  test("a source that didn't complete in the latest run: its listings are unchecked, not missing", () => {
    const s = states(
      [run(1, 1), run(2, 2, "partial", ["craigslist"])],
      [obs(1, 1), obs(1, 100), obs(1, 2), obs(2, 2)],
    );
    expect(s[100]).toMatchObject({ unchecked: true, missing: false, seen: false });
    expect(s[1]).toMatchObject({ unchecked: false, missing: true });
    expect(s[2]).toMatchObject({ seen: true });
  });

  test("a listing that comes back after being missing is not new again", () => {
    const s = states([run(1, 1), run(2, 2), run(3, 3)], [obs(1, 1), obs(3, 1)]);
    expect(s[1]).toMatchObject({ new: false, seen: true, missing: false });
  });

  test("same-second runs: seq alone orders them", () => {
    // Nothing here carries a time; the definitions only use seq.
    const s = states([run(2, 2), run(1, 1)], [obs(2, 1), obs(1, 2), obs(2, 2)]);
    expect(s[1]).toMatchObject({ new: true });
    expect(s[2]).toMatchObject({ new: false, seen: true });
  });

  test("no finished run: no states", () => {
    expect(states([run(1, 1, "failed")], [obs(1, 1)])).toEqual({});
  });
});

describe("prices", () => {
  test("current is the newest price across all searches", () => {
    // Runs 1 and 3 are one search, run 2 a friend's.
    const p = priceState([obs(1, 1, 300), obs(3, 1, 280), obs(2, 1, 290)]);
    expect(p).toMatchObject({ current: 280, first: 300, dropOverall: true });
  });
  test("dropped this run compares with the price before, from any search", () => {
    const o = [obs(1, 1, 300), obs(2, 1, 250), obs(3, 1, 240)];
    expect(priceState(o, 3)).toMatchObject({ inRun: 240, previous: 250, droppedThisRun: true });
    expect(priceState(o, 2)).toMatchObject({ inRun: 250, previous: 300, droppedThisRun: true });
    expect(priceState(o, 1)).toMatchObject({ previous: null, droppedThisRun: false });
  });
  test("a rise is not a drop; overall drop compares with the first price", () => {
    const p = priceState([obs(1, 1, 200), obs(2, 1, 220)], 2);
    expect(p).toMatchObject({ droppedThisRun: false, dropOverall: false });
  });
  test("missing prices: no drop either way; first is the first known price", () => {
    expect(priceState([obs(1, 1, null), obs(2, 1, 100)], 2)).toMatchObject({
      first: 100,
      droppedThisRun: false,
      dropOverall: false,
    });
    expect(priceState([obs(1, 1, 100), obs(2, 1, null)], 2)).toMatchObject({
      current: null,
      droppedThisRun: false,
      dropOverall: false,
    });
  });
  test("no price change in the given run: inRun is undefined", () => {
    expect(priceState([obs(1, 1, 100)], 5).inRun).toBeUndefined();
    expect(priceState([]).current).toBeNull();
  });

  test("price changes", () => {
    expect(priceChange(300, 250)).toBe("price_drop");
    expect(priceChange(250, 300)).toBe("price_rise");
    expect(priceChange(250, 250)).toBeNull();
    expect(priceChange(null, 250)).toBeNull();
    expect(priceChange(250, null)).toBeNull();
    expect(priceChange(undefined, 250)).toBeNull();
  });

  test("a change under $1, or under 1%, isn't one", () => {
    expect(priceChange(44.99, 44.98)).toBeNull();
    expect(priceChange(44.98, 44.99)).toBeNull();
    expect(priceChange(20, 19.01)).toBeNull();
    expect(priceChange(20, 19)).toBe("price_drop");
    expect(priceChange(45.99, 44.99)).toBe("price_drop");
    expect(priceChange(500, 496)).toBeNull();
    expect(priceChange(500, 495)).toBe("price_drop");
    expect(priceState([obs(1, 1, 44.99), obs(2, 1, 44.98)], 2)).toMatchObject({
      current: 44.98,
      droppedThisRun: false,
      dropOverall: false,
    });
  });

  test("target met: at or below the target", () => {
    expect(targetMet(600, 600)).toBe(true);
    expect(targetMet(600, 599)).toBe(true);
    expect(targetMet(600, 601)).toBe(false);
    expect(targetMet(null, 100)).toBe(false);
    expect(targetMet(600, null)).toBe(false);
  });

  test("crossing a target only counts once", () => {
    expect(crossedTarget(600, 650, 590)).toBe(true);
    expect(crossedTarget(600, null, 590)).toBe(true);
    expect(crossedTarget(600, 590, 580)).toBe(false);
    expect(crossedTarget(600, 590, 620)).toBe(false);
    expect(crossedTarget(null, 650, 590)).toBe(false);
  });
});
