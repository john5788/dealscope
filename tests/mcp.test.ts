// SPDX-License-Identifier: AGPL-3.0-or-later
// The MCP adapter (design §9.1), through the official client against the real app in one process:
// the instructions, the grouped tools and their annotations, parity with the registry, errors
// the assistant can fix, the admin tool for the owner only, and the assistant's writes in the activity log.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createApp } from "../src/app.ts";
import { addAliases, addCodes, bumpCatalogVersion, insertModel } from "../src/db/repo/catalog.ts";
import { buildTools, INSTRUCTIONS } from "../src/mcp/adapter.ts";
import { TOOL_INFO } from "../src/mcp/tools.ts";
import type { Caller } from "../src/ops/op.ts";
import { MCP_ONLY, OPS, REST_ONLY } from "../src/ops/registry.ts";
import { T0 } from "./helpers/db.ts";
import { item, page } from "./helpers/fake-source.ts";
import { type OpsWorld, opsWorld } from "./helpers/ops.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const HOST = "127.0.0.1:8780";

function appFor(w: OpsWorld, who: Caller) {
  return createApp({
    version: "test",
    commit: "c",
    sourceUrl: "https://example.org/src",
    trustedHosts: ["127.0.0.1"],
    api: { ops: OPS, env: w.env, caller: () => who },
    mcp: { ops: OPS, env: w.env, version: "test", caller: () => who },
  });
}

async function connect(w: OpsWorld, who: Caller) {
  const app = appFor(w, who);
  const client = new Client({ name: "test-client", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://${HOST}/mcp`), {
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("host", HOST);
      return app.request(String(url), { ...init, headers });
    },
  });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  const json = async <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const r = await call(name, args);
    const first = r.content[0];
    if (r.isError || first?.type !== "text")
      throw new Error(`${name} failed: ${JSON.stringify(r.content)}`);
    return JSON.parse(first.text) as T;
  };
  return { app, client, call, json };
}

const errorText = (r: CallToolResult) => {
  const first = r.content[0];
  return r.isError && first?.type === "text" ? first.text : null;
};

function fenix8(w: OpsWorld): number {
  const { id } = insertModel(
    w.db,
    {
      key: "code:0100290500",
      brand: "garmin",
      line: { key: "garmin|fenix 8", name: "Garmin Fenix 8" },
      displayName: "Garmin Fenix 8 51mm AMOLED",
      status: "established",
    },
    T0,
  );
  addAliases(w.db, id, ["51mm amoled"]);
  addCodes(w.db, id, ["0100290500"]);
  bumpCatalogVersion(w.db, T0);
  return id;
}

