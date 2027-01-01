// SPDX-License-Identifier: AGPL-3.0-or-later
// The operation registry's building blocks (design §9): each operation is declared once, with its
// schemas, REST route, MCP tool, permission and handler. Every call runs as the calling user,
// writes record an activity row with what undo needs, and errors say how to fix the call.
import { z } from "zod";
import type { Env } from "../services/env.ts";

export type { Env };

import { recordActivity } from "../services/activity.ts";
import { userFacing } from "../services/errors.ts";
import { type Measured, measure, part } from "../services/timing.ts";
import { actingFor } from "../services/usage.ts";

export { type Measured, measure, part };

export type Permission = "member" | "owner";
export type Actor = "user" | "agent";

/** Who is calling: the session in the UI, or the token or OAuth grant over MCP. */
export interface Caller {
  userId: number;
  role: "owner" | "member";
  /** `user` from REST, `agent` from MCP. */
  actor: Actor;
  /** How the call arrived: "local" (loopback without sign-in), "session", or a token's name. */
  via: string | null;
}

/** One write's record: what it touched, and the state before and after (design §5 activity). */
export interface ActivityEntry {
  target: string;
  before?: unknown;
  after?: unknown;
}

export interface OpContext {
  caller: Caller;
  env: Env;
  /** The call's timestamp. */
  at: string;
  /** Record this write's activity (once per call). */
  log(entry: ActivityEntry): void;
  /** The write changed nothing (a rename to the same name): no activity, nothing to undo. */
  unchanged(): void;
}

export interface UndoContext {
  caller: Caller;
  env: Env;
  at: string;
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** I is the parsed input, O the output, II the input as a caller writes it (before defaults). */
export interface OpDef<I = unknown, O = unknown, II = unknown> {
  name: string;
  /** One line, for people: shown in the UI's help and the API list. */
  summary: string;
  /** For an agent (design §9.1): when to use it, what it returns. Defaults to the summary. */
  description?: string;
  input: z.ZodType<I, II>;
  output: z.ZodType<O>;
  /** The REST route; null for the few MCP-only operations (design §9: find_deals, photos). */
  rest: { method: Method; path: string } | null;
  /**
   * The MCP tool it's presented as (design §9.1): a workflow tool of its own, an action of a
   * resource tool, or a flag on another tool (get_listing's includePhotos), which calls it too.
   */
  mcp: { tool: string; action?: string; flag?: string };
  permission: Permission;
  writes: boolean;
  /** The handler awaits the network (runs, checks, lookups), so it can't be one transaction. */
  async?: boolean;
  /** Writes that can't be undone say so here; the rest must have an undo. */
  undo?:
    | ((ctx: UndoContext, entry: { target: string; before: unknown; after: unknown }) => void)
    | "never";
  /**
   * For an assistant that names no `fields`: what it gets of each listed item (design §9.1). People's
   * calls get every field, and so does `fields: ["all"]`.
   */
  brief?(item: Record<string, unknown>): Record<string, unknown>;
  handler(ctx: OpContext, input: I): O | Promise<O>;
}

/** A refused call, with the HTTP status the REST adapter answers with. */
export class OpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 502,
    message: string,
  ) {
    super(message);
  }
}

/** Declare an operation; its name stays a literal type, so the UI's client is typed per operation. */
export function op<const N extends string, I, O, II>(
  def: OpDef<I, O, II> & { name: N },
): OpDef<I, O, II> & { name: N } {
  return def;
}

function issues(err: z.ZodError): string {
  return err.issues
    .map((i) => `${i.path.length ? i.path.join(".") : "input"}: ${i.message}`)
    .join("; ");
}

function toOpError(err: unknown): OpError {
  if (err instanceof OpError) return err;
  const u = userFacing(err);
  if (u) return new OpError(u.status, u.message);
  throw err;
}

/** Keep only the asked-for fields of each listed item (design §9.1 compact output). */
function project(
  out: unknown,
  fields: readonly string[] | undefined,
  brief: OpDef["brief"],
): unknown {
  if (!out || typeof out !== "object" || !("items" in out)) return out;
  const items = (out as { items: unknown }).items;
  if (!Array.isArray(items) || fields?.includes("all") || !(fields?.length || brief)) return out;
  const keep = new Set(["id", "listingId", ...(fields ?? [])]);
  const pick = (it: Record<string, unknown>) =>
    fields?.length || !brief
      ? Object.fromEntries(Object.entries(it).filter(([k]) => keep.has(k)))
      : brief(it);
  return { ...out, items: items.map((it) => (it && typeof it === "object" ? pick(it) : it)) };
}

