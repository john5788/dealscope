// SPDX-License-Identifier: AGPL-3.0-or-later
// Calling operations (design §9): the calling user, permissions, validation, activity rows,
// compact lists, and a search from creation to ranked results.
import { describe, expect, test } from "bun:test";
import { recordSourceFailure } from "../src/db/repo/source-health.ts";
import { activityFor } from "../src/services/activity.ts";
import { addProductByHand } from "../src/services/catalog.ts";
import { craigslist } from "../src/sources/craigslist.ts";
import { SourceError } from "../src/sources/types.ts";
import { T0 } from "./helpers/db.ts";
import { fakeSource, item, page } from "./helpers/fake-source.ts";
import { opsWorld, refusal } from "./helpers/ops.ts";

describe("the runner", () => {
  test("owner operations refuse members", async () => {
    const w = opsWorld();
    expect(await refusal(w.call("get_instance_settings", w.friend))).toEqual({
      status: 403,
      message: "Only the owner can use get_instance_settings.",
    });
    expect(await refusal(w.call("get_instance_settings", w.owner))).toBeNull();
  });

  test("invalid input says which field and why", async () => {
    const w = opsWorld();
    const r = await refusal(w.call("create_search", w.owner, { query: "", nope: 1 }));
    expect(r?.status).toBe(400);
    expect(r?.message).toContain("query");
    expect(r?.message).toContain("nope");
  });

  test("service errors come back as 400 or 404 with their advice", async () => {
    const w = opsWorld();
    expect(await refusal(w.call("update_search", w.owner, { searchId: 99, name: "x" }))).toEqual({
      status: 404,
      message: "No such search.",
    });
    const r = await refusal(w.call("create_want", w.owner, { productIds: [12345] }));
    expect(r).toEqual({
      status: 400,
      message: "Unknown product 12345. Use the catalog search or ask for a catalog lookup first.",
    });
  });

  test("writes log one activity row with the caller's actor and channel; reads log nothing", async () => {
    const w = opsWorld();
    await w.call("list_searches", w.owner);
    const s = await w.call<{ id: number }>("create_search", w.ownerAgent, {
      query: "garmin fenix",
    });
    const rows = activityFor(w.db, w.owner.userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      op: "create_search",
      actor: "agent",
      via: "test-token",
      target: `search:${s.id}`,
    });
    expect(activityFor(w.db, w.friend.userId)).toEqual([]);
  });

  test("a refused write leaves no activity row and no change", async () => {
    const w = opsWorld();
    expect((await refusal(w.call("create_want", w.owner, { modelId: 404 })))?.status).toBe(400);
    expect(activityFor(w.db, w.owner.userId)).toEqual([]);
    expect(w.db.query("SELECT COUNT(*) AS n FROM wants").get()).toEqual({ n: 0 });
  });

  test("lists page with limit and cursor, and fields keeps rows short", async () => {
    const w = opsWorld();
    for (const q of ["a", "b", "c"]) await w.call("create_search", w.owner, { query: q });
    const first = await w.call<{
      items: { id: number; name?: string; query?: string }[];
      nextCursor: string;
      total: number;
    }>("list_searches", w.owner, { limit: 2, fields: "name" });
    expect(first.total).toBe(3);
    expect(first.items).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    const second = await w.call<{ items: { name: string }[]; nextCursor: string | null }>(
      "list_searches",
      w.owner,
      {
        limit: 2,
        cursor: first.nextCursor,
        fields: ["name"],
      },
    );
    expect(second.items.map((s) => s.name)).toEqual(["c"]);
    expect(second.nextCursor).toBeNull();
    expect((await refusal(w.call("list_searches", w.owner, { cursor: "bogus" })))?.status).toBe(
      400,
    );
  });
});

