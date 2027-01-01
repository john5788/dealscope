// SPDX-License-Identifier: AGPL-3.0-or-later
// One item posted more than once (design §8.2): on two local sites, or taken down and posted again. Results
// say so on each listing, and find_deals returns it once. (Estimates: pricing-service.test.ts.)
import { describe, expect, test } from "bun:test";
import { type Posted, sameItems } from "../src/domain/same-item.ts";
import type { OpOutput } from "../src/ops/registry.ts";
import type { FindDealsResult } from "../src/services/agent.ts";
import type { RawListing } from "../src/sources/types.ts";
import { badges } from "../src/ui/format.ts";
import { fakeSource, item, page } from "./helpers/fake-source.ts";
import { opsWorld } from "./helpers/ops.ts";

const TITLE = "Garmin Fenix 7 sapphire, barely used";
let n = 0;
/** One posting, in view on these days of December. */
const posted = (source: string, days: [number, number], over: Partial<Posted> = {}): Posted => ({
  listingId: ++n,
  source,
  title: TITLE,
  price: 400,
  place: "Austin, TX",
  firstSeenAt: `2026-12-${String(days[0]).padStart(2, "0")}T10:00:00.000Z`,
  lastSeenAt: `2026-12-${String(days[1]).padStart(2, "0")}T10:00:00.000Z`,
  ...over,
});
/** Which listings are the same item, by their place in the list. */
function groups(...list: Posted[]): number[][] {
  const same = sameItems(list);
  const at = new Map(list.map((l, i) => [l.listingId, i]));
  return list.map((l) => (same.get(l.listingId) ?? []).map((id) => at.get(id) as number).sort());
}

describe("which listings are one item", () => {
  test("the same title and price on two sites, however it's typed", () => {
    expect(
      groups(
        posted("facebook", [1, 9]),
        posted("offerup", [2, 9], { title: "GARMIN Fenix 7  Sapphire - Barely Used!" }),
        posted("craigslist", [3, 9]),
      ),
    ).toEqual([
      [1, 2],
      [0, 2],
      [0, 1],
    ]);
  });

  test("on one site: posted again after it was gone, but not two up at once", () => {
    expect(groups(posted("facebook", [1, 3]), posted("facebook", [5, 9]))).toEqual([[1], [0]]);
    // A seller with several for sale, each listed: every one is an item.
    expect(groups(posted("facebook", [1, 9]), posted("facebook", [5, 9]))).toEqual([[], []]);
    // Two of them on both sites are two items, not one or four.
    expect(
      groups(
        posted("facebook", [1, 9]),
        posted("facebook", [1, 9]),
        posted("offerup", [1, 9]),
        posted("offerup", [1, 9]),
      ),
    ).toEqual([[2], [3], [0], [1]]);
  });

  test("in two cities it's two sellers, and with no place nobody can say", () => {
    // Sellers of one product pick the same plain title and round price: these are two chargers.
    const plain = { title: "Milwaukee M12 Battery Charger", price: 12 };
    const inCity = (source: string, place: string | null, days: [number, number] = [1, 9]) =>
      posted(source, days, { ...plain, place });
    expect(groups(inCity("offerup", "Austin, TX"), inCity("facebook", "Round Rock, TX"))).toEqual([
      [],
      [],
    ]);
    expect(groups(inCity("offerup", "Austin, TX"), inCity("facebook", "austin TX"))).toEqual([
      [1],
      [0],
    ]);
    // On one site too, after the first was gone.
    expect(
      groups(
        inCity("facebook", "Austin, TX", [1, 3]),
        inCity("facebook", "Round Rock, TX", [5, 9]),
      ),
    ).toEqual([[], []]);
    expect(groups(inCity("offerup", null), inCity("facebook", null))).toEqual([[], []]);
    // Three, of which two are in one city.
    expect(
      groups(
        inCity("offerup", "Round Rock, TX"),
        inCity("facebook", "Austin, TX"),
        inCity("craigslist", "Austin, TX"),
      ),
    ).toEqual([[], [2], [1]]);
  });

  test("another price, another title, no price, or a title too short to tell isn't", () => {
    expect(groups(posted("facebook", [1, 9]), posted("offerup", [1, 9], { price: 380 }))).toEqual([
      [],
      [],
    ]);
    expect(
      groups(posted("facebook", [1, 9]), posted("offerup", [1, 9], { title: `${TITLE} 51mm` })),
    ).toEqual([[], []]);
    for (const over of [{ price: null }, { price: 0 }, { title: "Garmin Fenix 7" }])
      expect(groups(posted("facebook", [1, 9], over), posted("offerup", [1, 9], over))).toEqual([
        [],
        [],
      ]);
  });
});

