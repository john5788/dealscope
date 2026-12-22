// SPDX-License-Identifier: AGPL-3.0-or-later
// Settings, sources, one listing, context and the change log through the operations (design §9.2).
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { CONFIG_TEMPLATE, fileInstanceStore, loadConfig } from "../src/config.ts";
import { Home } from "../src/home.ts";
import { ebay } from "../src/sources/ebay.ts";
import { type Source, SourceError } from "../src/sources/types.ts";
import { ctx, fakeHttp } from "./helpers/fake-http.ts";
import { item, page } from "./helpers/fake-source.ts";
import { opsWorld, refusal } from "./helpers/ops.ts";
import { makeTempDir } from "./helpers/tmp.ts";

describe("your settings", () => {
  test("home is a city or ZIP resolved from the places list, never coordinates", async () => {
    const w = opsWorld();
    const s = await w.call<{ home: { label: string; lat: number } }>("update_settings", w.owner, {
      home: "Austin, TX",
      radiusMiles: 30,
    });
    expect(s.home.label).toBe("Austin, TX");
    expect(
      (await refusal(w.call("update_settings", w.owner, { home: "Nowhereville Zzz" })))?.message,
    ).toContain("find_places");
    expect(
      (await refusal(w.call("update_settings", w.owner, { home: { lat: 1, lon: 2 } })))?.status,
    ).toBe(400);
  });

  test("source settings are checked against the source's own schema", async () => {
    const w = opsWorld();
    expect(
      (await refusal(w.call("update_settings", w.owner, { sources: { myspace: {} } })))?.message,
    ).toContain('Unknown source "myspace"');
    const bad = await refusal(
      w.call("update_settings", w.owner, { sources: { facebook: { options: { flavor: 3 } } } }),
    );
    expect(bad?.status).toBe(400);
    expect(bad?.message).toContain("flavor");
    const ok = await w.call<{ sources: Record<string, { enabled: boolean; settings: unknown }> }>(
      "update_settings",
      w.owner,
      { sources: { facebook: { enabled: false, options: { flavor: "spicy" } } } },
    );
    expect(ok.sources.facebook).toEqual({
      enabled: false,
      settings: { options: { flavor: "spicy" } },
    });
    const back = await w.call<{ sources: Record<string, { enabled: boolean }> }>(
      "update_settings",
      w.owner,
      {
        sources: { facebook: null },
      },
    );
    expect(back.sources.facebook?.enabled).toBe(true);
  });

  test("a category is set per search, never as a default for every search", async () => {
    const w = opsWorld({ sources: [ebay as Source<unknown>] });
    const bad = await refusal(
      w.call("update_settings", w.owner, {
        sources: { ebay: { options: { categoryIds: ["178893"] } } },
      }),
    );
    expect(bad?.status).toBe(400);
    expect(bad?.message).toContain("categoryIds");
    const ok = await w.call<{ sources: Record<string, { settings: unknown }> }>(
      "update_settings",
      w.owner,
      { sources: { ebay: { options: { sort: "price" } } } },
    );
    expect(ok.sources.ebay?.settings).toEqual({ options: { sort: "price" } });
  });

  test("list_sources gives each source's state and settings schema; test_source saves nothing", async () => {
    const w = opsWorld();
    const { sources } = await w.call<{
      sources: {
        name: string;
        ownerEnabled: boolean;
        configured: { ok: boolean };
        settingsSchema: { properties: object };
      }[];
    }>("list_sources", w.owner);
    expect(sources.map((s) => s.name)).toEqual(["facebook", "craigslist"]);
    expect(Object.keys(sources[0]?.settingsSchema.properties ?? {})).toEqual(["flavor", "tags"]);

    w.facebook.script = [page(item("x", 10, "Bike one"), item("y", 20, "Bike two"))];
    const t = await w.call<{ status: string; count: number; sample: string[] }>(
      "test_source",
      w.owner,
      {
        source: "facebook",
      },
    );
    expect(t).toMatchObject({ status: "ok", count: 2, sample: ["Bike one", "Bike two"] });
    expect(w.db.query("SELECT COUNT(*) AS n FROM listings").get()).toEqual({ n: 0 });
    // A blocked source stays blocked until a manual test succeeds; failed tests aren't counted.
    w.db.run("UPDATE source_health SET status = 'blocked', consecutive_failures = 3");
    const logged: [string, Record<string, unknown> | undefined][] = [];
    w.env.log = { warn: (msg, fields) => logged.push([msg, fields]) };
    w.facebook.script = [
      new SourceError("facebook: search failed: Rate limit exceeded", { code: 1 }),
    ];
    expect(await w.call("test_source", w.owner, { source: "facebook" })).toMatchObject({
      status: "error",
    });
    // The failure, with the site's details, goes to the server log.
    expect(logged).toEqual([
      [
        "facebook failed a test",
        {
          source: "facebook",
          kind: "SourceError",
          error: "facebook: search failed: Rate limit exceeded",
          detail: { code: 1 },
        },
      ],
    ]);
    expect(w.db.query("SELECT status, consecutive_failures AS n FROM source_health").get()).toEqual(
      {
        status: "blocked",
        n: 3,
      },
    );
    await w.call("test_source", w.owner, { source: "facebook" });
    expect(w.db.query("SELECT status FROM source_health").get()).toEqual({ status: "ok" });
    await w.call("update_settings", w.owner, { sources: { facebook: { enabled: false } } });
    expect(await w.call("test_source", w.owner, { source: "facebook" })).toMatchObject({
      status: "disabled",
    });
  });

  test("Craigslist regions: fetched once, cached, nearest your home first", async () => {
    const w = opsWorld();
    const areas = JSON.stringify([
      {
        Hostname: "austin",
        Description: "austin",
        Region: "TX",
        Country: "US",
        Latitude: 30.27,
        Longitude: -97.74,
      },
      {
        Hostname: "sanantonio",
        Description: "san antonio",
        Region: "TX",
        Country: "US",
        Latitude: 29.42,
        Longitude: -98.49,
      },
      {
        Hostname: "seattle",
        Description: "seattle",
        Region: "WA",
        Country: "US",
        Latitude: 47.6,
        Longitude: -122.33,
      },
    ]);
    const { http, requests } = fakeHttp(() => ({ body: areas }));
    w.env.contextFor = () => ctx(http);
    await w.call("update_settings", w.owner, { home: "Seattle, WA" });
    const r = await w.call<{
      near: string;
      regions: { hostname: string; distanceMiles: number }[];
    }>("list_craigslist_regions", w.owner);
    expect(r.near).toBe("Seattle, WA");
    expect(r.regions.map((x) => x.hostname)).toEqual(["seattle", "austin", "sanantonio"]);
    const near = await w.call<{ regions: { hostname: string }[] }>(
      "list_craigslist_regions",
      w.owner,
      {
        near: "San Antonio, TX",
        limit: 1,
      },
    );
    expect(near.regions.map((x) => x.hostname)).toEqual(["sanantonio"]);
    expect(requests).toHaveLength(1);
  });
});

