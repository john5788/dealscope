// SPDX-License-Identifier: AGPL-3.0-or-later
// Market knowledge on want and product pages (design §7.9, §13): "Add market info" for each
// observation kind and note kind, pasting a list of sold prices, and the product's notes and recent
// observations with who reported them. Private items are yours alone; seller notes live on listings.
import type { OpInput, OpOutput } from "../api.ts";
import type { Ctx } from "../context.ts";
import { ask, confirmBox, fill, h, toast } from "../dom.ts";
import {
  ago,
  money,
  NOTE_KINDS,
  noteKindLabel,
  OBSERVATION_KINDS,
  observationLabel,
  parseMoney,
} from "../format.ts";

type Observation = OpOutput<"list_market_observations">["items"][number];
type ModelNote = OpOutput<"list_model_notes">["items"][number];
type NewObservation = OpInput<"add_market_observations">["items"][number];

/** "450", "$1,200", "sold 380 last week": one price per line (the first number on it). */
export function parsePriceList(text: string): number[] {
  const out: number[] = [];
  for (const line of text.split(/\n|;/)) {
    const m = /\$?\s*(\d[\d,]*(?:\.\d+)?)/.exec(line);
    if (!m?.[1]) continue;
    const n = Number(m[1].replaceAll(",", ""));
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
}

function observationText(o: Observation): string {
  const price =
    o.price !== null
      ? money(o.price)
      : o.priceLow !== null || o.priceHigh !== null
        ? `${money(o.priceLow)}–${money(o.priceHigh)}`
        : o.count !== null
          ? `${o.count}`
          : "";
  const about = o.scope === "line" ? "whole line" : "";
  return [observationLabel(o.kind), price, about, o.condition].filter(Boolean).join(" · ");
}

const who = (mine: boolean) => (mine ? "you" : "someone");

/** "This product" or "every <line> product", when the product is in a line. */
function aboutField(line: string | null | undefined) {
  return line
    ? [
        {
          name: "scope",
          label: "About",
          type: "select" as const,
          value: "product",
          options: [
            { value: "product", label: "This product" },
            { value: "line", label: `Every ${line} product` },
          ],
        },
      ]
    : [];
}

const scopeOf = (v: unknown): "product" | "line" => (v === "line" ? "line" : "product");

export function marketPanel(
  ctx: Ctx,
  target: { modelId: number; line?: string | null },
): HTMLElement {
  const el = h("div", { class: "market" }, h("p", { class: "muted" }, "Loading market info…"));

  async function addObservation() {
    const v = await ask({
      title: "Add market info",
      fields: [
        {
          name: "kind",
          label: "What",
          type: "select",
          value: "sold",
          options: OBSERVATION_KINDS.map((k) => ({ value: k.value, label: k.label })),
        },
        ...aboutField(target.line),
        { name: "price", label: "Price", type: "number" },
        { name: "low", label: "Low", type: "number", showIf: { field: "kind", value: "bound" } },
        { name: "high", label: "High", type: "number", showIf: { field: "kind", value: "bound" } },
        { name: "count", label: "How many (per week, or for sale now)", type: "number" },
        {
          name: "condition",
          label: "Condition",
          type: "select",
          value: "used",
          options: [
            { value: "used", label: "used" },
            { value: "new", label: "new" },
          ],
        },
        {
          name: "sourceLabel",
          label: "Where from",
          placeholder: "e.g. r/Garmin, a shop, a friend",
        },
        { name: "evidence", label: "Evidence (optional)", type: "textarea" },
        { name: "private", label: "Keep it private (friends won't see it)", type: "checkbox" },
      ],
      ok: "Add",
    });
    if (!v) return;
    const nums: Record<string, number | null> = {};
    for (const k of ["price", "low", "high", "count"]) {
      const n = parseMoney(v[k]);
      if (n instanceof Error) return toast(n.message, { kind: "error" });
      nums[k] = n;
    }
    const kind = v.kind as NewObservation["kind"];
    const item: NewObservation = {
      kind,
      modelId: target.modelId,
      scope: scopeOf(v.scope),
      condition: typeof v.condition === "string" ? v.condition : null,
      visibility: v.private === true ? "private" : "shared",
      ...(nums.price !== null && kind !== "bound" ? { price: nums.price } : {}),
      ...(kind === "bound" ? { priceLow: nums.low ?? null, priceHigh: nums.high ?? null } : {}),
      ...(nums.count !== null ? { count: Math.round(nums.count ?? 0) } : {}),
      ...(typeof v.sourceLabel === "string" && v.sourceLabel.trim()
        ? { sourceLabel: v.sourceLabel.trim() }
        : {}),
      ...(typeof v.evidence === "string" && v.evidence.trim()
        ? { evidence: v.evidence.trim() }
        : {}),
    };
    if (await ctx.run(ctx.call("add_market_observations", { items: [item] }), "Added."))
      await load();
  }

  async function pasteSold() {
    const v = await ask({
      title: "Paste sold prices",
      message:
        "One sale per line; the first number on each line is the price. They're recorded as reported sales of this product.",
      fields: [
        {
          name: "text",
          label: "Sold prices",
          type: "textarea",
          placeholder: "$450\n$480 (with box)\n430",
        },
        {
          name: "sourceLabel",
          label: "Where from",
          placeholder: "e.g. eBay sold listings I looked at",
        },
        { name: "private", label: "Keep them private", type: "checkbox" },
      ],
      ok: "Add sales",
    });
    if (!v || typeof v.text !== "string") return;
    const prices = parsePriceList(v.text);
    if (!prices.length) return toast("No prices found in that text.", { kind: "error" });
    const label =
      typeof v.sourceLabel === "string" && v.sourceLabel.trim() ? v.sourceLabel.trim() : null;
    const items: NewObservation[] = prices.map((price) => ({
      kind: "sold",
      modelId: target.modelId,
      price,
      visibility: v.private === true ? "private" : "shared",
      ...(label ? { sourceLabel: label } : {}),
    }));
    if (
      await ctx.run(ctx.call("add_market_observations", { items }), `Added ${prices.length} sales.`)
    ) {
      ctx.changed({ view: false });
      await load();
    }
  }

  async function addNote() {
    const v = await ask({
      title: "Add a product note",
      fields: [
        { name: "kind", label: "Kind", type: "select", value: "issue", options: NOTE_KINDS },
        ...aboutField(target.line),
        {
          name: "body",
          label: "Note",
          type: "textarea",
          required: true,
          placeholder: "e.g. Early units had a faulty strap pin: ask if it was replaced.",
        },
        { name: "sourceLabel", label: "Where from (optional)" },
        { name: "private", label: "Keep it private", type: "checkbox" },
      ],
      ok: "Add note",
    });
    if (!v || typeof v.body !== "string" || !v.body.trim()) return;
    const r = await ctx.run(
      ctx.call("add_model_note", {
        modelId: target.modelId,
        kind: v.kind as OpInput<"add_model_note">["kind"],
        scope: scopeOf(v.scope),
        body: v.body.trim(),
        visibility: v.private === true ? "private" : "shared",
        ...(typeof v.sourceLabel === "string" && v.sourceLabel.trim()
          ? { sourceLabel: v.sourceLabel.trim() }
          : {}),
      }),
      "Note added.",
    );
    if (r) await load();
  }

  const canEdit = (mine: boolean) => mine || ctx.owner;

  async function editObservation(o: Observation) {
    const v = await ask({
      title: `Edit: ${observationLabel(o.kind)}`,
      fields: [
        {
          name: "price",
          label: "Price",
          type: "number",
          value: o.price === null ? "" : String(o.price),
        },
        { name: "evidence", label: "Evidence", type: "textarea", value: o.evidence ?? "" },
        { name: "private", label: "Private", type: "checkbox", value: o.visibility === "private" },
      ],
      ok: "Save",
    });
    if (!v) return;
    const price = parseMoney(v.price);
    if (price instanceof Error) return toast(price.message, { kind: "error" });
    const r = await ctx.run(
      ctx.call("update_market_observation", {
        observationId: o.id,
        price,
        evidence: typeof v.evidence === "string" && v.evidence.trim() ? v.evidence.trim() : null,
        visibility: v.private === true ? "private" : "shared",
      }),
      "Saved.",
    );
    if (r) await load();
  }

  async function editNote(n: ModelNote) {
    const v = await ask({
      title: `Edit: ${noteKindLabel(n.kind)}`,
      fields: [
        { name: "body", label: "Note", type: "textarea", value: n.body, required: true },
        { name: "private", label: "Private", type: "checkbox", value: n.visibility === "private" },
      ],
      ok: "Save",
    });
    if (!v || typeof v.body !== "string" || !v.body.trim()) return;
    const r = await ctx.run(
      ctx.call("update_model_note", {
        noteId: n.id,
        body: v.body.trim(),
        visibility: v.private === true ? "private" : "shared",
      }),
      "Saved.",
    );
    if (r) await load();
  }

  async function load() {
    const [obs, notes] = await Promise.all([
      ctx.call("list_market_observations", { modelId: target.modelId, limit: 50 }),
      ctx.call("list_model_notes", { modelId: target.modelId, limit: 50 }),
    ]);
    fill(
      el,
      h(
        "div",
        { class: "toolbar" },
        h("button", { type: "button", onclick: addObservation }, "Add market info…"),
        h("button", { type: "button", onclick: pasteSold }, "Paste sold prices…"),
        h("button", { type: "button", onclick: addNote }, "Add a note…"),
      ),
      h("h4", null, `Notes (${notes.total})`),
      notes.items.length === 0 && h("p", { class: "muted small" }, "No notes yet."),
      h(
        "ul",
        { class: "market-list" },
        notes.items.map((n) =>
          h(
            "li",
            { class: n.retiredAt ? "muted" : undefined },
            h("b", null, noteKindLabel(n.kind)),
            n.visibility === "private" && h("span", { class: "badge" }, "private"),
            n.retiredAt && h("span", { class: "badge" }, "retired"),
            h("div", null, n.body),
            h(
              "div",
              { class: "muted small" },
              `${who(n.mine)} · ${ago(n.createdAt)}`,
              n.sourceLabel && ` · ${n.sourceLabel}`,
              canEdit(n.mine) &&
                h("button", { type: "button", class: "link", onclick: () => editNote(n) }, "edit"),
              canEdit(n.mine) &&
                !n.retiredAt &&
                h(
                  "button",
                  {
                    type: "button",
                    class: "link",
                    onclick: async () => {
                      if (
                        await ctx.run(ctx.call("retire_model_note", { noteId: n.id }), "Retired.")
                      )
                        await load();
                    },
                  },
                  "retire",
                ),
            ),
          ),
        ),
      ),
      h("h4", null, `Recent observations (${obs.total})`),
      obs.items.length === 0 && h("p", { class: "muted small" }, "None yet."),
      h(
        "ul",
        { class: "market-list" },
        obs.items.map((o) =>
          h(
            "li",
            null,
            observationText(o),
            o.visibility === "private" && h("span", { class: "badge" }, "private"),
            h(
              "div",
              { class: "muted small" },
              `${who(o.mine)} · ${ago(o.createdAt)}`,
              o.sourceLabel && ` · ${o.sourceLabel}`,
              o.evidence && ` · “${o.evidence}”`,
              canEdit(o.mine) &&
                h(
                  "button",
                  { type: "button", class: "link", onclick: () => editObservation(o) },
                  "edit",
                ),
              canEdit(o.mine) &&
                h(
                  "button",
                  {
                    type: "button",
                    class: "link",
                    onclick: async () => {
                      if (!(await confirmBox("Delete this observation?", "Delete", true))) return;
                      if (
                        await ctx.run(
                          ctx.call("delete_market_observation", { observationId: o.id }),
                          "Deleted.",
                        )
                      )
                        await load();
                    },
                  },
                  "delete",
                ),
            ),
          ),
        ),
      ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return el;
}