describe("a search, end to end through the operations", () => {
  test("create, run, results, mark, hide; runs are the caller's own", async () => {
    const w = opsWorld({ sources: [] });
    const cl = w.facebook;
    w.env.sources = [cl];
    cl.script = [page(item("a", 300), item("b", 250), item("c", 400, "Garmin Fenix band"))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    const run = await w.call<{ status: string; observed: number }>("run_search", w.owner, {
      searchId: s.id,
    });
    expect(run).toMatchObject({ status: "ok", observed: 3 });
    expect((await refusal(w.call("run_search", w.friend, { searchId: s.id })))?.status).toBe(404);

    const r = await w.call<{
      items: { listingId: number; title: string; new: boolean; price: number }[];
    }>("get_results", w.owner, { searchId: s.id, sort: "price_asc" });
    expect(r.items.map((i) => i.price)).toEqual([250, 300, 400]);
    expect(r.items.every((i) => i.new)).toBe(true);

    const [cheapest] = r.items;
    if (!cheapest) throw new Error("no results");
    await w.call("mark_listing", w.owner, { listingId: cheapest.listingId, verdict: "passed" });
    const hidePassed = await w.call<{ items: unknown[] }>("get_results", w.owner, {
      searchId: s.id,
      hidePassed: true,
    });
    expect(hidePassed.items).toHaveLength(2);

    await w.call("hide_listing", w.owner, { searchId: s.id, listingIds: [r.items[2]?.listingId] });
    const shown = await w.call<{ items: unknown[] }>("get_results", w.owner, { searchId: s.id });
    expect(shown.items).toHaveLength(2);
    const all = await w.call<{ items: { hidden: boolean }[] }>("get_results", w.owner, {
      searchId: s.id,
      includeHidden: true,
    });
    expect(all.items.filter((i) => i.hidden)).toHaveLength(1);

    const summary = await w.call<{ items: { counts: { total: number; new: number } }[] }>(
      "list_searches",
      w.owner,
    );
    expect(summary.items[0]?.counts).toMatchObject({ total: 3, new: 3 });
  });

  test("a source failing in a run goes to the server log, without the search's words", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const logged: [string, Record<string, unknown> | undefined][] = [];
    w.env.log = { warn: (msg, fields) => logged.push([msg, fields]) };
    w.facebook.script = [
      new SourceError("facebook: search failed: Rate limit exceeded", { code: 1675004 }),
    ];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "secret fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    expect(logged).toEqual([
      [
        "facebook failed in a run",
        {
          source: "facebook",
          kind: "SourceError",
          error: "facebook: search failed: Rate limit exceeded",
          detail: { code: 1675004 },
          pagesDone: 0,
        },
      ],
    ]);
    expect(JSON.stringify(logged)).not.toContain("secret");
  });

  test("run_search hands new listings' photos to the pre-warm hook", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const urls: string[][] = [];
    w.env.prewarmImages = (u) => urls.push(u);
    w.facebook.script = [
      page({ ...item("a", 100), imageUrl: "https://images.craigslist.org/a.jpg" }),
    ];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    await w.call("run_search", w.owner, { searchId: s.id });
    expect(urls).toEqual([["https://images.craigslist.org/a.jpg"]]);
  });

  test("an assistant may delete only its own scratch searches unless the user asked", async () => {
    const w = opsWorld();
    const saved = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    const scratch = await w.call<{ id: number }>("create_search", w.ownerAgent, {
      query: "fenix",
      kind: "scratch",
    });
    expect(
      (await refusal(w.call("delete_search", w.ownerAgent, { searchId: saved.id })))?.status,
    ).toBe(400);
    expect(
      await refusal(w.call("delete_search", w.ownerAgent, { searchId: scratch.id })),
    ).toBeNull();
    expect(
      await refusal(w.call("delete_search", w.ownerAgent, { searchId: saved.id, userAsked: true })),
    ).toBeNull();
  });

  test("the owner's settings apply at once: a source turned off isn't searched", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    await w.call("update_instance_settings", w.owner, {
      sources: { facebook: { enabled: false } },
    });
    const run = await w.call<{ status: string; sources: { status: string }[] }>(
      "run_search",
      w.owner,
      {
        searchId: s.id,
      },
    );
    expect(run.sources[0]?.status).toBe("disabled");
    expect(w.facebook.queries).toHaveLength(0);
    const got = await w.call<{ config: { sources: { facebook: { enabled: boolean } } } }>(
      "get_instance_settings",
      w.owner,
    );
    expect(got.config.sources.facebook.enabled).toBe(false);
  });

  test("listings marked wrong come after every unmarked one, whatever the scores", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [page(item("a", 600), item("b", 900), item("c", 950))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    type Rows = { items: { listingId: number; score: number; title: string }[] };
    const rows = () => w.call<Rows>("get_results", w.owner, { searchId: s.id });
    const cheap = (await rows()).items.find((i) => i.title.endsWith(" a"))?.listingId as number;
    // A cap high enough that the marked, cheaper listing still outscores the other.
    await w.call("update_instance_settings", w.owner, {
      ranking: { wrongProduct: 0, wrongProductCap: 100 },
    });
    await w.call("mark_wrong_product", w.owner, { searchId: s.id, listingIds: [cheap] });
    const r = (await rows()).items;
    expect(r.map((i) => i.listingId).at(-1)).toBe(cheap);
    expect(r.find((i) => i.listingId === cheap)?.score).toBeGreaterThan(r[0]?.score ?? 0);
  });

  test("wrong product sinks a listing in that search only", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [page(item("a", 300)), page(item("a", 300))];
    type Rows = {
      items: { listingId: number; score: number; wrongProduct: boolean; reasons: string[] }[];
    };
    const a = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    const b = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    await w.call("run_search", w.owner, { searchId: a.id });
    await w.call("run_search", w.owner, { searchId: b.id });
    const rows = (searchId: number) => w.call<Rows>("get_results", w.owner, { searchId });
    const before = (await rows(a.id)).items[0];
    const id = before?.listingId as number;
    const otherBefore = (await rows(b.id)).items[0];
    expect(otherBefore?.listingId).toBe(id);

    await w.call("mark_wrong_product", w.owner, { searchId: a.id, listingIds: [id] });
    const after = (await rows(a.id)).items[0];
    expect(after).toMatchObject({ wrongProduct: true });
    expect(after?.score ?? 1).toBeLessThanOrEqual(0);
    expect(after?.score ?? 0).toBeLessThan(before?.score ?? 0);
    expect(after?.reasons).toContain("you said it's the wrong product for this search");
    // The other search, your feedback and the listing's claims don't change.
    expect((await rows(b.id)).items[0]).toMatchObject({
      wrongProduct: false,
      score: otherBefore?.score,
    });
    expect(w.db.query("SELECT COUNT(*) AS n FROM feedback").get()).toEqual({ n: 0 });
    expect(w.db.query("SELECT COUNT(*) AS n FROM claims WHERE source = 'user'").get()).toEqual({
      n: 0,
    });
  });

  test("ranking weights the owner sets change scores, visibly", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [page(item("a", 300))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const before = await w.call<{ items: { listingId: number; score: number }[] }>(
      "get_results",
      w.owner,
      {
        searchId: s.id,
      },
    );
    const id = before.items[0]?.listingId as number;
    await w.call("give_feedback", w.owner, { listingId: id, vote: 1 });
    const mid = await w.call<{ items: { score: number }[] }>("get_results", w.owner, {
      searchId: s.id,
    });
    await w.call("update_instance_settings", w.owner, { ranking: { thumbsUp: 30 } });
    const after = await w.call<{ items: { score: number }[] }>("get_results", w.owner, {
      searchId: s.id,
    });
    expect((after.items[0]?.score ?? 0) - (mid.items[0]?.score ?? 0)).toBe(20);
    const settings = await w.call<{ rankingWeights: { thumbsUp: number; version: number } }>(
      "get_instance_settings",
      w.owner,
    );
    expect(settings.rankingWeights).toMatchObject({ thumbsUp: 30, version: 8 });
  });
});