/**
 * Run an operation as the caller: permission, input validation, the handler, its activity row
 * (in the same transaction for writes that don't touch the network), and output validation.
 */
export async function callOp<I, O>(
  def: OpDef<I, O>,
  caller: Caller,
  raw: unknown,
  env: Env,
): Promise<O> {
  if (def.permission === "owner" && caller.role !== "owner") {
    throw new OpError(403, `Only the owner can use ${def.name}.`);
  }
  const parsed = def.input.safeParse(raw ?? {});
  if (!parsed.success) throw new OpError(400, issues(parsed.error));
  const input = parsed.data;
  let entry: ActivityEntry | null = null;
  let changed = true;
  const ctx: OpContext = {
    caller,
    env,
    at: env.now().toISOString(),
    log(e) {
      if (entry) throw new Error(`${def.name} logged its activity twice`);
      entry = e;
    },
    unchanged() {
      changed = false;
    },
  };
  const record = () => {
    if (!def.writes || !changed) return;
    const e = entry as ActivityEntry | null;
    recordActivity(
      env.db,
      {
        userId: caller.userId,
        actor: caller.actor,
        via: caller.via,
        op: def.name,
        target: e?.target ?? null,
        before: e?.before ?? null,
        after: e?.after ?? (e ? null : input),
      },
      ctx.at,
    );
  };

  let out: O;
  try {
    if (def.writes && !def.async) {
      out = env.db.transaction(() => {
        const r = def.handler(ctx, input);
        if (r instanceof Promise) throw new Error(`${def.name} is async; declare it so`);
        record();
        return r;
      })();
    } else {
      // Requests to the marketplaces the call makes count as the caller's (design §12).
      out = await actingFor(caller.userId, () => def.handler(ctx, input));
      record();
    }
  } catch (err) {
    throw toOpError(err);
  }
  const checked = part("serializing", () => def.output.safeParse(out));
  if (!checked.success) {
    throw new OpError(
      500,
      `${def.name} produced output that doesn't match its schema: ${issues(checked.error)}`,
    );
  }
  const fields = (input as { fields?: string[] } | null)?.fields;
  const brief = caller.actor === "agent" ? def.brief : undefined;
  return part("serializing", () => project(checked.data, fields, brief)) as O;
}

// ---------------------------------------------------------------------------------- list helpers

/** limit, cursor and fields: every list operation takes them (design §9). */
export const ListOpts = {
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().optional(),
  /**
   * Keep only these fields of each item (ids always stay), or "all". Comma-separated or a list.
   */
  fields: z
    .union([z.array(z.string()), z.string().transform((s) => s.split(",").map((f) => f.trim()))])
    .optional(),
};

export function page<T>(
  items: readonly T[],
  opts: { limit?: number | undefined; cursor?: string | undefined },
  defaultLimit = 50,
): { items: T[]; nextCursor: string | null; total: number } {
  let offset = 0;
  if (opts.cursor) {
    const m = /^o(\d+)$/.exec(Buffer.from(opts.cursor, "base64url").toString());
    if (!m) throw new OpError(400, "cursor: not a cursor this list gave out; start without one");
    offset = Number(m[1]);
  }
  const limit = opts.limit ?? defaultLimit;
  const slice = items.slice(offset, offset + limit);
  const next = offset + limit < items.length ? `o${offset + limit}` : null;
  return {
    items: slice,
    nextCursor: next === null ? null : Buffer.from(next).toString("base64url"),
    total: items.length,
  };
}

export const listOf = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable(), total: z.number().int() });

/** An id from a path or a body. */
export const Id = z.number().int().positive();

/** A schema for an object a service builds and the UI reads as-is (deep pricing data and such). */
export const typed = <T>() => z.custom<T>(() => true);

/** "No such ..." for something the caller can't see, whether or not it exists for someone else. */
export function notFound(what: string): OpError {
  return new OpError(404, `No such ${what}.`);
}
