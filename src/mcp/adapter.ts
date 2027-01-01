// SPDX-License-Identifier: AGPL-3.0-or-later
// The MCP adapter (design §9.1), built from the operation registry: a few workflow tools of their
// own, one tool per area with an `action` field, and flags that pull in a second operation
// (get_listing's includePhotos). Served at /mcp over streamable HTTP, stateless: each request gets
// a fresh server for its caller, so the tool list follows who is calling (admin for the owner).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  type Caller,
  callOp,
  type Env,
  type Measured,
  measure,
  type OpDef,
  OpError,
  part,
} from "../ops/op.ts";
import instructionsText from "./instructions.md" with { type: "text" };
import { TOOL_INFO } from "./tools.ts";

export const INSTRUCTIONS: string = instructionsText;

export interface McpOptions {
  ops: readonly OpDef<never, unknown>[];
  env: Env;
  version: string;
  /** Who is calling; null answers 401. The adapter acts as their agent. */
  caller(c: Context): Caller | null;
  /** Unexpected errors are logged here; the assistant gets a plain message. */
  onError?(err: unknown, op: string): void;
  /** Each call's times and its answer's size, for the log: never what was asked. */
  onCall?(tool: string, m: Measured & { characters: number; failed: boolean }): void;
}

type JsonSchema = Record<string, unknown> & {
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
};

/** A tool as listed, plus how its calls reach operations. */
export interface BuiltTool {
  tool: Tool;
  /** The operation a workflow tool runs. */
  main: OpDef<never, unknown> | null;
  /** A resource tool's operations, by action. */
  actions: Map<string, OpDef<never, unknown>>;
  /** Flag name → the extra operation it calls (with that operation's own fields). */
  flags: Map<string, OpDef<never, unknown>>;
  /** Listed only for the owner (design §9: the admin tool). */
  ownerOnly: boolean;
}

/** Writes that delete or replace something, so clients ask before them (design §9.1). */
const DESTRUCTIVE = /^(delete_|retire_|reject_|merge_|split_|revoke_|clear_|withdraw_|undo$)/;

/** Zod writes JavaScript's integer limits into every integer; they only cost tokens. */
function dropIntLimits(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropIntLimits);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(
        ([k, x]) =>
          !(
            (k === "maximum" && x === Number.MAX_SAFE_INTEGER) ||
            (k === "minimum" && x === Number.MIN_SAFE_INTEGER)
          ),
      )
      .map(([k, x]) => [k, dropIntLimits(x)]),
  );
}

const schemas = new WeakMap<object, JsonSchema>();
function inputSchema(def: OpDef<never, unknown>): JsonSchema {
  const cached = schemas.get(def);
  if (cached) return cached;
  const { $schema: _, ...schema } = dropIntLimits(
    z.toJSONSchema(def.input as z.ZodType, { io: "input", unrepresentable: "any" }),
  ) as JsonSchema;
  schemas.set(def, schema);
  return schema;
}

const fieldList = (s: JsonSchema) =>
  Object.keys(s.properties ?? {})
    .map((k) => (s.required?.includes(k) ? k : `${k}?`))
    .join(", ");

/** Registry names in descriptions, as the assistant sees them over MCP: "tool → action" (design §9.1). */
let mcpNames = new Map<string, string>();
const asMcp = (s: string) => s.replace(/\b[a-z]+(?:_[a-z]+)+\b/g, (w) => mcpNames.get(w) ?? w);
const sentence = (s: string) => (/[.!?)]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
const describe = (def: OpDef<never, unknown>) => sentence(asMcp(def.description ?? def.summary));

/** Annotations for a tool from what its operations do (design §9.1). */
function annotations(title: string, defs: OpDef<never, unknown>[], ownerOnly: boolean) {
  const readOnly = defs.every((d) => !d.writes);
  return {
    title,
    readOnlyHint: readOnly,
    // The admin tool is sensitive as a whole: clients should ask before calling it.
    destructiveHint:
      !readOnly && (ownerOnly || defs.some((d) => d.writes && DESTRUCTIVE.test(d.name))),
    idempotentHint: readOnly,
    // Operations that wait on the network reach the marketplaces (runs, details, photos, lookups).
    openWorldHint: defs.some((d) => d.async),
  };
}

