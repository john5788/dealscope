// SPDX-License-Identifier: AGPL-3.0-or-later
// Source settings editors (design §6.3, §13): your defaults per source on the Settings page, and
// the "Options" panel that overrides them for one search or want. Each source's own options are
// a form generated from its settings schema; Craigslist adds the region picker, nearest first.
import type { OpOutput } from "../api.ts";
import type { Ctx } from "../context.ts";
import { h } from "../dom.ts";
import { sourceLabel } from "../format.ts";

export type SourceInfo = OpOutput<"list_sources">["sources"][number];
// From an output type: the place schema's input side is untyped, its output is a Place.
export type SearchParams = OpOutput<"list_searches">["items"][number]["params"];
export type SourceLayer = NonNullable<SearchParams["sources"]>[string];
export type Place = OpOutput<"find_places">["places"][number];

interface JsonSchema {
  type?: string | string[];
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  default?: unknown;
  label?: string;
  title?: string;
  description?: string;
}

// ------------------------------------------------------------------------------------------ place

/** A city or ZIP with suggestions as you type; resolves to a place from the built-in list. */
export function placeInput(ctx: Ctx, initial: string, placeholder = "City or ZIP") {
  let suggestions: Place[] = [];
  const listId = `places-${Math.random().toString(36).slice(2, 8)}`;
  const list = h("datalist", { id: listId });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const input = h("input", {
    type: "text",
    value: initial,
    list: listId,
    placeholder,
    autocomplete: "off",
    oninput: () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) return;
      timer = setTimeout(async () => {
        try {
          suggestions = (await ctx.call("find_places", { q, limit: 8 })).places;
          list.replaceChildren(...suggestions.map((p) => h("option", { value: p.label })));
        } catch {
          // Suggestions are a convenience; typing still works.
        }
      }, 200);
    },
  });
  return {
    el: h("span", { class: "place-input" }, input, list),
    text: () => input.value.trim(),
    /** The chosen place; null when cleared; undefined when unchanged from `initial`. */
    async place(): Promise<Place | null | undefined> {
      const t = input.value.trim();
      if (t === initial) return undefined;
      if (!t) return null;
      const hit = suggestions.find((p) => p.label === t);
      if (hit) return hit;
      const found = (await ctx.call("find_places", { q: t, limit: 1 })).places[0];
      if (!found) throw new Error(`No US place matches "${t}"; try a ZIP code.`);
      return found;
    },
  };
}

// --------------------------------------------------------------------------- schema-driven fields

/** "default / yes / no" etc.: every field can be left unset, so the layer below applies. */
function schemaField(key: string, s: JsonSchema, value: unknown) {
  const label = s.label ?? s.title ?? key;
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  const dflt =
    s.default === undefined
      ? ""
      : ` (default: ${Array.isArray(s.default) ? s.default.join(", ") || "none" : String(s.default)})`;
  let input: HTMLInputElement | HTMLSelectElement;
  let read: () => unknown;
  if (type === "boolean") {
    input = h(
      "select",
      null,
      h("option", { value: "", selected: value === undefined }, `Default${dflt}`),
      h("option", { value: "true", selected: value === true }, "Yes"),
      h("option", { value: "false", selected: value === false }, "No"),
    );
    read = () => (input.value === "" ? undefined : input.value === "true");
  } else if (s.enum) {
    input = h(
      "select",
      null,
      h("option", { value: "", selected: value === undefined }, `Default${dflt}`),
      s.enum.map((v) => h("option", { value: String(v), selected: v === value }, String(v))),
    );
    read = () => (input.value === "" ? undefined : input.value);
  } else if (type === "array") {
    input = h("input", {
      type: "text",
      value: Array.isArray(value) ? value.join(", ") : "",
      placeholder: `comma-separated${dflt}`,
    });
    read = () => {
      const t = input.value.trim();
      return t
        ? t
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
        : undefined;
    };
  } else if (type === "number" || type === "integer") {
    input = h("input", {
      type: "number",
      step: type === "integer" ? "1" : "any",
      value: value === undefined ? "" : String(value),
      placeholder: dflt.trim(),
    });
    read = () => (input.value.trim() === "" ? undefined : Number(input.value));
  } else {
    input = h("input", {
      type: "text",
      value: value === undefined ? "" : String(value),
      placeholder: dflt.trim(),
    });
    read = () => (input.value.trim() === "" ? undefined : input.value.trim());
  }
  return {
    el: h(
      "label",
      { class: "field" },
      h("span", null, label),
      input,
      s.description && h("small", { class: "muted" }, s.description),
    ),
    read,
  };
}