describe("in results and find_deals", () => {
  const first = "2026-12-13T10:00:00.000Z";
  const later = "2026-12-14T10:00:00.000Z";

  async function search(facebook: RawListing[], offerup: RawListing[]) {
    const offerupSite = fakeSource("offerup");
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook, offerupSite];
    w.facebook.script = [page(...facebook)];
    offerupSite.script = [page(...offerup)];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const rows = async () =>
      (await w.call<OpOutput<"get_results">>("get_results", w.owner, { searchId: s.id })).items;
    const deals = async () =>
      (await w.call<FindDealsResult>("find_deals", w.ownerAgent, { refresh: false })).deals;
    return { w, offerupSite, s, rows, deals };
  }

  test("an item on two sites is linked in the results, and one deal", async () => {
    const { rows, deals } = await search(
      [item("f1", 400, TITLE), item("f2", 390, "Garmin Fenix 7 with two bands")],
      [item("o1", 400, TITLE)],
    );
    const all = await rows();
    const on = (source: string) => all.find((i) => i.source === source && i.title === TITLE);
    const [fb, ou] = [on("facebook"), on("offerup")];
    expect(fb?.sameItem).toEqual([{ listingId: ou?.listingId ?? 0, source: "offerup" }]);
    expect(ou?.sameItem).toEqual([{ listingId: fb?.listingId ?? 0, source: "facebook" }]);
    expect(all.find((i) => i.price === 390)?.sameItem).toEqual([]);
    expect(badges(fb as (typeof all)[number]).map((b) => b.text)).toContain("also on OfferUp");

    const found = (await deals()).filter((d) => d.title === TITLE);
    expect(found).toHaveLength(1);
    expect(found[0]?.why.filter((w) => w.startsWith("also on"))).toHaveLength(1);
  });

  test("found by two different searches, it's still one deal", async () => {
    const { w, offerupSite, deals } = await search([item("f1", 400, TITLE)], []);
    offerupSite.script = [page(item("o1", 400, TITLE))];
    const other = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin 7" });
    await w.call("run_search", w.owner, { searchId: other.id });
    const found = w.db.query("SELECT COUNT(*) AS n FROM listings").get();
    expect(found).toEqual({ n: 2 });
    const [deal, ...rest] = await deals();
    expect(rest).toEqual([]);
    expect(deal?.why).toContain("also on offerup");
  });

  test("posted again: both say so, and the deal is the new posting", async () => {
    const { w, s, rows, deals } = await search([item("f1", 400, TITLE)], []);
    w.env.now = () => new Date(later);
    w.facebook.script = [page(item("f2", 400, TITLE))];
    await w.call("run_search", w.owner, { searchId: s.id });
    const all = await rows();
    const posting = all.find((i) => i.firstSeenAt === later);
    const old = all.find((i) => i.firstSeenAt === first);
    expect(old?.sameItem).toEqual([{ listingId: posting?.listingId ?? 0, source: "facebook" }]);
    expect(badges(old as (typeof all)[number]).map((b) => b.text)).toContain("posted twice");
    const found = await deals();
    expect(found.map((d) => d.listingId)).toEqual([posting?.listingId ?? 0]);
    expect(found[0]?.why.join()).not.toContain("also on");
  });
});
