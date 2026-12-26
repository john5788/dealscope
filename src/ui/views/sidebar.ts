// SPDX-License-Identifier: AGPL-3.0-or-later
// The sidebar (design §13): wants first (match counts, "created by your assistant"), saved searches,
// the assistant's scratch searches collapsed with Promote, ★ Saved (N), comparisons, and the pages.
import type { OpOutput } from "../api.ts";
import { signOut } from "../auth.ts";
import { brand } from "../brand.ts";
import type { Ctx } from "../context.ts";
import { ask, fill, h, toast } from "../dom.ts";
import { ago, idText, parseMoney } from "../format.ts";

type Want = OpOutput<"list_wants">["items"][number];
type Search = OpOutput<"list_searches">["items"][number];
type Comparison = OpOutput<"list_comparisons">["items"][number];

export interface SidebarData {
  wants: Want[];
  searches: Search[];
  /** Archived wants and saved searches (unused for 90 days, or archived by you). */
  archivedWants: Want[];
  archivedSearches: Search[];
  saved: number;
  comparisons: Comparison[];
  suggestions: number;
}

export async function loadSidebar(ctx: Ctx): Promise<SidebarData> {
  const [wants, archivedWants, searches, saved, comparisons, suggestions] = await Promise.all([
    ctx.call("list_wants", { limit: 200 }),
    ctx.call("list_wants", { status: "archived", limit: 200 }),
    ctx.call("list_searches", { includeArchived: true, limit: 500 }),
    ctx.call("get_results", {
      savedOnly: true,
      includeGone: true,
      limit: 1,
      fields: ["listingId"],
    }),
    ctx.call("list_comparisons", { limit: 50 }),
    ctx.call("list_suggestions", { status: "pending", limit: 1 }),
  ]);
  return {
    wants: wants.items,
    searches: searches.items.filter((s) => !s.archivedAt),
    archivedWants: archivedWants.items,
    archivedSearches: searches.items.filter((s) => s.archivedAt && s.kind === "saved"),
    saved: saved.total,
    comparisons: comparisons.items,
    suggestions: suggestions.total,
  };
}

function link(href: string, active: string, ...children: Parameters<typeof h>[2][]) {
  return h(
    "a",
    {
      href,
      class: ["nav-link", active === href && "active"],
      "aria-current": active === href ? "page" : undefined,
    },
    ...children,
  );
}

/** "+ New want": a product in words; Dealscope finds it in the catalog (design §7.1). */
export async function newWant(ctx: Ctx): Promise<void> {
  const v = await ask({
    title: "New want",
    message: "Name the product and the specs you care about. Dealscope matches it to its catalog.",
    fields: [
      {
        name: "spec",
        label: "What you want",
        required: true,
        placeholder: "e.g. Fenix 8 51mm sapphire",
      },
      { name: "target", label: "Target price (optional)", type: "number" },
    ],
    ok: "Create want",
  });
  if (!v || typeof v.spec !== "string" || !v.spec.trim()) return;
  const target = parseMoney(v.target);
  if (target instanceof Error) return void toast(target.message, { kind: "error" });
  const r = await ctx.run(ctx.call("create_want", { spec: v.spec.trim(), targetPrice: target }));
  if (!r) return;
  toast(
    r.temporary
      ? `Want created. The catalog doesn't know "${v.spec.trim()}" yet, so it matches on words${r.lookup ? `; try a catalog lookup for "${r.lookup}"` : ""}.`
      : `Want "${r.want.name}" created: ${r.matches} matching.`,
  );
  ctx.changed({ view: false });
  ctx.go(`#/want/${r.want.id}`);
}

