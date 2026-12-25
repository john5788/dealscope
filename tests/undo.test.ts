// SPDX-License-Identifier: AGPL-3.0-or-later
// Activity and undo (design §5, §9, §10.4): every write is logged with what undo needs; undo puts
// the state back, is logged itself, never deletes history, and won't clobber a later change.
import { beforeEach, describe, expect, test } from "bun:test";
import { insertModel } from "../src/db/repo/catalog.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { T0 } from "./helpers/db.ts";
import { type OpsWorld, opsWorld, refusal } from "./helpers/ops.ts";

let w: OpsWorld;
let listing: number;

const newListing = (id: string) =>
  upsertListing(
    w.db,
    {
      source: "craigslist",
      sourceListingId: id,
      url: `https://example.test/${id}`,
      title: `Garmin Fenix ${id}`,
      imageUrl: null,
      location: null,
      condition: "used",
      seller: null,
      mpn: null,
      category: null,
      rawJson: null,
    },
    T0,
  );

beforeEach(() => {
  w = opsWorld();
  listing = newListing("a");
});

interface Activity {
  id: number;
  op: string;
  undoable: boolean;
  undoneAt: string | null;
}
const activity = async (caller = w.owner) =>
  (await w.call<{ items: Activity[] }>("list_activity", caller)).items;
const lastId = async () => (await activity())[0]?.id as number;
const undo = (activityId: number, caller = w.owner) => w.call("undo", caller, { activityId });
const mark = () =>
  w.db
    .query("SELECT verdict, target_price AS target FROM listing_marks WHERE listing_id = ?")
    .get(listing);

