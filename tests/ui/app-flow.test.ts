// SPDX-License-Identifier: AGPL-3.0-or-later
// The web UI against the real app, in one process: the page's boot data, the REST adapter and the
// operations, with fake marketplaces. Each test drives the UI the way a person would.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../../src/app.ts";
import { OPS } from "../../src/ops/registry.ts";
import { addProductByHand } from "../../src/services/catalog.ts";
import { rejectModel } from "../../src/services/catalog-admin.ts";
import { ebay } from "../../src/sources/ebay.ts";
import { must, text, until, useDom } from "../helpers/dom.ts";
import { fakeSource, item, page } from "../helpers/fake-source.ts";
import { type OpsWorld, opsWorld } from "../helpers/ops.ts";
import { makeTempDir } from "../helpers/tmp.ts";

useDom();

let stop: (() => void) | null = null;
afterEach(() => {
  stop?.();
  stop = null;
  document.body.replaceChildren();
});

async function boot(prepare?: (w: OpsWorld) => void, me?: Record<string, unknown>) {
  const w = opsWorld({ sources: [] });
  w.env.sources = [w.facebook];
  w.facebook.script = [
    page(item("a", 300), item("b", 250), item("c", 400, "Garmin Fenix with band")),
  ];
  prepare?.(w);
  const app = createApp({
    version: "test",
    commit: "c",
    sourceUrl: "https://example.org/src",
    trustedHosts: ["127.0.0.1"],
    api: { ops: OPS, env: w.env, caller: () => w.owner },
  });
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) =>
    app.request(String(url), {
      ...init,
      headers: { ...((init?.headers as Record<string, string>) ?? {}), host: "127.0.0.1:8780" },
    })) as typeof fetch;
  const html = await (await app.request("/", { headers: { host: "127.0.0.1:8780" } })).text();
  const json = must(/id="boot">([^<]*)<\/script>/.exec(html)?.[1], "boot data");
  const root = document.createElement("div");
  document.body.appendChild(root);
  history.replaceState(null, "", "/");
  const { start } = await import("../../src/ui/main.ts");
  const data = JSON.parse(json);
  if (me) data.me = { ...data.me, ...me };
  stop = start(root, data);
  return { w, root };
}

const rows = () => [...document.querySelectorAll<HTMLTableRowElement>("tr.row")];
const rowFor = (title: string) =>
  rows().find((r) => text(r.querySelector(".title-line a")) === title);
const button = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => text(b) === label || b.title === label,
  );

async function searchFor(query: string) {
  const form = await until(() => document.querySelector<HTMLFormElement>("form.search-bar"));
  must(form.querySelector<HTMLInputElement>("input[type=search]")).value = query;
  form.requestSubmit();
  await until(() => location.hash.startsWith("#/search/") && rows().length > 0);
}

