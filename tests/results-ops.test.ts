// SPDX-License-Identifier: AGPL-3.0-or-later
// What the web UI's results table needs from get_results (design §13): the price before this run
// for "↓ $X this run", the base score for "was N", your vote, the note count, when it was first
// seen (eBay rows show their age), and your marked listings outside any search (the Saved view).
import { describe, expect, test } from "bun:test";
import type { OpOutput } from "../src/ops/registry.ts";
import { ebaySettings } from "../src/sources/ebay.ts";
import type { Source } from "../src/sources/types.ts";
import { fakeSource, item, page } from "./helpers/fake-source.ts";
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

  test("an assistant gets short rows, without what's empty, and can name the rest", async () => {
    const { w, s, r, by } = await twoRuns();
    const ask = async (input: object = {}) =>
      (await w.call<Results>("get_results", w.ownerAgent, { searchId: s.id, ...input })).items;
    const a = by("a");
    const short = await ask();
    expect(short.map((i) => i.listingId)).toEqual(r.items.map((i) => i.listingId));
    expect(short.find((i) => i.listingId === a.listingId) as object).toEqual({
      listingId: a.listingId,
      source: "facebook",
      title: "Garmin Fenix a",
      url: a.url,
      price: 260,
      firstPrice: 300,
      score: a.score,
      reasons: a.reasons,
      droppedThisRun: true,
      location: "Austin, TX",
      ...(a.distanceUnknown ? { distanceUnknown: true } : {}),
      ...(a.typical ? { typical: a.typical } : {}),
    });
    // An unchanged price isn't said twice.
    expect(short.find((i) => i.listingId === by("c").listingId)).not.toHaveProperty("firstPrice");
    expect(await ask({ fields: ["all"] })).toEqual(r.items);
    expect(Object.keys((await ask({ fields: ["scoreParts"] }))[0] ?? {}).sort()).toEqual([
      "listingId",
      "scoreParts",
    ]);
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

describe("results that aren't for sale, or are given away", () => {
  test("wanted ads sink, and neither they nor $0 skew what the others are compared with", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [
      page(
        item("t1", 180, "Oak dining table with leaf"),
        item("t2", 200, "Dining table for 6 people"),
        item("t3", 220, "Round dining table, walnut"),
        item("w1", 9000, "We buy dining table sets"),
        item("w2", 9500, "WANTED dining table, teak"),
        item("w3", 9900, "Dining table buyer, cash today"),
        item("w4", 9999, "Want to buy a dining table"),
        item("f1", 0, "FREE dining table, curb alert"),
        item("p1", 0, "Dining table, glass top"),
      ),
    ];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "dining table" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const r = await w.call<Results>("get_results", w.owner, { searchId: s.id });
    const row = (id: string) => r.items.find((i) => i.url.endsWith(`/${id}`));
    for (const id of ["w1", "w2", "w3", "w4"]) {
      expect([id, row(id)?.score]).toEqual([id, 0]);
      expect(row(id)?.reasons).toContain("a wanted ad: someone buying, not selling");
    }
    for (const id of ["t1", "t2", "t3"]) {
      expect([id, row(id)?.warnings]).toEqual([id, []]);
      expect(row(id)?.score).toBeGreaterThan(35);
    }
    expect(row("f1")).toMatchObject({ warnings: [], reasons: expect.arrayContaining(["free"]) });
    expect(row("p1")?.warnings.join()).toMatch(/placeholder price/);
  });

  test('a search with its own "for" finds what it names', async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [
      page(
        item("g1", 12, "need for speed carbon ps3"),
        item("g2", 15, "Need for Speed Hot Pursuit 2"),
        item("g3", 14, "Steering wheel for Need for Speed PS3"),
      ),
      page(
        item("c1", 12, "Clear Case for iPhone 15"),
        item("c2", 15, "Screen protector for iPhone 15"),
      ),
    ];
    const accessories = async (query: string) => {
      const s = await w.call<{ id: number }>("create_search", w.owner, { query });
      await w.call("run_search", w.owner, { searchId: s.id });
      const r = await w.call<Results>("get_results", w.owner, { searchId: s.id });
      return r.items
        .filter((i) => i.reasons.some((x) => x.startsWith("an accessory")))
        .map((i) => i.title);
    };
    expect(await accessories("need for speed")).toEqual(["Steering wheel for Need for Speed PS3"]);
    expect(await accessories("case for iphone 15")).toEqual(["Screen protector for iPhone 15"]);
  });

  test("eBay takes no wanted ads: there, the words are an item's name", async () => {
    const w = opsWorld({ sources: [] });
    const ebay = fakeSource("ebay");
    w.env.sources = [
      Object.assign(ebay as Source<unknown>, { settings: ebaySettings }),
      w.facebook,
    ];
    const title = "Wanted: Weapons of Fate PS3";
    ebay.script = [page(item("e1", 15, title))];
    w.facebook.script = [page(item("f1", 15, title))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "weapons of fate" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const r = await w.call<Results>("get_results", w.owner, { searchId: s.id });
    const marked = (source: string) =>
      r.items.find((i) => i.source === source)?.reasons.some((x) => x.includes("wanted ad"));
    expect([marked("ebay"), marked("facebook")]).toEqual([false, true]);
  });
});
