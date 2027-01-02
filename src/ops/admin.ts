// SPDX-License-Identifier: AGPL-3.0-or-later
// The owner's operations (design §4.5, §9.2): people (users, invites, disabling, password-reset
// links), usage and request budgets, and the instance settings: sources, their limits and request
// budgets, quotas, trusted hosts and the ranking weights. Never secrets.
import { z } from "zod";
import {
  createInvite,
  createPasswordReset,
  inviteViews,
  revokeInviteById,
  setStatus,
  userViews,
} from "../auth/accounts.ts";
import {
  type InstanceConfig,
  InstanceConfigSchema,
  InstancePatchSchema,
  rankingWeights,
  restorePatch,
} from "../domain/instance-config.ts";
import { readServerLog } from "../services/server-log.ts";
import { usageReport } from "../services/usage.ts";
import { Id, ListOpts, listOf, op, page, typed } from "./op.ts";

const InstanceOut = z.object({
  /** config.toml as in force (environment overrides included); secrets are never part of it. */
  config: InstanceConfigSchema,
  /** The ranking weights in force: the defaults with the owner's overrides. */
  rankingWeights: z.record(z.string(), z.number()),
});

const out = (config: InstanceConfig) => ({ config, rankingWeights: rankingWeights(config) });

export const getInstanceSettings = op({
  name: "get_instance_settings",
  summary:
    "The instance's settings: sources, their limits and request budgets, quotas, trusted hosts, ranking weights (owner)",
  input: z.object({}).strict(),
  output: InstanceOut,
  rest: { method: "GET", path: "/api/admin/settings" },
  mcp: { tool: "admin", action: "get_instance_settings" },
  permission: "owner",
  writes: false,
  handler: (ctx) => out(ctx.env.instance.get()),
});

export const updateInstanceSettings = op({
  name: "update_instance_settings",
  summary:
    "Change sources, their limits and request budgets, quotas, trusted hosts, or ranking weights (owner); never secrets",
  description:
    "Edits config.toml and applies at once. The listen address and port need a restart and are changed in the file. Secrets (eBay keys) live only in .env and can't be set here.",
  input: InstancePatchSchema,
  output: InstanceOut,
  rest: { method: "PATCH", path: "/api/admin/settings" },
  mcp: { tool: "admin", action: "update_instance_settings" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => {
    ctx.env.instance.update(restorePatch(e.before as InstanceConfig, ctx.env.instance.get()));
  },
  handler(ctx, i) {
    const before = ctx.env.instance.get();
    const after = ctx.env.instance.update(i);
    ctx.log({ target: "instance", before, after: i });
    return out(after);
  },
});

const UserOut = z.object({
  id: z.number(),
  username: z.string(),
  displayName: z.string(),
  role: z.enum(["owner", "member"]),
  status: z.enum(["active", "disabled"]),
  createdAt: z.string(),
  lastLoginAt: z.string().nullable(),
});

const InviteOut = z.object({
  id: z.number(),
  status: z.enum(["open", "used", "expired", "revoked"]),
  expiresAt: z.string(),
  usedBy: z.string().nullable(),
  usedAt: z.string().nullable(),
});

/** A link to a page of this Dealscope; relative when the owner hasn't set public_url. */
const linkTo = (
  ctx: { env: { instance: { get(): { server: { public_url?: string | undefined } } } } },
  hash: string,
) => `${ctx.env.instance.get().server.public_url ?? ""}/#/${hash}`;

export const listUsersOp = op({
  name: "list_users",
  summary: "Everyone with an account here, with their role and status (owner)",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(UserOut),
  rest: { method: "GET", path: "/api/admin/users" },
  mcp: { tool: "admin", action: "users" },
  permission: "owner",
  writes: false,
  handler: (ctx, i) => page(userViews(ctx.env.db), i),
});

export const setUserStatusOp = op({
  name: "set_user_status",
  summary: "Disable or re-enable someone (owner); disabling signs them out everywhere at once",
  description:
    "Disabling ends the person's sessions and revokes their personal access tokens and connected apps immediately; re-enabling doesn't bring those back. Their searches and data stay.",
  input: z.object({ userId: Id, status: z.enum(["active", "disabled"]) }).strict(),
  output: UserOut,
  rest: { method: "PUT", path: "/api/admin/users/:userId/status" },
  mcp: { tool: "admin", action: "set_user_status" },
  permission: "owner",
  writes: true,
  undo(ctx, e) {
    const b = e.before as { userId: number; status: "active" | "disabled" };
    setStatus(ctx.env.db, b.userId, b.status, ctx.at);
  },
  handler(ctx, i) {
    const before = userViews(ctx.env.db).find((u) => u.id === i.userId);
    const after = setStatus(ctx.env.db, i.userId, i.status, ctx.at);
    ctx.log({
      target: `user:${i.userId}`,
      before: { userId: i.userId, status: before?.status ?? "active" },
      after: { status: i.status },
    });
    return after;
  },
});

export const createPasswordResetOp = op({
  name: "create_password_reset",
  summary: "A one-use password-reset link for someone, valid 24 hours (owner); send it yourself",
  description:
    "Returns a link to give the person (there's no email); it replaces any earlier link for them. Opening it lets them pick a new password, and signs them out everywhere else.",
  input: z.object({ userId: Id }).strict(),
  output: z.object({ link: z.string(), expiresAt: z.string() }),
  rest: { method: "POST", path: "/api/admin/users/:userId/reset" },
  mcp: { tool: "admin", action: "password_reset" },
  permission: "owner",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const r = createPasswordReset(ctx.env.db, ctx.caller.userId, i.userId, ctx.env.now());
    // The link itself is a secret: the activity log keeps only who it was for.
    ctx.log({ target: `user:${i.userId}`, after: { expiresAt: r.expiresAt } });
    return { link: linkTo(ctx, `reset/${r.token}`), expiresAt: r.expiresAt };
  },
});