describe("searching and the results table", () => {
  test("the search bar creates, runs and opens a search; rows show badges, price and score", async () => {
    await boot();
    await searchFor("garmin fenix -band");
    expect(rows().map((r) => text(r.querySelector(".title-line a")))).toEqual(
      expect.arrayContaining(["Garmin Fenix a", "Garmin Fenix b"]),
    );
    expect(rowFor("Garmin Fenix with band")).toBeUndefined();
    const a = must(rowFor("Garmin Fenix a"));
    expect(text(a.querySelector(".badges"))).toContain("new");
    expect(text(a.querySelector(".price"))).toBe("$300");
    expect(text(document.querySelector(".view-head"))).toContain("removed by -/+ filters: 1");
    // The test clock is frozen in the past, so only the wording is checked.
    expect(text(document.querySelector(".view-head"))).toMatch(/refreshed \S+/);
    // The sidebar lists it, with its new count.
    await until(() => text(document.querySelector(".sidebar")).includes("garmin fenix -band"));
    // Ids as the assistant refers to them: the listing's in its row, the search's by its name.
    expect(text(a.querySelector(".id-col"))).toBe(`#${a.dataset.listing}`);
    const id = location.hash.match(/#\/search\/(\d+)/)?.[1];
    expect(text(document.querySelector(".view-head"))).toContain(`Search #${id}`);
    expect(text(document.querySelector(".sidebar"))).toContain(`#${id}`);
  });

  test("a row click opens the drawer; the same row again closes it; Escape closes it too", async () => {
    await boot();
    await searchFor("garmin fenix");
    const a = must(rowFor("Garmin Fenix a"));
    must(a.querySelector<HTMLElement>("td.muted")).click();
    const drawer = must(document.querySelector<HTMLElement>(".drawer"));
    await until(() => !drawer.hidden && text(drawer.querySelector("h2")) === "Garmin Fenix a");
    expect(text(drawer)).toContain("Price history");
    expect(text(drawer)).toContain("still up");
    expect(a.classList.contains("open")).toBe(true);
    must(a.querySelector<HTMLElement>("td.muted")).click();
    await until(() => drawer.hidden);
    must(rowFor("Garmin Fenix b")?.querySelector<HTMLElement>("td.muted")).click();
    await until(() => !drawer.hidden && text(drawer.querySelector("h2")) === "Garmin Fenix b");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await until(() => drawer.hidden);
  });

  test("★ saves (the sidebar counts it); ✕ hides with Undo; Show hidden appears only when there's one", async () => {
    const { w } = await boot();
    await searchFor("garmin fenix");
    expect(text(document.querySelector(".filters"))).not.toContain("Show hidden");
    must(button(must(rowFor("Garmin Fenix a")), "Save")).click();
    await until(() => text(document.querySelector('a[href="#/saved"]')).includes("1"));
    const saved = await w.call<{ total: number }>("get_results", w.owner, { savedOnly: true });
    expect(saved.total).toBe(1);

    must(button(must(rowFor("Garmin Fenix b")), "Hide in this search")).click();
    await until(() => !rowFor("Garmin Fenix b"));
    await until(() => text(document.querySelector(".filters")).includes("Show hidden (1)"));
    const t = await until(() =>
      [...document.querySelectorAll(".toast")].find((x) =>
        text(x).includes("Hidden in this search."),
      ),
    );
    must(button(t, "Undo")).click();
    await until(() => rowFor("Garmin Fenix b"));
  });

  test("refresh runs in place: drops show their amount, and the toast sums up the run", async () => {
    await boot((w) => {
      w.facebook.script.push(
        page(item("a", 250), item("b", 250), item("c", 400, "Garmin Fenix with band")),
      );
    });
    await searchFor("garmin fenix");
    must(button(document, "↻ Refresh")).click();
    await until(() =>
      text(rowFor("Garmin Fenix a")?.querySelector(".badges")).includes("↓ $50 this run"),
    );
    expect(text(rowFor("Garmin Fenix a")?.querySelector(".tag"))).toBe("↓ $50");
    const t = await until(() =>
      [...document.querySelectorAll(".toast")].find((x) => text(x).startsWith("Refreshed:")),
    );
    expect(text(t)).toContain("0 new, 1 drop");
    expect(text(document.querySelector(".filters"))).toContain("Dropped this run (1)");
  });
});

describe("preferences", () => {
  test("Ctrl+S saves; unsaved edits survive a refresh when the window regains focus", async () => {
    const { w } = await boot();
    location.hash = "#/preferences";
    const box = await until(() => document.querySelector<HTMLTextAreaElement>("textarea.prefs"));
    await until(() => text(document.querySelector(".prefs-view")).includes("Not written yet."));
    box.value = "Only sapphire models.";
    box.dispatchEvent(new Event("input"));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true }));
    await until(() => text(document.querySelector(".prefs-view")).includes("Last updated by you"));
    expect((await w.call<{ body: string }>("get_preferences", w.owner)).body).toBe(
      "Only sapphire models.",
    );

    // Your assistant edits it meanwhile; you have unsaved text; the window regains focus.
    await w.call("update_preferences", w.ownerAgent, {
      body: "Only sapphire models. Nothing over $600.",
    });
    box.value = "my draft";
    box.dispatchEvent(new Event("input"));
    box.blur();
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 50));
    expect(box.value).toBe("my draft");
    expect(text(document.querySelector(".prefs-view"))).toContain("Unsaved changes");
  });
});