describe("undo", () => {
  test("a mark, then the mark before it; a later change on the same thing goes first", async () => {
    await w.call("mark_listing", w.owner, { listingId: listing, verdict: "saved" });
    const first = await lastId();
    await w.call("mark_listing", w.owner, { listingId: listing, targetPrice: 250 });
    const second = await lastId();
    expect(mark()).toEqual({ verdict: "saved", target: 250 });

    const blocked = await refusal(undo(first));
    expect(blocked?.status).toBe(409);
    expect(blocked?.message).toContain("undo that first");
    // The log says so before you try: only the later one can be undone now.
    expect((await activity()).map((a) => [a.id, a.undoable])).toEqual([
      [second, true],
      [first, false],
    ]);

    await undo(second);
    expect(mark()).toEqual({ verdict: "saved", target: null });
    await undo(first);
    expect(mark()).toBeNull();

    const log = await activity();
    expect(log.map((a) => a.op)).toEqual(["undo", "undo", "mark_listing", "mark_listing"]);
    expect(log.filter((a) => a.op === "mark_listing").every((a) => a.undoneAt && !a.undoable)).toBe(
      true,
    );
    expect((await refusal(undo(first)))?.status).toBe(409); // already undone
    expect((await refusal(undo(log[0]?.id as number)))?.message).toContain("can't be undone");
  });

  test("wrong product for a search, and taking it back", async () => {
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    const marked = () =>
      w.db.query("SELECT COUNT(*) AS n FROM search_wrong_products WHERE search_id = ?").get(s.id);
    await w.call("mark_wrong_product", w.owner, { searchId: s.id, listingIds: [listing] });
    expect(marked()).toEqual({ n: 1 });
    await undo(await lastId());
    expect(marked()).toEqual({ n: 0 });
    await w.call("mark_wrong_product", w.owner, { searchId: s.id, listingIds: [listing] });
    await w.call("unmark_wrong_product", w.owner, { searchId: s.id, listingIds: [listing] });
    expect(marked()).toEqual({ n: 0 });
    await undo(await lastId());
    expect(marked()).toEqual({ n: 1 });
  });

  test("hide and unhide", async () => {
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    await w.call("hide_listing", w.owner, { searchId: s.id, listingIds: [listing] });
    const hidden = () => w.db.query("SELECT COUNT(*) AS n FROM search_hides").get();
    expect(hidden()).toEqual({ n: 1 });
    await undo(await lastId());
    expect(hidden()).toEqual({ n: 0 });
  });

  test("feedback: its marks and signals go back as they were", async () => {
    const signals = () =>
      w.db.query("SELECT signal FROM condition_signals WHERE listing_id = ?").all(listing);
    await w.call("give_feedback", w.owner, { listingId: listing, vote: -1, reasons: ["damaged"] });
    const first = await lastId();
    await w.call("give_feedback", w.owner, {
      listingId: listing,
      vote: -1,
      reasons: ["scam", "not_interested"],
    });
    expect(signals()).toEqual([{ signal: "scam" }]);
    expect(mark()).toMatchObject({ verdict: "passed" });

    await undo(await lastId());
    expect(signals()).toEqual([{ signal: "damaged" }]);
    expect(mark()).toBeNull();
    await undo(first);
    expect(signals()).toEqual([]);
    expect(w.db.query("SELECT COUNT(*) AS n FROM feedback").get()).toEqual({ n: 0 });
  });

  test("claims about several listings are one action, undone together", async () => {
    const other = newListing("b");
    const third = newListing("c");
    // An assistant's claims need evidence, in bulk too.
    expect(
      (
        await refusal(
          w.call("add_claims", w.ownerAgent, {
            listingIds: [listing, other],
            attr: "model",
            value: "none",
          }),
        )
      )?.status,
    ).toBe(400);
    await w.call("add_claim", w.owner, { listingId: third, attr: "model", value: "none" });
    const made = await w.call<{ claims: { listingId: number; value: string }[] }>(
      "add_claims",
      w.ownerAgent,
      {
        listingIds: [listing, other, third],
        attr: "model",
        value: "none",
        evidence: "titles: battery holders",
      },
    );
    expect(made.claims.map((c) => c.listingId)).toEqual([listing, other, third]);
    const agentClaims = () =>
      w.db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM claims WHERE source = 'agent' AND withdrawn_at IS NULL",
        )
        .get()?.n;
    expect(agentClaims()).toBe(3);
    const acts = await activity();
    expect(acts[0]).toMatchObject({ op: "add_claims", undoable: true });
    await undo(acts[0]?.id as number);
    expect(agentClaims()).toBe(0);
    // One bad listing id: nothing is saved.
    const failed = await refusal(
      w.call("add_claims", w.owner, {
        listingIds: [listing, 999999],
        attr: "model",
        value: "none",
      }),
    );
    expect(failed).toMatchObject({ status: 404, message: "No such listing 999999." });
    expect(agentClaims()).toBe(0);
    // The owner's own claim on the third listing stays.
    expect(
      w.db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM claims WHERE source = 'user' AND withdrawn_at IS NULL",
        )
        .get()?.n,
    ).toBe(1);
  });

  test("a claim, and the claim it replaced", async () => {
    await w.call("add_claim", w.owner, { listingId: listing, attr: "model", value: "none" });
    const firstClaim = w.db.query<{ id: number }, []>("SELECT id FROM claims").get()?.id;
    await w.call("add_claim", w.ownerAgent, {
      listingId: listing,
      attr: "model",
      value: "none",
      evidence: "photo 2 shows a band only",
    });
    await w.call("add_claim", w.owner, { listingId: listing, attr: "model", value: "none" });
    const active = () =>
      w.db
        .query<{ id: number; source: string }, []>(
          "SELECT id, source FROM claims WHERE withdrawn_at IS NULL ORDER BY id",
        )
        .all();
    expect(active().map((c) => c.source)).toEqual(["agent", "user"]);
    await undo(await lastId());
    expect(active()).toEqual([
      { id: firstClaim as number, source: "user" },
      { id: (firstClaim as number) + 1, source: "agent" },
    ]);
  });

  test("searches: create and edit undo; delete can't be undone", async () => {
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    const created = await lastId();
    await w.call("update_search", w.owner, { searchId: s.id, name: "Watches", archived: true });
    await undo(await lastId());
    expect(w.db.query("SELECT name, archived_at AS a FROM searches").get()).toEqual({
      name: "garmin",
      a: null,
    });
    await undo(created);
    expect(w.db.query("SELECT COUNT(*) AS n FROM searches").get()).toEqual({ n: 0 });

    const t = await w.call<{ id: number }>("create_search", w.owner, { query: "fenix" });
    await w.call("delete_search", w.owner, { searchId: t.id });
    const r = await refusal(undo(await lastId()));
    expect(r).toEqual({ status: 409, message: "delete_search can't be undone." });
  });

  test("a want made from a saved search: undo removes the want and leaves the search", async () => {
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "fenix 8" });
    await w.call("want_from_search", w.owner, { searchId: s.id });
    expect(w.db.query("SELECT archived_at AS a FROM searches WHERE id = ?").get(s.id)).toEqual({
      a: null,
    });
    await undo(await lastId());
    expect(w.db.query("SELECT COUNT(*) AS n FROM wants").get()).toEqual({ n: 0 });
    expect(w.db.query("SELECT archived_at AS a FROM searches WHERE id = ?").get(s.id)).toEqual({
      a: null,
    });
  });

  test("preferences, suggestions and comparisons", async () => {
    await w.call("update_preferences", w.owner, { body: "Only sapphire." });
    await w.call("update_preferences", w.owner, { body: "Nothing over $600.", mode: "append" });
    await undo(await lastId());
    expect((await w.call<{ body: string }>("get_preferences", w.owner)).body).toBe(
      "Only sapphire.",
    );

    const sug = await w.call<{ id: number }>("suggest_preference", w.ownerAgent, {
      body: "Skip for-parts listings",
    });
    await w.call("resolve_suggestion", w.owner, { suggestionId: sug.id, decision: "accept" });
    expect((await w.call<{ body: string }>("get_preferences", w.owner)).body).toContain(
      "Skip for-parts",
    );
    await undo(await lastId());
    expect((await w.call<{ body: string }>("get_preferences", w.owner)).body).toBe(
      "Only sapphire.",
    );
    const pending = await w.call<{ items: { status: string }[] }>("list_suggestions", w.owner);
    expect(pending.items.map((s) => s.status)).toEqual(["pending"]);

    const other = newListing("b");
    const c = await w.call<{ id: number }>("create_comparison", w.owner, {
      name: "Fenixes",
      listingIds: [listing],
    });
    await w.call("update_comparison", w.owner, {
      comparisonId: c.id,
      add: [other],
      notes: { [listing]: "cleaner" },
    });
    await undo(await lastId());
    const back = await w.call<{
      items: { listings: { listingId: number; note: string | null }[] }[];
    }>("list_comparisons", w.owner);
    expect(back.items[0]?.listings).toEqual([
      expect.objectContaining({ listingId: listing, note: null }),
    ]);
    await w.call("delete_comparison", w.owner, { comparisonId: c.id });
    await undo(await lastId());
    expect(
      (await w.call<{ items: { id: number }[] }>("list_comparisons", w.owner)).items.map(
        (x) => x.id,
      ),
    ).toEqual([c.id]);
  });

  test("settings: your home and source defaults; the owner's instance settings", async () => {
    await w.call("update_settings", w.owner, {
      home: "78701",
      radiusMiles: 40,
      maxPages: 2,
      sources: { facebook: { options: { flavor: "x" } } },
    });
    const s = await w.call<{ home: { zip: string } | null; radiusMiles: number }>(
      "get_settings",
      w.owner,
    );
    expect(s).toMatchObject({ home: { zip: "78701" }, radiusMiles: 40, maxPages: 2 });
    await undo(await lastId());
    expect(await w.call("get_settings", w.owner)).toMatchObject({
      home: null,
      radiusMiles: null,
      maxPages: null,
      sources: { facebook: { enabled: true, settings: {} } },
    });

    await w.call("update_instance_settings", w.owner, {
      trustedHosts: ["deals.example"],
      ranking: { passed: -80 },
    });
    await undo(await lastId());
    const inst = w.env.instance.get();
    expect(inst.server.trusted_hosts).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(inst.ranking).toEqual({});
  });

  test("market knowledge: added observations go, a deleted one comes back with its id", async () => {
    await w.call("add_market_observations", w.owner, {
      items: [{ kind: "event", sourceLabel: "Black Friday", evidence: "store ad" }],
    });
    const count = () => w.db.query("SELECT COUNT(*) AS n FROM market_observations").get();
    await undo(await lastId());
    expect(count()).toEqual({ n: 0 });
    const again = await w.call<{ ids: number[] }>("add_market_observations", w.owner, {
      items: [{ kind: "event", sourceLabel: "Prime Day" }],
    });
    await w.call("delete_market_observation", w.owner, { observationId: again.ids[0] });
    await undo(await lastId());
    expect(w.db.query("SELECT id, source_label AS l FROM market_observations").all()).toEqual([
      { id: again.ids[0] as number, l: "Prime Day" },
    ]);
  });

  test("you can only see and undo your own activity", async () => {
    await w.call("mark_listing", w.owner, { listingId: listing, verdict: "saved" });
    const id = await lastId();
    expect(await activity(w.friend)).toEqual([]);
    expect(await refusal(undo(id, w.friend))).toEqual({
      status: 404,
      message: "No such activity.",
    });
    expect(mark()).toEqual({ verdict: "saved", target: null });
  });

  test("renaming a product to its own name changes nothing, so nothing is logged", async () => {
    const { id: modelId } = insertModel(
      w.db,
      {
        key: "code:0100290400",
        brand: "garmin",
        line: { key: "garmin|fenix 8", name: "Garmin Fenix 8" },
        displayName: "Garmin Fenix 8 47mm",
        status: "established",
      },
      T0,
    );
    await w.call("rename_product", w.owner, { modelId, displayName: "Garmin Fenix 8 47mm AMOLED" });
    const renamed = await lastId();
    await w.call("rename_product", w.owner, {
      modelId,
      displayName: " Garmin Fenix 8  47mm AMOLED ",
    });
    expect(await lastId()).toBe(renamed);
    expect((await activity())[0]).toMatchObject({ op: "rename_product", undoable: true });
  });
});
