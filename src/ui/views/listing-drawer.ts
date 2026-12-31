// SPDX-License-Identifier: AGPL-3.0-or-later
// The listing drawer (design §13): opens on a row click, closes on the same row or Escape. Price
// target, price history, availability, notes (seller notes are private), feedback with your assistant's
// take and friend warnings, classification with claims and disputes, condition signals, want
// matches, the pricing panel, and full details with photos.
import type { OpOutput } from "../api.ts";
import type { Ctx } from "../context.ts";
import { ask, confirmBox, extLink, fill, h, proxied, toast } from "../dom.ts";
import {
  ago,
  buyingBadges,
  claimSource,
  distanceText,
  fromLabel,
  goneText,
  idText,
  isAuctionOnly,
  money,
  parseMoney,
  reasonLabel,
  sourceLabel,
} from "../format.ts";
import * as act from "./actions.ts";

type ListingView = OpOutput<"get_listing">;
type Pricing = NonNullable<ListingView["pricing"]>;

const RANGE_SOURCES: Record<string, string> = {
  local_sold: "local sales (listings that went away)",
  reported_sold: "reported sales",
  estimated: "estimated sale price, from live asking prices",
};

function section(title: string, ...children: Parameters<typeof h>[2][]): HTMLElement {
  return h("section", { class: "drawer-section" }, h("h3", null, title), ...children);
}

/** "Down $50 since first seen ($300 → $250)". */
export function historySummary(history: readonly { price: number | null }[]): string {
  const prices = history.map((x) => x.price).filter((p): p is number => p !== null);
  if (prices.length < 2) return prices.length ? "One price seen so far." : "No price seen.";
  const first = prices[0] as number;
  const last = prices[prices.length - 1] as number;
  if (first === last) return `Unchanged at ${money(last)} across ${prices.length} observations.`;
  const d = last - first;
  return `${d < 0 ? "Down" : "Up"} ${money(Math.abs(d))} since first seen (${money(first)} → ${money(last)}).`;
}

function pricingPanel(ctx: Ctx, v: ListingView, reload: () => Promise<void>): HTMLElement {
  const p: Pricing | null = v.pricing;
  const c = p?.comparables ?? null;
  const refresh = h(
    "button",
    {
      type: "button",
      class: "small",
      title: "Add an eBay search's asking prices now, when the live listings are too few",
      onclick: async () => {
        refresh.disabled = true;
        const r = await ctx.run(
          ctx.call("get_comparables", { listingId: v.listing.id, refresh: true }),
        );
        if (r?.note) toast(r.note);
        await reload();
      },
    },
    "Refresh eBay asking prices",
  );
  if (!c) {
    return section(
      "Pricing",
      h(
        "p",
        { class: "muted" },
        v.classification.modelId === null
          ? "No catalog product, or it could be one of several, so no comparables. Add the product to the catalog below, or say which product it is."
          : "No comparables yet.",
      ),
    );
  }
  const r = c.range;
  return section(
    "Pricing",
    r
      ? h(
          "div",
          { class: "kv" },
          h(
            "div",
            null,
            h("b", null, "Comparable range "),
            `${money(r.low)}–${money(r.high)}, ${r.source === "estimated" ? "estimate" : "median"} ${money(r.typical)}`,
          ),
          h(
            "div",
            { class: "muted" },
            `From ${RANGE_SOURCES[r.source] ?? r.source}: ${r.count} points, about ${Math.round(r.ageDays)} days old, ${r.confidence} confidence.`,
          ),
          r.line !== null && h("div", { class: "muted" }, `Widened: ${r.note}.`),
        )
      : h("p", { class: "muted" }, `Not enough data for ${c.model.name} yet.`),
    c.estimate &&
      h(
        "div",
        { class: "kv" },
        h("b", null, "Estimated sale price "),
        `${money(c.estimate.value)} (range ${money(c.estimate.low)}–${money(c.estimate.high)}, ${c.estimate.confidence} confidence)`,
        h("div", { class: "muted" }, c.estimate.basis),
      ),
    c.asking &&
      h(
        "p",
        { class: "muted" },
        c.asking.ageHours === null
          ? "Asking prices of live listings on the marketplaces (not sold prices)."
          : `Asking prices (not sold prices), with an eBay search's from ${c.asking.ageHours} h ago.`,
      ),
    p?.offer &&
      h(
        "p",
        { class: "offer" },
        h("b", null, "Suggested offer "),
        money(p.offer.offer),
        h("span", { class: "muted" }, ` · ${p.offer.reason}`),
      ),
    (c.bounds.retail !== undefined || c.bounds.tradeIn !== undefined) &&
      h(
        "p",
        null,
        c.bounds.retail !== undefined && `Retail ceiling ${money(c.bounds.retail)}`,
        c.bounds.retail !== undefined && c.bounds.tradeIn !== undefined && " · ",
        c.bounds.tradeIn !== undefined && `trade-in floor ${money(c.bounds.tradeIn)}`,
      ),
    p?.pricedToGo && h("p", { class: "good" }, p.pricedToGo),
    p?.outlier && h("p", { class: "warn" }, "Unusually cheap for what it is: check it carefully."),
    p?.scam.map((s) => h("p", { class: "warn" }, `⚠ ${s}`)),
    p?.timing.length
      ? h(
          "div",
          null,
          h("b", null, "Timing"),
          h(
            "ul",
            null,
            p.timing.map((t) => h("li", null, t)),
          ),
        )
      : null,
    p?.questions.length
      ? h(
          "div",
          null,
          h("b", null, "Ask the seller"),
          h(
            "ul",
            null,
            p.questions.map((q) => h("li", null, q)),
          ),
        )
      : null,
    h(
      "p",
      { class: "muted small" },
      `Calibration factor ${c.calibration.factor.toFixed(2)}${
        c.calibration.calibrated
          ? ` from ${c.calibration.points} sales`
          : c.calibration.points > 0
            ? ` (default until there are more sales: ${c.calibration.points} so far)`
            : " (default)"
      }.`,
    ),
    refresh,
  );
}

