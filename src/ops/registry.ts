// SPDX-License-Identifier: AGPL-3.0-or-later
// The operation registry (design §9): every user-facing capability, declared once. The REST
// adapter (api/) and the MCP adapter (mcp/) are both built from this list.
import { z } from "zod";
import { activityFor, blockedByLater, markActivityUndone, undoable } from "../services/activity.ts";
import { ServiceError } from "../services/errors.ts";
import { ACCOUNT_OPS } from "./account.ts";
import { ADMIN_OPS } from "./admin.ts";
import { AGENT_OPS } from "./agent.ts";
import { CATALOG_OPS } from "./catalog.ts";
import { FEEDBACK_OPS } from "./feedback.ts";
import { LISTING_OPS } from "./listings.ts";
import { MARKET_OPS } from "./market.ts";
import { Id, ListOpts, listOf, type OpDef, op, page } from "./op.ts";
import { PERSONAL_OPS } from "./personal.ts";
import { SEARCH_OPS } from "./searches.ts";
import { WANT_OPS } from "./wants.ts";

const ActivityOut = z.object({
  id: z.number(),
  actor: z.enum(["user", "agent"]),
  via: z.string().nullable(),
  op: z.string(),
  target: z.string().nullable(),
  after: z.unknown(),
  undoneAt: z.string().nullable(),
  createdAt: z.string(),
  /** Whether undo can take it back now (some writes, like deleting a search, can't be; a change
   * a later one touched waits until that's undone). */
  undoable: z.boolean(),
});

/** Filled in below, once every operation exists. */
let byName = new Map<string, OpDef<never, unknown>>();

export const listActivityOp = op({
  name: "list_activity",
  summary:
    "Your activity log, newest first: every change you or your assistant made, and whether it can be undone",
  input: z
    .object({ actor: z.enum(["user", "agent"]).optional(), op: z.string().optional(), ...ListOpts })
    .strict(),
  output: listOf(ActivityOut),
  rest: { method: "GET", path: "/api/activity" },
  mcp: { tool: "activity", action: "list" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => {
    // As undo would refuse it: a later change to the same thing (deleting the want it created)
    // has to be undone first.
    const blocked = blockedByLater(ctx.env.db, ctx.caller.userId);
    return page(
      activityFor(ctx.env.db, ctx.caller.userId, {
        ...(i.actor ? { actor: i.actor } : {}),
        ...(i.op ? { op: i.op } : {}),
      }).map((a) => ({
        id: a.id,
        actor: a.actor,
        via: a.via,
        op: a.op,
        target: a.target,
        after: a.after,
        undoneAt: a.undoneAt,
        createdAt: a.createdAt,
        undoable: !a.undoneAt && typeof byName.get(a.op)?.undo === "function" && !blocked.has(a.id),
      })),
      i,
    );
  },
});

export const undoOp = op({
  name: "undo",
  summary: "Undo one change from your activity log",
  description:
    "Takes back one write (by id from list_activity). Refused when a later change touched the same thing (undo that first), or when the change can't be undone. The undo is itself logged.",
  input: z.object({ activityId: Id }).strict(),
  output: z.object({ undone: z.number(), op: z.string() }),
  rest: { method: "POST", path: "/api/activity/:activityId/undo" },
  mcp: { tool: "activity", action: "undo" },
  permission: "member",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const row = undoable(ctx.env.db, ctx.caller.userId, i.activityId);
    const def = byName.get(row.op);
    if (!def || typeof def.undo !== "function") {
      throw new ServiceError(`${row.op} can't be undone.`, "conflict");
    }
    if (def.permission === "owner" && ctx.caller.role !== "owner") {
      throw new ServiceError("Only the owner can undo that.", "forbidden");
    }
    def.undo(ctx, { target: row.target ?? "", before: row.before, after: row.after });
    markActivityUndone(ctx.env.db, ctx.caller.userId, row.id, ctx.at);
    ctx.log({ target: `activity:${row.id}`, after: { undid: row.id, op: row.op } });
    return { undone: row.id, op: row.op };
  },
});

export const OPS: readonly OpDef<never, unknown>[] = [
  ...PERSONAL_OPS,
  ...SEARCH_OPS,
  ...WANT_OPS,
  ...LISTING_OPS,
  ...FEEDBACK_OPS,
  ...MARKET_OPS,
  ...CATALOG_OPS,
  ...AGENT_OPS,
  listActivityOp,
  undoOp,
  ...ACCOUNT_OPS,
  ...ADMIN_OPS,
] as unknown as OpDef<never, unknown>[];

byName = new Map(OPS.map((o) => [o.name, o]));

type Declared =
  | (typeof PERSONAL_OPS)[number]
  | (typeof SEARCH_OPS)[number]
  | (typeof WANT_OPS)[number]
  | (typeof LISTING_OPS)[number]
  | (typeof FEEDBACK_OPS)[number]
  | (typeof MARKET_OPS)[number]
  | (typeof CATALOG_OPS)[number]
  | (typeof AGENT_OPS)[number]
  | typeof listActivityOp
  | typeof undoOp
  | (typeof ACCOUNT_OPS)[number]
  | (typeof ADMIN_OPS)[number];

/** Every operation's name; the web UI's client is typed by these (type-only, design §4). */
export type OpName = Declared["name"];
type DefOf<N extends OpName> = Extract<Declared, { name: N }>;
/** An operation's input as a caller writes it (defaults still optional). */
export type OpInput<N extends OpName> =
  DefOf<N> extends OpDef<unknown, unknown, infer II> ? II : never;
/** An operation's output. */
export type OpOutput<N extends OpName> =
  DefOf<N> extends OpDef<unknown, infer O, unknown> ? O : never;

export function getOp(name: string): OpDef<never, unknown> | undefined {
  return byName.get(name);
}

/**
 * Operations reachable only over REST, by design (design §9). None so far: the image proxy and
 * static files aren't operations, and the security steps that stay with the person (signing in
 * and out, accepting an invite or a reset link, changing a password, creating a token, OAuth
 * consent) are routes of their own under /auth and /oauth (auth/http.ts), not operations.
 */
export const REST_ONLY: readonly string[] = [];

/** Operations only MCP offers (design §9): find_deals and photos as images. They have no route. */
export const MCP_ONLY: readonly string[] = OPS.filter((o) => o.rest === null).map((o) => o.name);
