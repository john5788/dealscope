// SPDX-License-Identifier: AGPL-3.0-or-later
// What you can do to a listing, from a results row or the drawer: save or pass, too much, 👍/👎
// with reasons, hide in a search, "want this kind", "bought it", add to a comparison.
import type { OpInput } from "../api.ts";
import type { Ctx } from "../context.ts";
import { ask, confirmBox, toast } from "../dom.ts";
import { FEEDBACK_REASONS, money, parseMoney } from "../format.ts";

interface Listingish {
  listingId: number;
  price: number | null;
  verdict: string | null;
  tooMuch: boolean;
  targetPrice: number | null;
  vote?: 1 | -1 | null;
  /** Marked as the wrong product for the search being viewed. */
  wrongProduct?: boolean;
}

/** The 👎 dialog's choice for "wrong product for this search", kept apart from the reasons. */
const WRONG_HERE = "wrong_here";

/** Save or pass: the same verdict again clears it. */
export async function setVerdict(ctx: Ctx, l: Listingish, verdict: "saved" | "passed" | "bought") {
  const next = l.verdict === verdict ? null : verdict;
  const r = await ctx.run(ctx.call("mark_listing", { listingId: l.listingId, verdict: next }));
  if (r) ctx.changed();
}

/** "$": too much, with an optional target price (empty means too much with no target). */
export async function tooMuch(ctx: Ctx, l: Listingish) {
  const v = await ask({
    title: l.tooMuch ? "Still too much?" : "Too much?",
    message:
      l.price !== null
        ? `It's ${money(l.price)}. Give the price you'd pay, and Dealscope tells you when it gets there.`
        : undefined,
    fields: [
      {
        name: "target",
        label: "Your target price (optional)",
        type: "number",
        value: l.targetPrice === null ? "" : String(l.targetPrice),
      },
      ...(l.tooMuch
        ? [{ name: "clear", label: "It's not too much any more", type: "checkbox" as const }]
        : []),
    ],
    ok: "Save",
  });
  if (!v) return;
  const target = parseMoney(v.target);
  if (target instanceof Error) return toast(target.message, { kind: "error" });
  const input =
    v.clear === true
      ? { listingId: l.listingId, tooMuch: false, targetPrice: null }
      : { listingId: l.listingId, tooMuch: true, targetPrice: target };
  if (await ctx.run(ctx.call("mark_listing", input))) ctx.changed();
}

/** 👍: the same vote again clears your feedback. */
export async function thumbsUp(ctx: Ctx, l: Listingish) {
  const r =
    l.vote === 1
      ? await ctx.run(ctx.call("clear_feedback", { listingId: l.listingId }))
      : await ctx.run(ctx.call("give_feedback", { listingId: l.listingId, vote: 1 }));
  if (r) ctx.changed();
}

/**
 * 👎 opens the reason tags; "too expensive" asks for a target price (design §13). In a search,
 * "Wrong product for this search" sinks the listing there only (mark_wrong_product); picked
 * alone, it gives no 👎 anywhere else. The same 👎 again clears both.
 */
