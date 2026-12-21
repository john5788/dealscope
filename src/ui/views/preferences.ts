// SPDX-License-Identifier: AGPL-3.0-or-later
// Preferences (design §13): the free-text note your assistant follows, Ctrl/Cmd+S to save, "last updated
// by your assistant/you", unsaved edits that survive the refresh on window focus, and the assistant's pending
// suggestions with Accept and Dismiss.
import type { OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h } from "../dom.ts";
import { ago } from "../format.ts";

type Prefs = OpOutput<"get_preferences">;
type Suggestions = OpOutput<"list_suggestions">;

export function preferencesView(ctx: Ctx): View {
  const el = h("div", { class: "view prefs-view" });
  const text = h("textarea", {
    class: "prefs",
    rows: 16,
    "aria-label": "Your preferences",
    placeholder:
      "What you're after, deal-breakers, price limits… Your AI assistant reads this before every shopping answer.",
  });
  const status = h("p", { class: "muted small" });
  const save = h("button", { type: "button", class: "primary" }, "Save");
  const suggestionsSlot = h("section");
  let saved = "";
  let prefs: Prefs | null = null;

  const dirty = () => text.value !== saved;
  const showStatus = () => {
    const by =
      prefs?.updatedBy === "agent" ? "your assistant" : prefs?.updatedBy === "user" ? "you" : null;
    status.textContent = dirty()
      ? "Unsaved changes (Ctrl+S or ⌘S saves)."
      : by
        ? `Last updated by ${by}, ${ago(prefs?.updatedAt)}.`
        : "Not written yet.";
    save.disabled = !dirty();
  };

  async function doSave() {
    if (!dirty()) return;
    const body = text.value;
    const r = await ctx.run(
      ctx.call("update_preferences", { body, mode: "replace" }),
      "Preferences saved.",
    );
    if (r) {
      saved = r.body;
      await load(true);
    }
  }
  save.addEventListener("click", () => void doSave());
  text.addEventListener("input", showStatus);
  text.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void doSave();
    }
  });

  function suggestionList(s: Suggestions) {
    return [
      h("h2", null, `Suggestions from your assistant (${s.total})`),
      s.items.length === 0 &&
        h(
          "p",
          { class: "muted" },
          "None waiting. When your assistant notices a pattern in your feedback, it suggests a preference here instead of changing anything itself.",
        ),
      h(
        "ul",
        { class: "suggestions" },
        s.items.map((x) =>
          h(
            "li",
            null,
            h("p", null, x.body),
            x.rationale && h("p", { class: "muted small" }, x.rationale),
            h(
              "div",
              { class: "toolbar" },
              h(
                "button",
                {
                  type: "button",
                  class: "small primary",
                  onclick: async () => {
                    if (
                      await ctx.run(
                        ctx.call("resolve_suggestion", { suggestionId: x.id, decision: "accept" }),
                        "Accepted.",
                      )
                    ) {
                      ctx.changed({ view: false });
                      await load(!dirty());
                    }
                  },
                },
                "Accept",
              ),
              h(
                "button",
                {
                  type: "button",
                  class: "small",
                  onclick: async () => {
                    if (
                      await ctx.run(
                        ctx.call("resolve_suggestion", { suggestionId: x.id, decision: "dismiss" }),
                        "Dismissed.",
                      )
                    ) {
                      ctx.changed({ view: false });
                      await load(false);
                    }
                  },
                },
                "Dismiss",
              ),
            ),
          ),
        ),
      ),
    ];
  }

  /** Reload from the server; the text is replaced only when you have no unsaved edits. */
  async function load(replaceText = !dirty()) {
    const [p, s] = await Promise.all([
      ctx.call("get_preferences", {}),
      ctx.call("list_suggestions", { status: "pending", limit: 50 }),
    ]);
    prefs = p;
    if (replaceText) {
      text.value = p.body;
      saved = p.body;
    } else {
      saved = p.body;
    }
    showStatus();
    fill(suggestionsSlot, ...suggestionList(s));
  }

  fill(
    el,
    h(
      "header",
      { class: "view-head" },
      h("h1", null, "Preferences"),
      h(
        "p",
        { class: "muted" },
        "Your standing instructions. Your AI assistant follows them; you and it can both edit them.",
      ),
    ),
    text,
    h("div", { class: "toolbar" }, save, status),
    suggestionsSlot,
  );
  load(true).catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: () => load(), busy: dirty };
}
