// SPDX-License-Identifier: AGPL-3.0-or-later
// Sources (design §13): each marketplace's health, last error, and a "test now" button that runs
// one page of a search and saves nothing.
import type { OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h } from "../dom.ts";
import { ago, sourceLabel, until } from "../format.ts";

type Test = OpOutput<"test_source">;

export function sourcesView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  const results = new Map<string, Test>();

  function testResult(t: Test) {
    return h(
      "div",
      { class: ["test-result", t.status === "ok" ? "good" : "warn"] },
      h("b", null, t.status === "ok" ? `OK: ${t.count} listings` : t.status.replaceAll("_", " ")),
      t.location && h("span", { class: "muted" }, ` · near ${t.location}`),
      t.error && h("div", { class: "error" }, t.error),
      t.sample.length > 0 &&
        h(
          "ul",
          { class: "small" },
          t.sample.map((s) => h("li", null, s)),
        ),
      t.notes.map((n) => h("div", { class: "muted small" }, n)),
    );
  }

  async function load() {
    const { sources } = await ctx.call("list_sources", {});
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h("h1", null, "Sources"),
        h(
          "p",
          { class: "muted" },
          "A test searches one page and saves nothing. A source that's blocked stays blocked until a test succeeds.",
        ),
      ),
      sources.map((s) => {
        const q = h("input", { type: "text", placeholder: "test query (default: a common one)" });
        const btn = h("button", { type: "button" }, "Test now");
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          btn.textContent = "Testing…";
          const r = await ctx.run(
            ctx.call("test_source", {
              source: s.name,
              ...(q.value.trim() ? { query: q.value.trim() } : {}),
            }),
          );
          if (r) results.set(s.name, r);
          await load();
        });
        const hs = s.health;
        const last = results.get(s.name);
        return h(
          "section",
          { class: "source-card" },
          h(
            "h2",
            null,
            sourceLabel(s.name),
            h(
              "span",
              { class: ["badge", `health-${hs?.status ?? "unknown"}`] },
              hs?.status ?? "not used yet",
            ),
            !s.ownerEnabled && h("span", { class: "badge" }, "off (owner)"),
            !s.yours.enabled && h("span", { class: "badge" }, "off for you"),
          ),
          !s.configured.ok && h("p", { class: "warn" }, s.configured.reason ?? "Not configured."),
          hs &&
            h(
              "p",
              { class: "muted small" },
              `Last OK ${ago(hs.lastOkAt)}`,
              hs.lastErrorAt && ` · last error ${ago(hs.lastErrorAt)}`,
              hs.consecutiveFailures > 0 && ` · ${hs.consecutiveFailures} failures in a row`,
            ),
          hs?.lastError && h("p", { class: "error small" }, hs.lastError),
          hs?.scheduledRunsSkip &&
            h(
              "p",
              { class: "warn small" },
              hs.scheduledRunsSkip.until
                ? `Scheduled runs skip it for now; they try it again ${until(hs.scheduledRunsSkip.until)}. Refreshing by hand still tries it.`
                : "Scheduled runs skip it until a test succeeds. Refreshing by hand still tries it.",
            ),
          h("div", { class: "toolbar" }, q, btn),
          last && testResult(last),
        );
      }),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load };
}
