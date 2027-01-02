// SPDX-License-Identifier: AGPL-3.0-or-later
// A search (design §13): its header ("refreshed X ago", "removed by -/+ filters: N", the
// effective settings), refresh in place, the filters with their counts, group by product (eBay
// mixed in, §7.7), the Options panel, schedule, run history, promote, archive and delete.
import type { OpInput, OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { ask, confirmBox, fill, h, toast } from "../dom.ts";
import {
  ago,
  filteredByOperators,
  idText,
  money,
  type ResultItem,
  type ResultSort,
  refreshSummary,
  SCHEDULES,
  scheduleWithNext,
  sourceLabel,
} from "../format.ts";
import { resultsTable, selectionBar, type TableHost } from "./results-table.ts";
import { effectiveLine, paramsEditor } from "./source-options.ts";

type Search = OpOutput<"list_searches">["items"][number];
type Run = OpOutput<"list_runs">["items"][number];

export interface Filters {
  droppedOnly: boolean;
  hideTooMuch: boolean;
  hidePassed: boolean;
  savedOnly: boolean;
  newOnly: boolean;
  droppedThisRun: boolean;
  includeHidden: boolean;
  groupByProduct: boolean;
  /** Only auctions, soonest-ending first. */
  auctionsOnly: boolean;
  /** Sources left out ("facebook", "ebay"…); empty shows every source, including new ones. */
  hiddenSources: string[];
  text: string;
  sort: ResultSort;
}

/** Hide passed starts on; the rest start off (reference notes §10). Kept per search while you browse. */
export const defaultFilters = (): Filters => ({
  droppedOnly: false,
  hideTooMuch: false,
  hidePassed: true,
  savedOnly: false,
  newOnly: false,
  droppedThisRun: false,
  includeHidden: false,
  groupByProduct: false,
  auctionsOnly: false,
  hiddenSources: [],
  text: "",
  sort: "score",
});
const remembered = new Map<number, Filters>();

/** An auction still running. */
const isAuction = (i: ResultItem) => !i.gone && !!i.buying?.formats.includes("auction");
const endsAt = (i: ResultItem) => {
  const t = i.buying?.endsAt ? Date.parse(i.buying.endsAt) : Number.NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
};

/**
 * Views of the loaded rows: the free-text filter (title and location), "dropped this run",
 * "auctions ending soon" (auctions only, soonest-ending first, unknown ends last) and the sources
 * left out.
 */
export function localFilter(
  items: readonly ResultItem[],
  f: Pick<Filters, "text" | "droppedThisRun"> & {
    auctionsOnly?: boolean;
    hiddenSources?: readonly string[];
  },
) {
  const t = f.text.trim().toLowerCase();
  const kept = items.filter(
    (i) =>
      (!f.droppedThisRun || i.droppedThisRun) &&
      (!f.auctionsOnly || isAuction(i)) &&
      !f.hiddenSources?.includes(i.source) &&
      (!t || i.title.toLowerCase().includes(t) || (i.location ?? "").toLowerCase().includes(t)),
  );
  return f.auctionsOnly ? kept.sort((a, b) => endsAt(a) - endsAt(b)) : kept;
}

export interface Counts {
  new: number;
  droppedThisRun: number;
  hidden: number;
  tooMuch: number;
  auctions: number;
  /** Rows per source, in a fixed order: what the source checkboxes show. */
  bySource: [source: string, count: number][];
}

const SOURCE_ORDER = ["facebook", "craigslist", "offerup", "ebay"];

export function countsOf(items: readonly ResultItem[]): Counts {
  return {
    new: items.filter((i) => i.new && !i.hidden).length,
    droppedThisRun: items.filter((i) => i.droppedThisRun && !i.hidden).length,
    hidden: items.filter((i) => i.hidden).length,
    tooMuch: items.filter((i) => i.tooMuch && !i.targetMet && !i.hidden).length,
    auctions: items.filter((i) => isAuction(i) && !i.hidden).length,
    bySource: [...new Set(items.filter((i) => !i.hidden).map((i) => i.source))]
      .sort((a, b) => {
        const at = (s: string) => SOURCE_ORDER.indexOf(s) + 1 || 99;
        return at(a) - at(b) || a.localeCompare(b);
      })
      .map((src) => [src, items.filter((i) => i.source === src && !i.hidden).length]),
  };
}

/** The filter toggles; the counted ones appear only when there's something to count. */
/**
 * The filter toggles, redrawn whenever counts change. The text box isn't among them: it's built
 * once (textFilter) so redrawing never takes the focus from it while you type.
 */
export function filterToggles(f: Filters, counts: Counts, onChange: () => void): HTMLElement {
  const toggle = (key: keyof Filters, label: string, show = true) =>
    show &&
    h(
      "label",
      { class: ["toggle", f[key] === true && "on"] },
      h("input", {
        type: "checkbox",
        checked: f[key] === true,
        onchange: (e: Event) => {
          (f as unknown as Record<string, unknown>)[key] = (e.target as HTMLInputElement).checked;
          onChange();
        },
      }),
      ` ${label}`,
    );
  return h(
    "span",
    { class: "filter-toggles" },
    toggle("droppedOnly", "Price dropped"),
    toggle("hideTooMuch", `Hide too much (${counts.tooMuch})`, counts.tooMuch > 0 || f.hideTooMuch),
    toggle("hidePassed", "Hide passed"),
    toggle("savedOnly", "Saved only"),
    toggle("newOnly", `New only (${counts.new})`, counts.new > 0 || f.newOnly),
    toggle(
      "droppedThisRun",
      `Dropped this run (${counts.droppedThisRun})`,
      counts.droppedThisRun > 0 || f.droppedThisRun,
    ),
    toggle("includeHidden", `Show hidden (${counts.hidden})`, counts.hidden > 0 || f.includeHidden),
    toggle(
      "auctionsOnly",
      `Auctions ending soon (${counts.auctions})`,
      counts.auctions > 0 || f.auctionsOnly,
    ),
    toggle("groupByProduct", "Group by product"),
    // With more than one source, a checkbox each: untick to leave that source out.
    counts.bySource.length > 1 &&
      h(
        "span",
        { class: "source-filter", role: "group", "aria-label": "Sources" },
        h("span", { class: "muted small" }, "Sources:"),
        counts.bySource.map(([src, n]) => {
          const shown = !f.hiddenSources.includes(src);
          return h(
            "label",
            { class: ["toggle", shown && "on"] },
            h("input", {
              type: "checkbox",
              checked: shown,
              onchange: (e: Event) => {
                const on = (e.target as HTMLInputElement).checked;
                f.hiddenSources = on
                  ? f.hiddenSources.filter((x) => x !== src)
                  : [...f.hiddenSources, src];
                onChange();
              },
            }),
            ` ${sourceLabel(src)} (${n})`,
          );
        }),
      ),
  );
}

/** "Filter title or location": filters the loaded rows in place, as you type. */
export function textFilter(f: Filters, onChange: () => void): HTMLInputElement {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return h("input", {
    type: "search",
    class: "text-filter",
    placeholder: "Filter title or location",
    "aria-label": "Filter title or location",
    value: f.text,
    oninput: (e: Event) => {
      f.text = (e.target as HTMLInputElement).value;
      clearTimeout(timer);
      timer = setTimeout(onChange, 150);
    },
  }) as HTMLInputElement;
}

/** Group by product: each group with its count and price range. */
export function groupRows(
  items: readonly ResultItem[],
  groups: readonly { modelId: number | null; model: string; listingIds: number[] }[],
) {
  const by = new Map(items.map((i) => [i.listingId, i]));
  return groups
    .map((g) => {
      const rows = g.listingIds.map((id) => by.get(id)).filter((x): x is ResultItem => !!x);
      const prices = rows.map((r) => r.price).filter((p): p is number => p !== null);
      return {
        ...g,
        rows,
        range: prices.length ? ([Math.min(...prices), Math.max(...prices)] as const) : null,
      };
    })
    .filter((g) => g.rows.length > 0);
}

/** Tables for a set of rows: grouped by product or not. Shared by searches and Saved. */
export function resultSections(
  items: readonly ResultItem[],
  groups: OpOutput<"get_results">["groups"],
  host: TableHost,
): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (groups) {
    for (const g of groupRows(items, groups)) {
      out.push(
        h(
          "section",
          { class: "group" },
          h(
            "h3",
            null,
            g.model,
            h(
              "span",
              { class: "muted" },
              ` · ${g.rows.length} ${g.rows.length === 1 ? "listing" : "listings"}`,
              g.range &&
                ` · ${money(g.range[0])}${g.range[1] !== g.range[0] ? `–${money(g.range[1])}` : ""}`,
            ),
          ),
          resultsTable(g.rows, host),
        ),
      );
    }
  } else if (items.length) {
    out.push(resultsTable(items, host));
  }
  return out;
}