export async function thumbsDown(
  ctx: Ctx,
  l: Listingish,
  current?: { reasons: string[]; note: string | null },
  searchId?: number,
) {
  const wrongNow = searchId !== undefined && !!l.wrongProduct;
  if ((l.vote === -1 || wrongNow) && !current) {
    let ok = true;
    if (l.vote === -1)
      ok = !!(await ctx.run(ctx.call("clear_feedback", { listingId: l.listingId })));
    if (ok && wrongNow && searchId !== undefined)
      ok = !!(await ctx.run(
        ctx.call("unmark_wrong_product", { searchId, listingIds: [l.listingId] }),
      ));
    if (ok) ctx.changed();
    return;
  }
  const v = await ask({
    title: "What's wrong with it?",
    message:
      searchId !== undefined
        ? "“Wrong product for this search” sinks it in this search only. Other reasons stay yours, except facts (damaged, for parts, a scam, sold), which warn friends too."
        : "Personal reasons stay yours. Facts (damaged, for parts, a scam, sold) warn friends too.",
    fields: [
      {
        name: "reasons",
        label: "Reasons",
        type: "checkboxes",
        value: [...(current?.reasons ?? []), ...(wrongNow ? [WRONG_HERE] : [])],
        options: [
          ...(searchId !== undefined
            ? [{ value: WRONG_HERE, label: "Wrong product for this search" }]
            : []),
          ...FEEDBACK_REASONS.map((r) => ({ value: r.value, label: r.label })),
        ],
      },
      {
        name: "target",
        label: "What would you pay?",
        type: "number",
        value: l.targetPrice === null ? "" : String(l.targetPrice),
        showIf: { field: "reasons", value: "too_expensive" },
      },
      { name: "note", label: "Note (optional)", type: "textarea", value: current?.note ?? "" },
    ],
    ok: "👎 Save",
  });
  if (!v) return;
  const picked = (Array.isArray(v.reasons) ? v.reasons : []) as string[];
  const wrong = picked.includes(WRONG_HERE);
  const reasons = picked.filter((r) => r !== WRONG_HERE) as OpInput<"give_feedback">["reasons"];
  const target = parseMoney(v.target);
  if (target instanceof Error) return toast(target.message, { kind: "error" });
  const note = typeof v.note === "string" && v.note.trim() ? v.note.trim() : null;
  if (searchId !== undefined && wrong !== wrongNow) {
    const ids = { searchId, listingIds: [l.listingId] };
    const done = await ctx.run(
      wrong ? ctx.call("mark_wrong_product", ids) : ctx.call("unmark_wrong_product", ids),
    );
    if (!done) return;
  }
  // "Wrong product for this search" on its own is no 👎 elsewhere.
  if (reasons?.length || note || !wrong) {
    const r = await ctx.run(
      ctx.call("give_feedback", {
        listingId: l.listingId,
        vote: -1,
        ...(reasons?.length ? { reasons } : {}),
        note,
        ...(reasons?.includes("too_expensive") && target !== null ? { targetPrice: target } : {}),
      }),
    );
    if (!r) return;
  }
  ctx.changed();
}

/**
 * "Not a product": these listings are no catalog product at all (an accessory, a repair part, a
 * manual). Shared, so it asks first; undoing it from Activity takes them all back.
 */
export async function notAProduct(ctx: Ctx, listingIds: number[]): Promise<boolean> {
  const n = listingIds.length;
  const ok = await confirmBox(
    `Say ${n === 1 ? "this listing is" : `these ${n} listings are`} no product in the catalog, like an accessory, a part or a manual? Everyone sees it: they leave wants and price comparisons.`,
    "Not a product",
  );
  if (!ok) return false;
  const r = await ctx.run(
    ctx.call("add_claims", { listingIds, attr: "model", value: "none", evidence: null }),
  );
  if (!r) return false;
  ctx.changed();
  toast(
    `${n === 1 ? "Marked as not a product" : `${n} marked as not a product`} (undo from Activity).`,
  );
  return true;
}

/** ✕ hides a listing in one search, with Undo in the toast. */
export async function hide(ctx: Ctx, searchId: number, listingIds: number[]) {
  const r = await ctx.run(ctx.call("hide_listing", { searchId, listingIds }));
  if (!r) return;
  ctx.changed();
  toast(
    listingIds.length === 1
      ? "Hidden in this search."
      : `${listingIds.length} hidden in this search.`,
    {
      action: {
        label: "Undo",
        run: async () => {
          if (await ctx.run(ctx.call("unhide_listing", { searchId, listingIds }))) ctx.changed();
        },
      },
    },
  );
}

export async function unhide(ctx: Ctx, searchId: number, listingIds: number[]) {
  if (await ctx.run(ctx.call("unhide_listing", { searchId, listingIds }))) ctx.changed();
}

/**
 * "Want this kind": a want for this listing's product. When the listing could be one of several
 * products, or its product is in a line, ask which: some of the products, or the whole line.
 */
