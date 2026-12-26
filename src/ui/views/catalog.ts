// SPDX-License-Identifier: AGPL-3.0-or-later
// The catalog (design §13): the specific products Dealscope recognizes, grouped into product lines,
// in plain words for someone new to it. One box finds a product by name or part number and, when
// it's missing, offers to look it up on eBay now. Everyone sees what was learned recently; the
// owner also gets Reject, Merge, Split, Rename, Move to another line, and the mix-ups report. A
// product's page carries its part numbers, barcodes, names, listings and market info.
import type { OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { ask, confirmBox, fill, h, toast } from "../dom.ts";
import { idText } from "../format.ts";
import { marketPanel } from "./market.ts";

type Model = OpOutput<"search_catalog">["items"][number];

/** Delete a product for good, after asking (owner); true once it's gone. */
async function deleteProduct(ctx: Ctx, m: { id: number; displayName: string }): Promise<boolean> {
  if (
    !(await confirmBox(
      `Delete ${m.displayName} for good? Its names and part numbers are forgotten, listings filed under it are re-checked, and claims that listings are it are withdrawn. A later lookup may learn it again. This can't be undone.`,
      "Delete",
      true,
    ))
  )
    return false;
  const r = await ctx.run(ctx.call("delete_model", { modelId: m.id }));
  if (!r) return false;
  toast(
    `Deleted ${r.displayName}. ${r.rechecked} ${r.rechecked === 1 ? "listing" : "listings"} re-checked.`,
  );
  return true;
}

/** A product's status as people read it: provisional products are still being learned. */
const STATUS_WORDS: Record<Model["status"], { label: string; means: string }> = {
  provisional: {
    label: "Still learning",
    means: "Seen in only a few listings so far, so wants treat its matches as likely, not certain.",
  },
  established: {
    label: "Confirmed",
    means: "Seen in enough listings over time to be sure it's a real product.",
  },
  rejected: { label: "Rejected", means: "Listings are no longer sorted into it." },
};

function statusBadge(status: Model["status"]) {
  const w = STATUS_WORDS[status];
  return h("span", { class: ["badge", `status-${status}`], title: w.means }, w.label);
}

type Row = Pick<Model, "id" | "displayName" | "status" | "mergedInto" | "key"> & {
  listings?: number;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One product in a list. Its internal key is for the owner, who merges and splits by it. */
function modelRow(ctx: Ctx, m: Row, extra?: HTMLElement | false) {
  return h(
    "li",
    null,
    h("a", { href: `#/catalog/${m.id}` }, m.displayName),
    h("span", { class: "muted small" }, ` ${idText(m.id)}`),
    " ",
    statusBadge(m.status),
    m.listings !== undefined &&
      h("span", { class: "muted small" }, ` ${plural(m.listings, "listing")}`),
    m.mergedInto !== null && h("span", { class: "muted small" }, ` merged into #${m.mergedInto}`),
    ctx.owner && h("span", { class: "muted small" }, ` · ${m.key}`),
    extra,
  );
}

/** Products under their line's name, lines by name, products without a line last. */
function byLine(ctx: Ctx, items: readonly Model[], open: boolean) {
  const groups = new Map<string, { name: string; items: Model[] }>();
  for (const m of items) {
    const key = m.line?.key ?? "";
    const g = groups.get(key) ?? { name: m.line?.name ?? "Not in a line", items: [] };
    g.items.push(m);
    groups.set(key, g);
  }
  const sorted = [...groups].sort(
    ([a, x], [b, y]) => Number(a === "") - Number(b === "") || x.name.localeCompare(y.name),
  );
  return sorted.map(([, g]) =>
    h(
      "details",
      { class: "line-group", open },
      h(
        "summary",
        null,
        g.name,
        h("span", { class: "muted small" }, ` · ${plural(g.items.length, "product")}`),
      ),
      h(
        "ul",
        { class: "model-list" },
        g.items.map((m) => modelRow(ctx, m)),
      ),
    ),
  );
}

async function pickModel(ctx: Ctx, title: string): Promise<number | null> {
  const v = await ask({
    title,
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
  if (!v || typeof v.q !== "string" || !v.q.trim()) return null;
  const hits = await ctx.run(ctx.call("search_catalog", { q: v.q.trim(), limit: 20 }));
  if (!hits?.items.length) {
    toast("No product matches.", { kind: "error" });
    return null;
  }
  const pick = await ask({
    title,
    fields: [
      {
        name: "id",
        label: "Product",
        type: "select",
        value: String(hits.items[0]?.id),
        options: hits.items.map((m) => ({
          value: String(m.id),
          label: `${m.displayName}${m.line ? ` · ${m.line.name}` : ""} (${STATUS_WORDS[m.status].label.toLowerCase()})`,
        })),
      },
    ],
    ok: "Choose",
  });
  return pick && typeof pick.id === "string" ? Number(pick.id) : null;
}

export function catalogView(ctx: Ctx, lookupPhrase = ""): View {
  const el = h("div", { class: "view" });
  const summary = h("div");
  const results = h("div");
  const ownerSlot = h("div");
  const q = h("input", {
    type: "search",
    class: "catalog-find",
    placeholder: "Find a product or part number, e.g. fenix 8 or 48-11-1865",
    value: lookupPhrase,
    "aria-label": "Find a product",
  });
  /** Whether eBay can be sampled: without it, lookups learn from listing titles alone. */
  let ebayReady = true;

  async function lookUp(phrase: string, btn: HTMLButtonElement) {
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = ebayReady ? "Looking it up on eBay…" : "Looking it up…";
    const r = await ctx.run(ctx.call("request_catalog_lookup", { phrase }));
    btn.disabled = false;
    btn.textContent = label;
    if (!r) return;
    toast(
      `Looked up "${r.query}" from ${r.sampled} ${r.method === "ebay" ? "eBay listings" : "listing titles"}: ${r.created.length} new products, ${r.established.length} confirmed, ${r.reclassified} listings re-sorted.`,
    );
    await Promise.all([search(), loadSummary(), loadOwner()]);
  }

  /** Under the results: look the typed product up now, whether or not something matched. */
  function lookupOffer(text: string, matched: boolean) {
    const btn = h("button", { type: "button" }, ebayReady ? "Look it up on eBay" : "Look it up");
    btn.addEventListener("click", () => void lookUp(text, btn));
    return h(
      "div",
      { class: "lookup-offer" },
      h(
        "span",
        { class: matched ? "muted" : undefined },
        matched
          ? "Not the one? Dealscope may not know it yet."
          : `Dealscope doesn't know "${text}" yet.`,
      ),
      btn,
    );
  }

  async function search() {
    const text = q.value.trim();
    if (!text) {
      fill(results);
      return;
    }
    const r = await ctx.call("search_catalog", { q: text, limit: 100 });
    fill(
      results,
      r.items.length > 0 && byLine(ctx, r.items, true),
      text.length >= 2 && lookupOffer(text, r.items.length > 0),
    );
  }

  /** Every product by line, or how to get the first ones; and whether eBay is set up. */
  async function loadSummary() {
    const [all, sources] = await Promise.all([
      ctx.call("search_catalog", { limit: 500 }),
      ctx.call("list_sources", {}),
    ]);
    const ebay = sources.sources.find((x) => x.name === "ebay");
    ebayReady = Boolean(ebay?.ownerEnabled && ebay.configured.ok);
    const noEbay =
      !ebayReady &&
      h(
        "p",
        { class: "warn-note" },
        "eBay isn't set up, so Dealscope learns products from listing titles alone, which works noticeably worse. ",
        ctx.owner
          ? "Add your eBay keys to .env (see eBay setup in the README)."
          : "The owner can add eBay keys.",
      );
    fill(
      summary,
      all.total === 0
        ? h(
            "section",
            { class: "panel-open" },
            h("h2", null, "No products yet"),
            h(
              "p",
              null,
              "Run a search, and Dealscope learns the products in its results. Or type a product above and look it up.",
            ),
            noEbay,
          )
        : [
            h(
              "p",
              { class: "muted" },
              `Dealscope knows ${plural(all.total, "product")}. Type a name or a part number to find one, or browse them by line.`,
            ),
            noEbay,
            h("h2", null, "Products by line"),
            byLine(ctx, all.items, false),
          ],
    );
  }

  async function loadOwner() {
    const [fresh, report, rejected] = await Promise.all([
      ctx.call("list_new_models", { limit: 50 }),
      ctx.owner ? ctx.call("catalog_report", {}) : Promise.resolve(null),
      ctx.owner ? ctx.call("list_rejected_models", { limit: 50 }) : Promise.resolve(null),
    ]);
    fill(
      ownerSlot,
      fresh.total > 0 && [
        h("h2", null, `Recently learned (${fresh.total})`),
        h(
          "p",
          { class: "muted small" },
          "Products Dealscope is still learning, newest first, with listings it sorted into them.",
          ctx.owner &&
            " Check they're real products: Reject mistakes, and Merge duplicates into the right one.",
        ),
      ],
      h(
        "ul",
        { class: "model-list" },
        fresh.items.map((m) =>
          h(
            "li",
            null,
            modelRow(
              ctx,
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
                            `Reject ${m.displayName}? Listings are no longer sorted into it.`,
                            "Reject",
                            true,
                          ))
                        )
                          return;
                        if (
                          await ctx.run(
                            ctx.call("reject_model", { modelId: m.id }),
                            "Rejected. Restore it under Rejected below.",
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
                  h(
                    "button",
                    {
                      type: "button",
                      class: "small",
                      onclick: async () => {
                        if (await deleteProduct(ctx, m))
                          await Promise.all([loadSummary(), loadOwner()]);
                      },
                    },
                    "Delete…",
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
        report.overlappingAliases.length + report.ambiguousListings.length > 0 &&
        h(
          "details",
          { class: "panel" },
          h(
            "summary",
            null,
            `Possible mix-ups (${report.overlappingAliases.length + report.ambiguousListings.length})`,
          ),
          h(
            "p",
            { class: "muted small" },
            "Names that point at two products, and listings that could be either. Merge or split the products to sort them out.",
          ),
          h("h3", null, "Names on two products"),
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
          h("h3", null, "Listings that match two products"),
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
      rejected &&
        rejected.total > 0 &&
        h(
          "details",
          { class: "panel" },
          h("summary", null, `Rejected (${rejected.total})`),
          h(
            "p",
            { class: "muted small" },
            "Products you rejected. Listings aren't sorted into them, and lookups don't learn them again. Restore one to use it again.",
          ),
          h(
            "ul",
            { class: "model-list" },
            rejected.items.map((m) =>
              h(
                "li",
                null,
                h("span", null, m.displayName),
                h("span", { class: "muted small" }, ` · ${m.key}`),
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
                          await ctx.run(
                            ctx.call("restore_model", { modelId: m.id }),
                            `Restored ${m.displayName}.`,
                          )
                        )
                          await Promise.all([loadSummary(), loadOwner()]);
                      },
                    },
                    "Restore",
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      class: "small",
                      onclick: async () => {
                        if (await deleteProduct(ctx, m)) await loadOwner();
                      },
                    },
                    "Delete…",
                  ),
                ),
              ),
            ),
          ),
        ),
      ctx.owner &&
        h(
          "p",
          { class: "muted small recheck" },
          "Listings sorted under the wrong product? ",
          h(
            "button",
            {
              type: "button",
              class: "small",
              onclick: async (e: Event) => {
                const btn = e.currentTarget as HTMLButtonElement;
                btn.disabled = true;
                const r = await ctx.run(ctx.call("recheck_listings", {}));
                btn.disabled = false;
                if (!r) return;
                toast(`Re-checked ${r.rechecked} listings against the catalog.`);
                await loadOwner();
              },
            },
            "Re-check all listings",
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
      h(
        "p",
        null,
        "The specific products Dealscope recognizes in listings, each one you could buy by its part number: a Milwaukee M18 High Output XC6.0 battery (48-11-1865), a Garmin Fenix 8 51mm AMOLED, a Sony a7 IV body. Products are grouped into lines, such as Milwaukee M18 or Garmin Fenix 8. Dealscope learns them by itself from eBay listings as your searches run, so there's usually nothing to do here.",
      ),
      h(
        "p",
        { class: "muted" },
        "Knowing the product lets Dealscope track it as a want (one product, a few, or a whole line, at your price), group search results by product, and show each product's prices.",
      ),
    ),
    q,
    results,
    summary,
    ownerSlot,
  );
  void loadSummary().catch((err: unknown) =>
    fill(summary, h("p", { class: "error" }, String(err))),
  );
  void loadOwner().catch((err: unknown) =>
    fill(ownerSlot, h("p", { class: "error" }, String(err))),
  );
  if (lookupPhrase) void search();
  return {
    el,
    refresh: () => Promise.all([search(), loadSummary(), loadOwner()]).then(() => undefined),
  };
}

/** Owner tools on a product's page. */
function productTools(ctx: Ctx, m: OpOutput<"get_product">, load: () => Promise<void>) {
  const modelId = m.id;
  const codes = [
    ...m.partNumbers.map((c) => ({ value: c, label: c })),
    ...m.barcodes.map((c) => ({ value: c, label: `${c} (barcode)` })),
  ];
  const button = (label: string, onclick: () => Promise<void>, danger = false) =>
    h("button", { type: "button", class: danger ? "danger" : undefined, onclick }, label);
  return h(
    "div",
    { class: "toolbar" },
    button("Rename…", async () => {
      const v = await ask({
        title: `Rename ${m.displayName}`,
        fields: [{ name: "name", label: "Name", required: true, value: m.displayName }],
        ok: "Rename",
      });
      if (!v || typeof v.name !== "string" || !v.name.trim()) return;
      if (
        await ctx.run(
          ctx.call("rename_product", { modelId, displayName: v.name.trim() }),
          "Renamed (undo from Activity).",
        )
      )
        await load();
    }),
    button("Move to another line…", async () => {
      const v = await ask({
        title: `Move ${m.displayName} to another line`,
        message:
          "Lines group a brand's related products, e.g. Milwaukee M18 or Garmin Fenix 8. Type an existing line's name to join it, or a new name. Leave it empty to take the product out of any line. Wants for a whole line follow the line.",
        fields: [
          {
            name: "line",
            label: "Line",
            value: m.line?.name ?? "",
            placeholder: `e.g. ${m.brand} …`,
          },
        ],
        ok: "Move",
      });
      if (!v || typeof v.line !== "string") return;
      if (
        await ctx.run(
          ctx.call("move_product_line", { modelId, line: v.line.trim() || null }),
          "Moved (undo from Activity).",
        )
      )
        await load();
    }),
    codes.length > 1 &&
      button("Split…", async () => {
        const v = await ask({
          title: `Split ${m.displayName}`,
          message:
            "When some of its part numbers are really another product, such as a kit rather than the body alone, they move to a new product in the same line, and listings are re-sorted. Merge it back to reverse this.",
          fields: [
            {
              name: "codes",
              label: "Part numbers to split off",
              type: "checkboxes",
              options: codes,
            },
            { name: "displayName", label: "New product's name", required: true },
          ],
          ok: "Split",
          danger: true,
        });
        if (!v || !Array.isArray(v.codes) || !v.codes.length || typeof v.displayName !== "string")
          return;
        const r = await ctx.run(
          ctx.call("split_model", {
            modelId,
            codes: v.codes,
            displayName: v.displayName.trim(),
          }),
        );
        if (r) {
          toast(`Split off product #${r.modelId}; ${r.reclassified} listings re-sorted.`);
          ctx.go(`#/catalog/${r.modelId}`);
        }
      }),
    button("Merge into…", async () => {
      const into = await pickModel(ctx, `Merge ${m.displayName} into…`);
      if (
        into !== null &&
        (await ctx.run(
          ctx.call("merge_models", { from: modelId, into }),
          "Merged (undo from Activity).",
        ))
      )
        ctx.go(`#/catalog/${into}`);
    }),
    m.status !== "rejected" &&
      button(
        "Reject",
        async () => {
          if (
            await ctx.run(
              ctx.call("reject_model", { modelId }),
              "Rejected. Restore it from the Catalog page's Rejected list.",
            )
          )
            await load();
        },
        true,
      ),
    button(
      "Delete…",
      async () => {
        if (await deleteProduct(ctx, { id: modelId, displayName: m.displayName }))
          ctx.go("#/catalog");
      },
      true,
    ),
  );
}

export function modelView(ctx: Ctx, modelId: number): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  async function load() {
    const m = await ctx.call("get_product", { modelId });
    const merged = m.resolvesTo !== null && m.resolvesTo !== m.id;
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h(
          "div",
          { class: "title-row" },
          h("h1", null, m.displayName),
          h("span", { class: "muted", title: "The product's id" }, `Product ${idText(m.id)}`),
          statusBadge(m.status),
        ),
        h(
          "p",
          { class: "muted" },
          m.line ? `Line: ${m.line.name}` : "Not in a product line",
          ctx.owner && ` · ${m.key}`,
        ),
        h("p", { class: "muted small" }, STATUS_WORDS[m.status].means),
        merged &&
          h(
            "p",
            null,
            "Merged into ",
            h("a", { href: `#/catalog/${m.resolvesTo}` }, `product #${m.resolvesTo}`),
          ),
        ctx.owner && !merged && productTools(ctx, m, load),
      ),
      h(
        "section",
        null,
        h("h2", null, "Part numbers and barcodes"),
        h(
          "p",
          { class: "muted small" },
          "A listing that shows one of these is this product for sure.",
        ),
        m.partNumbers.length + m.barcodes.length === 0 &&
          h("p", { class: "muted" }, "None known yet."),
        h(
          "div",
          { class: "chips" },
          m.partNumbers.map((c) => h("span", { class: "chip" }, c)),
          m.barcodes.map((c) => h("span", { class: "chip", title: "Barcode (UPC or EAN)" }, c)),
        ),
      ),
      h(
        "section",
        null,
        h("h2", null, "Names sellers use"),
        h(
          "p",
          { class: "muted small" },
          "Words that set it apart from the other products in its line.",
        ),
        m.aliases.length === 0 && h("p", { class: "muted" }, "None yet."),
        h(
          "div",
          { class: "chips" },
          m.aliases.map((a) => h("span", { class: "chip" }, a)),
        ),
      ),
      h(
        "section",
        null,
        h("h2", null, `Listings (${m.listingCount})`),
        m.listings.length === 0 && h("p", { class: "muted" }, "None sorted into it yet."),
        h(
          "ul",
          { class: "small" },
          m.listings.map((l) =>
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
      h(
        "section",
        null,
        h("h2", null, "Market info"),
        marketPanel(ctx, { modelId, line: m.line?.name ?? null }),
      ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load };
}