/**
 * A first guess at a listing's brand, product and part number from its title: the first word, then
 * a few words after it ("Garmin Fenix 8 47mm AMOLED, like new" → Garmin, Fenix 8 47mm), and a word
 * that looks like a part number ("48-11-1865"). Edited before use.
 */
export function productGuess(title: string): { brand: string; name: string; partNumber: string } {
  const words = title
    .replace(/[^\p{L}\p{N}\s./-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  const partNumber =
    words.find((w) => /\d/.test(w) && /[-/]/.test(w) && w.replace(/\D/g, "").length >= 4) ?? "";
  const rest = words.slice(1).filter((w) => w !== partNumber);
  return { brand: words[0] ?? "", name: rest.slice(0, 3).join(" "), partNumber };
}

/**
 * "Add this product to the catalog", for a listing Dealscope doesn't recognise:
 *   1. Look the product up right away, from the listing's own title (eBay when it's set up,
 *      else marketplace titles). No questions first.
 *   2. The lookup re-checks every listing. If Dealscope now recognises this one, that's it.
 *   3. Only if it still doesn't, ask which product it is, offering what the lookup found, or a
 *      new product added by hand. The answer is recorded as a claim on this listing.
 */
function addToCatalogButton(ctx: Ctx, v: ListingView): HTMLElement {
  return h(
    "button",
    {
      type: "button",
      class: "small",
      onclick: async (e: Event) => {
        const btn = e.currentTarget as HTMLButtonElement;
        const guess = productGuess(v.listing.title);
        const phrase =
          (guess.partNumber ? `${guess.brand} ${guess.partNumber}` : "") ||
          `${guess.brand} ${guess.name}`.trim() ||
          v.listing.title;
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Looking it up…";
        const working = toast(`Looking up “${phrase}”. This can take up to a minute.`, {
          ms: 600_000,
        });
        const looked = await ctx.run(ctx.call("request_catalog_lookup", { phrase }));
        const now = looked && (await ctx.run(ctx.call("get_listing", { listingId: v.listing.id })));
        working.remove();
        btn.disabled = false;
        btn.textContent = label;
        if (!looked || !now) return;

        if (now.classification.modelId !== null) {
          toast(`Dealscope now recognises this as ${now.classification.modelName}.`);
          ctx.changed();
          return;
        }

        const where = looked.method === "ebay" ? "on eBay" : "in the listings it has seen";
        // The products the listing could be come first, then what the lookup learned.
        const candidates = now.classification.candidates.map((x) => ({
          id: x.id,
          displayName: x.name,
        }));
        const found = [
          ...candidates,
          ...looked.models.filter((m) => !candidates.some((x) => x.id === m.id)),
        ].slice(0, 8);
        // Products the lookup found but the owner rejected: say so, and let the owner restore one.
        const rejected = looked.rejected.slice(0, 3);
        const names = (ms: readonly { displayName: string }[]) =>
          ms.map((m) => m.displayName).join(", ");
        const rejectedNote = rejected.length
          ? ` It also knows it as ${names(rejected)}, which ${rejected.length === 1 ? "was" : "were"} rejected on the Catalog page${ctx.owner ? ": restore one below to use it" : ""}.`
          : "";
        const f = await ask({
          title: "Which product is this?",
          message: found.length
            ? candidates.length
              ? `This listing could be one of ${candidates.length} products: its title doesn't say which. Pick the one it is (the description or photos may tell), or add it as a new product.${rejectedNote}`
              : `Dealscope looked up “${phrase}” ${where} and learned ${found.length === 1 ? "a product" : "these products"}, but this listing's title doesn't name ${found.length === 1 ? "it" : "any of them"} the way sellers usually do. Pick the one it is, or add it as a new product.${rejectedNote}`
            : rejected.length
              ? `Dealscope looked up “${phrase}” ${where}. It knows it as ${names(rejected)}, but ${rejected.length === 1 ? "that was" : "those were"} rejected on the Catalog page${ctx.owner ? ": restore one below to use it" : ""}, or add it as a new product.`
              : `Dealscope looked up “${phrase}” ${where} but couldn't learn a product from it${looked.method === "titles" ? " (it learns from listing titles until eBay is set up, and needs at least 5 that use the name)" : ""}. You can add it as a new product.`,
          fields: [
            {
              name: "choice",
              label: "This listing is",
              type: "select",
              value: found[0]
                ? String(found[0].id)
                : ctx.owner && rejected[0]
                  ? `restore:${rejected[0].id}`
                  : "new",
              options: [
                ...found.map((m) => ({ value: String(m.id), label: m.displayName })),
                ...(ctx.owner
                  ? rejected.map((m) => ({
                      value: `restore:${m.id}`,
                      label: `${m.displayName} (restore it)`,
                    }))
                  : []),
                { value: "new", label: "A new product…" },
              ],
            },
            {
              name: "brand",
              label: "Brand",
              value: guess.brand,
              showIf: { field: "choice", value: "new" },
            },
            {
              name: "name",
              label: "Product",
              value: guess.name,
              placeholder: "e.g. M18 High Output XC6.0 battery",
              hint: "The specific product as sellers write it, with what sets it apart (size, capacity, kit), without color or condition.",
              showIf: { field: "choice", value: "new" },
            },
            {
              name: "line",
              label: "Product line (optional)",
              placeholder: "e.g. Milwaukee M18",
              hint: "The range it belongs to, if any.",
              showIf: { field: "choice", value: "new" },
            },
            {
              name: "partNumber",
              label: "Part number (optional)",
              value: guess.partNumber,
              placeholder: "e.g. 48-11-1865",
              showIf: { field: "choice", value: "new" },
            },
          ],
          ok: "Save",
        });
        if (!f || typeof f.choice !== "string") return;

        let model: { id: number; displayName: string } | undefined;
        if (f.choice === "new") {
          const text = (x: unknown) => (typeof x === "string" ? x.trim() : "");
          const input = {
            brand: text(f.brand),
            name: text(f.name),
            line: text(f.line) || null,
            partNumber: text(f.partNumber) || null,
          };
          if (!input.brand || !input.name) {
            toast("Give the brand and the product to add it.", { kind: "error" });
            return;
          }
          const added = await ctx.run(ctx.call("add_product", input));
          if (!added) return;
          model = { id: added.modelId, displayName: added.displayName };
        } else if (f.choice.startsWith("restore:")) {
          const back = rejected.find((m) => `restore:${m.id}` === f.choice);
          if (!back) return;
          if (!(await ctx.run(ctx.call("restore_model", { modelId: back.id })))) return;
          model = back;
        } else {
          model = found.find((m) => String(m.id) === f.choice);
        }
        if (!model) return;
        if (
          await ctx.run(
            ctx.call("add_claim", {
              listingId: v.listing.id,
              attr: "model",
              value: String(model.id),
              evidence: null,
            }),
            `This listing is now ${model.displayName}.`,
          )
        )
          ctx.changed();
      },
    },
    "Add this product to the catalog…",
  );
}

/** Say which catalog product a listing is: find it, pick it, claim it. */
async function sayWhichProduct(ctx: Ctx, v: ListingView) {
  const cl = v.classification;
  let options = cl.candidates.map((x) => ({ value: String(x.id), label: x.name }));
  if (options.length === 0) {
    const q = await ask({
      title: "Which product is it?",
      fields: [
        {
          name: "q",
          label: "Find the product",
          required: true,
          placeholder: "e.g. fenix 8 51mm or 48-11-1865",
        },
      ],
      ok: "Find",
    });
    if (!q || typeof q.q !== "string" || !q.q.trim()) return;
    const hits = await ctx.run(ctx.call("search_catalog", { q: q.q.trim(), limit: 20 }));
    options = (hits?.items ?? []).map((m) => ({
      value: String(m.id),
      label: `${m.displayName}${m.line ? ` · ${m.line.name}` : ""}`,
    }));
    if (!options.length) {
      toast("No product matches. Add it to the catalog first.", { kind: "error" });
      return;
    }
  }
  const f = await ask({
    title: "Which product is it?",
    message:
      "Your claim wins in your own view. Others see it as one opinion; disagreements show as disputed.",
    fields: [
      {
        name: "product",
        label: "This listing is",
        type: "select",
        value: options[0]?.value ?? "",
        options,
      },
      {
        name: "evidence",
        label: "Evidence (optional)",
        placeholder: "e.g. the label in photo 2 says 48-11-1865",
      },
    ],
    ok: "Save",
  });
  if (!f || typeof f.product !== "string" || !f.product) return;
  const evidence = typeof f.evidence === "string" && f.evidence.trim() ? f.evidence.trim() : null;
  const name = options.find((o) => o.value === f.product)?.label ?? "that product";
  if (
    await ctx.run(
      ctx.call("add_claim", {
        listingId: v.listing.id,
        attr: "model",
        value: f.product,
        evidence,
      }),
      `This listing is now ${name}.`,
    )
  )
    ctx.changed();
}

const FLAG_WORDS: Record<string, string> = {
  accessory: "accessory",
  wanted_ad: "a wanted ad: someone buying, not selling",
  provisional: "product still being learned",
  not_a_product: "said to be no catalog product",
};

function classificationSection(ctx: Ctx, v: ListingView): HTMLElement {
  const cl = v.classification;
  const product = cl.attributes.model;
  const nameOf = (value: string) =>
    value === "none"
      ? "not a catalog product"
      : value === String(cl.modelId)
        ? (cl.modelName ?? `product #${value}`)
        : (cl.candidates.find((x) => String(x.id) === value)?.name ?? `product #${value}`);
  return section(
    "What it is",
    h(
      "p",
      null,
      cl.modelId !== null
        ? h(
            "a",
            { href: `#/catalog/${cl.modelId}` },
            h("b", null, cl.modelName ?? ""),
            ` ${idText(cl.modelId)}`,
          )
        : cl.candidates.length > 0
          ? h("span", null, `Could be one of ${cl.candidates.length} products:`)
          : h("span", { class: "muted" }, "Unknown product"),
      cl.line && h("span", { class: "muted" }, ` · ${cl.line.name}`),
    ),
    cl.modelId === null &&
      cl.candidates.length > 0 &&
      h(
        "ul",
        { class: "candidates" },
        cl.candidates.map((x) => h("li", null, h("a", { href: `#/catalog/${x.id}` }, x.name))),
      ),
    cl.flags.filter((f) => FLAG_WORDS[f]).length > 0 &&
      h(
        "div",
        { class: "badges" },
        cl.flags
          .filter((f) => FLAG_WORDS[f])
          .map((f) => h("span", { class: "badge badge-warn" }, FLAG_WORDS[f])),
      ),
    product &&
      (product.disputed || product.claims.length > 0) &&
      h(
        "div",
        { class: "attrs" },
        product.disputed
          ? h("span", { class: "badge badge-warn" }, "disputed")
          : product.from && h("span", { class: "muted" }, `Product ${fromLabel(product.from)}`),
        h(
          "ul",
          { class: "claims" },
          product.claims.map((c) =>
            h(
              "li",
              null,
              `${nameOf(c.value)} · ${claimSource(c.source, c.mine)}`,
              c.evidence && h("span", { class: "muted" }, ` · “${c.evidence}”`),
              c.mine &&
                h(
                  "button",
                  {
                    type: "button",
                    class: "link",
                    onclick: async () => {
                      if (
                        await ctx.run(
                          ctx.call("withdraw_claim", { claimId: c.id }),
                          "Claim withdrawn.",
                        )
                      )
                        ctx.changed();
                    },
                  },
                  "withdraw",
                ),
              ctx.owner &&
                product.disputed &&
                h(
                  "button",
                  {
                    type: "button",
                    class: "link",
                    title: "As the owner, settle which product it is for everyone",
                    onclick: async () => {
                      if (
                        !(await confirmBox(
                          `Settle this listing as ${nameOf(c.value)} for everyone?`,
                          "Settle",
                        ))
                      )
                        return;
                      if (
                        await ctx.run(
                          ctx.call("resolve_attribute", {
                            listingId: v.listing.id,
                            attr: "model",
                            value: c.value,
                            evidence: c.evidence,
                          }),
                          "Settled.",
                        )
                      )
                        ctx.changed();
                    },
                  },
                  "settle as this",
                ),
            ),
          ),
        ),
      ),
    h(
      "div",
      { class: "toolbar" },
      cl.modelId === null && addToCatalogButton(ctx, v),
      h(
        "button",
        { type: "button", class: "small", onclick: () => void sayWhichProduct(ctx, v) },
        "Say which product it is…",
      ),
    ),
  );
}

function feedbackSection(
  ctx: Ctx,
  v: ListingView,
  l: Parameters<typeof act.thumbsDown>[1],
): HTMLElement {
  const f = v.feedback;
  const take = (who: string, x: NonNullable<ListingView["feedback"]["yours"]>) =>
    h(
      "div",
      { class: "kv" },
      h("b", null, `${who}: `),
      x.vote === 1 ? "👍" : x.vote === -1 ? "👎" : "no vote",
      x.reasons.length > 0 && ` · ${x.reasons.map(reasonLabel).join(", ")}`,
      x.note && h("div", { class: "muted" }, x.note),
    );
  return section(
    "Feedback",
    f.yours ? take("You", f.yours) : h("p", { class: "muted" }, "No feedback from you yet."),
    h(
      "div",
      { class: "toolbar" },
      h(
        "button",
        {
          type: "button",
          class: ["small", f.yours?.vote === 1 && "on"],
          onclick: () => act.thumbsUp(ctx, l),
        },
        "👍",
      ),
      h(
        "button",
        {
          type: "button",
          class: ["small", f.yours?.vote === -1 && "on"],
          onclick: () =>
            act.thumbsDown(
              ctx,
              l,
              f.yours
                ? { reasons: f.yours.reasons, note: f.yours.note }
                : { reasons: [], note: null },
            ),
        },
        "👎 with reasons…",
      ),
      f.yours &&
        h(
          "button",
          {
            type: "button",
            class: "small link",
            onclick: async () => {
              if (await ctx.run(ctx.call("clear_feedback", { listingId: v.listing.id })))
                ctx.changed();
            },
          },
          "clear",
        ),
    ),
    f.agent && take("Your assistant's take", f.agent),
    Object.keys(f.friendWarnings).length > 0 &&
      h(
        "p",
        { class: "warn" },
        "Friends reported: ",
        Object.entries(f.friendWarnings)
          .map(([r, n]) => `${reasonLabel(r)}${n > 1 ? ` (${n})` : ""}`)
          .join(", "),
      ),
    f.warnings.map((w) => h("p", { class: "warn" }, `⚠ ${w}`)),
  );
}

function notesSection(ctx: Ctx, v: ListingView): HTMLElement {
  const body = h("textarea", { rows: 2, placeholder: "Add a note…" });
  const topic = h(
    "select",
    null,
    h("option", { value: "general" }, "Note"),
    h("option", { value: "seller" }, "Seller note (private)"),
  );
  return section(
    "Notes",
    v.notes.length === 0 && h("p", { class: "muted" }, "No notes yet."),
    h(
      "ul",
      { class: "notes" },
      v.notes.map((n) =>
        h(
          "li",
          null,
          h(
            "div",
            { class: "muted small" },
            n.author === "agent" ? "Your assistant" : "You",
            n.topic === "seller" && h("span", { class: "badge" }, "private"),
            ` · ${ago(n.createdAt)}`,
            h(
              "button",
              {
                type: "button",
                class: "link",
                onclick: async () => {
                  if (await ctx.run(ctx.call("delete_note", { noteId: n.id }))) ctx.changed();
                },
              },
              "delete",
            ),
          ),
          h("div", { class: "note-body" }, n.body),
        ),
      ),
    ),
    h(
      "form",
      {
        class: "note-form",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          const text = body.value.trim();
          if (!text) return;
          const r = await ctx.run(
            ctx.call("add_note", {
              listingId: v.listing.id,
              body: text,
              topic: topic.value as "general" | "seller",
            }),
          );
          if (r) {
            body.value = "";
            ctx.changed();
          }
        },
      },
      body,
      h(
        "div",
        { class: "toolbar" },
        topic,
        h("button", { type: "submit", class: "small primary" }, "Add note"),
      ),
    ),
  );
}

function detailsSection(ctx: Ctx, v: ListingView, reload: () => Promise<void>): HTMLElement {
  const d = v.details;
  const fetchBtn = (label: string, refresh: boolean) => {
    const b = h(
      "button",
      {
        type: "button",
        class: "small",
        onclick: async () => {
          b.disabled = true;
          b.textContent = "Fetching…";
          const r = await ctx.run(
            ctx.call("get_listing_details", {
              listingId: v.listing.id,
              ...(refresh ? { refresh: true } : {}),
            }),
          );
          if (r?.error) toast(r.error, { kind: "error" });
          await reload();
        },
      },
      label,
    );
    return b;
  };
  if (!d)
    return section(
      "Details and photos",
      h("p", { class: "muted" }, "Not fetched yet."),
      fetchBtn("Fetch details and photos", false),
    );
  return section(
    "Details and photos",
    d.postedAt && h("p", { class: "muted small" }, `Posted ${ago(d.postedAt)}`),
    d.photos.length > 0 &&
      h(
        "div",
        { class: "photos" },
        d.photos.slice(0, 12).map((u) => {
          const src = proxied(u);
          return src && extLink(u, h("img", { src, alt: "", loading: "lazy" }));
        }),
      ),
    d.description && h("p", { class: "description" }, d.description),
    h("p", { class: "muted small" }, `Fetched ${ago(d.fetchedAt)} `, fetchBtn("Refresh", true)),
  );
}

export interface Drawer {
  el: HTMLElement;
  open(listingId: number, opts?: { searchId?: number }): void;
  toggle(listingId: number, opts?: { searchId?: number }): void;
  close(): void;
  refresh(): Promise<void>;
  currentId(): number | null;
}

export function createDrawer(ctx: Ctx, onChange: () => void): Drawer {
  const el = h("aside", { class: "drawer", hidden: true, "aria-label": "Listing details" });
  let current: number | null = null;
  let seq = 0;

  async function load() {
    if (current === null) return;
    const id = current;
    const mine = ++seq;
    try {
      const v = await ctx.call("get_listing", { listingId: id });
      if (mine !== seq || current !== id) return;
      draw(v);
    } catch (err) {
      if (mine === seq)
        fill(
          el,
          closeBtn(),
          h("p", { class: "error" }, err instanceof Error ? err.message : String(err)),
        );
    }
  }

  const closeBtn = () =>
    h(
      "button",
      {
        type: "button",
        class: "icon drawer-close",
        "aria-label": "Close",
        onclick: () => api.close(),
      },
      "✕",
    );

  function draw(v: ListingView) {
    const L = v.listing;
    const l = {
      listingId: L.id,
      price: v.price.current,
      verdict: v.mark?.verdict ?? null,
      tooMuch: !!v.mark?.tooMuchAt,
      targetPrice: v.mark?.targetPrice ?? null,
      vote: v.feedback.yours?.vote ?? null,
    };
    const img = proxied(L.imageUrl);
    const target = v.mark?.targetPrice ?? null;
    const met = target !== null && v.price.current !== null && v.price.current <= target;
    const lastCheck = v.availability.checks.at(-1);
    const targetInput = h("input", {
      type: "number",
      min: "0",
      step: "any",
      value: target === null ? "" : String(target),
      placeholder: "e.g. 250",
    });
    fill(
      el,
      closeBtn(),
      h(
        "header",
        { class: "drawer-head" },
        img && h("img", { src: img, alt: "", class: "drawer-photo" }),
        h("h2", null, L.title),
        h(
          "p",
          { class: "muted" },
          [
            sourceLabel(L.source),
            L.location,
            distanceText({ distanceMiles: L.distanceMiles, distanceUnknown: L.distanceUnknown }),
            L.condition,
          ]
            .filter(Boolean)
            .join(" · "),
          ` · first seen ${ago(L.firstSeenAt)}, last seen ${ago(L.lastSeenAt)} · listing ${idText(L.id)}`,
        ),
        h(
          "p",
          { class: "drawer-price" },
          money(v.price.current),
          isAuctionOnly(v)
            ? h("span", { class: "tag tag-bid" }, " current bid")
            : v.price.dropOverall &&
                v.price.first !== null &&
                h("span", { class: "tag tag-drop" }, ` was ${money(v.price.first)}`),
        ),
        v.buying &&
          h(
            "div",
            { class: "badges" },
            buyingBadges(v).map((b) =>
              h("span", { class: ["badge", `badge-${b.kind}`], title: b.title }, b.text),
            ),
          ),
        v.buying?.formats.includes("auction") &&
          v.buying.currentBid !== null &&
          !isAuctionOnly(v) &&
          h(
            "p",
            { class: "muted small" },
            `Buy It Now at ${money(v.price.current)}, or bid: the current bid is ${money(v.buying.currentBid)}.`,
          ),
        extLink(L.url, "Open listing ↗"),
      ),
      h(
        "div",
        { class: "toolbar drawer-actions" },
        h(
          "button",
          {
            type: "button",
            class: ["small", l.verdict === "saved" && "on"],
            onclick: () => act.setVerdict(ctx, l, "saved"),
          },
          l.verdict === "saved" ? "★ Saved" : "★ Save",
        ),
        h(
          "button",
          {
            type: "button",
            class: ["small", l.verdict === "passed" && "on"],
            onclick: () => act.setVerdict(ctx, l, "passed"),
          },
          l.verdict === "passed" ? "⊘ Passed" : "⊘ Pass",
        ),
        h(
          "button",
          {
            type: "button",
            class: ["small", l.verdict === "bought" && "on"],
            onclick: () => act.setVerdict(ctx, l, "bought"),
          },
          l.verdict === "bought" ? "✓ Bought" : "Bought it",
        ),
        h(
          "button",
          { type: "button", class: "small", onclick: () => act.wantThisKind(ctx, L.id) },
          "Want this kind",
        ),
        h(
          "button",
          { type: "button", class: "small", onclick: () => act.addToComparison(ctx, [L.id]) },
          "Compare…",
        ),
      ),
      section(
        "Price target",
        h(
          "p",
          null,
          target === null
            ? "No target."
            : met
              ? h("span", { class: "good" }, `At or under your ${money(target)}.`)
              : `Your target: ${money(target)}.`,
          l.tooMuch && h("span", { class: "badge badge-toomuch" }, "too much"),
        ),
        h(
          "form",
          {
            class: "inline-form",
            onsubmit: async (e: Event) => {
              e.preventDefault();
              const t = parseMoney(targetInput.value);
              if (t instanceof Error) return toast(t.message, { kind: "error" });
              if (
                await ctx.run(
                  ctx.call("mark_listing", { listingId: L.id, targetPrice: t }),
                  t === null ? "Target cleared." : "Target saved.",
                )
              )
                ctx.changed();
            },
          },
          targetInput,
          h("button", { type: "submit", class: "small" }, "Set target"),
          h(
            "button",
            { type: "button", class: "small", onclick: () => act.tooMuch(ctx, l) },
            l.tooMuch ? "Too much…" : "$ Too much…",
          ),
        ),
      ),
      pricingPanel(ctx, v, load),
      feedbackSection(ctx, v, l),
      section(
        "Availability",
        h(
          "p",
          null,
          v.availability.gone
            ? h("span", { class: "badge badge-gone" }, goneText(v.buying).toLowerCase())
            : h("span", { class: "badge badge-up" }, "still up"),
          lastCheck
            ? h("span", { class: "muted" }, ` · checked ${ago(lastCheck.checkedAt)}`)
            : h("span", { class: "muted" }, " · not checked yet"),
        ),
        v.availability.checks.length > 0 &&
          h(
            "details",
            null,
            h("summary", null, `Checks (${v.availability.checks.length})`),
            h(
              "ul",
              { class: "small" },
              [...v.availability.checks]
                .reverse()
                .map((c) =>
                  h(
                    "li",
                    null,
                    `${ago(c.checkedAt)}: ${c.result} (${c.method})${c.detail ? ` · ${c.detail}` : ""}`,
                  ),
                ),
            ),
          ),
      ),
      section(
        "Price history",
        h("p", null, historySummary(v.price.history)),
        h(
          "ul",
          { class: "history" },
          [...v.price.history]
            .reverse()
            .map((x) =>
              h(
                "li",
                null,
                h("span", null, money(x.price)),
                h("span", { class: "muted" }, ` · ${ago(x.at)}`),
              ),
            ),
        ),
      ),
      notesSection(ctx, v),
      classificationSection(ctx, v),
      v.signals.length > 0 &&
        section(
          "Condition signals",
          h(
            "ul",
            null,
            v.signals.map((s) => h("li", null, s)),
          ),
        ),
      section(
        "Want matches",
        v.wantMatches.length === 0
          ? h("p", { class: "muted" }, "None of your wants.")
          : h(
              "ul",
              null,
              v.wantMatches.map((m) =>
                h(
                  "li",
                  null,
                  h("a", { href: `#/want/${m.wantId}` }, m.name),
                  " ",
                  h("span", { class: ["badge", `level-${m.level}`] }, m.level),
                  m.reasons.length > 0 &&
                    h("span", { class: "muted" }, ` · ${m.reasons.join("; ")}`),
                ),
              ),
            ),
      ),
      detailsSection(ctx, v, load),
    );
  }

  const api: Drawer = {
    el,
    open(listingId) {
      current = listingId;
      el.hidden = false;
      document.body.classList.add("drawer-open");
      fill(el, closeBtn(), h("p", { class: "muted" }, "Loading…"));
      onChange();
      void load();
    },
    toggle(listingId, opts) {
      if (current === listingId && !el.hidden) api.close();
      else api.open(listingId, opts);
    },
    close() {
      current = null;
      seq++;
      el.hidden = true;
      document.body.classList.remove("drawer-open");
      onChange();
    },
    refresh: load,
    currentId: () => (el.hidden ? null : current),
  };
  return api;
}