export async function wantThisKind(ctx: Ctx, listingId: number) {
  const l = await ctx.run(ctx.call("get_listing", { listingId }));
  if (!l) return;
  const c = l.classification;
  const products =
    c.modelId !== null
      ? [{ value: String(c.modelId), label: c.modelName ?? "This product" }]
      : c.candidates.map((x) => ({ value: String(x.id), label: x.name }));
  const options = [
    ...products,
    ...(c.line ? [{ value: "line", label: `Any ${c.line.name} product` }] : []),
  ];
  let input: { listingId: number; productIds?: number[]; wholeLine?: boolean } = { listingId };
  if (options.length > 1) {
    const v = await ask({
      title: "Want this kind",
      message:
        c.modelId === null
          ? "This listing could be one of several products. Tick the ones you'd take, or the whole line."
          : "Want this product, or any product in its line?",
      fields: [
        {
          name: "pick",
          label: "Any of these will do",
          type: "checkboxes",
          options,
          value: c.modelId === null ? products.map((p) => p.value) : [products[0]?.value ?? ""],
        },
      ],
      ok: "Create want",
    });
    if (!v || !Array.isArray(v.pick) || v.pick.length === 0) return;
    input = v.pick.includes("line")
      ? { listingId, wholeLine: true }
      : { listingId, productIds: v.pick.map(Number) };
  }
  const r = await ctx.run(ctx.call("want_from_listing", input));
  if (!r) return;
  toast(
    r.temporary
      ? `Want "${r.want.name}" created. The catalog doesn't know this product, so it matches on words.`
      : `Want "${r.want.name}" created: ${r.matches} matching.`,
  );
  ctx.changed({ view: false });
  ctx.go(`#/want/${r.want.id}`);
}

/** "Bought it", with the price paid; sharing it (anonymously) is optional (design §13). */
export async function boughtIt(ctx: Ctx, l: { listingId: number; price: number | null }) {
  const v = await ask({
    title: "Bought it",
    fields: [
      {
        name: "price",
        label: "Price you paid",
        type: "number",
        value: l.price === null ? "" : String(l.price),
        required: true,
      },
      {
        name: "share",
        label: "Share the price (without your name) so friends' comparables learn from it",
        type: "checkbox",
        value: true,
      },
    ],
    ok: "Record it",
  });
  if (!v) return;
  const price = parseMoney(v.price);
  if (price === null || price instanceof Error)
    return toast("Give the price you paid.", { kind: "error" });
  const r = await ctx.run(
    ctx.call("record_purchase", { listingId: l.listingId, price, share: v.share === true }),
    "Recorded. It's marked bought.",
  );
  if (r) ctx.changed();
}

/** Add listings to a comparison: a new one (named) or an existing one. */
export async function addToComparison(ctx: Ctx, listingIds: number[]): Promise<boolean> {
  const list = await ctx.run(ctx.call("list_comparisons", { limit: 100 }));
  if (!list) return false;
  const v = await ask({
    title:
      listingIds.length === 1 ? "Compare this listing" : `Compare ${listingIds.length} listings`,
    fields: [
      {
        name: "to",
        label: "Add to",
        type: "select",
        value: "",
        options: [
          { value: "", label: "A new comparison…" },
          ...list.items.map((c) => ({
            value: String(c.id),
            label: `${c.name} (${c.listings.length})`,
          })),
        ],
      },
      {
        name: "name",
        label: "Name for the new comparison",
        placeholder: "e.g. Fenix 8 options",
        showIf: { field: "to", value: "" },
      },
    ],
    ok: "Add",
  });
  if (!v) return false;
  if (v.to) {
    const r = await ctx.run(
      ctx.call("update_comparison", { comparisonId: Number(v.to), add: listingIds }),
      "Added to the comparison.",
    );
    if (r) ctx.changed({ view: false });
    return !!r;
  }
  const name = typeof v.name === "string" && v.name.trim() ? v.name.trim() : "Comparison";
  const r = await ctx.run(ctx.call("create_comparison", { name, listingIds }));
  if (!r) return false;
  ctx.changed({ view: false });
  ctx.go(`#/compare/${r.id}`);
  return true;
}
