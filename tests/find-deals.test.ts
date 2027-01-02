// SPDX-License-Identifier: AGPL-3.0-or-later
// find_deals (design §10.1, §16): candidate selection, the staleness threshold, passed, hidden,
// thumbs-downed and scam-flagged listings left out, wants first, and the cursor. And photos as
// images (design §10.5).
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { getAgentState } from "../src/db/repo/agent-state.ts";
import { insertChange } from "../src/db/repo/changes.ts";
import { putDetails } from "../src/db/repo/listings.ts";
import { addRequest } from "../src/db/repo/usage.ts";
import { CURSOR_KEY, type FindDealsResult, type ListingPhotos } from "../src/services/agent.ts";
import { listingPricing } from "../src/services/comps.ts";
import { remember } from "../src/services/remember.ts";
import { T0 } from "./helpers/db.ts";
import { fakeSource, item, page } from "./helpers/fake-source.ts";
import { opsWorld } from "./helpers/ops.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const HOUR = 3600_000;

async function world() {
  const w = opsWorld({ sources: [] });
  w.env.sources = [w.facebook];
  w.facebook.script = [
    page(item("a", 300), item("b", 250), item("c", 400), item("d", 500), item("e", 350)),
  ];
  const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
  await w.call("run_search", w.owner, { searchId: s.id });
  const r = await w.call<{ items: { listingId: number; title: string }[] }>(
    "get_results",
    w.owner,
    {
      searchId: s.id,
    },
  );
  const id = (x: string) => {
    const it = r.items.find((i) => i.title === `Garmin Fenix ${x}`);
    if (!it) throw new Error(`no ${x}`);
    return it.listingId;
  };
  const deals = (input: Record<string, unknown> = {}) =>
    w.call<FindDealsResult>("find_deals", w.ownerAgent, input);
  return { w, s, id, deals };
}

/** Said of a listing with no comparable price: these tests' catalog is empty. */
const unjudged = "price not judged: no comparable prices for it yet";

const titles = (r: FindDealsResult) => r.deals.map((d) => d.title.replace("Garmin Fenix ", ""));