/** Build every tool from the registry, in TOOL_INFO's order. */
export function buildTools(ops: readonly OpDef<never, unknown>[]): BuiltTool[] {
  mcpNames = new Map(
    ops.map((o) => [
      o.name,
      o.mcp.action
        ? `${o.mcp.tool} → ${o.mcp.action}`
        : o.mcp.flag
          ? `${o.mcp.tool} with ${o.mcp.flag}`
          : o.mcp.tool,
    ]),
  );
  const byTool = new Map<string, OpDef<never, unknown>[]>();
  for (const o of ops) {
    const list = byTool.get(o.mcp.tool) ?? [];
    list.push(o);
    byTool.set(o.mcp.tool, list);
  }
  const unknown = [...byTool.keys()].filter((t) => !(t in TOOL_INFO));
  if (unknown.length) throw new Error(`MCP tools without TOOL_INFO: ${unknown.join(", ")}`);

  const out: BuiltTool[] = [];
  for (const [name, info] of Object.entries(TOOL_INFO)) {
    const defs = byTool.get(name);
    if (!defs?.length) continue;
    const flags = new Map(defs.filter((d) => d.mcp.flag).map((d) => [d.mcp.flag as string, d]));
    const actionDefs = defs.filter((d) => d.mcp.action);
    const mains = defs.filter((d) => !d.mcp.action && !d.mcp.flag);
    const ownerOnly = defs.every((d) => d.permission === "owner");
    if (mains.length > 1 || (mains.length && actionDefs.length)) {
      throw new Error(`MCP tool ${name}: one operation, or actions, not both`);
    }
    const example = `Example: ${JSON.stringify(info.example)}`;

    if (mains[0]) {
      // A workflow tool: the operation's own fields, plus each flag and its operation's fields.
      const main = mains[0];
      const schema = inputSchema(main);
      const properties = { ...(schema.properties ?? {}) };
      const flagLines: string[] = [];
      for (const [flag, def] of flags) {
        properties[flag] = { type: "boolean", description: describe(def) };
        const fs = inputSchema(def);
        for (const [k, v] of Object.entries(fs.properties ?? {})) {
          if (!(k in properties))
            properties[k] = { ...v, description: `(with ${flag}) ${v.description ?? ""}`.trim() };
        }
        flagLines.push(`${flag}: ${describe(def)}`);
      }
      const description = [asMcp(info.intro) || describe(main), ...flagLines, example]
        .filter(Boolean)
        .join("\n\n");
      out.push({
        tool: {
          name,
          title: info.title,
          description,
          inputSchema: { ...schema, type: "object", properties },
          annotations: annotations(info.title, defs, ownerOnly),
        },
        main,
        actions: new Map(),
        flags,
        ownerOnly,
      });
      continue;
    }

    // A resource tool: `action` picks the operation. Some MCP clients (Claude's API among them) refuse a union
    // at the top of a tool's schema, so the fields are merged into one object (each saying which
    // actions use it) and every call is checked against its action's own schema.
    const actions = new Map(actionDefs.map((d) => [d.mcp.action as string, d]));
    const merged = new Map<string, { schemas: Record<string, unknown>[]; actions: string[] }>();
    const lines: string[] = [];
    for (const [action, def] of actions) {
      const s = inputSchema(def);
      lines.push(
        `- ${action}${def.permission === "owner" ? " (owner)" : ""}: ${describe(def)} Fields: ${fieldList(s) || "none"}.`,
      );
      for (const [k, v] of Object.entries(s.properties ?? {})) {
        const m = merged.get(k) ?? { schemas: [], actions: [] };
        m.actions.push(action);
        if (!m.schemas.some((x) => JSON.stringify(x) === JSON.stringify(v))) m.schemas.push(v);
        merged.set(k, m);
      }
    }
    const properties: Record<string, Record<string, unknown>> = {
      action: {
        type: "string",
        enum: [...actions.keys()],
        description: "What to do; each action's fields are listed in the tool description.",
      },
    };
    for (const [k, m] of merged) {
      const used = m.actions.length === actions.size ? "" : `(${m.actions.join(", ")}) `;
      const own = m.schemas.map((x) => x.description).find((d) => typeof d === "string") ?? "";
      const schema =
        m.schemas.length === 1
          ? { ...m.schemas[0] }
          : { anyOf: m.schemas.map(({ description: _, ...x }) => x) };
      properties[k] = { ...schema, description: `${used}${own}`.trim() || undefined };
      if (!properties[k].description) delete properties[k].description;
    }
    out.push({
      tool: {
        name,
        title: info.title,
        description: [asMcp(info.intro), `Actions:\n${lines.join("\n")}`, example].join("\n\n"),
        inputSchema: {
          type: "object",
          properties,
          required: ["action"],
          additionalProperties: false,
        },
        annotations: annotations(info.title, defs, ownerOnly),
      },
      main: null,
      actions,
      flags,
      ownerOnly,
    });
  }
  return out;
}

/** The tools this caller sees: admin only for the owner (design §9). */
export function toolsFor(tools: readonly BuiltTool[], caller: Caller): BuiltTool[] {
  return tools.filter((t) => !t.ownerOnly || caller.role === "owner");
}

