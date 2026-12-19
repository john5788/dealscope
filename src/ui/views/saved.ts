// SPDX-License-Identifier: AGPL-3.0-or-later
// ★ Saved (design §13): the listings you saved, from any search, with your purchases below.
import type { OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h } from "../dom.ts";
import { ago, money, type ResultSort } from "../format.ts";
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

  function purchases(p: OpOutput<"list_purchases">) {
    if (!p.items.length) return null;
    return h(
      "details",
      { class: "panel" },
      h("summary", null, `Purchases (${p.total})`),
      h(
        "table",
        { class: "plain" },
        h(
          "thead",
          null,
          h(
            "tr",
            null,
            h("th", null, "When"),
            h("th", null, "Price"),
            h("th", null, "Condition"),
            h("th", null, "Shared"),
            h("th", null, ""),
          ),
        ),
        h(
          "tbody",
          null,
          p.items.map((x) =>
            h(
              "tr",
              null,
              h("td", null, ago(x.boughtAt)),
              h("td", null, money(x.price)),
              h("td", null, x.condition ?? ""),
              h("td", null, x.share ? "yes" : "no"),
              h(
                "td",
                null,
                x.listingId !== null &&
                  h(
                    "button",
                    {
                      type: "button",
                      class: "link",
                      onclick: () => ctx.openListing(x.listingId as number),
                    },
                    "listing",
                  ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  async function load() {
    const [r, p] = await Promise.all([
      ctx.call("get_results", {
        includeGone: true,
        limit: 500,
        sort,
        ...(everything ? {} : { savedOnly: true }),
      }),
      ctx.call("list_purchases", { limit: 100 }),
    ]);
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
      purchases(p),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load };
}
