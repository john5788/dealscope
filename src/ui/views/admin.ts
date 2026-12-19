// SPDX-License-Identifier: AGPL-3.0-or-later
// Admin (design §13), the owner's page: instance settings, which apply at once and are written to
// config.toml (its comments aren't kept). Users, invites, usage and quotas arrive with sign-in.
import type { OpInput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h } from "../dom.ts";
import { sourceLabel } from "../format.ts";

type Patch = OpInput<"update_instance_settings">;

export function adminView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  if (!ctx.owner) {
    fill(el, h("p", { class: "empty" }, "Only the owner can see this page."));
    return { el };
  }
  let touched = false;

  async function load() {
    const s = await ctx.call("get_instance_settings", {});
    const cfg = s.config;
    const hosts = h("input", {
      type: "text",
      value: (cfg.server.trusted_hosts as string[]).join(", "),
    });
    type SourceKey = keyof typeof cfg.sources;
    const sourceRows = (Object.keys(cfg.sources) as SourceKey[]).map((name) => {
      const src = cfg.sources[name] as Record<string, unknown>;
      const inputs = Object.entries(src).map(([k, v]) => {
        const input =
          typeof v === "boolean"
            ? h("input", { type: "checkbox", checked: v })
            : h("input", {
                type: typeof v === "number" ? "number" : "text",
                value: String(v),
                step: "1",
              });
        return { k, v, input };
      });
      return {
        name,
        el: h(
          "fieldset",
          { class: "source-layer" },
          h("legend", null, sourceLabel(name)),
          h(
            "div",
            { class: "options-grid" },
            inputs.map((i) =>
              h(
                "label",
                { class: i.input.type === "checkbox" ? "check" : "field" },
                i.input.type === "checkbox"
                  ? [i.input, ` ${i.k.replaceAll("_", " ")}`]
                  : [h("span", null, i.k.replaceAll("_", " ")), i.input],
              ),
            ),
          ),
        ),
        read: () =>
          Object.fromEntries(
            inputs.map((i) => [
              i.k,
              i.input.type === "checkbox"
                ? i.input.checked
                : typeof i.v === "number"
                  ? Number(i.input.value)
                  : i.input.value,
            ]),
          ),
      };
    });
    const weights = Object.entries(s.rankingWeights).map(([k, dflt]) => {
      const set = (cfg.ranking as Record<string, number | undefined>)[k];
      const input = h("input", {
        type: "number",
        step: "any",
        value: set === undefined ? "" : String(set),
        placeholder: String(dflt),
      });
      return { k, input, set };
    });
    const save = h("button", { type: "submit", class: "primary" }, "Save instance settings");
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h("h1", null, "Admin"),
        h(
          "p",
          { class: "muted" },
          "Instance settings apply at once and are written to config.toml (its comments aren't kept). The listen address and port change only in the file. Users, invites, usage and quotas arrive with sign-in.",
        ),
      ),
      h(
        "form",
        {
          oninput: () => (touched = true),
          onsubmit: async (e: Event) => {
            e.preventDefault();
            const patch: Patch = {
              trustedHosts: hosts.value
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
              sources: Object.fromEntries(
                sourceRows.map((r) => [r.name, r.read()]),
              ) as Patch["sources"],
              ranking: Object.fromEntries(
                weights
                  .filter((w) => w.input.value.trim() !== "" || w.set !== undefined)
                  .map((w) => [w.k, w.input.value.trim() === "" ? null : Number(w.input.value)]),
              ),
            };
            save.disabled = true;
            const r = await ctx.run(
              ctx.call("update_instance_settings", patch),
              "Instance settings saved.",
            );
            save.disabled = false;
            if (r) {
              touched = false;
              await load();
            }
          },
        },
        h(
          "section",
          null,
          h("h2", null, "Server"),
          h("p", { class: "muted small" }, `Listening on ${cfg.server.host}:${cfg.server.port}.`),
          h(
            "label",
            { class: "field" },
            h("span", null, "Trusted host names (comma-separated)"),
            hosts,
          ),
        ),
        h(
          "section",
          null,
          h("h2", null, "Sources"),
          sourceRows.map((r) => r.el),
        ),
        h(
          "details",
          { class: "panel" },
          h("summary", null, "Ranking weights"),
          h("p", { class: "muted small" }, "Blank uses the default shown."),
          h(
            "div",
            { class: "weights" },
            weights.map((w) => h("label", { class: "field" }, h("span", null, w.k), w.input)),
          ),
        ),
        h("div", { class: "actions" }, save),
      ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load, busy: () => touched };
}