/** Craigslist's regions: nearby ones to tick, plus any others typed in. */
function regionPicker(ctx: Ctx, chosen: string[]) {
  const picked = new Set(chosen);
  const box = h(
    "div",
    { class: "regions" },
    h("span", { class: "muted" }, "Finding regions near you…"),
  );
  const extra = h("input", {
    type: "text",
    placeholder: "other regions, comma-separated (e.g. sfbay)",
  });
  const boxes: HTMLInputElement[] = [];
  void ctx
    .call("list_craigslist_regions", { limit: 12 })
    .then((r) => {
      const near = new Set(r.regions.map((x) => x.hostname));
      extra.value = chosen.filter((c) => !near.has(c)).join(", ");
      box.replaceChildren(
        h(
          "small",
          { class: "muted" },
          r.near ? `Nearest ${r.near} first` : "Set your home to see the nearest first",
        ),
        h(
          "div",
          { class: "chips" },
          r.regions.map((x) => {
            const cb = h("input", {
              type: "checkbox",
              value: x.hostname,
              checked: picked.has(x.hostname),
            });
            boxes.push(cb);
            return h(
              "label",
              { class: "check chip-check" },
              cb,
              ` ${x.name}`,
              x.distanceMiles !== null &&
                h("small", { class: "muted" }, ` ${Math.round(x.distanceMiles)} mi`),
            );
          }),
        ),
      );
    })
    .catch(() => {
      extra.value = chosen.join(", ");
      box.replaceChildren(
        h("small", { class: "muted" }, "Couldn't list regions; type them below."),
      );
    });
  return {
    el: h("div", { class: "field" }, h("span", null, "Regions"), box, extra),
    read: (): string[] | undefined => {
      const typed = extra.value
        .split(",")
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
      const all = [...boxes.filter((b) => b.checked).map((b) => b.value), ...typed];
      return all.length ? [...new Set(all)] : undefined;
    },
  };
}

function optionsForm(ctx: Ctx, src: SourceInfo, values: Record<string, unknown>) {
  const schema = (src.settingsSchema ?? {}) as JsonSchema;
  const fields = Object.entries(schema.properties ?? {}).map(([key, s]) => {
    const f =
      src.name === "craigslist" && key === "regions"
        ? regionPicker(ctx, Array.isArray(values[key]) ? (values[key] as string[]) : [])
        : schemaField(key, s, values[key]);
    return { key, ...f };
  });
  return {
    el: h(
      "div",
      { class: "options-grid" },
      fields.map((f) => f.el),
    ),
    read(): Record<string, unknown> | undefined {
      const out: Record<string, unknown> = {};
      for (const f of fields) {
        const v = f.read();
        if (v !== undefined) out[f.key] = v;
      }
      return Object.keys(out).length ? out : undefined;
    },
  };
}

// ------------------------------------------------------------------------------- one source layer

/**
 * One source's layer: on/off, a location and radius other than home, condition, pages, and its
 * own options. Left blank, each falls through to the layer below (your defaults, then the owner's).
 */
export function layerEditor(
  ctx: Ctx,
  src: SourceInfo,
  layer: SourceLayer | undefined,
  mode: "defaults" | "override",
) {
  const l: SourceLayer = layer ?? {};
  const enabled = h(
    "select",
    null,
    mode === "override" &&
      h("option", { value: "", selected: l.enabled === undefined }, "Use my default"),
    h(
      "option",
      { value: "true", selected: mode === "defaults" ? l.enabled !== false : l.enabled === true },
      "On",
    ),
    h("option", { value: "false", selected: l.enabled === false }, "Off"),
  );
  const place = placeInput(
    ctx,
    l.place?.label ?? "",
    mode === "defaults" ? "Home" : "My default location",
  );
  const radius = h("input", {
    type: "number",
    min: "1",
    step: "1",
    value: l.radiusMiles === undefined ? "" : String(l.radiusMiles),
    placeholder: "default",
  });
  const condition = h(
    "select",
    null,
    h("option", { value: "", selected: l.condition === undefined }, "Default"),
    ["any", "used", "new"].map((c) => h("option", { value: c, selected: l.condition === c }, c)),
  );
  const pages = h("input", {
    type: "number",
    min: "1",
    step: "1",
    value: l.maxPages === undefined ? "" : String(l.maxPages),
    placeholder: "default",
  });
  const options = optionsForm(ctx, src, (l.options ?? {}) as Record<string, unknown>);
  const blocked = !src.ownerEnabled;
  return {
    el: h(
      "fieldset",
      { class: ["source-layer", blocked && "muted"] },
      h("legend", null, sourceLabel(src.name), blocked && " (turned off by the owner)"),
      h(
        "div",
        { class: "options-grid" },
        h("label", { class: "field" }, h("span", null, "Search it"), enabled),
        h("label", { class: "field" }, h("span", null, "Location"), place.el),
        h("label", { class: "field" }, h("span", null, "Radius (miles)"), radius),
        h("label", { class: "field" }, h("span", null, "Condition"), condition),
        h("label", { class: "field" }, h("span", null, "Pages per run"), pages),
      ),
      options.el,
    ),
    async read(): Promise<SourceLayer> {
      const out: SourceLayer = {};
      if (enabled.value !== "") out.enabled = enabled.value === "true";
      const p = await place.place();
      if (p !== undefined) out.place = p;
      else if (l.place) out.place = l.place;
      if (radius.value.trim()) out.radiusMiles = Number(radius.value);
      if (condition.value) out.condition = condition.value as "any" | "new" | "used";
      if (pages.value.trim()) out.maxPages = Number(pages.value);
      const o = options.read();
      if (o) out.options = o;
      return out;
    },
  };
}

