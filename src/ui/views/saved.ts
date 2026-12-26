// SPDX-License-Identifier: AGPL-3.0-or-later
// ★ Saved (design §13): the listings you saved, from any search.
import type { Ctx, View } from "../context.ts";
import { fill, h } from "../dom.ts";
import type { ResultSort } from "../format.ts";
import type { TableHost } from "./results-table.ts";
import { resultSections } from "./search.ts";

export function savedView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  let sort: ResultSort = "score";
  let everything = false;
  const selected = new Set<number>();
  const host: TableHost = {
    ctx,
    get sort() {
      return sort;
    },
    setSort(s) {
      sort = s;
      void load();
    },
    selected,
    onSelection: () => void load(),
  };

  async function load() {
    const r = await ctx.call("get_results", {
      includeGone: true,
      limit: 500,
      sort,
      ...(everything ? {} : { savedOnly: true }),
    });
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h("h1", null, everything ? "Everything you marked" : "★ Saved"),
        h(
          "label",
          { class: "toggle" },
          h("input", {
            type: "checkbox",
            checked: everything,
            onchange: (e: Event) => {
              everything = (e.target as HTMLInputElement).checked;
              void load();
            },
          }),
          " Include passed, bought and too much",
        ),
      ),
      r.items.length
        ? resultSections(r.items, null, host)
        : h(
            "p",
            { class: "empty muted" },
            "Nothing saved yet. Use ★ on a listing to keep it here.",
          ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load };
}
