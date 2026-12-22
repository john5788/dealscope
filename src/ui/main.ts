// SPDX-License-Identifier: AGPL-3.0-or-later
// The web UI's entry (design §13): the page layout, hash routes, the drawer, and keeping things
// current: refresh when the window regains focus (your assistant may have changed things) unless you're
// editing, re-poll the sidebar every 15 s, and Escape closes the drawer.
import { ApiError, createClient, type Routes } from "./api.ts";
import { type Ctx, type Me, runWithToast, type View } from "./context.ts";
import { fill, h, toast } from "./dom.ts";
import { accountView } from "./views/account.ts";
import { activityView } from "./views/activity.ts";
import { adminView } from "./views/admin.ts";
import { catalogView, modelView } from "./views/catalog.ts";
import { changesView } from "./views/changes.ts";
import { compareView } from "./views/compare.ts";
import { createDrawer } from "./views/listing-drawer.ts";
import { preferencesView } from "./views/preferences.ts";
import { savedView } from "./views/saved.ts";
import { searchView } from "./views/search.ts";
import { searchBar } from "./views/search-bar.ts";
import { settingsView } from "./views/settings.ts";
import { loadSidebar, renderSidebar } from "./views/sidebar.ts";
import { authorizePage, invitePage, resetPage, signInPage } from "./views/signin.ts";
import { sourcesView } from "./views/sources.ts";
import { wantView } from "./views/want.ts";

interface Boot {
  version: string;
  sourceUrl: string;
  me: Me | null;
  ops: Routes;
}

type Route = [RegExp, (ctx: Ctx, m: RegExpMatchArray) => View];