export const createInviteOp = op({
  name: "create_invite",
  summary: "An invite link for a friend: one use, valid 7 days (owner); send it yourself",
  description:
    "Returns a link to give the person (there's no email). They pick their own username and password. Needs the owner's own password to be set first, since everyone signs in once there are two people.",
  input: z.object({}).strict(),
  output: z.object({ link: z.string(), invite: InviteOut }),
  rest: { method: "POST", path: "/api/admin/invites" },
  mcp: { tool: "admin", action: "create_invite" },
  permission: "owner",
  writes: true,
  undo: "never",
  handler(ctx) {
    const r = createInvite(ctx.env.db, ctx.caller.userId, ctx.env.now());
    ctx.log({ target: `invite:${r.view.id}`, after: { expiresAt: r.view.expiresAt } });
    return { link: linkTo(ctx, `invite/${r.token}`), invite: r.view };
  },
});

export const listInvitesOp = op({
  name: "list_invites",
  summary: "Invites, newest first: open, used, expired or withdrawn (owner)",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(InviteOut),
  rest: { method: "GET", path: "/api/admin/invites" },
  mcp: { tool: "admin", action: "list_invites" },
  permission: "owner",
  writes: false,
  handler: (ctx, i) => page(inviteViews(ctx.env.db, ctx.at), i),
});

export const revokeInviteOp = op({
  name: "revoke_invite",
  summary: "Withdraw an invite that hasn't been used (owner)",
  input: z.object({ inviteId: Id }).strict(),
  output: z.object({ revoked: z.number() }),
  rest: { method: "DELETE", path: "/api/admin/invites/:inviteId" },
  mcp: { tool: "admin", action: "revoke_invite" },
  permission: "owner",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    revokeInviteById(ctx.env.db, i.inviteId, ctx.at);
    ctx.log({ target: `invite:${i.inviteId}` });
    return { revoked: i.inviteId };
  },
});

export const getUsageOp = op({
  name: "get_usage",
  summary: "Usage per person (runs, requests, searches, wants), request budgets and quotas (owner)",
  description:
    "Per person: runs in the last 30 days, requests to each marketplace in the last 24 hours and 30 days, and saved searches, scratch searches and wants. Per marketplace: the instance's shared request budget, used in the last 60 minutes and today (eBay's day starts at midnight Pacific, the others' at midnight UTC), and siteLimit when the site says its own daily limit is used up. eBay requests also come from views: a product with few live listings has its asking prices fetched when it's shown, whichever sites a search uses. Plus the members' quotas.",
  input: z.object({}).strict(),
  output: z.object({
    people: z.array(typed<ReturnType<typeof usageReport>[number]>()),
    budgets: z.array(
      z.object({
        source: z.string(),
        hourly: z.object({ used: z.number(), limit: z.number() }),
        daily: z.object({ used: z.number(), limit: z.number() }),
        exhausted: z.enum(["hourly", "daily"]).nullable(),
        /** The site's own daily limit is what's used up, not this instance's budget. */
        siteLimit: z.boolean(),
        resetsAt: z.string().nullable(),
      }),
    ),
    quotas: z.object({
      saved_searches: z.number(),
      wants: z.number(),
      scratch_searches: z.number(),
      min_schedule_hours: z.number(),
    }),
  }),
  rest: { method: "GET", path: "/api/admin/usage" },
  mcp: { tool: "admin", action: "usage" },
  permission: "owner",
  writes: false,
  handler: (ctx) => ({
    people: usageReport(ctx.env.db, ctx.env.now()),
    budgets: ctx.env.sources.map((s) => ctx.env.budget(s.name)),
    quotas: ctx.env.instance.get().quotas,
  }),
});

const LogLevel = z.enum(["debug", "info", "warn", "error"]);

export const readServerLogOp = op({
  name: "read_server_log",
  summary: "The end of the server log, newest last, by level or text (owner)",
  description:
    "Lines from logs/dealscope.log: startup, housekeeping, failed operations, and each source failure with what the site sent back (error codes, HTTP status, Retry-After). level keeps that level and worse; q keeps lines containing the text. Search text and locations are never logged.",
  input: z
    .object({
      limit: z.number().int().min(1).max(2000).optional(),
      level: LogLevel.optional(),
      q: z.string().max(200).optional(),
    })
    .strict(),
  output: z.object({
    lines: z.array(z.object({ at: z.string(), level: LogLevel, text: z.string() })),
    /** Older lines exist beyond these. */
    more: z.boolean(),
  }),
  rest: { method: "GET", path: "/api/admin/log" },
  mcp: { tool: "admin", action: "log" },
  permission: "owner",
  writes: false,
  handler: (ctx, i) =>
    readServerLog(ctx.env.logFile, {
      ...(i.limit !== undefined ? { limit: i.limit } : {}),
      ...(i.level ? { level: i.level } : {}),
      ...(i.q ? { q: i.q } : {}),
    }),
});

export const ADMIN_OPS = [
  getInstanceSettings,
  updateInstanceSettings,
  listUsersOp,
  setUserStatusOp,
  createPasswordResetOp,
  createInviteOp,
  listInvitesOp,
  revokeInviteOp,
  getUsageOp,
  readServerLogOp,
];
