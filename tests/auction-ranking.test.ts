// SPDX-License-Identifier: AGPL-3.0-or-later
// eBay listings mixed into a search's results: an auction's current bid neither scores as a deal
// nor drags down what the other results are compared with; rows say how each can be bought.
import { describe, expect, test } from "bun:test";
import { listChanges } from "../src/db/repo/changes.ts";
import { insertSearch } from "../src/db/repo/searches.ts";
import type { FindDealsResult } from "../src/services/agent.ts";
import { getListingView } from "../src/services/listings.ts";
import { scoreListings } from "../src/services/ranking.ts";
import { results } from "../src/services/results.ts";
import { executeRun } from "../src/services/runs.ts";
import { ebay as realEbay } from "../src/sources/ebay.ts";
import { T0, testDb } from "./helpers/db.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";
import { opsWorld } from "./helpers/ops.ts";

const NOW = "2026-12-15T10:00:00.000Z";

describe("auctions among a search's results", () => {
  test("a low bid isn't a deal, and doesn't lower the others' baseline", async () => {
    const { db, owner: me } = testDb();
    const cl = fakeSource("craigslist");
    cl.script = [
      page(
        item("c1", 500, "Garmin Fenix 8 47mm"),
        item("c2", 520, "Garmin Fenix 8 47mm"),
        item("c3", 540, "Garmin Fenix 8 47mm"),
      ),
    ];
    const eb = fakeSource("ebay");
    eb.script = [
      page({
        ...item("e1", 60, "Garmin Fenix 8 47mm"),
        raw: {
          buyingOptions: ["AUCTION"],
          currentBidPrice: { value: "60.00", currency: "USD" },
          bidCount: 3,
          itemEndDate: "2026-12-16T10:00:00.000Z",
        },
      }),
    ];
    const searchId = insertSearch(db, {
      userId: me,
      kind: "saved",
      name: "garmin fenix 8",
      query: "garmin fenix 8",
      createdBy: "user",
      createdAt: T0,
    });
    await executeRun(fakeDeps(db, [cl, eb]), { userId: me, searchId, trigger: "ui" });
    const id = (sid: string) =>
      db
        .query<{ id: number }, [string]>("SELECT id FROM listings WHERE source_listing_id = ?")
        .get(sid)?.id as number;
    const local = ["c1", "c2", "c3"].map(id);
    const auction = id("e1");

    const without = scoreListings(db, me, local, { query: "garmin fenix 8", now: NOW });
    const withIt = scoreListings(db, me, [...local, auction], {
      query: "garmin fenix 8",
      now: NOW,
    });
    for (const l of local) expect(withIt.get(l)?.value).toBe(without.get(l)?.value);
    // It ends in exactly 24 hours: its bid doesn't count yet.
    expect(withIt.get(auction)?.reasons).toContain(
      "an auction ending in 24h: the bid counts once it's under 24h",
    );
    // $60 against ~$520 would otherwise be the top "deal".
    expect(withIt.get(auction)?.value ?? 0).toBeLessThan(withIt.get(id("c1"))?.value ?? 0);

    const r = results(db, me, { searchId }, NOW);
    const rows = new Map(r.items.map((i) => [i.listingId, i]));
    expect(rows.get(auction)).toMatchObject({
      source: "ebay",
      buying: { formats: ["auction"], currentBid: 60, bids: 3, endsAt: "2026-12-16T10:00:00.000Z" },
    });
    expect(rows.get(local[0] as number)?.buying).toBeNull();
    // The listing's own view (the details panel) says the same.
    expect(getListingView(db, me, auction, NOW).buying).toMatchObject({
      formats: ["auction"],
      bids: 3,
    });
    expect(getListingView(db, me, local[0] as number, NOW).buying).toBeNull();
  });
});

