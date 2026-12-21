// SPDX-License-Identifier: AGPL-3.0-or-later
// A want (design §13): spec chips you can edit, target and max price, matches grouped as match,
// likely and mismatch (mismatch collapsed), the comparable range with its source labels, the
// generated queries (editable), schedule, Options, and market info for its model.
import type { OpInput, OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { ask, confirmBox, fill, h, toast } from "../dom.ts";
import {
  money,
  parseMoney,
  type ResultItem,
  type ResultSort,
  SCHEDULER_OFF,
  SCHEDULES,
  scheduleWithNext,
} from "../format.ts";
import { marketPanel } from "./market.ts";
import { resultsTable, selectionBar, type TableHost } from "./results-table.ts";
import { paramsEditor } from "./source-options.ts";

type Want = OpOutput<"list_wants">["items"][number];
type Model = OpOutput<"get_model">;
type Comparables = OpOutput<"get_comparables">;

const LEVELS = [
  { level: "match", label: "Matches" },
  { level: "likely", label: "Likely" },
  { level: "mismatch", label: "Mismatches" },
] as const;

const RANGE_LABEL: Record<string, string> = {
  local_sold: "local sales",
  reported_sold: "reported sales",
  estimated: "estimated from live eBay asking prices",
};

export function comparablesBox(c: Comparables | null): HTMLElement {
  const r = c?.comparables?.range;
  if (!c?.comparables)
    return h("p", { class: "muted" }, c?.note ?? "No comparables: this want has no catalog model.");
  return h(
    "div",
    { class: "comparables" },
    r
      ? h(
          "p",
          null,
          h("b", null, `${money(r.low)}–${money(r.high)}`),
          `, median ${money(r.median)} · ${RANGE_LABEL[r.source] ?? r.source}, ${r.count} points, ${r.confidence} confidence`,
          r.dropped.length > 0 &&
            h("span", { class: "muted" }, ` · widened (left out ${r.dropped.join(", ")})`),
        )
      : h("p", { class: "muted" }, "Not enough data for a range yet."),
    c.comparables.estimate &&
      h(
        "p",
        null,
        `Estimated sale price ${money(c.comparables.estimate.value)} (${c.comparables.estimate.confidence} confidence)`,
      ),
    c.comparables.asking &&
      h(
        "p",
        { class: "muted small" },
        `eBay asking prices (not sold prices) are ${c.comparables.asking.ageHours} h old.`,
      ),
    c.note && h("p", { class: "muted small" }, c.note),
  );
}

export function wantView(ctx: Ctx, wantId: number): View {
  const el = h("div", { class: "view want-view" }, h("p", { class: "muted" }, "Loading…"));
  let sort: ResultSort = "score";
  const selected = new Set<number>();
  let queriesDirty = false;
  let busyRunning = false;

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

  async function edit(input: Omit<OpInput<"update_want">, "wantId">, done = "Saved.") {
    const r = await ctx.run(ctx.call("update_want", { wantId, ...input }), done);
    if (r) {
      ctx.changed({ view: false });
      await load();
    }
    return r;
  }

  function chips(w: Want, model: Model | null): HTMLElement {
    const axes = new Map<string, string[]>();
    for (const a of model?.axes ?? []) axes.set(a.axis, [...(axes.get(a.axis) ?? []), a.value]);
    return h(
      "div",
      { class: "chips spec" },
      w.model
        ? h("span", { class: "chip chip-model" }, w.model)
        : h("span", { class: "chip" }, w.textFilter ? `words: ${w.textFilter}` : "no model"),
      Object.entries(w.constraints).map(([axis, value]) =>
        h(
          "span",
          { class: "chip" },
          `${axis}: ${value}`,
          h(
            "button",
            {
              type: "button",
              class: "icon",
              "aria-label": `Remove ${axis}`,
              onclick: () => {
                const next = { ...w.constraints };
                delete next[axis];
                void edit({ constraints: next });
              },
            },
            "✕",
          ),
        ),
      ),
      model &&
        axes.size > 0 &&
        h(
          "button",
          {
            type: "button",
            class: "chip chip-add",
            onclick: async () => {
              const options = [...axes].flatMap(([axis, values]) =>
                values.map((v) => ({ value: `${axis}\u0000${v}`, label: `${axis}: ${v}` })),
              );
              const v = await ask({
                title: "Add a value",
                fields: [
                  {
                    name: "pick",
                    label: "Value",
                    type: "select",
                    options,
                    value: options[0]?.value ?? "",
                  },
                ],
                ok: "Add",
              });
              if (!v || typeof v.pick !== "string" || !v.pick) return;
              const [axis, value] = v.pick.split("\u0000") as [string, string];
              void edit({ constraints: { ...w.constraints, [axis]: value } });
            },
          },
          "+ value",
        ),
    );
  }

  async function load() {
    const [list, res, sources] = await Promise.all([
      ctx.call("list_wants", { limit: 200 }),
      ctx.call("get_results", { wantId, includeGone: false, limit: 500, sort }),
      ctx.call("list_sources", {}),
    ]);
    const w = list.items.find((x) => x.id === wantId);
    if (!w) {
      fill(el, h("p", { class: "empty" }, "No such want."));
      return;
    }
    const [model, comps] = await Promise.all([
      w.modelId !== null
        ? ctx.call("get_model", { modelId: w.modelId }).catch(() => null)
        : Promise.resolve(null),
      ctx.call("get_comparables", { wantId }).catch(() => null),
    ]);
    const byLevel = (level: string) => res.items.filter((i) => i.level === level) as ResultItem[];
    const queries = h("textarea", {
      rows: Math.max(2, w.queries.length),
      oninput: () => (queriesDirty = true),
    });
    queries.value = w.queries.join("\n");
    const target = h("input", {
      type: "number",
      min: "0",
      step: "any",
      value: w.targetPrice === null ? "" : String(w.targetPrice),
      placeholder: "none",
    });
    const max = h("input", {
      type: "number",
      min: "0",
      step: "any",
      value: w.maxPrice === null ? "" : String(w.maxPrice),
      placeholder: "none",
    });
    queriesDirty = false;
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h(
          "div",
          { class: "title-row" },
          h("h1", null, w.name),
          w.createdBy === "agent" && h("span", { class: "badge" }, "created by your assistant"),
          h(
            "select",
            {
              "aria-label": "Status",
              onchange: (e: Event) =>
                void edit({ status: (e.target as HTMLSelectElement).value as Want["status"] }),
            },
            ["active", "paused", "found"].map((s) =>
              h("option", { value: s, selected: s === w.status }, s),
            ),
          ),
        ),
        chips(w, model),
        h(
          "form",
          {
            class: "inline-form",
            onsubmit: (e: Event) => {
              e.preventDefault();
              const t = parseMoney(target.value);
              const m = parseMoney(max.value);
              if (t instanceof Error || m instanceof Error)
                return toast("Prices must be numbers.", { kind: "error" });
              void edit({ targetPrice: t, maxPrice: m });
            },
          },
          h("label", { class: "inline" }, "Target ", target),
          h("label", { class: "inline" }, "Max ", max),
          h(
            "label",
            { class: "inline" },
            "Condition ",
            h(
              "select",
              {
                onchange: (e: Event) =>
                  void edit({
                    condition: ((e.target as HTMLSelectElement).value || null) as
                      | "new"
                      | "used"
                      | null,
                  }),
              },
              h("option", { value: "", selected: w.condition === null }, "any"),
              h("option", { value: "used", selected: w.condition === "used" }, "used"),
              h("option", { value: "new", selected: w.condition === "new" }, "new"),
            ),
          ),
          h("button", { type: "submit", class: "small" }, "Save prices"),
        ),
        h(
          "div",
          { class: "toolbar" },
          h(
            "button",
            {
              type: "button",
              class: "primary",
              disabled: busyRunning,
              onclick: async () => {
                busyRunning = true;
                await load();
                const r = await ctx.run(ctx.call("run_want", { wantId }));
                busyRunning = false;
                if (r) {
                  const changes = r.runs.reduce((a, x) => a + (x?.changes ?? 0), 0);
                  toast(
                    `Ran ${r.runs.length} ${r.runs.length === 1 ? "query" : "queries"}: ${changes} changes.${r.errors.length ? ` ${r.errors.join(" ")}` : ""}`,
                  );
                  ctx.changed({ view: false });
                }
                await load();
              },
            },
            busyRunning ? "Running…" : "↻ Run now",
          ),
          h(
            "label",
            { class: "inline" },
            "Schedule ",
            h(
              "select",
              {
                onchange: (e: Event) =>
                  void edit(
                    {
                      scheduleMinutes: (e.target as HTMLSelectElement).value
                        ? Number((e.target as HTMLSelectElement).value)
                        : null,
                    },
                    "Schedule saved.",
                  ),
              },
              SCHEDULES.map((o) =>
                h(
                  "option",
                  { value: o.value, selected: o.value === String(w.scheduleMinutes ?? "") },
                  o.label,
                ),
              ),
            ),
          ),
          w.nextRunAt &&
            h(
              "span",
              { class: "muted small" },
              scheduleWithNext(w.scheduleMinutes, w.nextRunAt).replace(/^[^,]*, /, ""),
            ),
          // An active want with a schedule and no next run: the scheduler is off.
          !w.nextRunAt &&
            w.status === "active" &&
            w.scheduleMinutes &&
            h("span", { class: "muted small" }, SCHEDULER_OFF),
          h(
            "button",
            {
              type: "button",
              onclick: async () => {
                const v = await ask({
                  title: "Rename want",
                  fields: [{ name: "name", label: "Name", value: w.name, required: true }],
                  ok: "Save",
                });
                if (v && typeof v.name === "string" && v.name.trim())
                  void edit({ name: v.name.trim() });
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
                if (
                  !(await confirmBox(
                    `Delete the want "${w.name}"? This can't be undone. (Pausing keeps it.)`,
                    "Delete",
                    true,
                  ))
                )
                  return;
                if (await ctx.run(ctx.call("delete_want", { wantId }), "Want deleted.")) {
                  ctx.changed({ view: false });
                  ctx.go("#/");
                }
              },
            },
            "Delete",
          ),
        ),
      ),
      h(
        "section",
        { class: "panel-open" },
        h("h2", null, "Comparable range"),
        comparablesBox(comps),
      ),
      selectionBar(host, () => {
        selected.clear();
        void load();
      }),
      LEVELS.map(({ level, label }) => {
        const rows = byLevel(level);
        const body = rows.length ? resultsTable(rows, host) : h("p", { class: "muted" }, "None.");
        return level === "mismatch"
          ? h("details", { class: "panel" }, h("summary", null, `${label} (${rows.length})`), body)
          : h(
              "section",
              { class: "level-section" },
              h("h2", null, `${label} (${rows.length})`),
              body,
            );
      }),
      h(
        "details",
        { class: "panel" },
        h("summary", null, `Queries (${w.queries.length})`),
        h(
          "p",
          { class: "muted small" },
          "One per line. Dealscope searches each, and keeps what matches the want.",
        ),
        queries,
        h(
          "div",
          { class: "actions" },
          h(
            "button",
            {
              type: "button",
              class: "primary",
              onclick: () =>
                void edit(
                  {
                    queries: queries.value
                      .split("\n")
                      .map((q) => q.trim())
                      .filter(Boolean),
                  },
                  "Queries saved.",
                ),
            },
            "Save queries",
          ),
        ),
      ),
      h(
        "details",
        { class: "panel" },
        h("summary", null, "Options"),
        paramsEditor(ctx, sources.sources, w.params, (params) =>
          edit({ params }, "Options saved."),
        ),
      ),
      w.modelId !== null &&
        h(
          "details",
          { class: "panel" },
          h("summary", null, "Market info"),
          marketPanel(ctx, { modelId: w.modelId, constraints: w.constraints }),
        ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load, busy: () => queriesDirty || busyRunning };
}
