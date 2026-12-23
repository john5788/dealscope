// SPDX-License-Identifier: AGPL-3.0-or-later
// Pages for people who aren't signed in yet (design §4.2, §4.5): sign-in, accepting an invite and
// using a password-reset link. And the OAuth consent screen, where an AI assistant asks to connect as
// you. Each finishes by reloading, so the page starts again as the signed-in person.
import { ApiError } from "../api.ts";
import { acceptInvite, authorize, authorizeInfo, checkInvite, signIn, useReset } from "../auth.ts";
import { brand } from "../brand.ts";
import { fill, h } from "../dom.ts";

const message = (err: unknown) => (err instanceof ApiError ? err.message : String(err));

function field(label: string, input: HTMLInputElement, hint?: string): HTMLElement {
  return h(
    "label",
    { class: "field" },
    h("span", null, label),
    input,
    hint && h("small", { class: "muted" }, hint),
  );
}

export const textInput = (name: string, autocomplete: string, value = "") =>
  h("input", { type: "text", name, autocomplete, value, required: true, spellcheck: false });

export const passwordInput = (name: string, autocomplete: string) =>
  h("input", { type: "password", name, autocomplete, required: true, minlength: 10 });

/** A form that runs `submit`, shows its error in place, and reloads when it succeeds. */
function card(
  title: string,
  intro: string | null,
  fields: HTMLElement[],
  button: string,
  submit: () => Promise<void>,
): HTMLElement {
  const error = h("p", { class: "error", role: "alert" });
  const ok = h("button", { type: "submit", class: "primary" }, button);
  return h(
    "main",
    { class: "signin" },
    h("h1", { class: "brand-title" }, brand()),
    h(
      "form",
      {
        class: "panel",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          ok.disabled = true;
          error.textContent = "";
          try {
            await submit();
          } catch (err) {
            error.textContent = message(err);
            ok.disabled = false;
          }
        },
      },
      h("h2", null, title),
      intro && h("p", { class: "muted" }, intro),
      fields,
      error,
      h("div", { class: "actions" }, ok),
    ),
  );
}

/** Back to where the person was headed (an OAuth consent screen, say), now signed in. */
const reload = () => location.reload();

export function signInPage(): HTMLElement {
  const user = textInput("username", "username");
  const pass = h("input", {
    type: "password",
    name: "password",
    autocomplete: "current-password",
    required: true,
  });
  return card(
    "Sign in",
    null,
    [field("Username", user), field("Password", pass)],
    "Sign in",
    async () => {
      await signIn(user.value, pass.value);
      reload();
    },
  );
}

export function invitePage(token: string): HTMLElement {
  const el = h("div", null, h("p", { class: "muted" }, "Checking the invite…"));
  void checkInvite(token)
    .then((r) => {
      if (!r.ok) {
        fill(
          el,
          h(
            "main",
            { class: "signin" },
            h("h1", { class: "brand-title" }, brand()),
            h("p", { class: "error" }, r.reason ?? "This invite can't be used."),
          ),
        );
        return;
      }
      const user = textInput("username", "username");
      const name = h("input", { type: "text", name: "name", autocomplete: "name" });
      const pass = passwordInput("password", "new-password");
      const again = passwordInput("again", "new-password");
      fill(
        el,
        card(
          "You're invited",
          "Pick a username and a password (at least 10 characters). Your searches, wants and notes are your own; listings, the product catalog and prices are shared.",
          [
            field("Username", user, "Letters, digits, dots and dashes."),
            field("Your name (optional)", name),
            field("Password", pass),
            field("Password again", again),
          ],
          "Create my account",
          async () => {
            if (pass.value !== again.value) throw new Error("The two passwords don't match.");
            await acceptInvite({
              token,
              username: user.value,
              password: pass.value,
              ...(name.value.trim() ? { displayName: name.value.trim() } : {}),
            });
            location.hash = "#/";
            reload();
          },
        ),
      );
    })
    .catch((err: unknown) => fill(el, h("p", { class: "error" }, message(err))));
  return el;
}

export function resetPage(token: string): HTMLElement {
  const pass = passwordInput("password", "new-password");
  const again = passwordInput("again", "new-password");
  return card(
    "Choose a new password",
    "At least 10 characters. You'll be signed out everywhere else.",
    [field("New password", pass), field("Again", again)],
    "Set my password",
    async () => {
      if (pass.value !== again.value) throw new Error("The two passwords don't match.");
      await useReset(token, pass.value);
      location.hash = "#/";
      reload();
    },
  );
}

/** The OAuth consent screen (design §4.2): connect an app (an AI assistant) as you. */
export function authorizePage(query: string, me: { username: string }): HTMLElement {
  const params = Object.fromEntries(new URLSearchParams(query));
  const el = h("main", { class: "signin" }, h("p", { class: "muted" }, "Loading…"));
  void authorizeInfo(params)
    .then((info) => {
      const decide = async (approve: boolean) => {
        try {
          const r = await authorize(params, approve);
          location.href = r.redirect;
        } catch (err) {
          fill(el, h("p", { class: "error" }, message(err)));
        }
      };
      fill(
        el,
        h("h1", { class: "brand-title" }, brand()),
        h(
          "section",
          { class: "panel" },
          h("h2", null, `Connect ${info.clientName}?`),
          h(
            "p",
            null,
            `${info.clientName} wants to use your Dealscope as `,
            h("strong", null, me.username),
            ": it can read your searches, wants and results, and change them as you do. Everything it changes shows in your Activity, and you can disconnect it on your Account page.",
          ),
          h(
            "p",
            null,
            "After you answer, you'll go back to ",
            h("strong", null, info.redirectHost),
            ".",
          ),
          info.loopbackOnly &&
            h(
              "p",
              { class: "warn" },
              "This app runs on your own computer (it returns to a local address). Allow it only if you just started connecting it yourself, for example from an AI assistant on the command line.",
            ),
          h(
            "div",
            { class: "actions" },
            h("button", { type: "button", onclick: () => void decide(false) }, "Deny"),
            h(
              "button",
              { type: "button", class: "primary", onclick: () => void decide(true) },
              "Allow",
            ),
          ),
        ),
      );
    })
    .catch((err: unknown) => fill(el, h("p", { class: "error" }, message(err))));
  return el;
}