describe("an auction whose end has passed", () => {
  const HOUR = 3600_000;
  const at = (hours: number) => new Date(Date.parse(T0) + hours * HOUR);
  /** An eBay listing that ends this many hours after T0. */
  const sold = (id: string, price: number, ends: number | null, how = ["AUCTION"]) => ({
    ...item(id, price, `Garmin Fenix 8 47mm ${id}`),
    raw: {
      buyingOptions: how,
      currentBidPrice: { value: String(price), currency: "USD" },
      bidCount: 0,
      ...(ends === null ? {} : { itemEndDate: at(ends).toISOString() }),
    },
  });

  async function world() {
    const ebay = fakeSource("ebay");
    ebay.settings = realEbay.settings as unknown as typeof ebay.settings;
    const w = opsWorld({ sources: [ebay] });
    w.instance.update({ sources: { ebay: { enabled: true } } });
    const all = [
      sold("over", 60, 2),
      sold("running", 65, 30),
      sold("shop", 500, null, ["FIXED_PRICE"]),
      // One that could be bought outright until its end.
      sold("both", 480, 2, ["AUCTION", "FIXED_PRICE"]),
    ];
    ebay.script = [page(...all)];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix 8" });
    await w.call("run_search", w.owner, { searchId: s.id });
    type Rows = { items: { listingId: number; title: string; gone: boolean; reasons: string[] }[] };
    const rows = async (input: Record<string, unknown> = {}) =>
      (await w.call<Rows>("get_results", w.owner, { searchId: s.id, ...input })).items.map((i) => ({
        ...i,
        name: i.title.split(" ").at(-1) as string,
      }));
    const names = async (input?: Record<string, unknown>) =>
      (await rows(input)).map((i) => i.name).sort();
    return { w, s, ebay, all, rows, names };
  }

  test("is left out of the results and find_deals, and shown as gone when asked for", async () => {
    const { w, s, rows, names } = await world();
    w.env.now = () => at(1);
    expect(await names()).toEqual(["both", "over", "running", "shop"]);
    w.env.now = () => at(3);
    expect(await names()).toEqual(["running", "shop"]);
    const deals = await w.call<FindDealsResult>("find_deals", w.ownerAgent, { refresh: false });
    expect(deals.deals.map((d) => d.title.split(" ").at(-1)).sort()).toEqual(["running", "shop"]);
    const over = (await rows({ includeGone: true })).find((i) => i.name === "over");
    expect(over?.gone).toBe(true);
    expect(over?.reasons.join("; ")).toContain("an auction that has ended");
    // Its own page and the search's counts agree.
    const view = getListingView(
      w.db,
      w.owner.userId,
      over?.listingId as number,
      at(3).toISOString(),
    );
    expect(view.availability.gone).toBe(true);
    const { items } = await w.call<{ items: { id: number; counts: { gone: number } }[] }>(
      "list_searches",
      w.owner,
    );
    expect(items.find((x) => x.id === s.id)?.counts.gone).toBe(2);
  });

  test("is live again when a run sees it with a new end", async () => {
    const { w, s, ebay, names } = await world();
    w.env.now = () => at(3);
    ebay.script = [page(sold("over", 60, 40))];
    await w.call("run_search", w.owner, { searchId: s.id });
    expect(await names()).toContain("over");
  });

  test("is recorded gone after the next run without asking its site, and its followers hear", async () => {
    const { w, s, ebay, all } = await world();
    const asked: string[] = [];
    ebay.capabilities = new Set(["search", "availability"]);
    ebay.check = async (ref) => {
      asked.push(ref.sourceListingId);
      return { result: "live", detail: "item found" };
    };
    w.env.now = () => at(3);
    ebay.script = [page(all[2] as (typeof all)[number])];
    await w.call("run_search", w.owner, { searchId: s.id });
    await w.env.queue.idle();
    await Bun.sleep(20); // the checks come after the answer
    expect(asked).toEqual(["running"]);
    const gone = listChanges(w.db, w.owner.userId).filter((c) => c.kind === "gone");
    expect(gone).toHaveLength(2);
  });
});