/** The "Options" panel for a search or want: shared price range and condition, then per source. */
export function paramsEditor(
  ctx: Ctx,
  sources: readonly SourceInfo[],
  params: SearchParams,
  onSave: (p: SearchParams) => Promise<unknown>,
) {
  const num = (v: number | undefined) => (v === undefined ? "" : String(v));
  const min = h("input", {
    type: "number",
    min: "0",
    step: "any",
    value: num(params.priceMin),
    placeholder: "any",
  });
  const max = h("input", {
    type: "number",
    min: "0",
    step: "any",
    value: num(params.priceMax),
    placeholder: "any",
  });
  const condition = h(
    "select",
    null,
    h("option", { value: "", selected: params.condition === undefined }, "Default"),
    ["any", "used", "new"].map((c) =>
      h("option", { value: c, selected: params.condition === c }, c),
    ),
  );
  const layers = sources.map((s) => ({
    s,
    ed: layerEditor(ctx, s, params.sources?.[s.name], "override"),
  }));
  const error = h("p", { class: "error", hidden: true });
  const save = h("button", { type: "button", class: "primary" }, "Save options");
  save.addEventListener("click", async () => {
    error.hidden = true;
    try {
      const out: SearchParams = {};
      if (min.value.trim()) out.priceMin = Number(min.value);
      if (max.value.trim()) out.priceMax = Number(max.value);
      if (condition.value) out.condition = condition.value as "any" | "new" | "used";
      const per: Record<string, SourceLayer> = {};
      for (const { s, ed } of layers) {
        const l = await ed.read();
        if (Object.keys(l).length) per[s.name] = l;
      }
      if (Object.keys(per).length) out.sources = per;
      save.disabled = true;
      await onSave(out);
    } catch (err) {
      error.textContent = err instanceof Error ? err.message : String(err);
      error.hidden = false;
    } finally {
      save.disabled = false;
    }
  });
  return h(
    "div",
    { class: "params-editor" },
    h("p", { class: "muted" }, "Blank fields use your defaults from Settings."),
    h(
      "div",
      { class: "options-grid" },
      h("label", { class: "field" }, h("span", null, "Min price"), min),
      h("label", { class: "field" }, h("span", null, "Max price"), max),
      h("label", { class: "field" }, h("span", null, "Condition"), condition),
    ),
    layers.map((l) => l.ed.el),
    error,
    h("div", { class: "actions" }, save),
  );
}

/** The effective-settings summary line in a search's header, from its latest run. */
export function effectiveLine(sourceResults: readonly unknown[]): string {
  const parts: string[] = [];
  for (const r of sourceResults) {
    const x = r as {
      source?: string;
      status?: string;
      settings?: {
        location: string | null;
        radiusMiles: number | null;
        condition: string;
        priceMin?: number;
        priceMax?: number;
      };
    };
    if (!x.source) continue;
    if (x.status === "disabled") continue;
    const s = x.settings;
    const bits = [
      s?.location ? `${s.location}${s.radiusMiles ? ` +${s.radiusMiles} mi` : ""}` : null,
      s?.condition && s.condition !== "any" ? s.condition : null,
      s?.priceMin !== undefined || s?.priceMax !== undefined
        ? `$${s?.priceMin ?? 0}–${s?.priceMax !== undefined ? `$${s.priceMax}` : "any"}`
        : null,
    ].filter(Boolean);
    parts.push(`${sourceLabel(x.source)}${bits.length ? `: ${bits.join(", ")}` : ""}`);
  }
  return parts.join(" · ");
}