describe("comparables without enough data", () => {
  test("the note says what there is and what it takes, line fallback included", async () => {
    const w = opsWorld();
    const p = addProductByHand(
      w.db,
      { brand: "Acme", name: "Zap 8 51mm", line: "Zap 8" },
      new Date().toISOString(),
    );
    const r = await w.call<{ comparables: { range: unknown } | null; note: string | null }>(
      "get_comparables",
      w.owner,
      { modelId: p.modelId },
    );
    expect(r.comparables?.range).toBeNull();
    expect(r.note).toContain("Not enough data for a price range yet: 0 eBay asking prices");
    expect(r.note).toContain("Acme Zap 8 line's real sales stand in");
  });

  test("a listing said to be no catalog product says so, not that the catalog doesn't know it", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [page(item("a", 30, "Milwaukee M18 Battery Holder"))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "milwaukee m18" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const id = w.db.query<{ id: number }, []>("SELECT id FROM listings").get()?.id as number;
    await w.call("add_claims", w.owner, { listingIds: [id], attr: "model", value: "none" });
    const r = await w.call<{ comparables: unknown; note: string | null }>(
      "get_comparables",
      w.owner,
      { listingId: id },
    );
    expect(r.comparables).toBeNull();
    expect(r.note).toContain("said to be no catalog product");
  });
});

describe("ids", () => {
  test("a deleted row's id is never handed out again, so old activity stays unambiguous", async () => {
    const w = opsWorld();
    const first = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    await w.call("delete_search", w.owner, { searchId: first.id });
    const next = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    expect(next.id).toBeGreaterThan(first.id);
  });
});

describe("sources that can't search for you yet", () => {
  test("say so in list_sources and get_context, with what's missing", async () => {
    const w = opsWorld({ sources: [craigslist] });
    const list = await w.call<{ sources: { name: string; configured: unknown }[] }>(
      "list_sources",
      w.owner,
    );
    expect(list.sources[0]?.configured).toEqual({
      ok: false,
      reason: "pick at least one Craigslist region on the Sources page",
    });
    const ctx = await w.call<{ sources: { status: string; reason: string | null }[] }>(
      "get_context",
      w.owner,
    );
    expect(ctx.sources[0]).toMatchObject({ status: "not_configured", reason: expect.any(String) });
  });

  test("get_context says why a failing source is paused, and when it's tried again", async () => {
    const w = opsWorld({ sources: [fakeSource("facebook")] });
    for (const i of [1, 2, 3])
      recordSourceFailure(
        w.db,
        "facebook",
        { blocked: false, message: `HTTP 429 for "secret search ${i}"` },
        T0,
      );
    const ctx = await w.call<{ sources: { status: string; reason: string | null }[] }>(
      "get_context",
      w.owner,
    );
    expect(ctx.sources[0]?.status).toBe("degraded");
    expect(ctx.sources[0]?.reason).toContain("facebook 3 failures in a row: paused until");
    expect(ctx.sources[0]?.reason).not.toContain("secret search");
  });
});