describe("find_deals", () => {
  test("new listings come back with why; passed, hidden, 👎 and scam-flagged ones don't", async () => {
    const { w, s, id, deals } = await world();
    await w.call("mark_listing", w.owner, { listingId: id("b"), verdict: "passed" });
    await w.call("hide_listing", w.owner, { searchId: s.id, listingIds: [id("c")] });
    await w.call("give_feedback", w.owner, { listingId: id("d"), vote: -1 });
    await w.call("give_feedback", w.ownerAgent, {
      listingId: id("e"),
      vote: -1,
      reasons: ["scam"],
      note: "stock photos, price far too low",
    });
    const r = await deals();
    expect(r.refreshed).toEqual([]);
    expect(titles(r)).toEqual(["a"]);
    expect(r.deals[0]).toMatchObject({
      search: { id: s.id, name: "garmin fenix" },
      want: null,
      price: 300,
      reviewedByAgent: false,
    });
    expect(r.deals[0]?.why).toEqual(["new", "not reviewed by you yet", unjudged]);
    expect(r.deals[0]?.reasons.length).toBeGreaterThan(0);
  });

  test("the cursor: news comes once; unreviewed listings stay until the assistant gives feedback", async () => {
    const { w, id, deals } = await world();
    const first = await deals();
    expect(first.previousCursor).toBe(0);
    expect(first.cursor).toBeGreaterThan(0);
    expect(getAgentState(w.db, w.owner.userId, CURSOR_KEY)).toBe(String(first.cursor));
    expect(first.deals.every((d) => d.why.includes("new"))).toBe(true);

    // Nothing changed: the best three the assistant hasn't reviewed come back, without "new".
    const second = await deals();
    expect(second.previousCursor).toBe(first.cursor);
    expect(second.deals).toHaveLength(3);
    expect(second.deals.every((d) => d.why.join() === `not reviewed by you yet,${unjudged}`)).toBe(
      true,
    );

    for (const d of second.deals)
      await w.call("give_feedback", w.ownerAgent, {
        listingId: d.listingId,
        vote: 1,
        note: "fine",
      });
    // The assistant judged the best ones and nothing changed: nothing to show.
    expect((await deals()).deals).toEqual([]);
    expect(id("a")).toBeGreaterThan(0);
  });

  test("a target met is news, even on a listing the assistant already judged", async () => {
    const { w, s, id, deals } = await world();
    await w.call("give_feedback", w.ownerAgent, { listingId: id("a"), vote: 1, note: "clean" });
    await w.call("mark_listing", w.owner, { listingId: id("a"), targetPrice: 280 });
    await deals();
    w.facebook.script.push(
      page(item("a", 270), item("b", 250), item("c", 400), item("d", 500), item("e", 350)),
    );
    await w.call("run_search", w.owner, { searchId: s.id });
    const r = await deals({ refresh: false });
    const a = r.deals.find((d) => d.listingId === id("a"));
    expect(a?.why).toEqual(["price dropped $30", "at or under your $280 target"]);
    expect(a?.reviewedByAgent).toBe(true);
  });

  test("wait: stale searches are refreshed first, and the drops show; refresh: false skips that", async () => {
    const { w, s, deals } = await world();
    await deals();
    w.facebook.script.push(
      page(item("a", 260), item("b", 250), item("c", 400), item("d", 500), item("e", 350)),
    );
    // Just run: nothing is stale.
    expect((await deals({ refresh: true })).refreshed).toEqual([]);
    // Three hours later the search is stale (the threshold is 2 hours).
    w.env.now = () => new Date(Date.parse(T0) + 3 * HOUR);
    expect((await deals({ refresh: false, wait: true })).refreshed).toEqual([]);
    const r = await deals({ wait: true });
    expect(r.refreshing).toEqual([]);
    expect(r.asOf).toBe(w.env.now().toISOString());
    expect(r.refreshed).toEqual([
      { searchId: s.id, name: "garmin fenix", status: "ok", error: null },
    ]);
    const a = r.deals.find((d) => d.title === "Garmin Fenix a");
    expect(a?.why).toContain("price dropped $40");
    expect(a?.price).toBe(260);
  });

  test("it answers from what's stored, says how old that is, and refreshes behind the answer", async () => {
    const { w, s, id, deals } = await world();
    await deals();
    w.env.now = () => new Date(Date.parse(T0) + 3 * HOUR);
    let finish!: () => void;
    const site = new Promise<void>((r) => {
      finish = r;
    });
    const found = page(item("a", 260), item("b", 250), item("c", 400));
    w.facebook.script.push(() => site.then(() => found));
    // The site hasn't answered yet; find_deals has.
    const r = await deals();
    expect(r.refreshed).toEqual([]);
    expect(r.refreshing).toEqual([{ searchId: s.id, name: "garmin fenix", lastRunAt: T0 }]);
    expect(r.asOf).toBe(T0);
    expect(r.deals.find((d) => d.listingId === id("a"))?.price).toBe(300);
    // Asked again meanwhile, it joins the run that's going.
    expect((await deals()).refreshing).toHaveLength(1);
    expect(w.env.queue.running()).toBe(1);
    finish();
    await w.env.queue.idle();
    // What the run found is news for the next call.
    const next = await deals();
    expect(next.refreshing).toEqual([]);
    expect(next.asOf).toBe(w.env.now().toISOString());
    const a = next.deals.find((d) => d.listingId === id("a"));
    expect(a?.why).toContain("price dropped $40");
  });

  test("the refresh behind it keeps to the pace a site allows, the oldest searches first", async () => {
    const { w, s, deals } = await world();
    for (const query of ["one", "two", "three"]) await w.call("create_search", w.owner, { query });
    w.facebook.pace = { perHour: 8, perRun: () => 4 };
    w.env.now = () => new Date(Date.parse(T0) + 3 * HOUR);
    const r = await deals();
    expect(r.asOf).toBeNull();
    expect(r.refreshing.map((x) => x.name)).toEqual(["one", "two"]);
    expect(r.notRefreshed.map((x) => x.searchId)).toContain(s.id);
    expect(r.notRefreshed[0]?.reason).toContain("facebook has had its share of requests");
    await w.env.queue.idle();
    // Asked to wait, it runs them all: only the owner's budget limits that.
    expect((await deals({ wait: true })).refreshed.map((x) => x.name).sort()).toEqual([
      "garmin fenix",
      "three",
    ]);
  });

  test("once the refresh behind it is done, the next call's ranking is ready", async () => {
    const { w, s, deals } = await world();
    const now = new Date(Date.parse(T0) + 3 * HOUR);
    w.env.now = () => now;
    w.facebook.script.push(page(item("a", 260), item("b", 250)));
    expect((await deals()).refreshing).toHaveLength(1);
    await w.env.queue.idle();
    await Bun.sleep(5);
    const view = { searchId: s.id, wantId: undefined };
    const key = ["results", w.owner.userId, view, w.env.rankingWeights(), []];
    const kept = remember<{ items: unknown[] }>(w.db, key, now.toISOString(), () => {
      throw new Error("it isn't");
    });
    expect(kept.items).toHaveLength(5);
  });

  test("only the site that's had its share is left out, and goes first to who went without", async () => {
    const { w, s, deals } = await world();
    const offerup = fakeSource("offerup");
    w.env.sources = [w.facebook, offerup];
    for (const query of ["one", "two"]) await w.call("create_search", w.owner, { query });
    // A run asks for a token and 3 pages: room for one.
    w.facebook.pace = { perHour: 7, perRun: (pages) => pages + 1 };
    const sent = w.facebook.queries.length;
    let now = Date.parse(T0) + 3 * HOUR;
    w.env.now = () => new Date(now);
    const r = await deals();
    expect(r.notRefreshed).toEqual([]);
    expect(r.refreshing.map((x) => [x.name, x.without])).toEqual([
      ["one", undefined],
      ["two", ["facebook"]],
      ["garmin fenix", ["facebook"]],
    ]);
    await w.env.queue.idle();
    expect(w.facebook.queries.length - sent).toBe(1);
    expect(offerup.queries).toHaveLength(3);
    // Its listings weren't looked for, so they aren't missing.
    const left = await w.call<{ items: { missing: boolean }[] }>("get_results", w.owner, {
      searchId: s.id,
    });
    expect(left.items).toHaveLength(5);
    expect(left.items.every((i) => !i.missing)).toBe(true);
    now += 3 * HOUR;
    const next = await deals();
    expect(next.refreshing.filter((x) => !x.without).map((x) => x.name)).toEqual(["two"]);
    await w.env.queue.idle();
  });

  test("a run without some sites isn't the one a person's own run joins", async () => {
    const { w, s, deals } = await world();
    const offerup = fakeSource("offerup");
    w.env.sources = [w.facebook, offerup];
    w.facebook.pace = { perHour: 1, perRun: () => 1 };
    addRequest(w.db, "facebook", 1, new Date(Date.parse(T0) + 3 * HOUR).toISOString());
    w.env.now = () => new Date(Date.parse(T0) + 3 * HOUR);
    let finish!: () => void;
    offerup.script.push(
      () =>
        new Promise((r) => {
          finish = () => r(page());
        }),
    );
    const sent = w.facebook.queries.length;
    expect((await deals()).refreshing[0]?.without).toEqual(["facebook"]);
    const own = w.call("run_search", w.owner, { searchId: s.id });
    finish();
    await own;
    expect(w.facebook.queries.length - sent).toBe(1);
  });

  test("a change of a cent isn't a price drop", async () => {
    const { w, s, id, deals } = await world();
    const since = (await deals()).cursor;
    w.facebook.script.push(
      page(item("a", 299.99), item("b", 248), item("c", 400), item("d", 500), item("e", 350)),
    );
    await w.call("run_search", w.owner, { searchId: s.id });
    const log = await w.call<{ changes: unknown[] }>("whats_changed", w.owner, { since });
    // $2 off $250 is under 1%.
    expect(log.changes).toEqual([]);
    // One logged by an earlier release isn't told either.
    insertChange(w.db, {
      userId: w.owner.userId,
      searchId: s.id,
      listingId: id("a"),
      kind: "price_drop",
      oldValue: 300,
      newValue: 299.99,
      runId: null,
      createdAt: T0,
    });
    const r = await deals({ refresh: false });
    expect(r.deals.flatMap((d) => d.why).filter((x) => x.includes("dropped"))).toEqual([]);
  });

  test("a price drop is logged with the old price and the new, and find_deals says by how much", async () => {
    const { w, s, id, deals } = await world();
    const since = (await deals()).cursor;
    // The assistant judged them all, so only what changed is news.
    for (const x of ["a", "b", "c", "d", "e"])
      await w.call("give_feedback", w.ownerAgent, { listingId: id(x), vote: 1, note: "fine" });
    w.facebook.script.push(
      page(item("a", 260), item("b", 275), item("c", 400), item("d", 500), item("e", 350)),
    );
    await w.call("run_search", w.owner, { searchId: s.id });
    const log = await w.call<{
      changes: { kind: string; listingId: number; oldValue: number; newValue: number }[];
    }>("whats_changed", w.owner, { since });
    expect(log.changes.map((c) => [c.kind, c.listingId, c.oldValue, c.newValue])).toEqual([
      ["price_drop", id("a"), 300, 260],
      ["price_rise", id("b"), 250, 275],
    ]);
    const r = await deals({ refresh: false });
    expect(r.deals.map((d) => [d.listingId, d.price, d.why[0]])).toEqual([
      [id("a"), 260, "price dropped $40"],
    ]);
    // Told once: with no new drop, it isn't news again.
    expect((await deals({ refresh: false })).deals).toEqual([]);
  });

  test("one pruned from a search isn't offered from it again, even when its price drops", async () => {
    const { w, s, id, deals } = await world();
    await w.call("mark_wrong_product", w.ownerAgent, { searchId: s.id, listingIds: [id("b")] });
    expect(titles(await deals()).sort()).toEqual(["a", "c", "d", "e"]);
    w.facebook.script.push(
      page(item("a", 300), item("b", 150), item("c", 400), item("d", 500), item("e", 350)),
    );
    await w.call("run_search", w.owner, { searchId: s.id });
    expect(titles(await deals())).not.toContain("b");
    // It was pruned from that search only: one it's right for still offers it.
    const other = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin" });
    w.facebook.script.push(page(item("b", 150)));
    await w.call("run_search", w.owner, { searchId: other.id });
    const b = (await deals()).deals.find((d) => d.listingId === id("b"));
    expect(b?.search?.id).toBe(other.id);
  });

  test("your wants' matches come first", async () => {
    const { w, deals } = await world();
    const want = await w.call<{ want: { id: number; name: string } }>("create_want", w.owner, {
      spec: "garmin fenix",
    });
    w.facebook.script.push(page(item("a", 300), item("f", 280)));
    await w.call("run_want", w.owner, { wantId: want.want.id });
    const r = await deals({ refresh: false });
    expect(r.deals[0]?.want).toMatchObject({ id: want.want.id });
    const firstSearch = r.deals.findIndex((d) => d.want === null);
    expect(r.deals.slice(0, firstSearch).every((d) => d.want !== null)).toBe(true);
    // A listing appears once, under the want.
    const ids = r.deals.map((d) => d.listingId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("listings with no comparable price come after the judged ones, and say so", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    await w.call("add_product", w.owner, {
      brand: "Milwaukee",
      name: "M18 REDLITHIUM XC5.0 Battery",
      line: "Milwaukee M18",
      partNumber: "48-11-1850",
    });
    const battery = (n: number, price: number) =>
      item(`k${n}`, price, `Milwaukee M18 REDLITHIUM XC5.0 Battery 48-11-1850 #${n}`);
    w.facebook.script = [
      page(
        // Cheap next to the others, and nothing says what it's worth.
        item("x", 35, "Milwaukee M18 Thumbstick Kit"),
        ...[80, 85, 90, 95, 120, 150].map((price, i) => battery(i, price)),
      ),
    ];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "milwaukee m18" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const scores = await w.call<{ items: { title: string; score: number }[] }>(
      "get_results",
      w.owner,
      { searchId: s.id },
    );
    const r = await w.call<FindDealsResult>("find_deals", w.ownerAgent, { refresh: false });
    expect(r.deals).toHaveLength(7);
    expect(r.deals.slice(0, 6).every((d) => d.comparable !== null)).toBe(true);
    expect(r.deals.slice(0, 6).flatMap((d) => d.why)).not.toContain(unjudged);
    expect(r.deals[6]).toMatchObject({ title: "Milwaukee M18 Thumbstick Kit", comparable: null });
    expect(r.deals[6]?.why).toContain(unjudged);
    // It's first in the search itself, where it's only the cheapest.
    expect(scores.items[0]?.title).toContain("Kit");

    // A target of yours that it meets is a judgment too.
    await w.call("mark_listing", w.owner, {
      listingId: r.deals[6]?.listingId,
      targetPrice: 40,
    });
    const again = await w.call<FindDealsResult>("find_deals", w.ownerAgent, { refresh: false });
    const kit = again.deals.find((d) => d.title.includes("Kit"));
    expect(kit?.why).not.toContain(unjudged);
  });

  test("what Dealscope itself calls a possible scam is left out, whatever its news, with no offer", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const p = await w.call<{ modelId: number }>("add_product", w.owner, {
      brand: "Milwaukee",
      name: "M18 REDLITHIUM XC5.0 Battery",
      line: "Milwaukee M18",
      partNumber: "48-11-1850",
    });
    const battery = (n: string, price: number) =>
      item(n, price, `Milwaukee M18 REDLITHIUM XC5.0 Battery 48-11-1850 #${n}`);
    const good = [80, 85, 90, 95, 120, 150].map((price, i) => battery(`k${i}`, price));
    // Far under the others; and look-alike letters (Cyrillic а, е) at an ordinary price.
    const cheap = battery("cheap", 20);
    const fake = item("fake", 88, "Milw\u0430uk\u0435e M18 REDLITHIUM XC5.0 Battery 48-11-1850");
    w.facebook.script = [page(...good, cheap, fake), page(...good), page(...good, cheap, fake)];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "milwaukee m18" });
    const want = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      productIds: [p.modelId],
    });
    const run = () => w.call("run_search", w.owner, { searchId: s.id });
    await run();
    const rows = await w.call<{
      items: { listingId: number; title: string; warnings: string[] }[];
    }>("get_results", w.owner, { searchId: s.id });
    const flagged = rows.items.filter((i) => i.warnings.length);
    expect(flagged.map((i) => i.title).sort()).toEqual([cheap.title, fake.title].sort());
    const deals = () => w.call<FindDealsResult>("find_deals", w.ownerAgent, { refresh: false });
    const check = (r: FindDealsResult) => {
      expect(r.deals.length).toBeGreaterThan(0);
      for (const f of flagged) expect(r.deals.map((d) => d.listingId)).not.toContain(f.listingId);
    };
    check(await deals()); // new
    await run();
    await run();
    for (const f of flagged) {
      // A target it meets is no reason either.
      await w.call("mark_listing", w.owner, { listingId: f.listingId, targetPrice: 100 });
      insertChange(w.db, {
        userId: w.owner.userId,
        searchId: s.id,
        listingId: f.listingId,
        kind: "back",
        runId: null,
        createdAt: T0,
      });
    }
    check(await deals()); // back on sale
    const now = w.env.now().toISOString();
    for (const f of flagged)
      expect(listingPricing(w.db, w.owner.userId, f.listingId, now)?.offer).toBeNull();
    const ok = rows.items.find((i) => i.title === good[0]?.title);
    expect(listingPricing(w.db, w.owner.userId, ok?.listingId ?? 0, now)?.offer).not.toBeNull();
    const context = await w.call<{ wants: { id: number; best: { listingId: number }[] }[] }>(
      "get_context",
      w.ownerAgent,
    );
    const best = context.wants.find((x) => x.id === want.want.id)?.best.map((b) => b.listingId);
    expect(best?.length).toBeGreaterThan(0);
    for (const f of flagged) expect(best).not.toContain(f.listingId);
  });

  test("a want's match keeps its place under the limit, judged or not", async () => {
    const { w, deals } = await world();
    const want = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      spec: "garmin fenix",
    });
    w.facebook.script.push(page(item("a", 300), item("f", 280)));
    await w.call("run_want", w.owner, { wantId: want.want.id });
    const r = await deals({ refresh: false, limit: 1 });
    expect(r.deals[0]?.want?.id).toBe(want.want.id);
    expect(r.deals[0]?.why).toContain(unjudged);
  });

  test("the limit, with how many more there were", async () => {
    const { deals } = await world();
    const r = await deals({ limit: 2 });
    expect(r.deals).toHaveLength(2);
    expect(r.more).toBe(3);
  });

  test("a high limit isn't held to five per search: the rest fill up after each one's first five", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const many = Array.from({ length: 8 }, (_, i) => item(`n${i}`, 200 + i * 10));
    w.facebook.script = [page(...many)];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const deals = (input: Record<string, unknown>) =>
      w.call<FindDealsResult>("find_deals", w.ownerAgent, input);
    const r = await deals({ refresh: false, limit: 50 });
    expect(r.deals).toHaveLength(8);
    expect(r.more).toBe(0);
  });

  test("it's the assistant's call in the activity log, and can't be undone", async () => {
    const { w, deals } = await world();
    await deals();
    const log = await w.call<{ items: { op: string; actor: string; undoable: boolean }[] }>(
      "list_activity",
      w.owner,
      { limit: 1 },
    );
    expect(log.items[0]).toMatchObject({ op: "find_deals", actor: "agent", undoable: false });
  });
});

