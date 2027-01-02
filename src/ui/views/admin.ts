// SPDX-License-Identifier: AGPL-3.0-or-later
// Admin (design §13), the owner's page: people (disable, reset links), invites, usage per person
// and the request budget per source, and the instance settings (sources and their budgets,
// quotas, trusted hosts, ranking weights), which apply at once and are written to config.toml
// (its comments aren't kept).

import { EBAY_MARKETPLACE_LABELS, EBAY_MARKETPLACES } from "../../domain/ebay-marketplaces.ts";
import type { OpInput, OpOutput } from "../api.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h } from "../dom.ts";
import { ago, sourceLabel } from "../format.ts";

/** A link the server gave as a path (no public_url set) made absolute for copying. */
const absolute = (link: string) => (link.startsWith("/") ? `${location.origin}${link}` : link);

function linkBox(title: string, link: string, note: string): HTMLElement {
  return h(
    "div",
    { class: "panel" },
    h("p", null, h("strong", null, title)),
    h("pre", { class: "secret" }, absolute(link)),
    h("p", { class: "muted small" }, note),
  );
}

function peopleSection(
  ctx: Ctx,
  reload: () => Promise<void>,
): {
  el: HTMLElement;
  load: () => Promise<void>;
} {
  const el = h("section", null, h("h2", null, "People"));
  const shown = h("div");
  const load = async () => {
    const [users, invites] = await Promise.all([
      ctx.call("list_users", {}),
      ctx.call("list_invites", {}),
    ]);
    const userRows = users.items.map((u) =>
      h(
        "tr",
        null,
        h(
          "td",
          null,
          h("strong", null, u.username),
          u.displayName !== u.username && ` (${u.displayName})`,
        ),
        h("td", null, u.role),
        h("td", { class: `status-${u.status}` }, u.status),
        h(
          "td",
          { class: "muted small" },
          u.lastLoginAt ? `signed in ${ago(u.lastLoginAt)}` : "never signed in",
        ),
        h(
          "td",
          null,
          u.role === "member" &&
            h(
              "button",
              {
                type: "button",
                class: ["small", u.status === "active" && "danger"],
                onclick: async () => {
                  const status = u.status === "active" ? "disabled" : "active";
                  const r = await ctx.run(
                    ctx.call("set_user_status", { userId: u.id, status }),
                    status === "disabled"
                      ? `${u.username} is disabled and signed out everywhere.`
                      : `${u.username} can sign in again.`,
                  );
                  if (r) await reload();
                },
              },
              u.status === "active" ? "Disable" : "Re-enable",
            ),
          u.status === "active" &&
            h(
              "button",
              {
                type: "button",
                class: "small",
                onclick: async () => {
                  const r = await ctx.run(ctx.call("create_password_reset", { userId: u.id }));
                  if (r)
                    fill(
                      shown,
                      linkBox(
                        `Password-reset link for ${u.username}`,
                        r.link,
                        `Send it to them yourself; it works once, until ${new Date(r.expiresAt).toLocaleString()}.`,
                      ),
                    );
                },
              },
              "Reset link",
            ),
        ),
      ),
    );
    const open = invites.items.filter((i) => i.status === "open");
    fill(
      el,
      h("h2", null, "People"),
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "compact" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              ["Who", "Role", "Status", "", ""].map((x) => h("th", null, x)),
            ),
          ),
          h("tbody", null, userRows),
        ),
      ),
      h(
        "div",
        { class: "toolbar" },
        h(
          "button",
          {
            type: "button",
            class: "primary",
            onclick: async () => {
              const r = await ctx.run(ctx.call("create_invite", {}));
              if (!r) return;
              fill(
                shown,
                linkBox(
                  "Invite link",
                  r.link,
                  `Send it to your friend yourself; it works once, until ${new Date(r.invite.expiresAt).toLocaleString()}.`,
                ),
              );
              await reload();
            },
          },
          "Invite someone",
        ),
      ),
      shown,
      open.length > 0 &&
        h(
          "ul",
          { class: "plain" },
          open.map((i) =>
            h(
              "li",
              null,
              `Invite ${i.id}, open until ${new Date(i.expiresAt).toLocaleString()} `,
              h(
                "button",
                {
                  type: "button",
                  class: "small danger",
                  onclick: async () => {
                    const r = await ctx.run(
                      ctx.call("revoke_invite", { inviteId: i.id }),
                      "Invite withdrawn.",
                    );
                    if (r) await reload();
                  },
                },
                "Withdraw",
              ),
            ),
          ),
        ),
    );
  };
  return { el, load };
}

type Usage = OpOutput<"get_usage">;

