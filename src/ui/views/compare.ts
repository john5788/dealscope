// SPDX-License-Identifier: AGPL-3.0-or-later
// A comparison: listings side by side, the best price highlighted, a note per listing.
import type { Ctx, View } from "../context.ts";
import { ask, confirmBox, extLink, fill, h } from "../dom.ts";
import { ago, money } from "../format.ts";

export function compareView(ctx: Ctx, comparisonId: number): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  let editing = false;

  async function edit(
    input: {
      name?: string;
      add?: number[];
      remove?: number[];
      notes?: Record<string, string | null>;
    },
    done?: string,
  ) {
    const r = await ctx.run(ctx.call("update_comparison", { comparisonId, ...input }), done);
    if (r) {
      ctx.changed({ view: false });
      await load();
    }
  }

  async function load() {
    const list = await ctx.call("list_comparisons", { limit: 500 });
    const c = list.items.find((x) => x.id === comparisonId);
    if (!c) {
      fill(el, h("p", { class: "empty" }, "No such comparison."));
      return;
    }
    const prices = c.listings.map((l) => l.price).filter((p): p is number => p !== null);
    const best = prices.length ? Math.min(...prices) : null;
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h(
          "div",
          { class: "title-row" },
          h("h1", null, c.name),
          h("span", { class: "muted" }, `made ${ago(c.createdAt)}`),
        ),
        h(
          "div",
          { class: "toolbar" },
          h(
            "button",
            {
              type: "button",
              onclick: async () => {
                const v = await ask({
                  title: "Rename comparison",
                  fields: [{ name: "name", label: "Name", value: c.name, required: true }],
                  ok: "Save",
                });
                if (v && typeof v.name === "string" && v.name.trim())
                  await edit({ name: v.name.trim() });
              },
            },
            "Rename",
          ),
          h(
            "button",
            {
              type: "button",
              class: "danger",
              onclick: async () => {
                if (!(await confirmBox(`Delete the comparison "${c.name}"?`, "Delete", true)))
                  return;
                if (
                  await ctx.run(
                    ctx.call("delete_comparison", { comparisonId }),
                    "Comparison deleted.",
                  )
                ) {
                  ctx.changed({ view: false });
                  ctx.go("#/saved");
                }
              },
            },
            "Delete",
          ),
        ),
      ),
      c.listings.length === 0 &&
        h("p", { class: "empty muted" }, "Empty. Select results in a search, then Compare…"),
      h(
        "div",
        { class: "compare-grid" },
        c.listings.map((l) => {
          const note = h("textarea", {
            rows: 3,
            placeholder: "Note for this comparison",
            onfocus: () => (editing = true),
            onblur: () => (editing = false),
          });
          note.value = l.note ?? "";
          return h(
            "article",
            { class: ["compare-card", best !== null && l.price === best && "best"] },
            h(
              "h3",
              null,
              h(
                "button",
                { type: "button", class: "link", onclick: () => ctx.openListing(l.listingId) },
                l.title,
              ),
            ),
            h(
              "p",
              { class: "drawer-price" },
              money(l.price),
              best !== null &&
                l.price === best &&
                h("span", { class: "badge badge-target" }, "best price"),
            ),
            extLink(l.url, "Open listing ↗"),
            note,
            h(
              "div",
              { class: "toolbar" },
              h(
                "button",
                {
                  type: "button",
                  class: "small",
                  onclick: () =>
                    edit(
                      { notes: { [String(l.listingId)]: note.value.trim() || null } },
                      "Note saved.",
                    ),
                },
                "Save note",
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "small link",
                  onclick: () => edit({ remove: [l.listingId] }),
                },
                "Remove",
              ),
            ),
          );
        }),
      ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load, busy: () => editing };
}