describe("activity and undo", () => {
  test("a change shows in Activity, and Undo takes it back", async () => {
    const { w } = await boot();
    await searchFor("garmin fenix");
    must(button(must(rowFor("Garmin Fenix a")), "Save")).click();
    await until(() => text(document.querySelector('a[href="#/saved"]')).includes("1"));
    location.hash = "#/activity";
    const row = await until(() =>
      [...document.querySelectorAll("table.activity tr")].find((r) =>
        text(r).includes("Marked a listing"),
      ),
    );
    must(button(row, "Undo")).click();
    await until(() =>
      [...document.querySelectorAll("table.activity tr")].some((r) =>
        text(r).includes("Undid a change"),
      ),
    );
    expect(
      (await w.call<{ total: number }>("get_results", w.owner, { savedOnly: true })).total,
    ).toBe(0);
  });
});

describe("every page renders", () => {
  test("with data in place, no page shows an error", async () => {
    const { w } = await boot();
    await searchFor("garmin fenix");
    const want = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      spec: "garmin fenix",
    });
    const r = await w.call<{ items: { listingId: number }[] }>("get_results", w.owner, {
      searchId: 1,
    });
    const cmp = await w.call<{ id: number }>("create_comparison", w.owner, {
      name: "Fenix options",
      listingIds: r.items.map((i) => i.listingId),
    });
    await w.call("mark_listing", w.owner, { listingId: r.items[0]?.listingId, verdict: "saved" });
    const pages: [string, string][] = [
      ["#/", "What changed"],
      ["#/changes", "What changed"],
      ["#/search/1", "garmin fenix"],
      [`#/want/${want.want.id}`, "garmin fenix"],
      ["#/saved", "★ Saved"],
      [`#/compare/${cmp.id}`, "Fenix options"],
      ["#/preferences", "Preferences"],
      ["#/activity", "Activity"],
      ["#/catalog", "Catalog"],
      ["#/sources", "Sources"],
      ["#/settings", "Settings"],
      ["#/admin", "Admin"],
    ];
    for (const [hash, title] of pages) {
      location.hash = hash;
      await until(() => text(document.querySelector(".view-slot h1")).includes(title));
      // Let its loads settle, then check nothing failed.
      await new Promise((res) => setTimeout(res, 30));
      expect({
        hash,
        errors: [...document.querySelectorAll(".view-slot .error")]
          .map((e) => text(e))
          .filter(Boolean),
      }).toEqual({
        hash,
        errors: [],
      });
    }
    // The want page groups its matches by level.
    location.hash = `#/want/${want.want.id}`;
    await until(() => text(document.querySelector(".want-view")).includes("Matches ("));
    expect(text(document.querySelector(".want-view"))).toContain("Mismatches (");
  });
});