function usageSection(u: Usage): HTMLElement {
  const sources = u.budgets.map((b) => b.source);
  const reqs = (r: Record<string, number>) =>
    sources
      .map((s) => (r[s] ? `${sourceLabel(s)} ${r[s]}` : null))
      .filter(Boolean)
      .join(", ") || "none";
  return h(
    "section",
    null,
    h("h2", null, "Usage"),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "compact" },
        h(
          "thead",
          null,
          h(
            "tr",
            null,
            [
              "Who",
              "Runs (30 d)",
              "Requests (24 h)",
              "Requests (30 d)",
              "Saved",
              "Scratch",
              "Wants",
            ].map((x) => h("th", null, x)),
          ),
        ),
        h(
          "tbody",
          null,
          u.people.map((p) =>
            h(
              "tr",
              null,
              h("td", null, p.username),
              h("td", null, String(p.runs30d)),
              h("td", null, reqs(p.requests24h)),
              h("td", null, reqs(p.requests30d)),
              h("td", null, String(p.savedSearches)),
              h("td", null, String(p.scratchSearches)),
              h("td", null, String(p.wants)),
            ),
          ),
        ),
      ),
    ),
    h("h3", null, "Request budget per source"),
    h(
      "p",
      { class: "muted small" },
      "Shared by everyone here: everything comes from this server's address. When a source's budget is used up, scheduled runs wait and runs you ask for skip it and say so. 0 means no limit; change them under Sources below.",
    ),
    h(
      "ul",
      { class: "plain" },
      u.budgets.map((b) =>
        h(
          "li",
          { class: b.exhausted ? "warn" : null },
          h("strong", null, sourceLabel(b.source)),
          ` last 60 minutes ${b.hourly.used}/${b.hourly.limit || "∞"}, today ${b.daily.used}/${b.daily.limit || "∞"}`,
          b.exhausted &&
            b.resetsAt &&
            ` · ${b.siteLimit ? "the site's own daily limit is used up" : "used up"} until ${new Date(b.resetsAt).toLocaleTimeString()}`,
        ),
      ),
    ),
  );
}

type LogLevel = NonNullable<OpInput<"read_server_log">["level"]>;
const LOG_LIMIT = 300;

/**
 * The end of the server log, newest at the bottom, like a terminal. Built once, so its filters
 * survive the page's reloads; each load scrolls to the newest line.
 */
function logSection(ctx: Ctx) {
  let level: LogLevel | "" = "";
  const levelPick = h(
    "select",
    {
      "aria-label": "Which lines",
      onchange: () => {
        level = levelPick.value as LogLevel | "";
        void load();
      },
    },
    h("option", { value: "" }, "All lines"),
    h("option", { value: "warn" }, "Warnings and errors"),
    h("option", { value: "error" }, "Errors only"),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const text = h("input", {
    type: "search",
    placeholder: "Only lines containing, e.g. facebook",
    "aria-label": "Only lines containing",
    oninput: () => {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 300);
    },
  });
  const refresh = h("button", { type: "button", onclick: () => void load() }, "Refresh");
  const box = h("pre", { class: "log-window", tabindex: "0", "aria-label": "Server log" });
  const note = h("p", { class: "muted small" });

  async function load() {
    const q = text.value.trim();
    const r = await ctx.call("read_server_log", {
      limit: LOG_LIMIT,
      ...(level ? { level } : {}),
      ...(q ? { q } : {}),
    });
    fill(
      box,
      r.lines.length === 0
        ? h("span", { class: "muted" }, level || q ? "No lines match." : "Nothing logged yet.")
        : r.lines.map((l) =>
            h(
              "div",
              { class: `log-${l.level}` },
              h(
                "span",
                { class: "log-time", title: l.at },
                l.at ? new Date(l.at).toLocaleString() : "",
              ),
              ` ${l.level.toUpperCase().padEnd(5)} ${l.text}`,
            ),
          ),
    );
    note.textContent = r.more
      ? `The last ${r.lines.length} lines. Older ones are in logs/ in Dealscope's folder.`
      : "";
    box.scrollTop = box.scrollHeight;
  }

  return {
    el: h(
      "section",
      null,
      h("h2", null, "Server log"),
      h(
        "p",
        { class: "muted small" },
        "The end of logs/dealscope.log, newest at the bottom. Source failures include what the site sent back, such as Facebook's error code. Search text and locations are never logged.",
      ),
      h("div", { class: "toolbar" }, levelPick, text, refresh),
      box,
      note,
    ),
    load,
  };
}

type Patch = OpInput<"update_instance_settings">;

