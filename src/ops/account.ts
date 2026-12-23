// SPDX-License-Identifier: AGPL-3.0-or-later
// Your account (design §4.2, §9.2): who you are, your personal access tokens and the apps you've
// connected with OAuth. Creating tokens and changing passwords stay in the UI (design §9: security
// steps that must stay with the person), so they aren't operations.
import { z } from "zod";
import { accountView, listTokens, revokeToken, type TokenView } from "../auth/accounts.ts";
import { type ConnectedApp, connectedApps, disconnectApp } from "../auth/oauth.ts";
import { Id, ListOpts, listOf, op, page } from "./op.ts";

const TokenOut = z.object({
  id: z.number(),
  name: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});

const AppOut = z.object({
  id: z.number(),
  name: z.string(),
  redirectHost: z.string(),
  connectedAt: z.string(),
  lastUsedAt: z.string().nullable(),
});

export const getAccount = op({
  name: "get_account",
  summary: "Your account: username, role, whether sign-in is set up, sessions",
  input: z.object({}).strict(),
  output: z.object({
    userId: z.number(),
    username: z.string(),
    displayName: z.string(),
    role: z.enum(["owner", "member"]),
    hasPassword: z.boolean(),
    signInEnabled: z.boolean(),
    sessions: z.number(),
    createdAt: z.string(),
    lastLoginAt: z.string().nullable(),
  }),
  rest: { method: "GET", path: "/api/account" },
  mcp: { tool: "settings", action: "account" },
  permission: "member",
  writes: false,
  handler: (ctx) => accountView(ctx.env.db, ctx.caller.userId, ctx.at),
});

export const listTokensOp = op({
  name: "list_tokens",
  summary: "Your personal access tokens (names and when they were last used; never the tokens)",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(TokenOut),
  rest: { method: "GET", path: "/api/account/tokens" },
  mcp: { tool: "settings", action: "list_tokens" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => page<TokenView>(listTokens(ctx.env.db, ctx.caller.userId), i),
});

export const revokeTokenOp = op({
  name: "revoke_token",
  summary: "Revoke one of your personal access tokens; it stops working at once",
  description:
    "Revoke a personal access token by id (from list_tokens). Whatever uses it (an assistant, a script) loses access immediately; this can't be undone. Do it only when the user asks.",
  input: z.object({ tokenId: Id }).strict(),
  output: TokenOut,
  rest: { method: "DELETE", path: "/api/account/tokens/:tokenId" },
  mcp: { tool: "settings", action: "revoke_token" },
  permission: "member",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const t = revokeToken(ctx.env.db, ctx.caller.userId, i.tokenId, ctx.at);
    ctx.log({ target: `token:${t.id}`, before: { name: t.name } });
    return t;
  },
});

export const listConnectedApps = op({
  name: "list_connected_apps",
  summary: "Apps you've connected with OAuth, such as chat apps on the web",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(AppOut),
  rest: { method: "GET", path: "/api/account/apps" },
  mcp: { tool: "settings", action: "list_connected_apps" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => page<ConnectedApp>(connectedApps(ctx.env.db, ctx.caller.userId), i),
});

export const revokeConnectedApp = op({
  name: "revoke_connected_app",
  summary: "Disconnect an app you connected with OAuth; it stops working at once",
  description:
    "Revoke a connected app by id (from list_connected_apps). It loses access immediately and has to be connected again. Do it only when the user asks.",
  input: z.object({ appId: Id }).strict(),
  output: AppOut,
  rest: { method: "DELETE", path: "/api/account/apps/:appId" },
  mcp: { tool: "settings", action: "revoke_connected_app" },
  permission: "member",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const app = disconnectApp(ctx.env.db, ctx.caller.userId, i.appId, ctx.at);
    ctx.log({ target: `app:${app.id}`, before: { name: app.name } });
    return app;
  },
});

export const ACCOUNT_OPS = [
  getAccount,
  listTokensOp,
  revokeTokenOp,
  listConnectedApps,
  revokeConnectedApp,
] as const;