describe("connecting", () => {
  test("the server introduces itself with the instructions (design §10.3)", async () => {
    const w = opsWorld();
    const { client } = await connect(w, w.owner);
    expect(client.getServerVersion()).toMatchObject({ name: "dealscope", version: "test" });
    const text = client.getInstructions() ?? "";
    expect(text).toBe(INSTRUCTIONS);
    for (const s of [
      "get_context",
      "find_deals",
      "give_feedback",
      "claims → add",
      "catalog → lookup",
    ])
      expect(text).toContain(s);
  });

  test("the owner sees the admin tool; a member doesn't, and can't call it", async () => {
    const w = opsWorld();
    const owner = await connect(w, w.owner);
    const friend = await connect(w, w.friend);
    const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
    expect(await names(owner.client)).toContain("admin");
    const theirs = await names(friend.client);
    expect(theirs).not.toContain("admin");
    expect(theirs.length).toBeLessThanOrEqual(18);
    expect(errorText(await friend.call("admin", { action: "catalog_report" }))).toContain(
      "There's no tool admin",
    );
  });

  test("an origin other than ours is refused; a request without one is fine", async () => {
    const w = opsWorld();
    const app = appFor(w, w.owner);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        host: HOST,
        origin: "https://evil.example",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
    });
    expect(res.status).toBe(403);
    const ok = await app.request("/mcp", {
      method: "POST",
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "x", version: "1" },
        },
      }),
    });
    expect(ok.status).toBe(200);
  });

  test("no caller, no MCP", async () => {
    const w = opsWorld();
    const app = createApp({
      version: "t",
      commit: "c",
      sourceUrl: "x",
      trustedHosts: ["127.0.0.1"],
      mcp: { ops: OPS, env: w.env, version: "t", caller: () => null },
    });
    const res = await app.request("/mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });
});

describe("parity (design §9)", () => {
  const tools = buildTools(OPS);
  const byName = new Map(tools.map((t) => [t.tool.name, t]));

  test("every operation is a workflow tool, a tool action or a flag", () => {
    const unreachable = OPS.filter((o) => {
      const t = byName.get(o.mcp.tool);
      if (!t) return true;
      const props = (t.tool.inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>;
      if (o.mcp.flag) return t.flags.get(o.mcp.flag) !== o || !(o.mcp.flag in props);
      if (o.mcp.action)
        return t.actions.get(o.mcp.action) !== o || !props.action?.enum?.includes(o.mcp.action);
      return t.main !== o;
    }).map((o) => o.name);
    expect(unreachable).toEqual([]);
  });

  test("every operation has a REST route, except the MCP-only ones", () => {
    expect(OPS.filter((o) => !o.rest).map((o) => o.name)).toEqual([...MCP_ONLY]);
    expect(REST_ONLY).toEqual([]);
  });

  test("the workflow tools of design §9.1 are tools of their own", () => {
    for (const n of [
      "get_context",
      "find_deals",
      "whats_changed",
      "get_results",
      "get_listing",
      "give_feedback",
    ])
      expect(byName.get(n)?.main?.name).toBe(n);
  });

  test("every tool's example is a valid call", () => {
    for (const [name, info] of Object.entries(TOOL_INFO)) {
      const t = byName.get(name);
      if (!t) continue;
      const { action, ...rest } = info.example as { action?: string };
      const def = t.main ?? (action ? t.actions.get(action) : undefined);
      expect({ name, def: def?.name ?? null }).not.toEqual({ name, def: null });
      if (!def) continue;
      const own = Object.fromEntries(
        Object.entries(rest).filter(([k]) => !t.flags.has(k) && k !== "maxPhotos"),
      );
      const parsed = def.input.safeParse(own);
      expect({ name, ok: parsed.success, error: parsed.error?.message ?? null }).toEqual({
        name,
        ok: true,
        error: null,
      });
    }
  });

  test("descriptions name operations the way the assistant sees them (tool → action)", () => {
    const named = new Set(OPS.filter((o) => o.mcp.action || o.mcp.flag).map((o) => o.name));
    for (const t of tools) {
      // "catalog → get_product" is the MCP form; an action may share its operation's name.
      const text = (t.tool.description ?? "").replace(/\b[a-z_]+ → [a-z_]+\b/g, "");
      const words = [...text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)]
        .map((m) => m[0])
        .filter((x) => !t.actions.has(x));
      expect({ tool: t.tool.name, registryNames: words.filter((x) => named.has(x)) }).toEqual({
        tool: t.tool.name,
        registryNames: [],
      });
    }
  });

  test("annotations: reads are read-only, deletes are destructive, runs reach the outside world", () => {
    const a = (n: string) => byName.get(n)?.tool.annotations;
    // Reads, though showing listings can fetch expired eBay asking prices first.
    expect(a("get_context")).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    expect(a("get_results")).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    expect(a("whats_changed")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(a("searches")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(a("preferences")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(a("find_deals")).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    expect(a("admin")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  test("resource tools keep one flat object (the API refuses a top-level union)", () => {
    for (const t of tools) {
      const s = t.tool.inputSchema as Record<string, unknown>;
      expect({
        tool: t.tool.name,
        type: s.type,
        union: "oneOf" in s || "anyOf" in s || "allOf" in s,
      }).toEqual({
        tool: t.tool.name,
        type: "object",
        union: false,
      });
    }
  });
});

describe("calling tools", () => {
  test("a resource action runs as the assistant, and the activity log says so", async () => {
    const w = opsWorld();
    const { json } = await connect(w, w.owner);
    const s = await json<{ id: number; createdBy: string }>("searches", {
      action: "create",
      query: "garmin fenix",
      kind: "scratch",
    });
    expect(s.createdBy).toBe("agent");
    const log = await json<{ items: { op: string; actor: string }[] }>("activity", {
      action: "list",
      limit: 5,
    });
    expect(log.items[0]).toMatchObject({ op: "create_search", actor: "agent" });
  });

  test("mistakes come back as errors that say how to fix the call", async () => {
    const w = opsWorld();
    const { call } = await connect(w, w.owner);
    expect(errorText(await call("searches", {}))).toContain(
      "searches: give an action, one of: list, create, update, delete, restore, run, run_all, list_runs.",
    );
    expect(errorText(await call("searches", { action: "explode" }))).toContain(
      '"explode" isn\'t one',
    );
    const missing = errorText(await call("searches", { action: "create" }));
    expect(missing).toContain("searches → create: query");
    expect(missing).toContain("fields: query, kind, name, params, scheduleMinutes");
    expect(errorText(await call("get_listing", { listingId: 999 }))).toContain("No such listing");
  });

  test("get_listing with includePhotos returns the photos as images (design §10.5)", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    // Like the real Facebook source, it can fetch a listing's details.
    w.facebook.capabilities = new Set([...w.facebook.capabilities, "details"]);
    w.facebook.script = [page(item("a", 300))];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    await w.call("run_search", w.owner, { searchId: s.id });
    const listingId = w.db.query<{ id: number }, []>("SELECT id FROM listings").get()?.id ?? 0;
    w.db.run("UPDATE listings SET image_url = ? WHERE id = ?", [
      "https://scontent.fbcdn.net/a",
      listingId,
    ]);
    const file = join(makeTempDir("mcp-photos"), "a.jpg");
    await Bun.write(file, "fake jpeg");
    w.env.images = { get: async () => ({ path: file, contentType: "image/jpeg" }) };
    const { call } = await connect(w, w.owner);

    const plain = await call("get_listing", { listingId });
    expect(plain.content.map((c) => c.type)).toEqual(["text"]);

    const r = await call("get_listing", { listingId, includePhotos: true, maxPhotos: 2 });
    expect(r.isError).toBeFalsy();
    expect(r.content.map((c) => c.type)).toEqual(["text", "image"]);
    const img = r.content[1] as { data: string; mimeType: string };
    expect(img.mimeType).toBe("image/jpeg");
    expect(Buffer.from(img.data, "base64").toString()).toBe("fake jpeg");
    const body = JSON.parse((r.content[0] as { text: string }).text) as {
      listing: { id: number };
      photos: { images: string[]; total: number; note: string };
    };
    expect(body.listing.id).toBe(listingId);
    // The JSON names the photos; the image data isn't repeated in it.
    expect(body.photos).toMatchObject({ images: ["https://scontent.fbcdn.net/a"], total: 1 });
    expect(body.photos.note).toContain("listings → details");
  });

  test("an assistant can't delete a saved search unless the user asked", async () => {
    const w = opsWorld();
    const { call, json } = await connect(w, w.owner);
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    expect(errorText(await call("searches", { action: "delete", searchId: s.id }))).toContain(
      "You can delete only your own scratch searches",
    );
    expect(await json("searches", { action: "delete", searchId: s.id, userAsked: true })).toEqual({
      deleted: s.id,
    });
  });

  test('"I want a Fenix 8 51mm AMOLED under $600" becomes a want the UI shows as the assistant\'s', async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.facebook.script = [page(item("a", 560, "Garmin Fenix 8 51mm AMOLED"))];
    const id = fenix8(w);
    const { app, json } = await connect(w, w.owner);
    const found = await json<{ items: { id: number; displayName: string }[] }>("catalog", {
      action: "search",
      q: "fenix 8",
    });
    expect(found.items.map((m) => m.id)).toContain(id);
    const made = await json<{ want: { id: number; createdBy: string } }>("wants", {
      action: "create",
      productIds: [id],
      maxPrice: 600,
    });
    expect(made.want.createdBy).toBe("agent");
    // The UI's sidebar reads list_wants over REST.
    const res = await app.request("/api/wants", { headers: { host: HOST } });
    const wants = (await res.json()) as {
      items: { id: number; createdBy: string; maxPrice: number }[];
    };
    expect(wants.items.find((x) => x.id === made.want.id)).toMatchObject({
      createdBy: "agent",
      maxPrice: 600,
    });
  });
});