describe("one listing, the context and the change log", () => {
  test("get_listing shows your notes and marks, others' claims without who, friends' warnings as counts", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [page(item("a", 300))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const id = (w.db.query<{ id: number }, []>("SELECT id FROM listings").get() as { id: number })
      .id;
    await w.call("add_note", w.owner, { listingId: id, body: "ask about the band" });
    await w.call("add_note", w.friend, { listingId: id, body: "friend's private note" });
    await w.call("give_feedback", w.friend, {
      listingId: id,
      vote: -1,
      reasons: ["damaged", "too_far"],
    });
    await w.call("add_claim", w.friend, { listingId: id, attr: "model", value: "none" });
    await w.call("mark_listing", w.owner, { listingId: id, targetPrice: 250 });

    const l = await w.call<{
      listing: { title: string };
      price: { current: number; history: { price: number }[] };
      notes: { body: string }[];
      mark: { targetPrice: number };
      feedback: { yours: unknown; friendWarnings: Record<string, number>; warnings: string[] };
      classification: { attributes: { model: { claims: { mine: boolean; value: string }[] } } };
    }>("get_listing", w.owner, { listingId: id });
    expect(l.listing.title).toBe("Garmin Fenix a");
    expect(l.price.current).toBe(300);
    expect(l.price.history.map((h) => h.price)).toEqual([300]);
    expect(l.notes.map((n) => n.body)).toEqual(["ask about the band"]);
    expect(l.mark.targetPrice).toBe(250);
    expect(l.feedback.yours).toBeNull();
    expect(l.feedback.friendWarnings).toEqual({ damaged: 1 });
    expect(l.feedback.warnings).toEqual(["flagged damaged by 1 person"]);
    expect(
      l.classification.attributes.model.claims.map((c) => ({ mine: c.mine, value: c.value })),
    ).toEqual([{ mine: false, value: "none" }]);
    expect(JSON.stringify(l)).not.toContain(`"userId"`);
    expect((await refusal(w.call("get_listing", w.owner, { listingId: 999 })))?.status).toBe(404);
  });

  test("get_context and whats_changed with its cursor", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const s = await w.call<{ id: number }>("create_search", w.owner, {
      query: "garmin fenix",
      name: "Fenix",
    });
    await w.call("update_preferences", w.owner, { body: "Only sapphire." });
    const ctx0 = await w.call<{
      changesCursor: number;
      searches: { name: string }[];
      preferences: { body: string };
    }>("get_context", w.owner);
    expect(ctx0).toMatchObject({
      changesCursor: 0,
      searches: [{ name: "Fenix" }],
      preferences: { body: "Only sapphire." },
    });

    w.facebook.script = [page(item("a", 300), item("b", 200))];
    await w.call("run_search", w.owner, { searchId: s.id });
    const first = await w.call<{ changes: { kind: string; title: string }[]; cursor: number }>(
      "whats_changed",
      w.owner,
      {
        since: ctx0.changesCursor,
      },
    );
    expect(first.changes.map((c) => c.kind)).toEqual(["new", "new"]);
    w.facebook.script = [page(item("a", 250), item("b", 200))];
    await w.call("run_search", w.owner, { searchId: s.id });
    const second = await w.call<{
      changes: { kind: string; oldValue: number; newValue: number }[];
    }>("whats_changed", w.owner, { since: first.cursor });
    expect(second.changes).toEqual([
      expect.objectContaining({ kind: "price_drop", oldValue: 300, newValue: 250 }),
    ]);
    expect((await w.call<{ changes: unknown[] }>("whats_changed", w.friend)).changes).toEqual([]);

    const id = (
      w.db.query<{ id: number }, []>("SELECT id FROM listings ORDER BY id").get() as { id: number }
    ).id;
    await w.call("mark_listing", w.owner, { listingId: id, verdict: "saved", targetPrice: 260 });
    await w.call("add_note", w.owner, { listingId: id, body: "nice" });
    const ctx1 = await w.call<{
      marked: { verdict: string; targetMet: boolean; notes: string[] }[];
    }>("get_context", w.owner);
    expect(ctx1.marked).toEqual([
      expect.objectContaining({ verdict: "saved", targetMet: true, notes: ["nice"] }),
    ]);
  });
});

