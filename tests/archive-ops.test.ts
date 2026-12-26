// SPDX-License-Identifier: AGPL-3.0-or-later
// Archiving and restoring through the operations (design §5.3, §9.2), what counts as using a
// search or want, and the distance a local listing's row carries (design §6.3).
import { describe, expect, test } from "bun:test";
import { setHome } from "../src/db/repo/settings.ts";
import { findPlaces, type Place } from "../src/domain/places.ts";
import type { OpOutput } from "../src/ops/registry.ts";
import { archiveWant } from "../src/services/wants.ts";
import { T0 } from "./helpers/db.ts";
import { item, page } from "./helpers/fake-source.ts";
import { opsWorld, refusal } from "./helpers/ops.ts";

type Wants = OpOutput<"list_wants">;
type Searches = OpOutput<"list_searches">;
type Results = OpOutput<"get_results">;
const OLD = "2026-01-01T00:00:00.000Z";
const why = async (p: Promise<unknown>) => (await refusal(p))?.message ?? "";

describe("archived wants", () => {
  test("left out of the list unless asked for; no results until restored; restore runs it", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const created = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      spec: "garmin fenix words",
    });
    const id = created.want.id;
    archiveWant(w.db, w.owner.userId, id, T0);

    const active = await w.call<Wants>("list_wants", w.owner, {});
    expect(active.items.map((x) => x.id)).not.toContain(id);
    const archived = await w.call<Wants>("list_wants", w.owner, { status: "archived" });
    expect(archived.items.find((x) => x.id === id)).toMatchObject({
      status: "archived",
      archivedAt: T0,
      snapshot: { matches: 0, likely: 0, bestPrice: null, typicalPrice: null },
      queries: [],
    });
    expect(await why(w.call("get_results", w.owner, { wantId: id }))).toContain("archived");
    expect(await why(w.call("get_want_matches", w.owner, { wantId: id }))).toContain("archived");
    expect(await why(w.call("run_want", w.owner, { wantId: id }))).toContain("restore_want");
    expect(await why(w.call("update_want", w.owner, { wantId: id, targetPrice: 10 }))).toContain(
      "restore_want",
    );

    w.facebook.script = [page(item("a", 100, "Garmin Fenix words 1"))];
    const r = await w.call<OpOutput<"restore_want">>("restore_want", w.owner, { wantId: id });
    expect(r.want).toMatchObject({ status: "active", archivedAt: null, snapshot: null });
    expect(r.want.queries.length).toBeGreaterThan(0);
    expect(r.runs.length).toBe(r.want.queries.length);
    expect(r.removedProducts).toEqual([]);
    expect(await why(w.call("restore_want", w.owner, { wantId: id }))).toContain("isn't archived");
  });
});

describe("archived searches", () => {
  test("archiving lets go of the links; restore brings it back and runs it", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [page(item("a", 100)), page(item("a", 90))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    await w.call("update_search", w.owner, { searchId: s.id, archived: true });
    const links = () =>
      w.db
        .query<{ n: number }, [number]>(
          "SELECT COUNT(*) AS n FROM search_listings WHERE search_id = ?",
        )
        .get(s.id)?.n;
    expect(links()).toBe(0);
    const listed = await w.call<Searches>("list_searches", w.owner, {});
    expect(listed.items.map((x) => x.id)).not.toContain(s.id);

    const r = await w.call<OpOutput<"restore_search">>("restore_search", w.owner, {
      searchId: s.id,
    });
    expect(r.search.archivedAt).toBeNull();
    expect(r.run?.status).toBe("ok");
    expect(links()).toBe(1);
    expect(await why(w.call("restore_search", w.owner, { searchId: s.id }))).toContain(
      "isn't archived",
    );
  });
});

describe("what counts as using a search or want", () => {
  const usedAt = (w: ReturnType<typeof opsWorld>, table: string, id: number) =>
    w.db
      .query<{ at: string }, [number]>(`SELECT last_used_at AS at FROM ${table} WHERE id = ?`)
      .get(id)?.at;

  test("reading its results, or your assistant's changes and deals; listing them doesn't", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    const want = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      spec: "garmin fenix words",
    });
    const age = () => {
      w.db.run("UPDATE searches SET last_used_at = ?", [OLD]);
      w.db.run("UPDATE wants SET last_used_at = ?", [OLD]);
    };

    age();
    await w.call("list_searches", w.owner, {});
    await w.call("list_wants", w.owner, {});
    expect(usedAt(w, "searches", s.id)).toBe(OLD);
    expect(usedAt(w, "wants", want.want.id)).toBe(OLD);

    await w.call("get_results", w.owner, { searchId: s.id });
    await w.call("get_results", w.owner, { wantId: want.want.id });
    expect(usedAt(w, "searches", s.id)).toBe(T0);
    expect(usedAt(w, "wants", want.want.id)).toBe(T0);

    age();
    await w.call("find_deals", w.ownerAgent, { refresh: false });
    expect(usedAt(w, "searches", s.id)).toBe(T0);
    expect(usedAt(w, "wants", want.want.id)).toBe(T0);
  });
});

describe("distance on local listings", () => {
  test("miles from the search, or unknown when the place can't be found", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.local = true;
    setHome(w.db, w.owner.userId, findPlaces("Austin, TX")[0] as Place, 50, T0);
    w.facebook.script = [
      page(
        { ...item("near", 100), location: "Round Rock, TX" },
        { ...item("odd", 100), location: "north of town" },
      ),
    ];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const r = await w.call<Results>("get_results", w.owner, { searchId: s.id });
    const by = (title: string) => r.items.find((i) => i.title === `Garmin Fenix ${title}`);
    expect(by("near")?.distanceMiles).toBeGreaterThan(10);
    expect(by("near")?.distanceUnknown).toBe(false);
    expect(by("odd")).toMatchObject({ distanceMiles: null, distanceUnknown: true });
  });
});
