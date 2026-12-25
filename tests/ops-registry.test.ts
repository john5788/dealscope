// SPDX-License-Identifier: AGPL-3.0-or-later
// The operation registry's shape (design §9): every operation declared once, reachable as a REST
// route (except the MCP-only ones), presented as an MCP tool, action or flag, with a permission and,
// for writes, an undo decision.
import { describe, expect, test } from "bun:test";
import { MCP_ONLY, OPS } from "../src/ops/registry.ts";

// Design §9.2, less what milestone 11 brings with sign-in: account, tokens, connected apps and the
// admin's users, invites, password resets and usage. want_from_search makes a want from a saved
// or scratch search's words (§7.1).
const EXPECTED = `
get_context whats_changed
list_searches create_search update_search delete_search run_search run_all list_runs get_results
list_wants create_want update_want delete_want run_want get_want_matches want_from_listing want_from_search
get_listing get_listing_details mark_listing hide_listing unhide_listing mark_wrong_product unmark_wrong_product add_note delete_note
give_feedback clear_feedback add_claim add_claims withdraw_claim resolve_attribute
add_market_observations list_market_observations update_market_observation delete_market_observation
add_model_note list_model_notes update_model_note retire_model_note record_purchase list_purchases
search_catalog get_product request_catalog_lookup find_product add_product list_rejected_models restore_model delete_model recheck_listings list_new_models reject_model merge_models split_model rename_product move_product_line
catalog_report get_comparables
list_comparisons create_comparison update_comparison delete_comparison
get_preferences update_preferences suggest_preference list_suggestions resolve_suggestion
list_activity undo
find_deals get_listing_photos
list_sources test_source get_settings update_settings find_places list_craigslist_regions
get_instance_settings update_instance_settings
get_account list_tokens revoke_token list_connected_apps revoke_connected_app
list_users set_user_status create_password_reset create_invite list_invites revoke_invite get_usage read_server_log
`
  .trim()
  .split(/\s+/);

describe("the registry", () => {
  test("has every operation for this milestone, each once", () => {
    const names = OPS.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...EXPECTED].sort());
  });

  test("only find_deals and photos are MCP-only (design §9)", () => {
    expect(MCP_ONLY).toEqual(["find_deals", "get_listing_photos"]);
  });

  test("REST routes are unique, under /api, and their path parameters are input fields", () => {
    const withRoutes = OPS.flatMap((o) => (o.rest ? [{ ...o, rest: o.rest }] : []));
    const routes = withRoutes.map((o) => `${o.rest.method} ${o.rest.path}`);
    expect(new Set(routes).size).toBe(routes.length);
    for (const o of withRoutes) {
      expect(o.rest.path.startsWith("/api/")).toBe(true);
      const shape = (o.input as unknown as { shape?: Record<string, unknown> }).shape ?? {};
      for (const [, param] of o.rest.path.matchAll(/:([A-Za-z]+)/g)) {
        expect({ op: o.name, param, inInput: param !== undefined && param in shape }).toEqual({
          op: o.name,
          param,
          inInput: true,
        });
      }
    }
  });

  test("reads are GETs; writes are not, and each says how it's undone or that it can't be", () => {
    for (const o of OPS) {
      if (o.writes) {
        expect({ op: o.name, method: o.rest?.method === "GET" }).toEqual({
          op: o.name,
          method: false,
        });
        expect({ op: o.name, undo: o.undo !== undefined }).toEqual({ op: o.name, undo: true });
      } else {
        expect({ op: o.name, undo: o.undo }).toEqual({ op: o.name, undo: undefined });
      }
    }
  });

  test("MCP: about 18 tools for members, the admin tool for the owner only (design §9.1)", () => {
    const tools = new Set(OPS.map((o) => o.mcp.tool));
    const memberTools = new Set(OPS.filter((o) => o.mcp.tool !== "admin").map((o) => o.mcp.tool));
    expect(memberTools.size).toBeLessThanOrEqual(18);
    expect(tools.has("admin")).toBe(true);
    for (const o of OPS.filter((x) => x.mcp.tool === "admin")) expect(o.permission).toBe("owner");
    // Resource tools have actions; workflow tools are one operation each.
    const byTool = new Map<string, string[]>();
    for (const o of OPS.filter((x) => !x.mcp.flag))
      byTool.set(o.mcp.tool, [...(byTool.get(o.mcp.tool) ?? []), o.mcp.action ?? ""]);
    for (const [tool, actions] of byTool) {
      if (actions.includes("")) expect({ tool, actions }).toEqual({ tool, actions: [""] });
      else expect(new Set(actions).size).toBe(actions.length);
    }
  });

  test("every operation has a summary, and list operations take limit, cursor and fields", () => {
    for (const o of OPS) {
      expect(o.summary.length).toBeGreaterThan(10);
      const shape = (o.input as unknown as { shape?: Record<string, unknown> }).shape ?? {};
      if (
        o.name.startsWith("list_") &&
        o.name !== "list_sources" &&
        o.name !== "list_craigslist_regions"
      ) {
        expect({
          op: o.name,
          keys: ["limit", "cursor", "fields"].filter((k) => k in shape),
        }).toEqual({
          op: o.name,
          keys: ["limit", "cursor", "fields"],
        });
      }
    }
  });
});