const text = (s: string): CallToolResult => ({ content: [{ type: "text", text: s }] });
const refusal = (s: string): CallToolResult => ({ ...text(s), isError: true });

/** Lift image data out of an operation's output into MCP image content (design §10.5). */
function withImages(out: unknown): { json: unknown; images: CallToolResult["content"] } {
  if (!out || typeof out !== "object" || !Array.isArray((out as { images?: unknown }).images)) {
    return { json: out, images: [] };
  }
  const { images, ...rest } = out as { images: { url: string; mimeType: string; data: string }[] };
  return {
    json: { ...rest, images: images.map((i) => i.url) },
    images: images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
  };
}

const keysOf = (def: OpDef<never, unknown>) => Object.keys(inputSchema(def).properties ?? {});

/** Run one tool call as the caller's agent; refusals come back as tool errors the assistant can fix. */
export async function callTool(
  tools: readonly BuiltTool[],
  name: string,
  args: Record<string, unknown>,
  caller: Caller,
  env: Env,
  onError?: (err: unknown, op: string) => void,
): Promise<CallToolResult> {
  const agent: Caller = { ...caller, actor: "agent" };
  const t = toolsFor(tools, agent).find((x) => x.tool.name === name);
  if (!t) return refusal(`There's no tool ${name}. Use one of the listed tools.`);
  let def: OpDef<never, unknown>;
  let input: Record<string, unknown> = { ...args };
  const extra: { flag: string; def: OpDef<never, unknown>; input: Record<string, unknown> }[] = [];
  if (t.main) {
    def = t.main;
    const own = new Set(keysOf(def));
    for (const [flag, fdef] of t.flags) {
      const on = input[flag] === true;
      const fkeys = keysOf(fdef);
      const finput = Object.fromEntries(fkeys.filter((k) => k in input).map((k) => [k, input[k]]));
      for (const k of [flag, ...fkeys]) if (!own.has(k)) delete input[k];
      if (on) extra.push({ flag, def: fdef, input: finput });
    }
  } else {
    const { action, ...rest } = input;
    const found = typeof action === "string" ? t.actions.get(action) : undefined;
    if (!found) {
      return refusal(
        `${name}: give an action, one of: ${[...t.actions.keys()].join(", ")}.${typeof action === "string" ? ` "${action}" isn't one.` : ""}`,
      );
    }
    def = found;
    input = rest;
  }
  const label = t.main ? name : `${name} → ${String(args.action)}`;
  try {
    const out = await callOp(def, agent, input, env);
    const content: CallToolResult["content"] = [];
    let json = out as unknown;
    for (const x of extra) {
      const lifted = withImages(await callOp(x.def, agent, x.input, env));
      json = { ...(json as object), photos: lifted.json };
      content.push(...lifted.images);
    }
    const lifted = withImages(json);
    return {
      content: [
        { type: "text", text: part("serializing", () => JSON.stringify(lifted.json)) },
        ...lifted.images,
        ...content,
      ],
    };
  } catch (err) {
    if (err instanceof OpError && err.status !== 500) {
      const hint =
        err.status === 400
          ? ` (its fields: ${keysOf(def).join(", ") || "none"})`
          : err.status === 502
            ? " The marketplace failed; try again later or tell the user."
            : "";
      return refusal(`${label}: ${err.message}${hint}`);
    }
    onError?.(err, def.name);
    return refusal(`${label}: Dealscope hit an internal error (it's in the log). Tell the user.`);
  }
}

/** Mount /mcp: streamable HTTP, stateless, JSON responses. */
export function mountMcp(app: Hono, o: McpOptions): void {
  const tools = buildTools(o.ops);
  app.all("/mcp", async (c) => {
    const caller = o.caller(c);
    if (!caller) return c.json({ error: "sign in first" }, 401);
    const server = new Server(
      { name: "dealscope", title: "Dealscope", version: o.version },
      { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: toolsFor(tools, caller).map((t) => t.tool),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name } = req.params;
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      let result: CallToolResult | undefined;
      return measure(
        async () => {
          result = await callTool(tools, name, args, caller, o.env, o.onError);
          return result;
        },
        (m) => {
          // The names it has, so nothing a caller makes up is logged.
          const tool = tools.find((t) => t.tool.name === name);
          if (!tool) return;
          const action = [...tool.actions.keys()].find((a) => a === args.action);
          const answer = result?.content.find((x) => x.type === "text");
          o.onCall?.(action ? `${name} ${action}` : name, {
            ...m,
            characters: answer?.type === "text" ? answer.text.length : 0,
            failed: !result || result.isError === true,
          });
        },
      );
    });
    // No session id generator: stateless.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      void server.close();
    }
  });
}
