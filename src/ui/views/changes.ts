// SPDX-License-Identifier: AGPL-3.0-or-later
// What changed (design §13): the change log, newest first, grouped by day. The home page.
import type { OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h, toast } from "../dom.ts";
import { ago, changeLabel } from "../format.ts";

type Change = OpOutput<"whats_changed">["changes"][number];

/** Pages through the log from the start; at this scale that's a handful of calls. */
async function recentChanges(ctx: Ctx, max = 300): Promise<Change[]> {
  const all: Change[] = [];
  let since = 0;
  for (let i = 0; i < 50; i++) {
    const r = await ctx.call("whats_changed", { since, limit: 500 });
    all.push(...r.changes);
    if (!r.more) break;
    since = r.cursor;
  }
  return all.slice(-max).reverse();
}

export function changesView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  let running = false;
  const runAllButton = () =>
    h(
      "button",
      {
        type: "button",
        disabled: running,
        title: "Run every saved search and active want now",
        onclick: async () => {
          running = true;
          await load();
          const r = await ctx.run(ctx.call("run_all", {}));
          running = false;
          if (r) {
            const changes = r.runs.reduce((a, x) => a + x.changes, 0);
            const failed = r.runs.filter((x) => x.error).length;
            toast(
              `Ran ${r.runs.length} searches: ${changes} changes${failed ? `, ${failed} failed` : ""}.`,
              {
                kind: failed && failed === r.runs.length ? "error" : "info",
              },
            );
            ctx.changed({ view: false });
          }
          await load();
        },
      },
      running ? "Refreshing everything…" : "↻ Refresh everything",
    );
  async function load() {
    const [changes, searches, wants] = await Promise.all([
      recentChanges(ctx),
      ctx.call("list_searches", { includeArchived: true, limit: 500 }),
      ctx.call("list_wants", { limit: 200 }),
    ]);
    const searchName = new Map(searches.items.map((s) => [s.id, s.name]));
    const wantName = new Map(wants.items.map((w) => [w.id, w.name]));
    const days = new Map<string, Change[]>();
    for (const c of changes) {
      const day = c.createdAt.slice(0, 10);
      days.set(day, [...(days.get(day) ?? []), c]);
    }
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h("div", { class: "title-row" }, h("h1", null, "What changed"), runAllButton()),
        h(
          "p",
          { class: "muted" },
          "New listings, price changes, targets met, want matches, gone and back.",
        ),
      ),
      changes.length === 0 &&
        h(
          "div",
          { class: "empty" },
          h("p", null, "Nothing yet."),
          h(
            "p",
            { class: "muted" },
            "Search above to start, or ask your AI assistant for a product: it can create wants for you.",
          ),
        ),
      [...days].map(([day, list]) =>
        h(
          "section",
          { class: "day" },
          h("h2", null, day),
          h(
            "ul",
            { class: "changes" },
            list.map((c) =>
              h(
                "li",
                { class: `change change-${c.kind}` },
                h("span", { class: "change-kind" }, changeLabel(c)),
                " ",
                h(
                  "button",
                  { type: "button", class: "link", onclick: () => ctx.toggleListing(c.listingId) },
                  c.title || `listing ${c.listingId}`,
                ),
                h(
                  "span",
                  { class: "muted small" },
                  c.searchId !== null &&
                    searchName.has(c.searchId) && [
                      " · ",
                      h("a", { href: `#/search/${c.searchId}` }, searchName.get(c.searchId)),
                    ],
                  c.wantId !== null &&
                    wantName.has(c.wantId) && [
                      " · ",
                      h("a", { href: `#/want/${c.wantId}` }, wantName.get(c.wantId)),
                    ],
                  ` · ${ago(c.createdAt)}`,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load };
}