export function renderSidebar(ctx: Ctx, el: HTMLElement, d: SidebarData, route: string): void {
  const saved = d.searches.filter((s) => s.kind === "saved");
  const scratch = d.searches.filter((s) => s.kind === "scratch");
  const wantCount = (w: Want) => w.matches.match + w.matches.likely;
  fill(
    el,
    h("a", { href: "#/", class: "brand" }, brand()),
    h(
      "div",
      { class: "nav-group" },
      h(
        "h2",
        { class: "with-action" },
        "Wants",
        h("button", { type: "button", class: "link small", onclick: () => newWant(ctx) }, "+ New"),
      ),
      d.wants.length === 0 &&
        h(
          "p",
          { class: "muted small" },
          "No wants yet. Use “Want this kind” on a listing, or ask your AI assistant.",
        ),
      d.wants.map((w) =>
        link(
          `#/want/${w.id}`,
          route,
          h("span", { class: "nav-name" }, w.name),
          h("span", { class: "muted small nav-id", title: "The want's id" }, ` ${idText(w.id)}`),
          w.status !== "active" && h("span", { class: "muted small" }, ` ${w.status}`),
          w.createdBy === "agent" &&
            h("span", { class: "by-agent", title: "created by your assistant" }, " ✦"),
          h(
            "span",
            { class: "count", title: `${w.matches.match} match, ${w.matches.likely} likely` },
            String(wantCount(w)),
          ),
        ),
      ),
    ),
    h(
      "div",
      { class: "nav-group" },
      h("h2", null, "Searches"),
      saved.length === 0 && h("p", { class: "muted small" }, "No searches yet."),
      saved.map((s) =>
        link(
          `#/search/${s.id}`,
          route,
          h("span", { class: "nav-name" }, s.name),
          h("span", { class: "muted small nav-id", title: "The search's id" }, ` ${idText(s.id)}`),
          s.counts.new > 0 &&
            h(
              "span",
              { class: "count new", title: "new in the latest run" },
              `${s.counts.new} new`,
            ),
          h(
            "span",
            { class: "muted small nav-age" },
            s.latestRun ? ago(s.latestRun.finishedAt) : "not run",
          ),
        ),
      ),
    ),
    scratch.length > 0 &&
      h(
        "details",
        { class: "nav-group scratch" },
        h("summary", null, `Assistant's scratch (${scratch.length})`),
        scratch.map((s) =>
          h(
            "div",
            { class: "nav-row" },
            link(
              `#/search/${s.id}`,
              route,
              h("span", { class: "nav-name" }, s.name),
              h("span", { class: "muted small nav-id" }, ` ${idText(s.id)}`),
            ),
            h(
              "button",
              {
                type: "button",
                class: "link small",
                title: "Keep it as a saved search",
                onclick: async () => {
                  if (
                    await ctx.run(
                      ctx.call("update_search", { searchId: s.id, promote: true }),
                      "Promoted to a saved search.",
                    )
                  )
                    ctx.changed({ view: false });
                },
              },
              "Promote",
            ),
          ),
        ),
      ),
    d.archivedWants.length + d.archivedSearches.length > 0 &&
      h(
        "details",
        { class: "nav-group archived" },
        h(
          "summary",
          { title: "Unused for 90 days, or archived by you. Open one to restore it." },
          `Archived (${d.archivedWants.length + d.archivedSearches.length})`,
        ),
        d.archivedWants.map((w) =>
          link(
            `#/want/${w.id}`,
            route,
            h("span", { class: "nav-name" }, w.name),
            h("span", { class: "muted small" }, " want"),
          ),
        ),
        d.archivedSearches.map((s) =>
          link(`#/search/${s.id}`, route, h("span", { class: "nav-name" }, s.name)),
        ),
      ),
    h(
      "div",
      { class: "nav-group" },
      link(
        "#/saved",
        route,
        h("span", { class: "nav-name" }, "★ Saved"),
        h("span", { class: "count" }, String(d.saved)),
      ),
      h("h2", null, "Comparisons"),
      d.comparisons.length === 0 && h("p", { class: "muted small" }, "Select results to compare."),
      d.comparisons.map((c) =>
        link(
          `#/compare/${c.id}`,
          route,
          h("span", { class: "nav-name" }, c.name),
          h("span", { class: "count" }, String(c.listings.length)),
          h("span", { class: "muted small nav-age" }, ago(c.createdAt)),
        ),
      ),
    ),
    h(
      "div",
      { class: "nav-group pages" },
      link("#/changes", route, "What changed"),
      link(
        "#/preferences",
        route,
        "Preferences",
        d.suggestions > 0 &&
          h("span", { class: "count new", title: "suggestions waiting" }, String(d.suggestions)),
      ),
      link("#/activity", route, "Activity"),
      link("#/catalog", route, "Catalog"),
      link("#/sources", route, "Sources"),
      link("#/settings", route, "Settings"),
      link("#/account", route, "Account"),
      ctx.owner && link("#/admin", route, "Admin"),
      // Only with a session: on this computer before sign-in is set up, there's nothing to leave.
      !ctx.me.local &&
        h(
          "button",
          {
            type: "button",
            class: "nav-link nav-button",
            title: ctx.me.username ? `Signed in as ${ctx.me.username}` : undefined,
            onclick: async () => {
              await signOut().catch(() => undefined);
              location.hash = "#/";
              location.reload();
            },
          },
          "Sign out",
        ),
    ),
  );
}
