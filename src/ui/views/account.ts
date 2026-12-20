// SPDX-License-Identifier: AGPL-3.0-or-later
// Account (design §13): your password (or, before sign-in is set up, the owner's first one),
// personal access tokens for Claude Code and scripts, apps connected with OAuth such as claude.ai,
// and signing out of other sessions.
import { ApiError } from "../api.ts";
import { createToken, setPassword, signOut, signOutOthers } from "../auth.ts";
import type { Ctx, View } from "../context.ts";
import { fill, h, toast } from "../dom.ts";
import { ago } from "../format.ts";
import { passwordInput, textInput } from "./signin.ts";

const message = (err: unknown) => (err instanceof ApiError ? err.message : String(err));

function field(label: string, input: HTMLElement, hint?: string): HTMLElement {
  return h(
    "label",
    { class: "field" },
    h("span", null, label),
    input,
    hint && h("small", { class: "muted" }, hint),
  );
}

export function accountView(ctx: Ctx): View {
  const el = h("div", { class: "view" }, h("p", { class: "muted" }, "Loading…"));
  let editing = false;

  async function load() {
    const [me, tokens, apps] = await Promise.all([
      ctx.call("get_account", {}),
      ctx.call("list_tokens", {}),
      ctx.call("list_connected_apps", {}),
    ]);
    const origin = location.origin;

    // Password: the first one turns sign-in on (owner), later ones need the current one.
    const first = !me.hasPassword;
    const current = passwordInput("current", "current-password");
    const next = passwordInput("password", "new-password");
    const again = passwordInput("again", "new-password");
    const username = textInput("username", "username", me.username);
    const name = h("input", { type: "text", name: "name", value: me.displayName });
    const passwordForm = h(
      "form",
      {
        class: "panel",
        oninput: () => (editing = true),
        onsubmit: async (e: Event) => {
          e.preventDefault();
          if (next.value !== again.value) {
            toast("The two passwords don't match.", { kind: "error" });
            return;
          }
          try {
            await setPassword({
              password: next.value,
              ...(first
                ? { username: username.value, displayName: name.value }
                : { current: current.value }),
            });
            editing = false;
            if (first) {
              toast("Sign-in is set up. From now on, everyone signs in.");
              location.reload();
              return;
            }
            toast("Password changed. Your other sessions were signed out.");
            await load();
          } catch (err) {
            toast(message(err), { kind: "error" });
          }
        },
      },
      h("h2", null, first ? "Set up sign-in" : "Change password"),
      first &&
        h(
          "p",
          { class: "muted" },
          "Dealscope doesn't ask anyone to sign in yet, because only this computer can reach it. Set a password to turn sign-in on: you need it before inviting friends, and before opening Dealscope to the network (a server, a reverse proxy, claude.ai). Once it's on, everyone signs in, here too.",
        ),
      first && field("Username", username),
      first && field("Your name", name),
      !first && field("Current password", current),
      field("New password", next, "At least 10 characters."),
      field("New password again", again),
      h(
        "div",
        { class: "actions" },
        h("button", { type: "submit", class: "primary" }, first ? "Turn on sign-in" : "Change"),
      ),
    );

    const tokenName = h("input", {
      type: "text",
      name: "token-name",
      placeholder: "Claude Code on my laptop",
      maxlength: 60,
    });
    const shown = h("div");
    const tokenForm = h(
      "form",
      {
        class: "toolbar",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          try {
            const t = await createToken(tokenName.value);
            tokenName.value = "";
            fill(
              shown,
              h(
                "div",
                { class: "panel" },
                h("p", null, h("strong", null, "Copy it now: "), "it won't be shown again."),
                h("pre", { class: "secret" }, t.token),
                h(
                  "p",
                  { class: "muted small" },
                  "Claude Code: ",
                  h(
                    "code",
                    null,
                    `claude mcp add --transport http dealscope ${origin}/mcp --header "Authorization: Bearer ${t.token}"`,
                  ),
                ),
              ),
            );
            await reloadLists();
          } catch (err) {
            toast(message(err), { kind: "error" });
          }
        },
      },
      tokenName,
      h("button", { type: "submit" }, "Create token"),
    );
    const tokenList = h("ul", { class: "plain" });
    const appList = h("ul", { class: "plain" });

    const reloadLists = async () => {
      const [t, a] = await Promise.all([
        ctx.call("list_tokens", {}),
        ctx.call("list_connected_apps", {}),
      ]);
      drawTokens(t.items);
      drawApps(a.items);
    };
    const drawTokens = (items: typeof tokens.items) =>
      fill(
        tokenList,
        items.length
          ? items.map((t) =>
              h(
                "li",
                null,
                h("strong", null, t.name),
                h(
                  "span",
                  { class: "muted small" },
                  ` · created ${ago(t.createdAt)} · last used ${ago(t.lastUsedAt)}`,
                ),
                " ",
                h(
                  "button",
                  {
                    type: "button",
                    class: "small danger",
                    onclick: async () => {
                      const r = await ctx.run(
                        ctx.call("revoke_token", { tokenId: t.id }),
                        `Revoked ${t.name}.`,
                      );
                      if (r) await reloadLists();
                    },
                  },
                  "Revoke",
                ),
              ),
            )
          : h("li", { class: "muted" }, "No tokens."),
      );
    const drawApps = (items: typeof apps.items) =>
      fill(
        appList,
        items.length
          ? items.map((a) =>
              h(
                "li",
                null,
                h("strong", null, a.name),
                h(
                  "span",
                  { class: "muted small" },
                  ` (${a.redirectHost}) · connected ${ago(a.connectedAt)} · last used ${ago(a.lastUsedAt)}`,
                ),
                " ",
                h(
                  "button",
                  {
                    type: "button",
                    class: "small danger",
                    onclick: async () => {
                      const r = await ctx.run(
                        ctx.call("revoke_connected_app", { appId: a.id }),
                        `Disconnected ${a.name}.`,
                      );
                      if (r) await reloadLists();
                    },
                  },
                  "Disconnect",
                ),
              ),
            )
          : h("li", { class: "muted" }, "No connected apps."),
      );
    drawTokens(tokens.items);
    drawApps(apps.items);

    fill(
      el,
      h(
        "header",
        { class: "view-head" },
        h("h1", null, "Account"),
        h(
          "p",
          { class: "muted" },
          `${me.displayName} (${me.username}), ${me.role}`,
          me.signInEnabled && me.lastLoginAt ? ` · last signed in ${ago(me.lastLoginAt)}` : "",
        ),
      ),
      passwordForm,
      h(
        "section",
        null,
        h("h2", null, "Personal access tokens"),
        h(
          "p",
          { class: "muted" },
          "For Claude Code, the Claude desktop app and scripts reaching Dealscope from elsewhere. Each acts as you; its name shows in your Activity.",
        ),
        tokenForm,
        shown,
        tokenList,
      ),
      h(
        "section",
        null,
        h("h2", null, "Connected apps"),
        h(
          "p",
          { class: "muted" },
          `Apps you connected by signing in, such as claude.ai (add ${origin}/mcp as a custom connector).`,
        ),
        appList,
      ),
      me.signInEnabled &&
        h(
          "section",
          null,
          h("h2", null, "Sessions"),
          h(
            "p",
            { class: "muted" },
            `Signed in in ${me.sessions} place${me.sessions === 1 ? "" : "s"}.`,
          ),
          h(
            "div",
            { class: "toolbar" },
            h(
              "button",
              {
                type: "button",
                onclick: async () => {
                  try {
                    const r = await signOutOthers();
                    toast(
                      `Signed out of ${r.signedOut} other session${r.signedOut === 1 ? "" : "s"}.`,
                    );
                    await load();
                  } catch (err) {
                    toast(message(err), { kind: "error" });
                  }
                },
              },
              "Sign out everywhere else",
            ),
            h(
              "button",
              {
                type: "button",
                onclick: async () => {
                  await signOut().catch(() => undefined);
                  location.hash = "#/";
                  location.reload();
                },
              },
              "Sign out",
            ),
          ),
        ),
    );
  }
  load().catch((err: unknown) => fill(el, h("p", { class: "error" }, message(err))));
  return { el, refresh: load, busy: () => editing };
}