describe("config.toml, edited by the owner", () => {
  test("an out-of-range edit is a 400 that names the setting", async () => {
    const w = opsWorld();
    const r = await refusal(
      w.call("update_instance_settings", w.owner, { sources: { facebook: { max_pages: 99 } } }),
    );
    expect(r?.status).toBe(400);
    expect(r?.message).toContain("sources.facebook.max_pages");
  });

  test("an edit is checked, written and applied; a bad one changes nothing", () => {
    const home = new Home(makeTempDir("home"));
    home.ensureLayout();
    writeFileSync(home.configFile, CONFIG_TEMPLATE);
    const store = fileInstanceStore(home, {}, loadConfig(home, {}));
    store.update({ sources: { facebook: { max_pages: 2 } }, ranking: { passed: -60 } });
    expect(store.get().sources.facebook.max_pages).toBe(2);
    const text = readFileSync(home.configFile, "utf8");
    expect(text).toContain("max_pages = 2");
    expect(loadConfig(home, {}).instance.ranking).toEqual({ passed: -60 });

    expect(() => store.update({ sources: { facebook: { max_pages: 99 } } })).toThrow(
      "sources.facebook.max_pages",
    );
    expect(readFileSync(home.configFile, "utf8")).toBe(text);
    expect(store.get().sources.facebook.max_pages).toBe(2);
  });
});
