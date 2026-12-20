// SPDX-License-Identifier: AGPL-3.0-or-later
// The REST adapter (design §9): routes from the registry, query and path parameters typed by each
// operation's schema, JSON-only writes, the caller from the app, and errors that say how to fix
// the call without leaking internals.
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { localModeAllowed } from "../src/auth/accounts.ts";
import { upsertListing } from "../src/db/repo/listings.ts";
import { type Caller, op } from "../src/ops/op.ts";
import { OPS } from "../src/ops/registry.ts";
import { T0 } from "./helpers/db.ts";
import { opsWorld } from "./helpers/ops.ts";

function api(extraOps: typeof OPS = []) {
  const w = opsWorld();
  let caller: Caller | null = w.owner;
  const errors: string[] = [];
  const app = createApp({
    version: "0",
    commit: "x",
    sourceUrl: "https://example.org",
    trustedHosts: () => w.env.instance.get().server.trusted_hosts,
    api: {
      ops: [...OPS, ...extraOps],
      env: w.env,
      caller: () => caller,
      onError: (err, name) => errors.push(`${name}: ${String(err)}`),
    },
  });
  const req = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method,
      headers: {
        host: "127.0.0.1:8780",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    });
  return {
    w,
    req,
    errors,
    as(c: Caller | null) {
      caller = c;
    },
  };
}

describe("REST", () => {
  test("writes take JSON, path ids fill in, and reads coerce query values by schema", async () => {
    const { req } = api();
    const created = await req("POST", "/api/searches", { query: "garmin fenix", kind: "scratch" });
    expect(created.status).toBe(200);
    const s = (await created.json()) as { id: number; kind: string };
    expect(s.kind).toBe("scratch");

    const renamed = await req("PATCH", `/api/searches/${s.id}`, { name: "Fenix", promote: true });
    expect(await renamed.json()).toMatchObject({ id: s.id, name: "Fenix", kind: "saved" });

    // Numbers, booleans and comma lists in the query string; a ZIP stays a string.
    const list = await req("GET", "/api/searches?limit=1&includeArchived=true&fields=name,query");
    expect(await list.json()).toEqual({
      items: [{ id: s.id, name: "Fenix", query: "garmin fenix" }],
      nextCursor: null,
      total: 1,
    });
    const places = await req("GET", "/api/places?q=78701&limit=1");
    expect(((await places.json()) as { places: { zip: string }[] }).places[0]?.zip).toBe("78701");
    expect(list.headers.get("cache-control")).toBe("no-store");
  });

  test("a form post is refused before it reaches an operation", async () => {
    const { req, w } = api();
    const r = await req("POST", "/api/searches", "query=x", {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(r.status).toBe(415);
    expect(w.db.query("SELECT COUNT(*) AS n FROM searches").get()).toEqual({ n: 0 });
  });

  test("errors: 400 with the field, 404 for someone else's or missing, 403 for owner operations", async () => {
    const { req, as, w } = api();
    expect(await (await req("POST", "/api/searches", { kind: "saved" })).json()).toEqual({
      error: "query: Invalid input: expected string, received undefined",
    });
    expect((await req("POST", "/api/searches", "{nope")).status).toBe(400);
    expect((await req("POST", "/api/searches", [1, 2])).status).toBe(400);
    const s = (await (await req("POST", "/api/searches", { query: "garmin" })).json()) as {
      id: number;
    };
    as(w.friend);
    const theirs = await req("PATCH", `/api/searches/${s.id}`, { name: "x" });
    expect(theirs.status).toBe(404);
    expect(await theirs.json()).toEqual({ error: "No such search." });
    expect((await req("GET", "/api/admin/settings")).status).toBe(403);
    expect((await req("GET", "/api/nothing-here")).status).toBe(404);
  });

  test("no caller is a 401; the local owner stops being everyone once a second user exists", async () => {
    const { req, as, w } = api();
    as(null);
    expect((await req("GET", "/api/searches")).status).toBe(401);
    // testDb already has two users, so local convenience refuses.
    expect(localModeAllowed(w.db)).toBe(false);
  });

  test("an unexpected error is a plain 500, logged, without internals", async () => {
    const boom = op({
      name: "boom",
      summary: "always fails, for this test",
      input: z.object({}).strict(),
      output: z.object({}),
      rest: { method: "GET", path: "/api/boom" },
      mcp: { tool: "test" },
      permission: "member",
      writes: false,
      handler() {
        throw new Error("secret stack detail");
      },
    });
    const { req, errors } = api([boom] as unknown as typeof OPS);
    const r = await req("GET", "/api/boom");
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ error: "internal error" });
    expect(errors).toEqual(["boom: Error: secret stack detail"]);
  });

  test("REST calls are logged as the user, never as the agent", async () => {
    const { req, w } = api();
    const listing = upsertListing(
      w.db,
      {
        source: "facebook",
        sourceListingId: "x",
        url: "https://example.test/x",
        title: "Garmin Fenix 8",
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
    expect((await req("PUT", `/api/listings/${listing}/mark`, { verdict: "saved" })).status).toBe(
      200,
    );
    const log = (await (await req("GET", "/api/activity")).json()) as {
      items: { actor: string; op: string }[];
    };
    expect(log.items[0]).toMatchObject({ actor: "user", op: "mark_listing" });
  });

  test("trusted hosts the owner adds apply at once", async () => {
    const { req } = api();
    expect((await req("GET", "/api/searches", undefined, { host: "deals.example" })).status).toBe(
      421,
    );
    await req("PATCH", "/api/admin/settings", { trustedHosts: ["127.0.0.1", "deals.example"] });
    expect((await req("GET", "/api/searches", undefined, { host: "deals.example" })).status).toBe(
      200,
    );
  });
});