export const ROUTES: Route[] = [
  [/^#\/search\/(\d+)$/, (c, m) => searchView(c, Number(m[1]))],
  [/^#\/want\/(\d+)$/, (c, m) => wantView(c, Number(m[1]))],
  [/^#\/saved$/, (c) => savedView(c)],
  [/^#\/compare\/(\d+)$/, (c, m) => compareView(c, Number(m[1]))],
  [/^#\/preferences$/, (c) => preferencesView(c)],
  [/^#\/activity$/, (c) => activityView(c)],
  [/^#\/sources$/, (c) => sourcesView(c)],
  [/^#\/settings$/, (c) => settingsView(c)],
  [/^#\/catalog\/(\d+)$/, (c, m) => modelView(c, Number(m[1]))],
  [
    /^#\/catalog(?:\?lookup=(.*))?$/,
    (c, m) => catalogView(c, m[1] ? decodeURIComponent(m[1]) : ""),
  ],
  [/^#\/admin$/, (c) => adminView(c)],
  [/^#\/account$/, (c) => accountView(c)],
  [
    /^#\/authorize\?(.*)$/,
    (c, m) => ({ el: authorizePage(m[1] ?? "", { username: c.me.username ?? "you" }) }),
  ],
  [/^#\/invite\/([A-Za-z0-9_-]+)$/, (_c, m) => ({ el: invitePage(m[1] ?? "") })],
  [/^#\/reset\/([A-Za-z0-9_-]+)$/, (_c, m) => ({ el: resetPage(m[1] ?? "") })],
  [/^(?:#\/changes|#\/?|)$/, (c) => changesView(c)],
];

export function matchRoute(hash: string): { route: Route; m: RegExpMatchArray } | null {
  for (const route of ROUTES) {
    const m = hash.match(route[0]);
    if (m) return { route, m };
  }
  return null;
}

/** Whether you're typing somewhere a refresh would disturb. */
function editing(): boolean {
  const a = document.activeElement;
  return !!a && a !== document.body && a.matches("input, textarea, select, [contenteditable]");
}

/** Start the UI in `root`; the returned function stops it (its listeners and timer). */
export function start(root: HTMLElement, boot: Boot): () => void {
  if (!boot.me) {
    // Not signed in: an invite or reset link, or the sign-in page. Anything else the person was
    // headed to (an OAuth consent screen, say) stays in the address and opens after sign-in.
    const show = () => {
      const hash = location.hash;
      const invite = /^#\/invite\/([A-Za-z0-9_-]+)$/.exec(hash);
      const reset = /^#\/reset\/([A-Za-z0-9_-]+)$/.exec(hash);
      fill(
        root,
        invite ? invitePage(invite[1] ?? "") : reset ? resetPage(reset[1] ?? "") : signInPage(),
      );
    };
    show();
    window.addEventListener("hashchange", show);
    return () => window.removeEventListener("hashchange", show);
  }
  const me = boot.me;
  const call = createClient(boot.ops);
  const sidebar = h("nav", { class: "sidebar", "aria-label": "Searches and pages" });
  const viewSlot = h("section", { class: "view-slot" });
  let view: View | null = null;
  let route = location.hash || "#/";

  const markOpenRow = () => {
    const id = drawer.currentId();
    for (const tr of document.querySelectorAll<HTMLElement>("tr.row")) {
      tr.classList.toggle("open", id !== null && tr.dataset.listing === String(id));
    }
  };

  const refreshSidebar = async () => {
    try {
      renderSidebar(ctx, sidebar, await loadSidebar(ctx), route);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) location.reload();
    }
  };

  const ctx: Ctx = {
    call,
    me,
    owner: me.role === "owner",
    toggleListing: (id, opts) => drawer.toggle(id, opts),
    openListing: (id, opts) => drawer.open(id, opts),
    closeDrawer: () => drawer.close(),
    openListingId: () => drawer.currentId(),
    changed(opts = {}) {
      void refreshSidebar();
      if (drawer.currentId() !== null) void drawer.refresh();
      if (opts.view !== false) void view?.refresh?.();
    },
    go(hash) {
      if (location.hash === hash) void render();
      else location.hash = hash;
    },
    run: runWithToast,
  };
  const drawer = createDrawer(ctx, markOpenRow);

  async function render() {
    route = location.hash || "#/";
    const hit = matchRoute(route);
    if (!hit) {
      fill(
        viewSlot,
        h("p", { class: "empty" }, "Nothing here. ", h("a", { href: "#/" }, "Go home")),
      );
      return;
    }
    view = hit.route[1](ctx, hit.m);
    fill(viewSlot, view.el);
    window.scrollTo?.(0, 0);
    await refreshSidebar();
  }

  const main = h("main", { class: "main" }, searchBar(ctx), viewSlot);
  // The page's footer goes under the main column, not under the whole layout, where it would
  // push the sticky sidebar up at the bottom of the page.
  const footer = document.querySelector("body > footer.footer");
  if (footer) main.append(footer);
  fill(root, h("div", { class: "layout" }, sidebar, main, drawer.el));

  const onHash = () => void render();
  const onFocus = () => {
    if (editing() || view?.busy?.()) return;
    void refreshSidebar();
    void view?.refresh?.();
    if (drawer.currentId() !== null) void drawer.refresh();
  };
  const onKey = (e: KeyboardEvent) => {
    if (
      e.key === "Escape" &&
      drawer.currentId() !== null &&
      !document.querySelector(".modal-backdrop")
    )
      drawer.close();
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    const err = e.reason;
    toast(err instanceof Error ? err.message : String(err), { kind: "error" });
  };
  window.addEventListener("hashchange", onHash);
  window.addEventListener("focus", onFocus);
  document.addEventListener("keydown", onKey);
  window.addEventListener("unhandledrejection", onRejection);
  const poll = setInterval(() => {
    if (document.visibilityState === "visible") void refreshSidebar();
  }, 15000);
  void render();
  return () => {
    window.removeEventListener("hashchange", onHash);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("keydown", onKey);
    window.removeEventListener("unhandledrejection", onRejection);
    clearInterval(poll);
    if (footer) document.body.append(footer);
  };
}

const root = typeof document !== "undefined" ? document.getElementById("app") : null;
const bootEl = typeof document !== "undefined" ? document.getElementById("boot") : null;
if (root && bootEl?.textContent) start(root, JSON.parse(bootEl.textContent) as Boot);
