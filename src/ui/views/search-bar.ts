// SPDX-License-Identifier: AGPL-3.0-or-later
// The new-search bar (design §13): query with the operator hint, condition, price range. It
// creates a saved search, runs it, and opens it.
import type { Ctx } from "../context.ts";
import { h, toast } from "../dom.ts";
import { parseMoney } from "../format.ts";

export const OPERATOR_HINT =
  'Words must all appear. -word leaves out listings with it, +word requires it, and "a phrase" requires the exact phrase.';

export function searchBar(ctx: Ctx): HTMLElement {
  const query = h("input", {
    type: "search",
    name: "query",
    required: true,
    placeholder: "e.g. garmin fenix -band +sapphire",
    title: OPERATOR_HINT,
    "aria-label": "Search query",
  });
  const condition = h(
    "select",
    { "aria-label": "Condition" },
    h("option", { value: "" }, "Any condition"),
    h("option", { value: "used" }, "Used"),
    h("option", { value: "new" }, "New"),
  );
  const min = h("input", {
    type: "number",
    min: "0",
    step: "any",
    placeholder: "Min $",
    class: "price-input",
    "aria-label": "Minimum price",
  });
  const max = h("input", {
    type: "number",
    min: "0",
    step: "any",
    placeholder: "Max $",
    class: "price-input",
    "aria-label": "Maximum price",
  });
  const go = h("button", { type: "submit", class: "primary" }, "Search");
  return h(
    "form",
    {
      class: "search-bar",
      role: "search",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const q = query.value.trim();
        if (!q) return;
        const lo = parseMoney(min.value);
        const hi = parseMoney(max.value);
        if (lo instanceof Error || hi instanceof Error)
          return toast("Prices must be numbers.", { kind: "error" });
        go.disabled = true;
        go.textContent = "Searching…";
        try {
          const s = await ctx.run(
            ctx.call("create_search", {
              query: q,
              params: {
                ...(lo !== null ? { priceMin: lo } : {}),
                ...(hi !== null ? { priceMax: hi } : {}),
                ...(condition.value ? { condition: condition.value as "used" | "new" } : {}),
              },
            }),
          );
          if (!s) return;
          await ctx.run(ctx.call("run_search", { searchId: s.id }));
          query.value = "";
          ctx.changed({ view: false });
          ctx.go(`#/search/${s.id}`);
        } finally {
          go.disabled = false;
          go.textContent = "Search";
        }
      },
    },
    query,
    condition,
    min,
    max,
    go,
    h("span", { class: "hint", title: OPERATOR_HINT, "aria-hidden": "true" }, "?"),
  );
}