describe("the catalog page", () => {
  test("says what it is; empty, it says how to start; an unknown product offers a lookup", async () => {
    await boot();
    location.hash = "#/catalog";
    await until(() => text(document.querySelector(".view-slot h1")) === "Catalog");
    const view = must(document.querySelector<HTMLElement>(".view-slot .view"));
    await until(() => text(view).includes("No products yet"));
    expect(text(view)).toContain("The specific products Dealscope recognizes in listings");
    // No eBay source here: lookups learn from titles alone, and the page says so.
    expect(text(view.querySelector(".warn-note"))).toContain("eBay isn't set up");
    const find = must(view.querySelector<HTMLInputElement>("input.catalog-find"));
    find.value = "fenix 8";
    find.dispatchEvent(new Event("input"));
    const offer = await until(() => view.querySelector(".lookup-offer"));
    expect(text(offer)).toContain('Dealscope doesn\'t know "fenix 8" yet.');
    expect(button(offer, "Look it up")).toBeDefined();
    // Nothing learned yet and nothing to sort out: no lists to explain.
    expect(text(view)).not.toContain("Recently learned");
    expect(text(view)).not.toContain("Possible mix-ups");
  });

  test("products by line; a product's page shows its part numbers, and the owner renames it", async () => {
    await boot((w) => {
      const at = "2026-12-01T00:00:00.000Z";
      addProductByHand(
        w.db,
        {
          brand: "Milwaukee",
          name: "M18 High Output XC6.0 battery",
          line: "M18",
          partNumber: "48-11-1865",
        },
        at,
      );
      addProductByHand(w.db, { brand: "Acme", name: "Zap 4 drill" }, at);
    });
    location.hash = "#/catalog";
    await until(() => text(document.querySelector(".view-slot h1")) === "Catalog");
    const view = must(document.querySelector<HTMLElement>(".view-slot .view"));
    await until(() => text(view).includes("Products by line"));
    const groups = [...view.querySelectorAll("details.line-group > summary")].map(text);
    // Lines by name; products without a line last.
    expect(groups).toEqual(["Milwaukee M18 · 1 product", "Not in a line · 1 product"]);
    // Search finds a product by its part number, as sellers write it.
    const find = must(view.querySelector<HTMLInputElement>("input.catalog-find"));
    find.value = "48-11-1865";
    find.dispatchEvent(new Event("input"));
    const link = await until(() =>
      [...view.querySelectorAll<HTMLAnchorElement>("ul.model-list a")].find(
        (a) => text(a) === "Milwaukee M18 High Output XC6.0 battery",
      ),
    );
    location.hash = must(link.getAttribute("href"));
    await until(() =>
      text(document.querySelector(".view-slot h1")).startsWith("Milwaukee M18 High Output"),
    );
    const page = must(document.querySelector<HTMLElement>(".view-slot .view"));
    expect(text(page)).toContain("Line: Milwaukee M18");
    expect(text(page)).toContain("48111865");
    must(button(page, "Rename…")).click();
    const form = await until(() => document.querySelector<HTMLFormElement>(".modal"));
    must(form.querySelector<HTMLInputElement>("input[name=name]")).value = "Milwaukee 48-11-1865";
    form.requestSubmit();
    await until(() => text(document.querySelector(".view-slot h1")) === "Milwaukee 48-11-1865");
  });

  test("rejected products are listed for the owner; Restore brings one back", async () => {
    await boot((w) => {
      const at = "2026-12-01T00:00:00.000Z";
      const m = addProductByHand(
        w.db,
        { brand: "Milwaukee", name: "M18 High Output XC6.0 battery" },
        at,
      );
      rejectModel(w.db, w.owner.userId, m.modelId, at);
    });
    location.hash = "#/catalog";
    await until(() => text(document.querySelector(".view-slot h1")) === "Catalog");
    const view = must(document.querySelector<HTMLElement>(".view-slot .view"));
    await until(() => text(view).includes("Rejected (1)"));
    expect(text(view)).toContain("No products yet");
    must(button(view, "Restore")).click();
    await until(() => text(view).includes("Dealscope knows 1 product"));
    expect(text(view)).not.toContain("Rejected (");
    must(button(view, "Re-check all listings")).click();
    await until(() => text(document.querySelector(".toasts")).includes("Re-checked"));
  });

  test("a product can be deleted for good, after confirming", async () => {
    const { w } = await boot((w) => {
      const at = "2026-12-01T00:00:00.000Z";
      const m = addProductByHand(
        w.db,
        { brand: "Milwaukee", name: "M18 High Output XC6.0 battery" },
        at,
      );
      rejectModel(w.db, w.owner.userId, m.modelId, at);
    });
    location.hash = "#/catalog";
    await until(() => text(document.querySelector(".view-slot h1")) === "Catalog");
    const view = must(document.querySelector<HTMLElement>(".view-slot .view"));
    await until(() => text(view).includes("Rejected (1)"));
    must(button(view, "Delete…")).click();
    const confirm = await until(() =>
      [...document.querySelectorAll<HTMLButtonElement>(".modal button")].find(
        (b) => text(b) === "Delete",
      ),
    );
    expect(text(document.querySelector(".modal"))).toContain("can't be undone");
    confirm.click();
    await until(() => !text(view).includes("Rejected ("));
    expect(w.db.query("SELECT COUNT(*) AS n FROM catalog_models").get()).toEqual({ n: 0 });
  });

  test("a lookup link from a search fills the box and offers the lookup at once", async () => {
    await boot();
    location.hash = "#/catalog?lookup=sony%20a7%20iv";
    const offer = await until(() => document.querySelector(".view-slot .lookup-offer"));
    expect(text(offer)).toContain('Dealscope doesn\'t know "sony a7 iv" yet.');
    expect(must(document.querySelector<HTMLInputElement>("input.catalog-find")).value).toBe(
      "sony a7 iv",
    );
  });
});