export function adminView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  if (!ctx.owner) {
    fill(el, h("p", { class: "empty" }, "Only the owner can see this page."));
    return { el };
  }
  let touched = false;

  const people = peopleSection(ctx, () => load());
  const log = logSection(ctx);
  async function load() {
    const [s, usage] = await Promise.all([
      ctx.call("get_instance_settings", {}),
      ctx.call("get_usage", {}),
      people.load(),
      log.load(),
    ]);
    const cfg = s.config;
    const quotas = Object.entries(cfg.quotas).map(([k, v]) => ({
      k,
      input: h("input", { type: "number", min: "0", step: "any", value: String(v) }),
    }));
    const hosts = h("input", {
      type: "text",
      value: (cfg.server.trusted_hosts as string[]).join(", "),
    });
    type SourceKey = keyof typeof cfg.sources;
    const sourceRows = (Object.keys(cfg.sources) as SourceKey[]).map((name) => {
      const src = cfg.sources[name] as Record<string, unknown>;
      const inputs = Object.entries(src).map(([k, v]) => {
        const name = k.replaceAll("_", " ");
        if (Array.isArray(v)) {
          const on = new Set(v as string[]);
          const boxes = EBAY_MARKETPLACES.map((m) => ({
            m,
            cb: h("input", { type: "checkbox", checked: on.has(m) }),
          }));
          return {
            k,
            el: h(
              "div",
              { class: "field" },
              h("span", null, `${name} people may pick`),
              h(
                "div",
                { class: "chips" },
                boxes.map((b) =>
                  h(
                    "label",
                    { class: "check chip-check" },
                    b.cb,
                    ` ${EBAY_MARKETPLACE_LABELS[b.m]}`,
                  ),
                ),
              ),
            ),
            read: (): unknown => boxes.filter((b) => b.cb.checked).map((b) => b.m),
          };
        }
        if (typeof v === "boolean") {
          const cb = h("input", { type: "checkbox", checked: v });
          return {
            k,
            el: h("label", { class: "check" }, cb, ` ${name}`),
            read: (): unknown => cb.checked,
          };
        }
        const input = h("input", {
          type: typeof v === "number" ? "number" : "text",
          value: String(v),
          step: "1",
        });
        return {
          k,
          el: h("label", { class: "field" }, h("span", null, name), input),
          read: (): unknown => (typeof v === "number" ? Number(input.value) : input.value),
        };
      });
      return {
        name,
        el: h(
          "fieldset",
          { class: "source-layer" },
          h("legend", null, sourceLabel(name)),
          h(
            "div",
            { class: "options-grid" },
            inputs.map((i) => i.el),
          ),
        ),
        read: () => Object.fromEntries(inputs.map((i) => [i.k, i.read()])),
      };
    });
    const weights = Object.entries(s.rankingWeights).map(([k, dflt]) => {
      const set = (cfg.ranking as Record<string, number | undefined>)[k];
      const input = h("input", {
        type: "number",
        step: "any",
        value: set === undefined ? "" : String(set),
        placeholder: String(dflt),
      });
      return { k, input, set };
    });
    const save = h("button", { type: "submit", class: "primary" }, "Save instance settings");
    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h("h1", null, "Admin"),
        h(
          "p",
          { class: "muted" },
          "Settings apply at once and are written to config.toml (its comments aren't kept). The listen address, port, proxies and public address change only in the file.",
        ),
      ),
      people.el,
      usageSection(usage),
      log.el,
      h(
        "form",
        {
          oninput: () => (touched = true),
          onsubmit: async (e: Event) => {
            e.preventDefault();
            const patch: Patch = {
              trustedHosts: hosts.value
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean),
              sources: Object.fromEntries(
                sourceRows.map((r) => [r.name, r.read()]),
              ) as Patch["sources"],
              quotas: Object.fromEntries(
                quotas.map((q) => [q.k, Number(q.input.value)]),
              ) as Patch["quotas"],
              ranking: Object.fromEntries(
                weights
                  .filter((w) => w.input.value.trim() !== "" || w.set !== undefined)
                  .map((w) => [w.k, w.input.value.trim() === "" ? null : Number(w.input.value)]),
              ),
            };
            save.disabled = true;
            const r = await ctx.run(
              ctx.call("update_instance_settings", patch),
              "Instance settings saved.",
            );
            save.disabled = false;
            if (r) {
              touched = false;
              await load();
            }
          },
        },
        h(
          "section",
          null,
          h("h2", null, "Server"),
          h("p", { class: "muted small" }, `Listening on ${cfg.server.host}:${cfg.server.port}.`),
          h(
            "label",
            { class: "field" },
            h("span", null, "Trusted host names (comma-separated)"),
            hosts,
          ),
          cfg.server.public_url
            ? h(
                "p",
                { class: "muted small" },
                `The public address's host name (${new URL(cfg.server.public_url).hostname}) is always trusted too.`,
              )
            : null,
        ),
        h(
          "section",
          null,
          h("h2", null, "Sources"),
          h(
            "p",
            { class: "muted small" },
            "Hourly and daily requests are the shared request budget (0: no limit).",
          ),
          sourceRows.map((r) => r.el),
        ),
        h(
          "section",
          null,
          h("h2", null, "Quotas"),
          h("p", { class: "muted small" }, "For members; the owner has none."),
          h(
            "div",
            { class: "options-grid" },
            quotas.map((q) =>
              h("label", { class: "field" }, h("span", null, q.k.replaceAll("_", " ")), q.input),
            ),
          ),
        ),
        h(
          "details",
          { class: "panel" },
          h("summary", null, "Ranking weights"),
          h("p", { class: "muted small" }, "Blank uses the default shown."),
          h(
            "div",
            { class: "weights" },
            weights.map((w) => h("label", { class: "field" }, h("span", null, w.k), w.input)),
          ),
        ),
        h("div", { class: "actions" }, save),
      ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, String(err))));
  return { el, refresh: load, busy: () => touched };
}
