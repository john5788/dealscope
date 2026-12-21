// SPDX-License-Identifier: AGPL-3.0-or-later
// Activity (design §13): who did what, newest first, with Undo where a change can be taken back.
import type { Ctx, View } from "../context.ts";
import { fill, h, toast } from "../dom.ts";
import { actorLabel, ago, opLabel } from "../format.ts";

export function activityView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  let actor: "" | "user" | "agent" = "";
  let limit = 100;

  async function load() {
    const r = await ctx.call("list_activity", { limit, ...(actor ? { actor } : {}) });
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h("h1", null, "Activity"),
        h(
          "label",
          { class: "inline" },
          "Show ",
          h(
            "select",
            {
              onchange: (e: Event) => {
                actor = (e.target as HTMLSelectElement).value as typeof actor;
                void load();
              },
            },
            h("option", { value: "", selected: actor === "" }, "everyone"),
            h("option", { value: "user", selected: actor === "user" }, "you"),
            h("option", { value: "agent", selected: actor === "agent" }, "Assistant"),
          ),
        ),
      ),
      r.items.length === 0 && h("p", { class: "empty muted" }, "Nothing yet."),
      h(
        "table",
        { class: "plain activity" },
        h(
          "tbody",
          null,
          r.items.map((a) =>
            h(
              "tr",
              { class: a.undoneAt ? "undone" : undefined },
              h("td", { class: "muted", title: a.createdAt }, ago(a.createdAt)),
              h("td", null, actorLabel(a.actor, a.via)),
              h(
                "td",
                null,
                opLabel(a.op),
                a.target && h("span", { class: "muted" }, ` · ${a.target}`),
              ),
              h(
                "td",
                null,
                a.undoneAt
                  ? h("span", { class: "muted" }, `undone ${ago(a.undoneAt)}`)
                  : a.undoable &&
                      h(
                        "button",
                        {
                          type: "button",
                          class: "small",
                          onclick: async () => {
                            const u = await ctx.run(ctx.call("undo", { activityId: a.id }));
                            if (u) {
                              toast(`Undone: ${opLabel(u.op).toLowerCase()}.`);
                              ctx.changed();
                            }
                          },
                        },
                        "Undo",
                      ),
              ),
            ),
          ),
        ),
      ),
      r.nextCursor &&
        h(
          "button",
          {
            type: "button",
            onclick: () => {
              limit += 100;
              void load();
            },
          },
          "Show more",
        ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load };
}