describe("the text filter", () => {
  test("keeps the focus while you type and pause, and filters the rows in place", async () => {
    await boot();
    await searchFor("garmin fenix");
    const box = must(document.querySelector<HTMLInputElement>("input.text-filter"));
    box.focus();
    box.value = "band";
    box.dispatchEvent(new Event("input"));
    await until(() => rows().length === 1);
    await new Promise((r) => setTimeout(r, 250));
    expect(document.activeElement).toBe(box);
    expect(must(document.querySelector<HTMLInputElement>("input.text-filter"))).toBe(box);
    expect(text(rows()[0]?.querySelector(".title-line a"))).toBe("Garmin Fenix with band");
    box.value = "fenix b";
    box.dispatchEvent(new Event("input"));
    await until(() => text(rows()[0]?.querySelector(".title-line a")) === "Garmin Fenix b");
    expect(document.activeElement).toBe(box);
    // Filters are remembered per search for the session: leave none for the next test's search.
    box.value = "";
    box.dispatchEvent(new Event("input"));
    await until(() => rows().length === 3);
  });
});

describe("eBay among the results", () => {
  test("an auction shows its format in the row and in the details panel", async () => {
    await boot((w) => {
      const eb = fakeSource("ebay");
      eb.settings = ebay.settings as unknown as typeof eb.settings;
      eb.script = [
        page({
          ...item("e1", 60, "Garmin Fenix 8 47mm auction"),
          raw: {
            buyingOptions: ["AUCTION", "BEST_OFFER"],
            currentBidPrice: { value: "60.00", currency: "USD" },
            bidCount: 3,
          },
        }),
      ];
      w.env.sources = [...w.env.sources, eb];
    });
    await searchFor("garmin fenix");
    const row = await until(() => rowFor("Garmin Fenix 8 47mm auction"));
    // One table: the eBay row sits with the others.
    expect(row.closest("table")).toBe(must(rowFor("Garmin Fenix a")).closest("table"));
    expect(text(row.querySelector(".badges"))).toContain("Auction · 3 bids");
    expect(text(row.querySelector(".badges"))).toContain("Best Offer");
    expect(text(row.querySelector(".price"))).toContain("current bid");
    // "Auctions ending soon" shows only auctions.
    const toggle = must(
      [...document.querySelectorAll<HTMLLabelElement>(".filters label")].find((l) =>
        text(l).startsWith("Auctions ending soon (1)"),
      ),
    );
    must(toggle.querySelector("input")).click();
    await until(() => rows().length === 1);
    expect(text(rows()[0]?.querySelector(".title-line a"))).toBe("Garmin Fenix 8 47mm auction");
    must(
      [...document.querySelectorAll<HTMLLabelElement>(".filters label")]
        .find((l) => text(l).startsWith("Auctions ending soon"))
        ?.querySelector("input"),
    ).click();
    await until(() => rows().length > 1);
    // Sources: untick Facebook to see only eBay, then tick it again.
    const sourceBox = (name: string) =>
      must(
        [...document.querySelectorAll<HTMLLabelElement>(".source-filter label")]
          .find((l) => text(l).startsWith(name))
          ?.querySelector<HTMLInputElement>("input"),
      );
    expect([...document.querySelectorAll(".source-filter label")].map((l) => text(l))).toEqual([
      "Facebook (3)",
      "eBay (1)",
    ]);
    sourceBox("Facebook").click();
    await until(() => rows().length === 1);
    expect(text(rows()[0]?.querySelector(".title-line a"))).toBe("Garmin Fenix 8 47mm auction");
    sourceBox("Facebook").click();
    await until(() => rows().length > 1);
    must(
      must(rowFor("Garmin Fenix 8 47mm auction")).querySelector<HTMLElement>("td.muted"),
    ).click();
    const drawer = must(document.querySelector<HTMLElement>(".drawer"));
    await until(
      () => !drawer.hidden && text(drawer.querySelector("h2")) === "Garmin Fenix 8 47mm auction",
    );
    await until(() => text(drawer).includes("Auction · 3 bids"));
    expect(text(drawer.querySelector(".drawer-price"))).toContain("current bid");
    expect(text(drawer)).toContain("Best Offer");
  });
});

