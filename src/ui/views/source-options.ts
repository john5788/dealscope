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
  const?: unknown;
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  default?: unknown;
  label?: string;
  /** What "off" means for a yes/no filter whose off is no filter at all: "Any", not "No". */
  offLabel?: string;
  /** Set for one search only (a category): never one of your defaults for every search. */
  perSearch?: boolean;
  /** Names to show for fixed values that are codes (sort orders, buying options, eBay sites). */
  choiceLabels?: Record<string, string>;
  title?: string;
  description?: string;
}

// ------------------------------------------------------------------------------------------ place

/** A city or ZIP with suggestions as you type; resolves to a place from the built-in list. */
export function placeInput(ctx: Ctx, initial: string, placeholder = "City or ZIP") {
  let suggestions: Place[] = [];
  const listeners: ((text: string) => void)[] = [];
  let settle: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(settle);
    settle = setTimeout(() => {
      for (const f of listeners) f(input.value.trim());
    }, 400);
  };
  const listId = `places-${Math.random().toString(36).slice(2, 8)}`;
  const list = h("datalist", { id: listId });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const input = h("input", {
    type: "text",
    value: initial,
    list: listId,
    placeholder,
    autocomplete: "off",
    onchange: changed,
    oninput: () => {
      changed();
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
    /** Called shortly after the text changes (typing or picking a suggestion). */
    onChange: (f: (text: string) => void) => void listeners.push(f),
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

/** A value as people read it: Yes / No (or Any), "none" for nothing, codes by their names. */
function shown(v: unknown, s: JsonSchema = {}): string {
  if (v === true) return "Yes";
  if (v === false) return s.offLabel ?? "No";
  if (v === null || v === undefined) return "none";
  if (Array.isArray(v)) return v.length ? v.map((x) => shown(x, s)).join(", ") : "none";
  return s.choiceLabels?.[String(v)] ?? String(v);
}

const sameSet = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((x) => b.includes(x));

/**
 * One option from a source's settings schema. Every field can be left unset, so the layer below
 * applies. Fields come back with `wide` when they need a row of their own (lists of tick boxes).
 */
function schemaField(key: string, s: JsonSchema, value: unknown, mode: "defaults" | "override") {
  const label = s.label ?? s.title ?? key;
  const dflt = s.default === undefined ? "" : shown(s.default, s);
  const note = (extra = "") =>
    (s.description || extra) &&
    h("small", { class: "muted" }, [s.description, extra].filter(Boolean).join(" "));
  // `x | null` comes as anyOf: the fixed values, or the one non-null type.
  const branches = s.anyOf ?? [];
  const consts = branches.filter((b) => b.const !== undefined).map((b) => b.const);
  const nullable = branches.some((b) => b.type === "null");
  const base = branches.find((b) => b.type !== "null" && b.const === undefined) ?? s;
  const type = Array.isArray(base.type) ? base.type[0] : base.type;

  // A list of fixed choices (eBay sites, buying options): tick any; none ticked means the default.
  // Your defaults show the built-in default ticked; a search's options start blank, so they
  // follow your defaults until you tick something.
  if (s.items?.enum) {
    const fallback = mode === "defaults" && Array.isArray(s.default) ? s.default : [];
    const chosen = new Set(Array.isArray(value) ? value : fallback);
    const boxes = s.items.enum.map((v) => ({
      v,
      cb: h("input", { type: "checkbox", value: String(v), checked: chosen.has(v) }),
    }));
    return {
      wide: true,
      el: h(
        "div",
        { class: "field" },
        h("span", null, label),
        h(
          "div",
          { class: "chips" },
          boxes.map((b) => h("label", { class: "check chip-check" }, b.cb, ` ${shown(b.v, s)}`)),
        ),
        note(`None ticked: ${dflt}.`),
      ),
      read: (): unknown => {
        const on = boxes.filter((b) => b.cb.checked).map((b) => b.v);
        // The built-in default needn't be stored as one of your defaults.
        if (mode === "defaults" && Array.isArray(s.default) && sameSet(on, s.default)) return;
        return on.length ? on : undefined;
      },
    };
  }

  let input: HTMLInputElement | HTMLSelectElement;
  let read: () => unknown;
  const choices: unknown[] | null =
    type === "boolean" ? [true, false] : s.enum ? s.enum : consts.length ? consts : null;
  if (choices) {
    // Values go through JSON so numbers, booleans and null come back as themselves.
    const all = nullable && consts.length ? [...choices, null] : choices;
    input = h(
      "select",
      null,
      h("option", { value: "", selected: value === undefined }, `Default (${dflt})`),
      all.map((v) => h("option", { value: JSON.stringify(v), selected: v === value }, shown(v, s))),
    );
    read = () => (input.value === "" ? undefined : JSON.parse(input.value));
  } else if (type === "array") {
    input = h("input", {
      type: "text",
      value: Array.isArray(value) ? value.join(", ") : "",
      placeholder: `default: ${dflt}`,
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
      value: value === undefined || value === null ? "" : String(value),
      placeholder: `default: ${dflt}`,
    });
    read = () => (input.value.trim() === "" ? undefined : Number(input.value));
  } else {
    input = h("input", {
      type: "text",
      value: value === undefined || value === null ? "" : String(value),
      placeholder: `default: ${dflt}`,
    });
    read = () => (input.value.trim() === "" ? undefined : input.value.trim());
  }
  return {
    wide: false,
    el: h(
      "label",
      { class: "field" },
      h("span", null, label),
      input,
      type === "array" ? note("Comma-separated.") : note(),
    ),
    read,
  };
}

/** Where the region list centres: the home being typed on the Settings page, if any. */
export interface HomeHint {
  text(): string;
  onChange(f: (text: string) => void): void;
}

const REGION_STEP = 12;
const REGION_MAX = 100;

/**
 * Craigslist's regions: the nearest ones to tick, plus any others typed in. The list follows the
 * home city or ZIP as it's typed (so it needn't be saved first) and can show more.
 */
function regionPicker(ctx: Ctx, chosen: string[], home?: HomeHint) {
  let picked = new Set(chosen);
  let limit = REGION_STEP;
  let boxes: HTMLInputElement[] = [];
  const box = h(
    "div",
    { class: "regions" },
    h("span", { class: "muted" }, "Finding regions near you…"),
  );
  const extra = h("input", {
    type: "text",
    placeholder: "other regions, comma-separated (e.g. sfbay)",
  });
  const typed = () =>
    extra.value
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  const read = (): string[] | undefined => {
    const all = [...boxes.filter((b) => b.checked).map((b) => b.value), ...typed()];
    return all.length ? [...new Set(all)] : undefined;
  };

  async function fetchRegions() {
    const near = home?.text() || undefined;
    try {
      return await ctx.call("list_craigslist_regions", { limit, ...(near ? { near } : {}) });
    } catch (err) {
      if (!near) throw err;
      // The typed place isn't one yet; fall back to the saved home.
      return ctx.call("list_craigslist_regions", { limit });
    }
  }

  async function load() {
    picked = new Set(read() ?? picked);
    try {
      const r = await fetchRegions();
      const listed = new Set(r.regions.map((x) => x.hostname));
      extra.value = [...picked].filter((c) => !listed.has(c)).join(", ");
      boxes = [];
      box.replaceChildren(
        h(
          "small",
          { class: "muted" },
          r.near ? `Nearest to ${r.near} first` : "Set your home to see the nearest first",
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
        ...(r.regions.length >= limit && limit < REGION_MAX
          ? [
              h(
                "button",
                {
                  type: "button",
                  class: "link",
                  onclick: () => {
                    limit = Math.min(REGION_MAX, limit + REGION_STEP);
                    void load();
                  },
                },
                "Show more",
              ),
            ]
          : []),
      );
    } catch {
      extra.value = [...picked].join(", ");
      box.replaceChildren(
        h("small", { class: "muted" }, "Couldn't list regions; type them below."),
      );
    }
  }
  void load();
  home?.onChange(() => {
    limit = REGION_STEP;
    void load();
  });
  return {
    el: h("div", { class: "field" }, h("span", null, "Regions"), box, extra),
    read,
  };
}

function optionsForm(
  ctx: Ctx,
  src: SourceInfo,
  values: Record<string, unknown>,
  mode: "defaults" | "override",
  home?: HomeHint,
) {
  const schema = (src.settingsSchema ?? {}) as JsonSchema;
  const props = Object.entries(schema.properties ?? {}).filter(
    ([, s]) => mode === "override" || !s.perSearch,
  );
  const fields = props.map(([key, s]) => {
    const f =
      src.name === "craigslist" && key === "regions"
        ? {
            wide: true,
            ...regionPicker(ctx, Array.isArray(values[key]) ? (values[key] as string[]) : [], home),
          }
        : schemaField(key, s, values[key], mode);
    if (f.wide) f.el.classList.add("wide");
    return { key, ...f };
  });
  return {
    /** Compact fields first, then the ones that take a whole row. */
    els: [...fields.filter((f) => !f.wide), ...fields.filter((f) => f.wide)].map((f) => f.el),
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
 * One source's layer: enabled/disabled, (for a search only) a location, radius and pages per run other than your defaults, and its
 * own options. Left blank, each falls through to the layer below (your defaults, then the owner's).
 */
export function layerEditor(
  ctx: Ctx,
  src: SourceInfo,
  layer: SourceLayer | undefined,
  mode: "defaults" | "override",
  home?: HomeHint,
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
      "Enabled",
    ),
    h("option", { value: "false", selected: l.enabled === false }, "Disabled"),
  );
  const place = placeInput(ctx, l.place?.label ?? "", "My default location");
  const radius = h("input", {
    type: "number",
    min: "1",
    step: "1",
    value: l.radiusMiles === undefined ? "" : String(l.radiusMiles),
    placeholder: "default",
  });
  const pages = h("input", {
    type: "number",
    min: "1",
    step: "1",
    value: l.maxPages === undefined ? "" : String(l.maxPages),
    placeholder: "default",
  });
  const options = optionsForm(ctx, src, (l.options ?? {}) as Record<string, unknown>, mode, home);
  const blocked = !src.ownerEnabled;
  return {
    el: h(
      "fieldset",
      { class: ["source-layer", blocked && "muted"] },
      h("legend", null, sourceLabel(src.name), blocked && " (turned off by the owner)"),
      h(
        "div",
        { class: "options-grid" },
        h("label", { class: "field" }, h("span", null, "Source"), enabled),
        mode === "override" && [
          h("label", { class: "field" }, h("span", null, "Location"), place.el),
          h("label", { class: "field" }, h("span", null, "Radius (miles)"), radius),
          h("label", { class: "field" }, h("span", null, "Pages per run"), pages),
        ],
        options.els,
      ),
    ),
    async read(): Promise<SourceLayer> {
      const out: SourceLayer = {};
      if (enabled.value !== "") out.enabled = enabled.value === "true";
      if (mode === "override") {
        const p = await place.place();
        if (p !== undefined) out.place = p;
        else if (l.place) out.place = l.place;
        if (radius.value.trim()) out.radiusMiles = Number(radius.value);
        if (pages.value.trim()) out.maxPages = Number(pages.value);
      }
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
