// SPDX-License-Identifier: AGPL-3.0-or-later
// The results table (design §13): 72 px thumbnails through the image proxy, title badges, price
// with its drop or rise tag, the score with "was N" and the reasons on hover, the price header
// that cycles its sort, and the row actions. A row click opens the drawer; again closes it.
import type { Ctx } from "../context.ts";
import { extLink, h, proxied } from "../dom.ts";
import {
  badges,
  distanceText,
  idText,
  isAuctionOnly,
  money,
  nextPriceSort,
  priceHeader,
  priceTag,
  type ResultItem,
  type ResultSort,
  scoreParts,
  shippingText,
  sourceLabel,
} from "../format.ts";
import * as act from "./actions.ts";

export interface TableHost {
  ctx: Ctx;
  /** In a search, rows can be hidden there. */
  searchId?: number;
  sort: ResultSort;
  setSort(s: ResultSort): void;
  showScore?: boolean;
  /** Rows picked for a comparison (or hiding several at once). */
  selected: Set<number>;
  onSelection(): void;
}

function iconButton(label: string, title: string, on: boolean, onclick: () => void, cls = "") {
  return h(
    "button",
    {
      type: "button",
      class: ["icon", "row-action", on && "on", cls],
      title,
      "aria-label": title,
      "aria-pressed": on ? "true" : "false",
      onclick: (e: Event) => {
        e.stopPropagation();
        onclick();
      },
    },
    label,
  );
}

export function rowActions(ctx: Ctx, i: ResultItem, searchId?: number): HTMLElement {
  return h(
    "div",
    { class: "row-actions" },
    iconButton("👍", "Good one", i.vote === 1, () => act.thumbsUp(ctx, i)),
    iconButton(
      "👎",
      searchId !== undefined && i.wrongProduct
        ? "Wrong product for this search (click to take back)"
        : "Not for me (with reasons)",
      i.vote === -1 || (searchId !== undefined && i.wrongProduct),
      () => act.thumbsDown(ctx, i, undefined, searchId),
    ),
    iconButton(
      "★",
      i.verdict === "saved" ? "Saved (click to unsave)" : "Save",
      i.verdict === "saved",
      () => act.setVerdict(ctx, i, "saved"),
    ),
    iconButton(
      "⊘",
      i.verdict === "passed" ? "Passed (click to undo)" : "Pass",
      i.verdict === "passed",
      () => act.setVerdict(ctx, i, "passed"),
    ),
    iconButton("$", i.tooMuch ? "Too much (change the target)" : "Too much…", i.tooMuch, () =>
      act.tooMuch(ctx, i),
    ),
    searchId !== undefined &&
      (i.hidden
        ? iconButton("↺", "Unhide in this search", true, () =>
            act.unhide(ctx, searchId, [i.listingId]),
          )
        : iconButton(
            "✕",
            "Hide in this search",
            false,
            () => act.hide(ctx, searchId, [i.listingId]),
            "hide",
          )),
  );
}

function titleCell(i: ResultItem): HTMLElement {
  return h(
    "td",
    { class: "title-cell" },
    h(
      "div",
      { class: "title-line" },
      extLink(i.url, i.title),
      i.noteCount > 0 &&
        h("span", { class: "notes-count", title: `${i.noteCount} notes` }, `💬 ${i.noteCount}`),
    ),
    h(
      "div",
      { class: "badges" },
      badges(i).map((b) =>
        h("span", { class: ["badge", `badge-${b.kind}`], title: b.title }, b.text),
      ),
      i.level && h("span", { class: ["badge", `level-${i.level}`] }, i.level),
      i.model &&
        h(
          "span",
          { class: "badge badge-model", title: "Catalog product, with its id" },
          i.modelId === null ? i.model : `${i.model} ${idText(i.modelId)}`,
        ),
      i.warnings
        .slice(0, 2)
        .map((w) => h("span", { class: "badge badge-warn", title: w }, `⚠ ${w}`)),
    ),
  );
}