describe("get_listing_photos", () => {
  async function withPhotos() {
    const { w, id } = await world();
    const dir = makeTempDir("photos");
    const files: Record<string, string> = {};
    const fake = async (url: string) => {
      const name = url.split("/").pop() ?? "x";
      const path = join(dir, `${name}.jpg`);
      if (!(url in files)) {
        await Bun.write(
          path,
          url.includes("huge") ? new Uint8Array(4 * 1024 * 1024) : `jpeg:${url}`,
        );
        files[url] = path;
      }
      return { path, contentType: "image/jpeg" };
    };
    w.env.images = { get: fake };
    const photos = (listingId: number, more: Record<string, unknown> = {}) =>
      w.call<ListingPhotos>("get_listing_photos", w.ownerAgent, { listingId, ...more });
    return { w, id, photos };
  }

  test("without details there's only the thumbnail, and it says how to get the rest", async () => {
    const { w, id, photos } = await withPhotos();
    w.db.run("UPDATE listings SET image_url = ? WHERE id = ?", [
      "https://scontent.fbcdn.net/thumb-a",
      id("a"),
    ]);
    const p = await photos(id("a"));
    expect(p.total).toBe(1);
    expect(p.images.map((i) => i.url)).toEqual(["https://scontent.fbcdn.net/thumb-a"]);
    expect(Buffer.from(p.images[0]?.data ?? "", "base64").toString()).toBe(
      "jpeg:https://scontent.fbcdn.net/thumb-a",
    );
    // The real Facebook source can fetch details; this fake one doesn't say so yet.
    expect(p.note).toContain("details can't be fetched");
    w.facebook.capabilities = new Set([...w.facebook.capabilities, "details"]);
    expect((await photos(id("a"))).note).toContain("listings → details");
  });

  test("the details' photos, a few at a time; too large ones are skipped and said so", async () => {
    const { w, id, photos } = await withPhotos();
    putDetails(
      w.db,
      id("a"),
      {
        description: "Like new",
        photos: [1, 2, 3]
          .map((n) => `https://scontent.fbcdn.net/p${n}`)
          .concat("https://scontent.fbcdn.net/huge"),
        postedAt: null,
      },
      T0,
    );
    const first = await photos(id("a"), { maxPhotos: 2 });
    expect(first).toMatchObject({ total: 4, note: null, skipped: [] });
    expect(first.images.map((i) => i.url.split("/").pop())).toEqual(["p1", "p2"]);
    const rest = await photos(id("a"), { maxPhotos: 4, photoOffset: 2 });
    expect(rest.images.map((i) => i.url.split("/").pop())).toEqual(["p3"]);
    expect(rest.skipped).toEqual([
      { url: "https://scontent.fbcdn.net/huge", reason: "larger than 3.5 MB" },
    ]);
  });
});