describe("wrong product for a search", () => {
  test("ticked alone, it lights 👎 in this search without feedback; 👎 again takes it back", async () => {
    const { w } = await boot();
    await searchFor("garmin fenix");
    const thumbsDown = () =>
      must(
        rowFor("Garmin Fenix a")?.querySelector<HTMLButtonElement>(
          'button[aria-label^="Not for me"], button[aria-label^="Wrong product"]',
        ),
      );
    thumbsDown().click();
    const form = await until(() => document.querySelector<HTMLFormElement>(".modal"));
    expect(text(form)).toContain("Wrong product for this search");
    must(form.querySelector<HTMLInputElement>('input[value="wrong_here"]')).checked = true;
    form.requestSubmit();
    await until(() => thumbsDown().getAttribute("aria-pressed") === "true");
    expect(thumbsDown().title).toContain("Wrong product for this search");
    expect(w.db.query("SELECT COUNT(*) AS n FROM search_wrong_products").get()).toEqual({ n: 1 });
    expect(w.db.query("SELECT COUNT(*) AS n FROM feedback").get()).toEqual({ n: 0 });
    thumbsDown().click();
    await until(() => thumbsDown().getAttribute("aria-pressed") === "false");
    expect(w.db.query("SELECT COUNT(*) AS n FROM search_wrong_products").get()).toEqual({ n: 0 });
  });
});

