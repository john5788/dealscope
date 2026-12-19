// SPDX-License-Identifier: AGPL-3.0-or-later
// The UI's client: one route per operation from the page's boot data; reads as query parameters,
// writes as a JSON body, path ids filled in, and the server's refusal message passed on.
import { describe, expect, test } from "bun:test";
import { ApiError, createClient } from "../../src/ui/api.ts";

const routes = {
  get_results: ["GET", "/api/results"],
  list_runs: ["GET", "/api/searches/:searchId/runs"],
  update_search: ["PATCH", "/api/searches/:searchId"],
  hide_listing: ["POST", "/api/searches/:searchId/hide"],
  get_comparables: ["GET", "/api/comparables"],
} as const;

function recorder(status = 200, body: unknown = { ok: true }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, call: createClient(routes, fetchFn) };
}

describe("the UI's client", () => {
  test("reads send query parameters: lists as comma lists, objects as JSON, nothing empty", async () => {
    const r = recorder();
    await r.call("get_results", {
      searchId: 3,
      hidePassed: true,
      fields: ["new", "hidden"],
      cursor: undefined,
    });
    expect(r.calls[0]?.url).toBe("/api/results?searchId=3&hidePassed=true&fields=new%2Chidden");
    expect(r.calls[0]?.init.method).toBe("GET");
    expect(r.calls[0]?.init.body).toBeUndefined();
    await r.call("get_comparables", { modelId: 4, constraints: { size: "51mm" } });
    expect(r.calls[1]?.url).toBe(
      `/api/comparables?modelId=4&constraints=${encodeURIComponent('{"size":"51mm"}')}`,
    );
  });

  test("path ids fill the route and leave the body", async () => {
    const r = recorder();
    await r.call("list_runs", { searchId: 7, limit: 1 });
    expect(r.calls[0]?.url).toBe("/api/searches/7/runs?limit=1");
    await r.call("hide_listing", { searchId: 7, listingIds: [1, 2] });
    expect(r.calls[1]?.url).toBe("/api/searches/7/hide");
    expect(r.calls[1]?.init.method).toBe("POST");
    expect(JSON.parse(String(r.calls[1]?.init.body))).toEqual({ listingIds: [1, 2] });
    expect(new Headers(r.calls[1]?.init.headers).get("content-type")).toBe("application/json");
  });

  test("writes keep nulls (they clear values)", async () => {
    const r = recorder();
    await r.call("update_search", { searchId: 7, scheduleMinutes: null });
    expect(JSON.parse(String(r.calls[0]?.init.body))).toEqual({ scheduleMinutes: null });
  });

  test("a refusal carries the server's status and message", async () => {
    const r = recorder(409, { error: "A later change touched this; undo that first." });
    const err = await r.call("update_search", { searchId: 1, name: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 409,
      message: "A later change touched this; undo that first.",
    });
  });

  test("a server that isn't answering says so", async () => {
    const call = createClient(routes, async () => {
      throw new TypeError("fetch failed");
    });
    const err = await call("get_results", {}).catch((e: unknown) => e);
    expect(err).toMatchObject({
      status: 0,
      message: "Dealscope isn't answering. Is it still running?",
    });
  });

  test("an operation the server doesn't list is refused before any request", async () => {
    const r = recorder();
    const err = await r.call("undo", { activityId: 1 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: "This server has no undo operation." });
    expect(r.calls).toHaveLength(0);
  });
});