function runHistory(runs: readonly Run[]): HTMLElement {
  if (!runs.length) return h("p", { class: "muted" }, "No runs yet.");
  return h(
    "table",
    { class: "plain" },
    h(
      "thead",
      null,
      h(
        "tr",
        null,
        h("th", null, "Run"),
        h("th", null, "When"),
        h("th", null, "Status"),
        h("th", null, "Per source"),
      ),
    ),
    h(
      "tbody",
      null,
      runs.map((r) =>
        h(
          "tr",
          null,
          h("td", null, `#${r.seq}`),
          h(
            "td",
            { title: r.startedAt },
            ago(r.finishedAt ?? r.startedAt),
            r.trigger !== "ui" && ` (${r.trigger})`,
          ),
          h("td", { class: `status-${r.status}` }, r.status),
          h(
            "td",
            null,
            r.sourceResults.map((sr) => {
              const x = sr as { source: string; status: string; kept?: number; error?: string };
              return h(
                "div",
                { class: x.error ? "error" : undefined },
                `${sourceLabel(x.source)}: ${x.status}`,
                x.kept !== undefined && `, ${x.kept} kept`,
                x.error && ` (${x.error})`,
              );
            }),
          ),
        ),
      ),
    ),
  );
}

export function searchView(ctx: Ctx, searchId: number): View {
  const el = h("div", { class: "view search-view" }, h("p", { class: "muted" }, "Loading…"));
  const f = remembered.get(searchId) ?? defaultFilters();
  remembered.set(searchId, f);
  const selected = new Set<number>();
  let search: Search | undefined;
  let runs: Run[] = [];
  let all: ResultItem[] = [];
  let shown: OpOutput<"get_results"> | null = null;
  let running = false;
  const results = h("div", { class: "results-area" });
  // The toggles are redrawn with the counts; the text box beside them never is.
  const togglesSlot = h("span", { class: "filter-toggles" });
  const filtersSlot = h(
    "div",
    { class: "filters" },
    togglesSlot,
    textFilter(f, () => drawResults()),
  );
  const selSlot = h("div");

  const host: TableHost = {
    ctx,
    searchId,
    get sort() {
      return f.sort;
    },
    setSort(s) {
      f.sort = s;
      void loadResults();
    },
    selected,
    onSelection: () => drawResults(),
  };

  async function loadResults() {
    const [counts, list] = await Promise.all([
      ctx.call("get_results", {
        searchId,
        includeHidden: true,
        includeGone: true,
        limit: 500,
        fields: ["new", "droppedThisRun", "hidden", "tooMuch", "targetMet", "buying", "source"],
      }),
      ctx.call("get_results", {
        searchId,
        includeGone: true,
        limit: 500,
        sort: f.sort,
        ...(f.droppedOnly ? { droppedOnly: true } : {}),
        ...(f.hideTooMuch ? { hideTooMuch: true } : {}),
        ...(f.hidePassed ? { hidePassed: true } : {}),
        ...(f.savedOnly ? { savedOnly: true } : {}),
        ...(f.newOnly ? { newOnly: true } : {}),
        ...(f.includeHidden ? { includeHidden: true } : {}),
        ...(f.groupByProduct ? { groupByProduct: true } : {}),
      }),
    ]);
    all = counts.items as ResultItem[];
    shown = list;
    drawResults();
  }

  function drawResults() {
    fill(togglesSlot, ...filterToggles(f, countsOf(all), () => void loadResults()).childNodes);
    fill(
      selSlot,
      selectionBar(host, () => {
        selected.clear();
        drawResults();
      }),
    );
    if (!shown) return;
    const items = localFilter(shown.items, f);
    if (!search?.latestRun) {
      fill(results, h("div", { class: "empty" }, h("p", null, "Not run yet."), refreshButton()));
      return;
    }
    if (!items.length) {
      fill(
        results,
        h(
          "p",
          { class: "empty muted" },
          shown.items.length ? "Nothing matches these filters." : "No listings found.",
        ),
      );
      return;
    }
    fill(results, resultSections(items, f.groupByProduct ? shown.groups : null, host));
  }

  function refreshButton() {
    return h(
      "button",
      { type: "button", class: "primary", disabled: running, onclick: () => void refresh() },
      running ? "Refreshing…" : "↻ Refresh",
    );
  }

  async function refresh() {
    if (running) return;
    running = true;
    draw();
    try {
      const r = await ctx.call("run_search", { searchId });
      await load();
      const summary = refreshSummary(all, r.availability.pending);
      toast(r.status === "ok" ? summary : `${summary} Some sources failed: see Run history.`, {
        kind: r.status === "failed" ? "error" : "info",
      });
      if (r.catalogLookup && r.catalogLookupQueued) {
        toast(
          `Most results matched no catalog product, so Dealscope is looking up "${r.catalogLookup}" in the background.`,
        );
      } else if (r.catalogLookup) {
        toast(
          `Most results matched no catalog product. Look up "${r.catalogLookup}" in the catalog?`,
          {
            action: {
              label: "Look it up",
              run: () => ctx.go(`#/catalog?lookup=${encodeURIComponent(r.catalogLookup ?? "")}`),
            },
          },
        );
      }
      ctx.changed({ view: false });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), { kind: "error" });
    } finally {
      running = false;
      draw();
    }
  }

  async function edit(input: Omit<OpInput<"update_search">, "searchId">, done?: string) {
    const r = await ctx.run(ctx.call("update_search", { searchId, ...input }), done);
    if (r) {
      search = r;
      draw();
      ctx.changed({ view: false });
    }
    return r;
  }

  function header(s: Search): HTMLElement {
    const filtered = runs[0] ? filteredByOperators(runs[0].sourceResults) : 0;
    const eff = runs[0] ? effectiveLine(runs[0].sourceResults) : "";
    const days = s.expiresAt
      ? Math.max(0, Math.ceil((Date.parse(s.expiresAt) - Date.now()) / 86400000))
      : null;
    return h(
      "header",
      { class: "view-head" },
      h(
        "div",
        { class: "title-row" },
        h("h1", null, s.name),
        h("span", { class: "muted", title: "The search's id" }, `Search ${idText(s.id)}`),
        s.kind === "scratch" &&
          h(
            "span",
            { class: "badge" },
            `Assistant's scratch${days !== null ? ` · expires in ${days} d` : ""}`,
          ),
        s.createdBy === "agent" &&
          s.kind !== "scratch" &&
          h("span", { class: "badge" }, "created by your assistant"),
        s.archivedAt && h("span", { class: "badge badge-gone" }, "archived"),
      ),
      h("p", { class: "query" }, h("code", null, s.query)),
      h(
        "p",
        { class: "meta muted" },
        s.latestRun ? `refreshed ${ago(s.latestRun.finishedAt)}` : "never refreshed",
        ` · removed by -/+ filters: ${filtered}`,
        // A saved search with a schedule and no next run: the scheduler is off.
        ` · ${scheduleWithNext(
          s.scheduleMinutes,
          s.kind === "saved" && !s.archivedAt && !s.nextRunAt ? "off" : s.nextRunAt,
        )}`,
      ),
      eff && h("p", { class: "meta muted effective" }, eff),
      h(
        "div",
        { class: "toolbar" },
        refreshButton(),
        h(
          "label",
          { class: "inline" },
          "Schedule ",
          h(
            "select",
            {
              onchange: (e: Event) => {
                const v = (e.target as HTMLSelectElement).value;
                void edit({ scheduleMinutes: v ? Number(v) : null }, "Schedule saved.");
              },
            },
            SCHEDULES.map((o) =>
              h(
                "option",
                { value: o.value, selected: o.value === String(s.scheduleMinutes ?? "") },
                o.label,
              ),
            ),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            onclick: async () => {
              const v = await ask({
                title: "Edit search",
                fields: [
                  { name: "name", label: "Name", value: s.name, required: true },
                  {
                    name: "query",
                    label: "Query",
                    value: s.query,
                    required: true,
                    hint: '-word excludes, +word requires, "a phrase" requires the phrase',
                  },
                ],
                ok: "Save",
              });
              if (v && typeof v.name === "string" && typeof v.query === "string")
                await edit({ name: v.name.trim(), query: v.query.trim() }, "Saved.");
            },
          },
          "Edit",
        ),
        s.kind === "scratch" &&
          h(
            "button",
            {
              type: "button",
              onclick: () => void edit({ promote: true }, "Promoted to a saved search."),
            },
            "Promote",
          ),
        h(
          "button",
          {
            type: "button",
            title: "Track a specific product from this search",
            onclick: async () => {
              const r = await ctx.run(ctx.call("want_from_search", { searchId }));
              if (!r) return;
              toast(`Want "${r.want.name}" created.`);
              ctx.changed({ view: false });
              ctx.go(`#/want/${r.want.id}`);
            },
          },
          "Make a want",
        ),
        s.archivedAt
          ? h(
              "button",
              {
                type: "button",
                class: "primary",
                title: "Run it again on its schedule, and run it now",
                onclick: async () => {
                  const r = await ctx.run(
                    ctx.call("restore_search", { searchId: s.id }),
                    "Restored and run.",
                  );
                  if (r) ctx.changed();
                },
              },
              "Restore",
            )
          : h(
              "button",
              {
                type: "button",
                title: "Stop running it; it lets go of its listings until you restore it",
                onclick: () => void edit({ archived: true }, "Archived."),
              },
              "Archive",
            ),
        h(
          "button",
          {
            type: "button",
            class: "danger",
            onclick: async () => {
              if (
                !(await confirmBox(
                  `Delete "${s.name}" with its runs and history? This can't be undone.`,
                  "Delete",
                  true,
                ))
              )
                return;
              if (await ctx.run(ctx.call("delete_search", { searchId }), "Search deleted.")) {
                ctx.changed({ view: false });
                ctx.go("#/");
              }
            },
          },
          "Delete",
        ),
      ),
    );
  }

  let sources: OpOutput<"list_sources">["sources"] = [];
  function draw() {
    if (!search) return;
    const s = search;
    fill(
      el,
      header(s),
      filtersSlot,
      selSlot,
      results,
      h(
        "details",
        { class: "panel" },
        h("summary", null, "Options"),
        paramsEditor(ctx, sources, s.params, (params) =>
          edit({ params }, "Options saved. They apply from the next refresh."),
        ),
      ),
      h(
        "details",
        { class: "panel" },
        h("summary", null, `Run history (${runs.length})`),
        runHistory(runs),
      ),
    );
    drawResults();
  }

  async function load() {
    const [list, r, src] = await Promise.all([
      ctx.call("list_searches", { includeArchived: true, limit: 500 }),
      ctx.call("list_runs", { searchId, limit: 20 }),
      ctx.call("list_sources", {}),
    ]);
    search = list.items.find((x) => x.id === searchId);
    runs = r.items;
    sources = src.sources;
    if (!search) {
      fill(el, h("p", { class: "empty" }, "No such search."));
      return;
    }
    draw();
    await loadResults();
  }

  load().catch((err: unknown) =>
    fill(el, h("p", { class: "error" }, String(err instanceof Error ? err.message : err))),
  );
  return {
    el,
    refresh: () => (running ? Promise.resolve() : load()),
  };
}