export function resultsTable(items: readonly ResultItem[], host: TableHost): HTMLElement {
  const { ctx } = host;
  const open = ctx.openListingId();
  const allSelected = items.length > 0 && items.every((i) => host.selected.has(i.listingId));
  const header = h(
    "tr",
    null,
    h(
      "th",
      { class: "sel" },
      h("input", {
        type: "checkbox",
        "aria-label": "Select all",
        checked: allSelected,
        onchange: (e: Event) => {
          const on = (e.target as HTMLInputElement).checked;
          for (const i of items) {
            if (on) host.selected.add(i.listingId);
            else host.selected.delete(i.listingId);
          }
          host.onSelection();
        },
      }),
    ),
    h("th", { class: "thumb" }, ""),
    h("th", { class: "id-col", title: "The listing's id, as your assistant refers to it" }, "ID"),
    h("th", null, "Listing"),
    h(
      "th",
      { class: "num" },
      h(
        "button",
        {
          type: "button",
          class: ["sort", host.sort !== "score" && "active"],
          title: "Sort: low→high, high→low, biggest drop",
          onclick: () => host.setSort(nextPriceSort(host.sort)),
        },
        priceHeader(host.sort),
      ),
    ),
    h("th", null, "Source"),
    h("th", null, "Location"),
    host.showScore !== false &&
      h(
        "th",
        { class: "num" },
        h(
          "button",
          {
            type: "button",
            class: ["sort", host.sort === "score" && "active"],
            onclick: () => host.setSort("score"),
          },
          "Score",
        ),
      ),
    h("th", { class: "actions-col" }, ""),
  );
  const rows = items.map((i) => {
    // An auction's price is its current bid: say so, rather than tag its rises.
    const tag = isAuctionOnly(i) ? { text: "current bid", kind: "bid" } : priceTag(i);
    const s = scoreParts(i);
    const thumb = proxied(i.imageUrl);
    return h(
      "tr",
      {
        class: [
          "row",
          open === i.listingId && "open",
          i.verdict === "passed" && "passed",
          i.hidden && "hidden-row",
          i.gone && "gone",
          i.tooMuch && !i.targetMet && "too-much",
          i.verdict === "saved" && "saved",
        ],
        "data-listing": i.listingId,
        onclick: (e: Event) => {
          const t = e.target as HTMLElement;
          if (t.closest("a, button, input, select, label")) return;
          ctx.toggleListing(
            i.listingId,
            host.searchId !== undefined ? { searchId: host.searchId } : {},
          );
        },
      },
      h(
        "td",
        { class: "sel" },
        h("input", {
          type: "checkbox",
          "aria-label": "Select",
          checked: host.selected.has(i.listingId),
          onchange: (e: Event) => {
            if ((e.target as HTMLInputElement).checked) host.selected.add(i.listingId);
            else host.selected.delete(i.listingId);
            host.onSelection();
          },
        }),
      ),
      h(
        "td",
        { class: "thumb" },
        thumb
          ? h("img", { src: thumb, alt: "", loading: "lazy", width: 72, height: 72 })
          : h("div", { class: "no-thumb" }, ""),
      ),
      h("td", { class: "id-col muted small" }, idText(i.listingId)),
      titleCell(i),
      h(
        "td",
        { class: "num price" },
        h("div", null, money(i.price)),
        shippingText(i) && h("div", { class: "muted small" }, shippingText(i)),
        tag && h("div", { class: ["tag", `tag-${tag.kind}`] }, tag.text),
      ),
      h("td", null, sourceLabel(i.source)),
      h(
        "td",
        { class: "muted" },
        i.location ?? "",
        distanceText(i) &&
          h(
            "div",
            {
              class: "small",
              title: i.distanceUnknown
                ? "Dealscope can't find this place in its list, so it's kept: check how far it is"
                : "From the search's location, or your home",
            },
            distanceText(i),
          ),
      ),
      host.showScore !== false &&
        h(
          "td",
          { class: "num score", title: s.title || "No reasons recorded" },
          h("div", null, String(s.score)),
          s.was !== null && h("div", { class: "muted was" }, `was ${s.was}`),
        ),
      h("td", { class: "actions-col" }, rowActions(ctx, i, host.searchId)),
    );
  });
  return h(
    "div",
    { class: "table-wrap" },
    h("table", { class: "results" }, h("thead", null, header), h("tbody", null, rows)),
  );
}

/** The bar that appears once rows are selected: compare them, hide them in this search, or say they're no product. */
export function selectionBar(host: TableHost, clear: () => void): HTMLElement | null {
  const n = host.selected.size;
  if (n === 0) return null;
  const ids = [...host.selected];
  return h(
    "div",
    { class: "selection-bar" },
    h("span", null, `${n} selected`),
    h(
      "button",
      {
        type: "button",
        onclick: async () => {
          if (await act.addToComparison(host.ctx, ids)) clear();
        },
      },
      "Compare…",
    ),
    host.searchId !== undefined &&
      h(
        "button",
        {
          type: "button",
          onclick: async () => {
            await act.hide(host.ctx, host.searchId as number, ids);
            clear();
          },
        },
        "Hide selected",
      ),
    h(
      "button",
      {
        type: "button",
        title: "No product in the catalog: an accessory, a part or a manual",
        onclick: async () => {
          if (await act.notAProduct(host.ctx, ids)) clear();
        },
      },
      "Not a product…",
    ),
    h("button", { type: "button", class: "link", onclick: clear }, "Clear"),
  );
}
