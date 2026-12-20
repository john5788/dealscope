// SPDX-License-Identifier: AGPL-3.0-or-later
// The REST adapter (design §9): one Hono route per operation, built from the registry. Reads take
// query parameters, writes a JSON body (the app refuses other content types), and path parameters
// fill in the ids. Every call runs as the caller the app resolved; actor "user".
import type { Context, Hono } from "hono";
import type { z } from "zod";
import { type Caller, callOp, type Env, type Method, type OpDef, OpError } from "../ops/op.ts";

export interface RestOptions {
  ops: readonly OpDef<never, unknown>[];
  env: Env;
  /** Who is calling; null answers 401. */
  caller(c: Context): Caller | null;
  /** Unexpected errors are logged here and answered with a plain 500. */
  onError?(err: unknown, op: string): void;
}

type Kind = "number" | "boolean" | "array" | "json" | "string";

interface ZodInternals {
  _zod: {
    def: { type: string; innerType?: unknown; element?: unknown; shape?: Record<string, unknown> };
  };
}

const WRAPPERS = new Set([
  "optional",
  "nullable",
  "default",
  "prefault",
  "readonly",
  "nonoptional",
  "catch",
]);

function unwrap(s: unknown): ZodInternals["_zod"]["def"] | null {
  let def = (s as ZodInternals | undefined)?._zod?.def;
  while (def && WRAPPERS.has(def.type))
    def = (def.innerType as ZodInternals | undefined)?._zod?.def;
  return def ?? null;
}

function kindOf(s: unknown): { kind: Kind; element?: Kind } {
  const def = unwrap(s);
  switch (def?.type) {
    case "number":
    case "int":
      return { kind: "number" };
    case "boolean":
      return { kind: "boolean" };
    case "array":
      return { kind: "array", element: kindOf(def.element).kind };
    case "object":
    case "record":
      return { kind: "json" };
    default:
      return { kind: "string" };
  }
}

function coerce(value: string, kind: Kind): unknown {
  if (kind === "number" && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (kind === "boolean" && (value === "true" || value === "false")) return value === "true";
  if (kind === "json") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/** Query and path values are strings; turn them into what each field of the input schema takes. */
function fromStrings(schema: z.ZodType, values: Record<string, string[]>): Record<string, unknown> {
  const shape = unwrap(schema)?.shape ?? {};
  const out: Record<string, unknown> = {};
  for (const [key, vs] of Object.entries(values)) {
    const field = shape[key];
    const { kind, element } = field ? kindOf(field) : { kind: "string" as Kind };
    if (kind === "array") {
      const parts = vs.flatMap((v) => v.split(",")).filter((v) => v !== "");
      out[key] = parts.map((p) => coerce(p, element ?? "string"));
    } else {
      out[key] = coerce(vs.at(-1) ?? "", kind);
    }
  }
  return out;
}

async function inputFor(
  c: Context,
  def: OpDef<never, unknown>,
  method: Method,
): Promise<Record<string, unknown>> {
  const params = Object.fromEntries(Object.entries(c.req.param()).map(([k, v]) => [k, [v]]));
  if (method === "GET") {
    return { ...fromStrings(def.input, c.req.queries()), ...fromStrings(def.input, params) };
  }
  const text = await c.req.text();
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new OpError(400, "the body isn't valid JSON");
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new OpError(400, "the body must be a JSON object");
  }
  return { ...(body as Record<string, unknown>), ...fromStrings(def.input, params) };
}

export function mountRest(app: Hono, o: RestOptions): void {
  for (const def of o.ops) {
    // MCP-only operations (find_deals, photos) have no route.
    const route = def.rest;
    if (!route) continue;
    app.on(route.method, route.path, async (c) => {
      const caller = o.caller(c);
      if (!caller) return c.json({ error: "sign in first" }, 401);
      try {
        const input = await inputFor(c, def, route.method);
        const out = await callOp(def, { ...caller, actor: "user" }, input, o.env);
        c.header("Cache-Control", "no-store");
        return c.json(out as object);
      } catch (err) {
        if (err instanceof OpError && err.status !== 500)
          return c.json({ error: err.message }, err.status);
        o.onError?.(err, def.name);
        return c.json({ error: "internal error" }, 500);
      }
    });
  }
}
