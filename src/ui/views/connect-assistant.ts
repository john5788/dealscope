// SPDX-License-Identifier: AGPL-3.0-or-later
// "Connect an AI assistant" on the Account page (design §4, §13). Dealscope is a remote MCP server
// at /mcp, so any assistant that supports remote MCP servers can use it: apps that sign in for
// you use OAuth (they register themselves, and you approve them here); apps you configure
// yourself send a personal access token. The generic part comes first, then Claude, step by step,
// as a worked example. What applies depends on where Dealscope is: apps that connect from their
// maker's servers can't reach this computer, or anything that isn't https on the standard port.
import { h, toast } from "../dom.ts";

/** Text to copy, with a Copy button. */
export function copyBox(text: string, label = "Copy"): HTMLElement {
  return h(
    "div",
    { class: "copy-box" },
    h("pre", { class: "secret" }, text),
    h(
      "button",
      {
        type: "button",
        class: "small",
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(text);
            toast("Copied.");
          } catch {
            toast("Couldn't copy: select the text and copy it yourself.", { kind: "error" });
          }
        },
      },
      label,
    ),
  );
}

export function isLocalAddress(origin: string): boolean {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

/** Why apps connecting from their maker's servers (claude.ai and the like) can't reach this address. */
export function cloudProblem(origin: string): string | null {
  const url = new URL(origin);
  if (isLocalAddress(origin))
    return "This Dealscope is on this computer, so apps that connect from their maker's servers (most chat apps, such as claude.ai) can't reach it. Assistants running on this computer can. For the others, run Dealscope on a server with a public https address (see “Running it on a server” in the README), or use a local bridge (below).";
  if (url.protocol !== "https:")
    return `Apps that connect from their maker's servers (most chat apps, such as claude.ai) need an https address, and this page is open at ${origin}. Put Dealscope behind a reverse proxy with a certificate (see “Running it on a server” in the README).`;
  if (url.port)
    return `Apps that connect from their maker's servers (most chat apps, such as claude.ai) expect the standard https port (443), and this address uses port ${url.port}. Put Dealscope behind a reverse proxy on 443.`;
  return null;
}

const steps = (...items: (HTMLElement | string | false)[]) =>
  h("ol", { class: "steps" }, ...items.filter(Boolean).map((i) => h("li", null, i)));
const b = (s: string) => h("strong", null, s);
const ASK = "“did you find anything good for me?”";

export function connectAssistantSection(opts: { origin: string; signInEnabled: boolean }) {
  const mcp = `${opts.origin}/mcp`;
  const local = isLocalAddress(opts.origin);
  const problem = cloudProblem(opts.origin);
  const tokenNeeded = opts.signInEnabled || !local;

  const generic = h(
    "div",
    { class: "panel" },
    h("h3", null, "What any assistant needs"),
    h(
      "p",
      null,
      "Dealscope's address, to add as a remote MCP server (some apps call it a connector):",
    ),
    copyBox(mcp),
    h("p", null, "Then it signs in one of two ways:"),
    h(
      "ul",
      { class: "steps" },
      h(
        "li",
        null,
        b("Apps that sign in for you"),
        " (OAuth): choose OAuth when you add the address. The app registers itself with Dealscope and sends you here to sign in and approve it; it then shows under Connected apps below.",
        problem && h("span", { class: "muted" }, ` ${problem}`),
      ),
      h(
        "li",
        null,
        b("Apps you configure yourself"),
        " (command-line assistants, editors, scripts): ",
        tokenNeeded
          ? "create a personal access token below, and have the app send it as the header Authorization: Bearer <your token>."
          : "on this computer, while sign-in isn't set up, no token is needed.",
      ),
    ),
    h(
      "p",
      { class: "muted small" },
      "Apps configured with a file usually take something like this; the file's name and the exact keys differ between apps, so check the app's documentation:",
    ),
    copyBox(
      JSON.stringify(
        {
          mcpServers: {
            dealscope: {
              url: mcp,
              ...(tokenNeeded ? { headers: { Authorization: "Bearer <your token>" } } : {}),
            },
          },
        },
        null,
        2,
      ),
    ),
  );

  const claudeApps = h(
    "div",
    { class: "panel" },
    h("h3", null, "Example: claude.ai, the Claude phone apps and Claude Desktop"),
    problem
      ? h("p", { class: "muted" }, "Not from this address: see above.")
      : [
          steps(
            h(
              "span",
              null,
              "In Claude, open ",
              b("Customize → Connectors"),
              " (",
              b("Settings → Connectors"),
              " in some versions), click ",
              b("+ Add"),
              ", then ",
              b("Add custom connector"),
              ".",
            ),
            h(
              "span",
              null,
              "Paste the address above, name it Dealscope if asked, and click ",
              b("Continue"),
              ".",
            ),
            h(
              "span",
              null,
              "For the sign-in method, choose ",
              b("OAuth"),
              ". If Claude asks how it identifies itself, choose ",
              b("Automatic registration (DCR)"),
              ". Click ",
              b("Add"),
              ", then ",
              b("Connect"),
              ", and approve it here.",
            ),
            h(
              "span",
              null,
              "In a chat, turn Dealscope on from the ",
              b("+"),
              " menu under ",
              b("Connectors"),
              `, and ask ${ASK}`,
            ),
          ),
          h(
            "p",
            { class: "muted small" },
            "On a Team or Enterprise plan, an owner of the Claude organization adds the connector first (Organization settings → Connectors); then you click Connect. Free plans allow one custom connector.",
          ),
        ],
  );

  const claudeCode = h(
    "div",
    { class: "panel" },
    h("h3", null, "Example: Claude Code"),
    tokenNeeded
      ? steps(
          "Create a personal access token below.",
          h(
            "span",
            null,
            "Run the command it shows, in a terminal. It looks like this:",
            h(
              "pre",
              { class: "secret" },
              `claude mcp add --transport http dealscope ${mcp} --header "Authorization: Bearer <your token>"`,
            ),
          ),
          `Start Claude Code and ask ${ASK}`,
        )
      : steps(
          h(
            "span",
            null,
            "Run this in a terminal:",
            copyBox(`claude mcp add --transport http dealscope ${mcp}`),
          ),
          `Start Claude Code and ask ${ASK}`,
        ),
  );

  const bridge =
    local &&
    h(
      "div",
      { class: "panel" },
      h("h3", null, "A local bridge, for apps that only run local servers"),
      h(
        "p",
        { class: "muted" },
        "Desktop apps whose connectors work from their maker's servers can still use a Dealscope on this computer through mcp-remote, a community bridge that needs Node.js, added as a local MCP server. In Claude Desktop, that's claude_desktop_config.json (Settings → Developer → Edit Config); other apps take the same command and arguments:",
      ),
      copyBox(
        JSON.stringify(
          {
            mcpServers: {
              dealscope: {
                command: "npx",
                args: [
                  "-y",
                  "mcp-remote",
                  mcp,
                  ...(mcp.startsWith("http:") ? ["--allow-http"] : []),
                ],
              },
            },
          },
          null,
          2,
        ),
      ),
    );

  return h(
    "section",
    null,
    h("h2", null, "Connect an AI assistant"),
    h(
      "p",
      { class: "muted" },
      "Any AI assistant that supports MCP (the Model Context Protocol) with remote servers can use Dealscope: search, watch for what you want, record prices it learns, and explain its picks. Everything it changes is listed in Activity under its name, and can be undone.",
    ),
    generic,
    bridge,
    claudeApps,
    claudeCode,
  );
}
