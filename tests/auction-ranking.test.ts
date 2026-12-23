// SPDX-License-Identifier: AGPL-3.0-or-later
// eBay listings mixed into a search's results: an auction's current bid neither scores as a deal
// nor drags down what the other results are compared with; rows say how each can be bought.
import { describe, expect, test } from "bun:test";
import { insertSearch } from "../src/db/repo/searches.ts";
import { getListingView } from "../src/services/listings.ts";
import { scoreListings } from "../src/services/ranking.ts";
import { results } from "../src/services/results.ts";
import { executeRun } from "../src/services/runs.ts";
import { T0, testDb } from "./helpers/db.ts";
import { fakeDeps, fakeSource, item, page } from "./helpers/fake-source.ts";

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
