// SPDX-License-Identifier: AGPL-3.0-or-later
// Settings (design §13): home city or ZIP (with suggestions), radius and pages per run, the default schedule, and
// your defaults per source: enabled/disabled and the source's own options.
import type { OpInput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h } from "../dom.ts";
import { SCHEDULES } from "../format.ts";
import { layerEditor, placeInput, type SourceLayer } from "./source-options.ts";

export function settingsView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  let touched = false;

  async function load() {
    const [s, src] = await Promise.all([
      ctx.call("get_settings", {}),
      ctx.call("list_sources", {}),
    ]);
    const home = placeInput(ctx, s.home?.label ?? "", "City or ZIP, e.g. Austin, TX or 78701");
    const radius = h("input", {
      type: "number",
      min: "1",
      max: "500",
      step: "1",
      value: s.radiusMiles === null ? "" : String(s.radiusMiles),
      placeholder: "25",
    });
    const pages = h("input", {
      type: "number",
      min: "1",
      max: "100",
      step: "1",
      value: s.maxPages === null ? "" : String(s.maxPages),
      placeholder: "owner's limit",
    });
    const schedule = h(
      "select",
      null,
      SCHEDULES.map((o) =>
        h(
          "option",
          { value: o.value, selected: o.value === String(s.defaultScheduleMinutes ?? "") },
          o.label,
        ),
      ),
    );
    const sources = src.sources.filter((x) => x.ownerEnabled);
    const layers = sources.map((x) => ({
      name: x.name,
      ed: layerEditor(
        ctx,
        x,
        {
          enabled: s.sources[x.name]?.enabled ?? true,
          ...(s.sources[x.name]?.settings ?? {}),
        } as SourceLayer,
        "defaults",
        home,
      ),
    }));
    const error = h("p", { class: "error", hidden: true });
    const save = h("button", { type: "submit", class: "primary" }, "Save settings");
    fill(
      el,
      h("header", { class: "view-head" }, h("h1", null, "Settings")),
      h(
        "form",
        {
          class: "settings-form",
          oninput: () => (touched = true),
          onsubmit: async (e: Event) => {
            e.preventDefault();
            error.hidden = true;
            try {
              const input: OpInput<"update_settings"> = {};
              const typed = home.text();
              if (typed !== (s.home?.label ?? "")) input.home = typed || null;
              input.radiusMiles = radius.value.trim() ? Number(radius.value) : null;
              input.maxPages = pages.value.trim() ? Number(pages.value) : null;
              input.defaultScheduleMinutes = schedule.value ? Number(schedule.value) : null;
              const per: Record<string, SourceLayer> = {};
              for (const l of layers) per[l.name] = await l.ed.read();
              input.sources = per;
              save.disabled = true;
              if (await ctx.run(ctx.call("update_settings", input), "Settings saved.")) {
                touched = false;
                await load();
              }
            } catch (err) {
              error.textContent = err instanceof Error ? err.message : String(err);
              error.hidden = false;
            } finally {
              save.disabled = false;
            }
          },
        },
        h(
          "section",
          null,
          h("h2", null, "Search defaults"),
          h(
            "p",
            { class: "muted small" },
            "Apply to every source; a search's Options can override them for one source. Searches look around your home. Dealscope stores the place you pick, never your exact coordinates.",
          ),
          h(
            "div",
            { class: "options-grid" },
            h("label", { class: "field" }, h("span", null, "Home city or ZIP"), home.el),
            h("label", { class: "field" }, h("span", null, "Radius (miles)"), radius),
            h(
              "label",
              { class: "field" },
              h("span", null, "Pages per run"),
              pages,
              h(
                "small",
                { class: "muted" },
                "How many pages of results each source fetches. The owner sets a limit.",
              ),
            ),
            h(
              "label",
              { class: "field" },
              h("span", null, "Default schedule"),
              schedule,
              h(
                "small",
                { class: "muted" },
                "For new searches and wants.",
                !s.schedulerEnabled &&
                  " The scheduler is off on this instance, so schedules are kept but nothing runs them; searches run only when you or your assistant ask. The owner turns it on with [scheduler] enabled = true in config.toml.",
              ),
            ),
          ),
        ),
        h(
          "section",
          null,
          h("h2", null, "Sources"),
          h(
            "p",
            { class: "muted small" },
            "Your defaults for every search; a search's Options can override them.",
          ),
          layers.map((l) => l.ed.el),
        ),
        error,
        h("div", { class: "actions" }, save),
      ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load, busy: () => touched };
}
