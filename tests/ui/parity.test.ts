// SPDX-License-Identifier: AGPL-3.0-or-later
// UI parity (build plan §1, design §9): every operation the registry offers is reachable from the
// web UI, except the few listed here with the reason and the MCP-only ones. an assistant reaches all of
// them over MCP.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OPS } from "../../src/ops/registry.ts";

const NOT_IN_UI: Record<string, string> = {
  get_context: "the assistant's one-call summary; the UI's pages load the same things one by one",
  suggest_preference:
    "the assistant proposes preferences; you edit them directly and answer its suggestions",
  get_want_matches:
    "the want page reads its matches through get_results, which adds the listing data",
  find_product:
    "for assistants checking an exact name or part number; the UI offers the products a lookup found instead",
};

function uiSources(dir = join(import.meta.dir, "../../src/ui")): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((e) =>
      e.isDirectory()
        ? uiSources(join(dir, e.name))
        : e.name.endsWith(".ts")
          ? readFileSync(join(dir, e.name), "utf8")
          : "",
    )
    .join("\n");
}

describe("UI parity", () => {
  const code = uiSources();
  const called = new Set([...code.matchAll(/\bcall\(\s*"([a-z_]+)"/g)].map((m) => m[1]));

  test("every operation is called from the UI, or listed here with a reason", () => {
    // MCP-only operations (find_deals, photos) have no route for the UI to call.
    const missing = OPS.filter((o) => o.rest)
      .map((o) => o.name)
      .filter((n) => !called.has(n) && !(n in NOT_IN_UI));
    expect(missing).toEqual([]);
  });

  test("the list holds only real operations the UI doesn't call", () => {
    const names = new Set(OPS.map((o) => o.name));
    for (const n of Object.keys(NOT_IN_UI)) {
      expect({ n, real: names.has(n), unused: !called.has(n) }).toEqual({
        n,
        real: true,
        unused: true,
      });
    }
  });

  test("the UI calls nothing the registry doesn't have", () => {
    const names = new Set(OPS.map((o) => o.name));
    expect([...called].filter((n) => !names.has(n as string))).toEqual([]);
  });
});