describe("adding a listing's product to the catalog", () => {
  const openRow = async (title: string) => {
    must(rowFor(title)?.querySelector<HTMLElement>("td.muted")).click();
    const drawer = must(document.querySelector<HTMLElement>(".drawer"));
    await until(() => !drawer.hidden && text(drawer.querySelector("h2")) === title);
    return drawer;
  };

  test("looked up straight away; recognised afterwards, nothing more to ask", async () => {
    const { w } = await boot((w) => {
      w.facebook.script = [
        page(
          item("x", 500, "Garmin Fenix 8 47mm AMOLED, like new"),
          item("y1", 520, "Garmin Fenix 8 47mm"),
          item("y2", 530, "Garmin Fenix 8 47mm watch"),
          item("y3", 540, "Garmin Fenix 8 47mm black"),
          item("y4", 550, "Garmin Fenix 8 47mm with charger"),
        ),
      ];
    });
    await searchFor("garmin fenix 8");
    const drawer = await openRow("Garmin Fenix 8 47mm AMOLED, like new");
    must(await until(() => button(drawer, "Add this product to the catalog…"))).click();
    // No questions first; five titles name it, so the lookup learns it and recognises this one.
    await until(() =>
      text(document.querySelector(".toasts")).includes("Dealscope now recognises this as"),
    );
    expect(document.querySelector(".modal")).toBeNull();
    const listingId = must(
      w.db
        .query<{ id: number }, [string]>("SELECT id FROM listings WHERE title = ?")
        .get("Garmin Fenix 8 47mm AMOLED, like new"),
    ).id;
    const view = await w.call<{ classification: { modelName: string | null } }>(
      "get_listing",
      w.owner,
      { listingId },
    );
    expect(view.classification.modelName).toBe("Garmin Fenix 8 47mm");
  });

  test("when it can't learn the product, it asks; a new product is added and claimed", async () => {
    const { w } = await boot((w) => {
      w.facebook.script = [page(item("x", 500, "Garmin Fenix 8 47mm AMOLED, like new"))];
    });
    await searchFor("garmin fenix 8");
    const drawer = await openRow("Garmin Fenix 8 47mm AMOLED, like new");
    must(await until(() => button(drawer, "Add this product to the catalog…"))).click();
    const form = await until(() => document.querySelector<HTMLFormElement>(".modal"));
    expect(text(form)).toContain("Which product is this?");
    expect(text(form)).toContain("needs at least 5 that use the name");
    expect(must(form.querySelector<HTMLSelectElement>("select[name=choice]")).value).toBe("new");
    expect(must(form.querySelector<HTMLInputElement>("input[name=brand]")).value).toBe("Garmin");
    expect(must(form.querySelector<HTMLInputElement>("input[name=name]")).value).toBe(
      "Fenix 8 47mm",
    );
    form.requestSubmit();
    await until(
      () =>
        text(drawer).includes("Garmin Fenix 8") &&
        !button(drawer, "Add this product to the catalog…"),
    );
    const model = await w.call<{ key: string } | null>("find_product", w.owner, {
      brand: "Garmin",
      name: "Fenix 8 47mm",
    });
    expect(model?.key).toBe("name:garmin|fenix 8 47mm");
  });
});

describe("the admin page's server log", () => {
  test("shows the end of the log, newest at the bottom, and filters it", async () => {
    await boot((w) => {
      const dir = makeTempDir("ui-log");
      const file = join(dir, "dealscope.log");
      writeFileSync(
        file,
        [
          "2026-12-22T10:00:01.000Z INFO listening on http://127.0.0.1:8780",
          '2026-12-22T10:00:02.000Z WARN facebook failed a test {"detail":{"code":1675004}}',
          "",
        ].join("\n"),
      );
      w.env.logFile = file;
    });
    location.hash = "#/admin";
    const box = await until(() => document.querySelector<HTMLElement>("pre.log-window"));
    await until(() => text(box).includes("facebook failed a test"));
    const lines = [...box.querySelectorAll("div")];
    expect(lines.map((l) => l.className)).toEqual(["log-info", "log-warn"]);
    expect(text(lines[1])).toContain('{"detail":{"code":1675004}}');
    const pick = must(
      document.querySelector<HTMLSelectElement>('select[aria-label="Which lines"]'),
    );
    pick.value = "error";
    pick.dispatchEvent(new Event("change"));
    await until(() => text(box) === "No lines match.");
  });
});

describe("signing out", () => {
  const signOutButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".sidebar button")].find(
      (b) => text(b) === "Sign out",
    );

  test("on this computer before sign-in is set up, there's nothing to sign out of", async () => {
    await boot();
    await until(() => document.querySelector(".sidebar .pages"));
    expect(signOutButton()).toBeUndefined();
  });

  test("signed in, the sidebar's Sign out ends the session", async () => {
    await boot(undefined, { local: false, signInEnabled: true, username: "sam" });
    const b = await until(signOutButton);
    expect(b.title).toBe("Signed in as sam");
    const posted: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") posted.push(String(url));
      return real(url, init);
    }) as typeof fetch;
    b.click();
    await until(() => posted.includes("/auth/signout"));
  });
});
