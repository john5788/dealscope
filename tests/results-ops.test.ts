// SPDX-License-Identifier: AGPL-3.0-or-later
// What the web UI's results table needs from get_results (design §13): the price before this run
// for "↓ $X this run", the base score for "was N", your vote, the note count, when it was first
// seen (eBay rows show their age), and your marked listings outside any search (the Saved view).
import { describe, expect, test } from "bun:test";
import type { OpOutput } from "../src/ops/registry.ts";
import { item, page } from "./helpers/fake-source.ts";
import { opsWorld, refusal } from "./helpers/ops.ts";

type Results = OpOutput<"get_results">;

async function twoRuns() {
  const w = opsWorld({ sources: [] });
  w.env.sources = [w.facebook];
  w.facebook.script = [
    page(item("a", 300), item("b", 250), item("c", 400)),
    page(item("a", 260), item("b", 270), item("c", 400)),
  ];
  const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
  await w.call("run_search", w.owner, { searchId: s.id });
  await w.call("run_search", w.owner, { searchId: s.id });
  const r = await w.call<Results>("get_results", w.owner, { searchId: s.id });
  const by = (title: string) => {
    const it = r.items.find((i) => i.title === `Garmin Fenix ${title}`);
    if (!it) throw new Error(`no ${title}`);
    return it;
  };
  return { w, s, r, by };
}

describe("result rows carry what the table shows", () => {
  test("the price before this run, so drops and rises show their amount", async () => {
    const { by } = await twoRuns();
    expect(by("a")).toMatchObject({ price: 260, previousPrice: 300, droppedThisRun: true });
    expect(by("b")).toMatchObject({ price: 270, previousPrice: 250, droppedThisRun: false });
    expect(by("c")).toMatchObject({ price: 400, previousPrice: 400 });
  });

  test("the base score beside the score, the first-seen time, and no vote or notes yet", async () => {
    const { by } = await twoRuns();
    const a = by("a");
    expect(typeof a.baseScore).toBe("number");
    expect(a.firstSeenAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(a.vote).toBeNull();
    expect(a.noteCount).toBe(0);
  });

  test("your vote and your note count", async () => {
    const { w, s, by } = await twoRuns();
    const id = by("a").listingId;
    await w.call("give_feedback", w.owner, { listingId: id, vote: 1 });
    await w.call("add_note", w.owner, { listingId: id, body: "ask about the band" });
    await w.call("add_note", w.owner, { listingId: id, body: "seller is slow" });
    const r = await w.call<Results>("get_results", w.owner, { searchId: s.id });
    expect(r.items.find((i) => i.listingId === id)).toMatchObject({ vote: 1, noteCount: 2 });
  });
});

describe("get_results without a search or a want: your marked listings", () => {
  test("lists what you marked, ranked; savedOnly keeps the saved ones", async () => {
    const { w, by } = await twoRuns();
    await w.call("mark_listing", w.owner, { listingId: by("a").listingId, verdict: "saved" });
    await w.call("mark_listing", w.owner, { listingId: by("b").listingId, verdict: "passed" });
    await w.call("mark_listing", w.owner, { listingId: by("c").listingId, tooMuch: true });

    const all = await w.call<Results>("get_results", w.owner, {});
    expect(all.items.map((i) => i.title).sort()).toEqual([
      "Garmin Fenix a",
      "Garmin Fenix b",
      "Garmin Fenix c",
    ]);
    expect(all.latestRun).toBeNull();
    const saved = await w.call<Results>("get_results", w.owner, { savedOnly: true });
    expect(saved.items.map((i) => i.title)).toEqual(["Garmin Fenix a"]);
    expect(saved.total).toBe(1);
    expect(saved.items[0]).toMatchObject({ verdict: "saved", price: 260, new: false });
  });

  test("another person's marks never show", async () => {
    const { w, by } = await twoRuns();
    await w.call("mark_listing", w.owner, { listingId: by("a").listingId, verdict: "saved" });
    const theirs = await w.call<Results>("get_results", w.friend, {});
    expect(theirs.items).toEqual([]);
  });

  test("a search and a want together are still refused", async () => {
    const { w, s } = await twoRuns();
    const r = await refusal(w.call("get_results", w.owner, { searchId: s.id, wantId: 1 }));
    expect(r?.status).toBe(400);
  });
});

describe("list_wants counts each want's matches (the sidebar shows them)", () => {
  test("counts by level agree with the want's results", async () => {
    const { w } = await twoRuns();
    const made = await w.call<OpOutput<"create_want">>("create_want", w.owner, {
      spec: "garmin fenix",
    });
    const list = await w.call<OpOutput<"list_wants">>("list_wants", w.owner, {});
    const want = list.items.find((x) => x.id === made.want.id);
    // Gone listings aren't counted, as get_results leaves them out by default.
    const r = await w.call<Results>("get_results", w.owner, { wantId: made.want.id });
    const count = (level: string) => r.items.filter((i) => i.level === level).length;
    expect(want?.matches).toEqual({
      match: count("match"),
      likely: count("likely"),
      mismatch: count("mismatch"),
    });
    expect((want?.matches.match ?? 0) + (want?.matches.likely ?? 0)).toBeGreaterThan(0);
  });
});
