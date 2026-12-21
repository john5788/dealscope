// SPDX-License-Identifier: AGPL-3.0-or-later
// "Connect an AI assistant" on the Account page: what any MCP client needs first, then Claude as a
// worked example, with what applies where this Dealscope is.
import { describe, expect, test } from "bun:test";
import {
  cloudProblem,
  connectAssistantSection,
  isLocalAddress,
} from "../../src/ui/views/connect-assistant.ts";
import { text, useDom } from "../helpers/dom.ts";

useDom();

const copies = (el: HTMLElement) => [...el.querySelectorAll(".copy-box pre")].map((p) => text(p));
const headings = (el: HTMLElement) => [...el.querySelectorAll("h3")].map((x) => text(x));

describe("Connect an AI assistant", () => {
  test("on a server: the address, both ways to sign in, a generic config, then Claude's steps", () => {
    const el = connectAssistantSection({
      origin: "https://deals.example.com",
      signInEnabled: true,
    });
    const all = text(el);
    expect(headings(el)).toEqual([
      "What any assistant needs",
      "Example: claude.ai, the Claude phone apps and Claude Desktop",
      "Example: Claude Code",
    ]);
    const [address, config] = copies(el);
    expect(address).toBe("https://deals.example.com/mcp");
    expect(JSON.parse(config as string).mcpServers.dealscope).toEqual({
      url: "https://deals.example.com/mcp",
      headers: { Authorization: "Bearer <your token>" },
    });
    expect(all).toContain("Any AI assistant that supports MCP");
    expect(all).toContain("Apps that sign in for you (OAuth)");
    expect(all).toContain("Authorization: Bearer <your token>");
    expect(all).toContain("Automatic registration (DCR)");
    expect(all).not.toContain("mcp-remote");
  });

  test("on this computer without sign-in: no token, a local bridge, and why cloud apps can't connect", () => {
    const el = connectAssistantSection({ origin: "http://127.0.0.1:8780", signInEnabled: false });
    const all = text(el);
    expect(all).toContain("apps that connect from their maker's servers");
    expect(all).toContain("no token is needed");
    expect(all).not.toContain("Add custom connector");
    const [, config, bridge, claudeCode] = copies(el);
    expect(JSON.parse(config as string).mcpServers.dealscope).toEqual({
      url: "http://127.0.0.1:8780/mcp",
    });
    expect(JSON.parse(bridge as string).mcpServers.dealscope.args).toEqual([
      "-y",
      "mcp-remote",
      "http://127.0.0.1:8780/mcp",
      "--allow-http",
    ]);
    expect(claudeCode).toBe("claude mcp add --transport http dealscope http://127.0.0.1:8780/mcp");
  });

  test("on this computer with sign-in on, apps you configure need a token", () => {
    const el = connectAssistantSection({ origin: "http://localhost:8780", signInEnabled: true });
    expect(text(el)).toContain("create a personal access token below");
  });

  test("addresses cloud apps can't reach say why", () => {
    expect(isLocalAddress("http://[::1]:8780")).toBe(true);
    expect(cloudProblem("http://deals.example.com")).toContain("need an https address");
    expect(cloudProblem("https://deals.example.com:8443")).toContain("port 8443");
    expect(cloudProblem("https://deals.example.com")).toBeNull();
  });
});
