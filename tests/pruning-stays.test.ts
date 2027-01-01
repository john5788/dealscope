// SPDX-License-Identifier: AGPL-3.0-or-later
// What people and assistants said about listings outlasts what the app does by itself: another run, and an
// upgrade, whose newer rules and catalog sort every listing again (design §7.3, §7.5).
import { expect, test } from "bun:test";
import { mineSample } from "../src/catalog/mining.ts";
import { bumpCatalogVersion, catalogVersion, getModelByKey } from "../src/db/repo/catalog.ts";
import { staleListings } from "../src/db/repo/classifications.ts";
import type { OpOutput } from "../src/ops/registry.ts";
import { applyMining } from "../src/services/catalog.ts";
import { reclassifyStale } from "../src/services/classification.ts";
import { garminSample } from "./fixtures/catalog/samples.ts";
import { T0 } from "./helpers/db.ts";
import { item, page } from "./helpers/fake-source.ts";
import { opsWorld } from "./helpers/ops.ts";

const DAY = 24 * 3600_000;

test("pruned and claimed listings stay that way after another run and an upgrade", async () => {
  const w = opsWorld({ sources: [] });
  w.env.sources = [w.facebook];
  const s = garminSample();
  const sample = { query: "garmin fenix 8", items: s.items.length, details: s.details };
  for (let i = 0; i < 2; i++) applyMining(w.db, mineSample(s.items), sample, T0);
  const f51 = getModelByKey(w.db, "code:0100290500")?.id as number;
  const f47 = getModelByKey(w.db, "code:0100290400")?.id as number;

  const title = "Garmin Fenix 8 51mm AMOLED";
  const listings = ["kept", "pruned", "hidden", "none", "other"].map((id, i) =>
    item(id, 500 + i * 10, title),
  );
  const search = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
  const want = await w.call<{ want: { id: number } }>("create_want", w.owner, {
    productIds: [f51],
  });
  const other = await w.call<{ want: { id: number } }>("create_want", w.owner, {
    productIds: [f47],
  });
  const run = async () => {
    w.facebook.script = [page(...listings)];
    await w.call("run_search", w.owner, { searchId: search.id });
  };
  await run();
  const ids = new Map(
    w.db
      .query<{ id: number; name: string }, []>("SELECT id, source_listing_id AS name FROM listings")
      .all()
      .map((l) => [l.name, l.id]),
  );
  const id = (name: string) => ids.get(name) as number;
  const nameOf = (listingId: number) => [...ids].find(([, x]) => x === listingId)?.[0] ?? "?";
  const matches = async (wantId: number) =>
    (await w.call<OpOutput<"get_results">>("get_results", w.owner, { wantId })).items
      .filter((i) => i.level === "match" || i.level === "likely")
      .map((i) => nameOf(i.listingId))
      .sort();
  expect(await matches(want.want.id)).toEqual(["hidden", "kept", "none", "other", "pruned"]);

  await w.call("mark_wrong_product", w.ownerAgent, {
    searchId: search.id,
    listingIds: [id("pruned")],
  });
  await w.call("hide_listing", w.owner, { searchId: search.id, listingIds: [id("hidden")] });
  const claim = (name: string, value: string) =>
    w.call("add_claims", w.ownerAgent, {
      listingIds: [id(name)],
      attr: "model",
      value,
      evidence: "the photos show it",
    });
  await claim("none", "none");
  await claim("other", String(f47));

  const check = async () => {
    const r = await w.call<OpOutput<"get_results">>("get_results", w.owner, {
      searchId: search.id,
      includeHidden: true,
    });
    const row = (name: string) => r.items.find((i) => i.listingId === id(name));
    expect(r.items.filter((i) => i.wrongProduct).map((i) => nameOf(i.listingId))).toEqual([
      "pruned",
    ]);
    expect(row("pruned")?.score).toBeLessThanOrEqual(0);
    expect(r.items.at(-1)?.listingId).toBe(id("pruned"));
    expect(r.items.filter((i) => i.hidden).map((i) => nameOf(i.listingId))).toEqual(["hidden"]);
    expect(row("none")?.modelId).toBeNull();
    expect(row("other")?.modelId).toBe(f47);
    expect(row("kept")?.modelId).toBe(f51);
    expect(await matches(want.want.id)).toEqual(["hidden", "kept", "pruned"]);
    expect(await matches(other.want.id)).toEqual(["other"]);
  };
  await check();

  // Another run finds them all again, a day later.
  w.env.now = () => new Date(Date.parse(T0) + DAY);
  await run();
  await check();

  // An upgrade: listings sorted by older rules, against an older catalog, are sorted again at startup.
  w.db.run("UPDATE classifications SET flags_json = json_set(flags_json, '$.rules', 1)");
  bumpCatalogVersion(w.db, T0);
  expect(staleListings(w.db, catalogVersion(w.db))).toHaveLength(listings.length);
  reclassifyStale(w.db, new Date(Date.parse(T0) + DAY).toISOString());
  expect(staleListings(w.db, catalogVersion(w.db))).toEqual([]);
  await check();
  await run();
  await check();
});
