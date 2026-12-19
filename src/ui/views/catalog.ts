// SPDX-License-Identifier: AGPL-3.0-or-later
// The catalog (design §13): browse models with their axes, values, aliases and status; "look up a
// model" mines eBay now. The owner also gets the new-models list with Reject and Merge, Split, and
// the catalog check report. A model's page carries its market info.
import type { OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { ask, confirmBox, fill, h, toast } from "../dom.ts";
import { marketPanel } from "./market.ts";

type Model = OpOutput<"search_catalog">["items"][number];

function modelRow(m: Model, extra?: HTMLElement | false) {
  return h(
    "li",
    null,
    h("a", { href: `#/catalog/${m.id}` }, m.displayName),
    h("span", { class: ["badge", `status-${m.status}`] }, m.status),
    m.mergedInto !== null && h("span", { class: "muted small" }, ` merged into #${m.mergedInto}`),
    h("span", { class: "muted small" }, ` · ${m.key}`),
    extra,
  );
}

async function pickModel(ctx: Ctx, title: string): Promise<number | null> {
  const v = await ask({
    title,
    fields: [{ name: "q", label: "Find the model", required: true, placeholder: "e.g. fenix 8" }],
    ok: "Find",
  });
  if (!v || typeof v.q !== "string" || !v.q.trim()) return null;
  const hits = await ctx.run(ctx.call("search_catalog", { q: v.q.trim(), limit: 20 }));
  if (!hits?.items.length) {
    toast("No model matches.", { kind: "error" });
    return null;
  }
  const pick = await ask({
    title,
    fields: [
      {
        name: "id",
        label: "Model",
        type: "select",
        value: String(hits.items[0]?.id),
        options: hits.items.map((m) => ({
          value: String(m.id),
          label: `${m.displayName} (${m.status})`,
        })),
      },
    ],
    ok: "Choose",
  });
  return pick && typeof pick.id === "string" ? Number(pick.id) : null;
}

export function catalogView(ctx: Ctx, lookupPhrase = ""): View {
  const el = h("div", { class: "view" });
  const results = h("div");
  const ownerSlot = h("div");
  const q = h("input", {
    type: "search",
    placeholder: "Search models by name or alias",
    "aria-label": "Search the catalog",
  });
  const phrase = h("input", {
    type: "text",
    placeholder: "e.g. sony a7 iv",
    value: lookupPhrase,
    "aria-label": "Product to look up",
  });
  const lookupBtn = h("button", { type: "submit" }, "Look up");

  async function search() {
    const text = q.value.trim();
    if (!text) {
      fill(results);
      return;
    }
    const r = await ctx.call("search_catalog", { q: text, limit: 50 });
    fill(
      results,
      r.items.length
        ? h(
            "ul",
            { class: "model-list" },
            r.items.map((m) => modelRow(m)),
          )
        : h(
            "p",
            { class: "muted" },
            "No models match. Look the product up below to mine eBay for it.",
          ),
    );
  }

  async function loadOwner() {
    const [fresh, report] = await Promise.all([
      ctx.call("list_new_models", { limit: 50 }),
      ctx.owner ? ctx.call("catalog_report", {}) : Promise.resolve(null),
    ]);
    fill(
      ownerSlot,
      h("h2", null, `New models (${fresh.total})`),
      fresh.items.length === 0 && h("p", { class: "muted" }, "None recently."),
      h(
        "ul",
        { class: "model-list" },
        fresh.items.map((m) =>
          h(
            "li",
            null,
            modelRow(
              m,
              ctx.owner &&
                h(
                  "span",
                  { class: "toolbar inline" },
                  h(
                    "button",
                    {
                      type: "button",
                      class: "small",
                      onclick: async () => {
                        if (
                          !(await confirmBox(
                            `Reject ${m.displayName}? Classification stops using it.`,
                            "Reject",
                            true,
                          ))
                        )
                          return;
                        if (
                          await ctx.run(
                            ctx.call("reject_model", { modelId: m.id }),
                            "Rejected (undo from Activity).",
                          )
                        )
                          await loadOwner();
                      },
                    },
                    "Reject",
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      class: "small",
                      onclick: async () => {
                        const into = await pickModel(ctx, `Merge ${m.displayName} into…`);
                        if (into === null) return;
                        if (
                          await ctx.run(
                            ctx.call("merge_models", { from: m.id, into }),
                            "Merged (undo from Activity).",
                          )
                        )
                          await loadOwner();
                      },
                    },
                    "Merge…",
                  ),
                ),
            ),
            m.examples.length > 0 &&
              h(
                "ul",
                { class: "muted small examples" },
                m.examples.slice(0, 3).map((e) => h("li", null, e)),
              ),
          ),
        ),
      ),
      report &&
        h(
          "details",
          { class: "panel" },
          h(
            "summary",
            null,
            `Catalog checks (${report.overlappingAliases.length + report.ambiguousListings.length})`,
          ),
          h("h3", null, "Aliases on two models"),
          report.overlappingAliases.length === 0 && h("p", { class: "muted" }, "None."),
          h(
            "ul",
            null,
            report.overlappingAliases.map((a) =>
              h(
                "li",
                null,
                `“${a.alias}”: `,
                a.models.map((m, i) => [
                  i > 0 && ", ",
                  h("a", { href: `#/catalog/${m.id}` }, m.key),
                ]),
              ),
            ),
          ),
          h("h3", null, "Listings matching two models"),
          report.ambiguousListings.length === 0 && h("p", { class: "muted" }, "None."),
          h(
            "ul",
            null,
            report.ambiguousListings.map((l) =>
              h(
                "li",
                null,
                h(
                  "button",
                  { type: "button", class: "link", onclick: () => ctx.openListing(l.listingId) },
                  l.title,
                ),
              ),
            ),
          ),
        ),
    );
  }

  let qTimer: ReturnType<typeof setTimeout> | undefined;
  q.addEventListener("input", () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => void search(), 200);
  });
  fill(
    el,
    h(
      "header",
      { class: "view-head" },
      h("h1", null, "Catalog"),
      h("p", { class: "muted" }, "Models are mined from eBay listings, never written by hand."),
    ),
    q,
    results,
    h(
      "form",
      {
        class: "panel-open lookup",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          const p = phrase.value.trim();
          if (p.length < 2) return;
          lookupBtn.disabled = true;
          lookupBtn.textContent = "Looking up… (this samples eBay)";
          const r = await ctx.run(ctx.call("request_catalog_lookup", { phrase: p }));
          lookupBtn.disabled = false;
          lookupBtn.textContent = "Look up";
          if (!r) return;
          toast(
            `Looked up "${r.query}" from ${r.sampled} ${r.method === "ebay" ? "eBay listings" : "titles"}: ${r.created.length} new models, ${r.established.length} established, ${r.reclassified} listings reclassified.`,
          );
          q.value = p;
          await Promise.all([search(), loadOwner()]);
        },
      },
      h("h2", null, "Look up a model"),
      h(
        "p",
        { class: "muted small" },
        "Missing a product? This samples eBay now and adds what it learns.",
      ),
      h("div", { class: "toolbar" }, phrase, lookupBtn),
    ),
    ownerSlot,
  );
  void loadOwner().catch((err: unknown) =>
    fill(ownerSlot, h("p", { class: "error" }, String(err))),
  );
  return { el, refresh: () => Promise.all([search(), loadOwner()]).then(() => undefined) };
}

export function modelView(ctx: Ctx, modelId: number): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  async function load() {
    const m = await ctx.call("get_model", { modelId });
    const axes = new Map<string, { value: string; origin: string }[]>();
    for (const a of m.axes)
      axes.set(a.axis, [...(axes.get(a.axis) ?? []), { value: a.value, origin: a.origin }]);
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h(
          "div",
          { class: "title-row" },
          h("h1", null, m.displayName),
          h("span", { class: ["badge", `status-${m.status}`] }, m.status),
        ),
        h(
          "p",
          { class: "muted" },
          [m.brand, m.family, m.series].filter(Boolean).join(" · "),
          ` · ${m.key}`,
        ),
        m.resolvesTo !== null &&
          m.resolvesTo !== m.id &&
          h(
            "p",
            null,
            "Merged into ",
            h("a", { href: `#/catalog/${m.resolvesTo}` }, `model #${m.resolvesTo}`),
          ),
        ctx.owner &&
          h(
            "div",
            { class: "toolbar" },
            h(
              "button",
              {
                type: "button",
                onclick: async () => {
                  const v = await ask({
                    title: `Split ${m.displayName}`,
                    message:
                      "The aliases you pick become a new model; matching listings are reclassified. Merge it back to reverse this.",
                    fields: [
                      {
                        name: "aliases",
                        label: "Aliases to split off",
                        type: "checkboxes",
                        options: m.aliases.map((a) => ({ value: a, label: a })),
                      },
                      { name: "displayName", label: "New model's name", required: true },
                    ],
                    ok: "Split",
                    danger: true,
                  });
                  if (
                    !v ||
                    !Array.isArray(v.aliases) ||
                    !v.aliases.length ||
                    typeof v.displayName !== "string"
                  )
                    return;
                  const r = await ctx.run(
                    ctx.call("split_model", {
                      modelId,
                      aliases: v.aliases,
                      displayName: v.displayName.trim(),
                    }),
                  );
                  if (r) {
                    toast(
                      `Split off model #${r.modelId}; ${r.reclassified} listings reclassified.`,
                    );
                    ctx.go(`#/catalog/${r.modelId}`);
                  }
                },
              },
              "Split…",
            ),
            h(
              "button",
              {
                type: "button",
                onclick: async () => {
                  const into = await pickModel(ctx, `Merge ${m.displayName} into…`);
                  if (
                    into !== null &&
                    (await ctx.run(
                      ctx.call("merge_models", { from: modelId, into }),
                      "Merged (undo from Activity).",
                    ))
                  )
                    ctx.go(`#/catalog/${into}`);
                },
              },
              "Merge into…",
            ),
            m.status !== "rejected" &&
              h(
                "button",
                {
                  type: "button",
                  class: "danger",
                  onclick: async () => {
                    if (
                      await ctx.run(
                        ctx.call("reject_model", { modelId }),
                        "Rejected (undo from Activity).",
                      )
                    )
                      await load();
                  },
                },
                "Reject",
              ),
          ),
      ),
      h(
        "section",
        null,
        h("h2", null, "Axes"),
        axes.size === 0 && h("p", { class: "muted" }, "None found yet."),
        h(
          "dl",
          { class: "axes" },
          [...axes].map(([axis, vals]) => [
            h("dt", null, axis),
            h(
              "dd",
              null,
              vals.map((v) => h("span", { class: "chip", title: `from ${v.origin}` }, v.value)),
            ),
          ]),
        ),
      ),
      h(
        "section",
        null,
        h("h2", null, "Aliases"),
        h(
          "div",
          { class: "chips" },
          m.aliases.map((a) => h("span", { class: "chip" }, a)),
        ),
      ),
      m.mpns.length > 0 &&
        h(
          "section",
          null,
          h("h2", null, "Part numbers"),
          h(
            "ul",
            { class: "small" },
            m.mpns.map((x) =>
              h(
                "li",
                null,
                x.mpn,
                Object.keys(x.axes).length > 0 &&
                  h(
                    "span",
                    { class: "muted" },
                    ` · ${Object.entries(x.axes)
                      .map(([a, v]) => `${a} ${v}`)
                      .join(", ")}`,
                  ),
              ),
            ),
          ),
        ),
      h("section", null, h("h2", null, "Market info"), marketPanel(ctx, { modelId })),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load };
}
