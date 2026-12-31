// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants (design §7.1, §9.2): a product you're looking for, matched across the shared pool.
import { z } from "zod";
import { SearchParamsSchema } from "../domain/source-settings.ts";
import { refreshWantAsking } from "../services/comparables.ts";
import { ServiceError } from "../services/errors.ts";
import { checkQuota, checkSchedule } from "../services/quotas.ts";
import { runSearchesNow, searchToWant, unarchiveSearch } from "../services/searches.ts";
import {
  createWant,
  deleteWant,
  editWant,
  getWantRow,
  listWantRows,
  markUsed,
  restoreWant,
  restoreWantFields,
  setWantParams,
  setWantQueries,
  type WantCreated,
  type WantRow,
  wantFromListing,
  wantMatchCounts,
  wantNextRun,
  wantQueries,
  wantResults,
  wantSearchIds,
  wantTargets,
} from "../services/wants.ts";
import {
  Id,
  ListOpts,
  listOf,
  notFound,
  type OpContext,
  op,
  page,
  type UndoContext,
} from "./op.ts";
import { Money, RunOut, Schedule, WantOut } from "./schemas.ts";

const target = (id: number) => `want:${id}`;

function wantOut(ctx: OpContext, w: WantRow): z.infer<typeof WantOut> {
  const { db } = ctx.env;
  const targets = wantTargets(db, w);
  return {
    id: w.id,
    name: w.name,
    products: targets.products,
    line: targets.line,
    textFilter: w.textFilter,
    targetPrice: w.targetPrice,
    maxPrice: w.maxPrice,
    condition: w.condition,
    params: SearchParamsSchema.parse(JSON.parse(w.paramsJson)),
    status: w.status,
    scheduleMinutes: w.scheduleMinutes,
    nextRunAt: wantNextRun(db, w, ctx.env.scheduling()),
    createdBy: w.createdBy,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    lastUsedAt: w.lastUsedAt,
    archivedAt: w.archivedAt,
    snapshot: w.snapshot,
    queries: wantQueries(db, w.userId, w.id),
  };
}

const NO_MATCHES = { match: 0, likely: 0, mismatch: 0 };

function requireWant(ctx: OpContext, id: number): WantRow {
  const w = getWantRow(ctx.env.db, ctx.caller.userId, id);
  if (!w) throw notFound("want");
  return w;
}

const CreatedOut = z.object({
  want: WantOut,
  /** True when the catalog doesn't know the product: the want matches on its words alone. */
  temporary: z.boolean(),
  /** want_match changes written for listings already in the pool. */
  matches: z.number(),
  /** When a product is still provisional: the phrase queued for another catalog sample. */
  lookup: z.string().nullable(),
});

function created(ctx: OpContext, c: WantCreated) {
  if (c.lookup) ctx.env.lookups?.request(c.lookup);
  ctx.log({ target: target(c.wantId), after: { id: c.wantId, queries: c.queries } });
  return {
    want: wantOut(ctx, requireWant(ctx, c.wantId)),
    temporary: c.temporary,
    matches: c.matches,
    lookup: c.lookup,
  };
}

const undoCreate = (ctx: UndoContext, e: { after: unknown }) => {
  deleteWant(ctx.env.db, ctx.caller.userId, (e.after as { id: number }).id);
};

const WantFields = {
  name: z.string().optional(),
  targetPrice: Money.nullable().optional(),
  /** A hard ceiling: listings priced over it are left out of the want's matches entirely. */
  maxPrice: Money.nullable().optional(),
  condition: z.enum(["new", "used"]).nullable().optional(),
  params: SearchParamsSchema.optional(),
  scheduleMinutes: Schedule.optional(),
};

const strip = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };

export const listWants = op({
  name: "list_wants",
  summary: "List your wants",
  description:
    'Archived wants (unused for 90 days) are left out unless you ask for status: "archived"; restore one with restore_want.',
  input: z
    .object({
      status: z.enum(["active", "paused", "found", "archived"]).optional(),
      ...ListOpts,
    })
    .strict(),
  output: listOf(
    WantOut.extend({
      /** Listings still up matching it, per level. */
      matches: z.object({ match: z.number(), likely: z.number(), mismatch: z.number() }),
    }),
  ),
  rest: { method: "GET", path: "/api/wants" },
  mcp: { tool: "wants", action: "list" },
  permission: "member",
  writes: false,
  handler: (ctx, i) =>
    page(
      listWantRows(ctx.env.db, ctx.caller.userId)
        .filter((w) => (i.status ? w.status === i.status : w.status !== "archived"))
        .map((w) => ({
          ...wantOut(ctx, w),
          matches:
            w.status === "archived"
              ? NO_MATCHES
              : wantMatchCounts(ctx.env.db, ctx.caller.userId, w.id, ctx.at),
        })),
      i,
    ),
});

export const createWantOp = op({
  name: "create_want",
  summary:
    "Create a want: specific catalog products, a whole product line, or words for a product the catalog doesn't know",
  description:
    'Give productIds (any of them will do, e.g. a battery and its 2-pack), lineId for a whole line ("any Fenix 8", the line key from search_catalog), or spec in plain words ("Fenix 8 51mm AMOLED"). If the catalog doesn\'t know the product, the want matches on its words (temporary: true); say so to the user. Find products with search_catalog first; use request_catalog_lookup if one is missing. Never invent products.',
  input: z
    .object({
      spec: z.string().min(1).optional(),
      productIds: z.array(Id).min(1).max(20).optional(),
      lineId: z.string().min(1).optional(),
      textFilter: z.string().nullable().optional(),
      ...WantFields,
    })
    .strict(),
  output: CreatedOut,
  rest: { method: "POST", path: "/api/wants" },
  mcp: { tool: "wants", action: "create" },
  permission: "member",
  writes: true,
  undo: undoCreate,
  handler: (ctx, i) => {
    checkQuota(ctx.env, ctx.caller, "wants");
    checkSchedule(ctx.env, ctx.caller, i.scheduleMinutes);
    const { lineId, ...rest } = strip(i);
    return created(
      ctx,
      createWant(
        ctx.env.db,
        ctx.caller.userId,
        { ...rest, ...(lineId !== undefined ? { line: lineId } : {}), createdBy: ctx.caller.actor },
        ctx.at,
      ),
    );
  },
});

export const updateWantOp = op({
  name: "update_want",
  summary:
    "Change a want: its products or line, prices, status, schedule, or its generated queries",
  input: z
    .object({
      wantId: Id,
      productIds: z.array(Id).max(20).optional(),
      lineId: z.string().min(1).nullable().optional(),
      textFilter: z.string().nullable().optional(),
      status: z.enum(["active", "paused", "found"]).optional(),
      /** Replace the generated queries (one to six). */
      queries: z.array(z.string().min(1)).min(1).max(6).optional(),
      ...WantFields,
    })
    .strict(),
  output: WantOut,
  rest: { method: "PATCH", path: "/api/wants/:wantId" },
  mcp: { tool: "wants", action: "update" },
  permission: "member",
  writes: true,
  undo(ctx, e) {
    const before = e.before as { want: WantRow; queries: string[] };
    restoreWantFields(ctx.env.db, ctx.caller.userId, before.want, ctx.at);
    setWantParams(
      ctx.env.db,
      ctx.caller.userId,
      before.want.id,
      SearchParamsSchema.parse(JSON.parse(before.want.paramsJson)),
      ctx.at,
    );
    const now = wantQueries(ctx.env.db, ctx.caller.userId, before.want.id);
    if (JSON.stringify(now) !== JSON.stringify(before.queries)) {
      setWantQueries(ctx.env.db, ctx.caller.userId, before.want.id, before.queries, ctx.at);
    }
  },
  handler(ctx, i) {
    const before = requireWant(ctx, i.wantId);
    checkSchedule(ctx.env, ctx.caller, i.scheduleMinutes);
    const queriesBefore = wantQueries(ctx.env.db, ctx.caller.userId, i.wantId);
    const { wantId, queries, params, lineId, ...fields } = strip(i);
    const rest = { ...fields, ...(lineId !== undefined ? { line: lineId } : {}) };
    const patch = Object.keys(rest).length ? rest : null;
    if (!patch && !queries && !params) throw new ServiceError("Nothing to change.");
    if (params) setWantParams(ctx.env.db, ctx.caller.userId, wantId, params, ctx.at);
    if (patch) editWant(ctx.env.db, ctx.caller.userId, wantId, patch, ctx.at);
    if (queries) setWantQueries(ctx.env.db, ctx.caller.userId, wantId, queries, ctx.at);
    markUsed(ctx.env.db, ctx.caller.userId, { wantIds: [wantId] }, ctx.at);
    ctx.log({ target: target(wantId), before: { want: before, queries: queriesBefore }, after: i });
    return wantOut(ctx, requireWant(ctx, wantId));
  },
});

export const deleteWantOp = op({
  name: "delete_want",
  summary: "Delete a want and its generated searches",
  description:
    'Can\'t be undone. You may delete a want only when the user explicitly asked (userAsked: true); otherwise pause it (update_want with status: "paused").',
  input: z.object({ wantId: Id, userAsked: z.boolean().optional() }).strict(),
  output: z.object({ deleted: z.number() }),
  rest: { method: "DELETE", path: "/api/wants/:wantId" },
  mcp: { tool: "wants", action: "delete" },
  permission: "member",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const w = requireWant(ctx, i.wantId);
    if (ctx.caller.actor === "agent" && !i.userAsked) {
      throw new ServiceError(
        "You can delete a want only when the user explicitly asked (userAsked: true). Pause it instead.",
        "forbidden",
      );
    }
    deleteWant(ctx.env.db, ctx.caller.userId, w.id);
    ctx.log({ target: target(w.id), before: { name: w.name } });
    return { deleted: w.id };
  },
});

export const runWantOp = op({
  name: "run_want",
  summary: "Run a want's generated searches now",
  input: z.object({ wantId: Id }).strict(),
  output: z.object({ runs: z.array(RunOut.nullable()), errors: z.array(z.string()) }),
  rest: { method: "POST", path: "/api/wants/:wantId/run" },
  mcp: { tool: "wants", action: "run" },
  permission: "member",
  writes: true,
  async: true,
  undo: "never",
  async handler(ctx, i) {
    const w = requireWant(ctx, i.wantId);
    if (w.status === "archived")
      throw new ServiceError(
        "This want is archived. Restore it (restore_want), which also runs it.",
      );
    const ids = wantSearchIds(ctx.env.db, ctx.caller.userId, w.id);
    const out = await runSearchesNow(
      ctx.env,
      ctx.caller.userId,
      ids,
      ctx.caller.actor === "agent" ? "agent" : "ui",
    );
    ctx.log({ target: `runs:want:${w.id}`, after: { searches: ids.length } });
    return {
      runs: out.map((o) => o.result),
      errors: out.flatMap((o) => (o.error ? [o.error] : [])),
    };
  },
});

export const getWantMatches = op({
  name: "get_want_matches",
  summary: "A want's matches across the shared listing pool, by level, ranked",
  description:
    "Listings matching the want (match), possibly matching it (likely: something is unknown, disputed or provisional), and mismatches its own searches found. Resolve likely ones by reading details and photos, then add_claim with evidence.",
  input: z
    .object({ wantId: Id, level: z.enum(["match", "likely", "mismatch"]).optional(), ...ListOpts })
    .strict(),
  output: listOf(
    z.object({
      listingId: z.number(),
      level: z.enum(["match", "likely", "mismatch"]),
      score: z.number(),
      reasons: z.array(z.string()),
      warnings: z.array(z.string()),
    }),
  ),
  rest: { method: "GET", path: "/api/wants/:wantId/matches" },
  mcp: { tool: "wants", action: "matches" },
  permission: "member",
  writes: false,
  // Expired eBay asking prices are fetched before the listings are scored (design §8.2).
  async: true,
  async handler(ctx, i) {
    const w = requireWant(ctx, i.wantId);
    if (w.status === "archived")
      throw new ServiceError(
        "This want is archived, so it has no matches now; its snapshot says what it had found. Restore it with restore_want.",
      );
    markUsed(ctx.env.db, ctx.caller.userId, { wantIds: [w.id] }, ctx.at);
    await refreshWantAsking(ctx.env, ctx.caller.userId, i.wantId);
    const all = wantResults(
      ctx.env.db,
      ctx.caller.userId,
      i.wantId,
      ctx.at,
      ctx.env.rankingWeights(),
    );
    return page(
      all.filter((m) => !i.level || m.level === i.level),
      i,
    );
  },
});

export const wantFromListingOp = op({
  name: "want_from_listing",
  summary:
    "Create a want from a listing: its product, one or more of the products it could be, or its whole line",
  description:
    "When the listing could be one of several products, give productIds from its candidates (get_listing), or leave them out to want all of them. wholeLine wants every product in its line.",
  input: z
    .object({
      listingId: Id,
      productIds: z.array(Id).min(1).max(20).optional(),
      wholeLine: z.boolean().optional(),
      ...WantFields,
    })
    .strict(),
  output: CreatedOut,
  rest: { method: "POST", path: "/api/listings/:listingId/want" },
  mcp: { tool: "wants", action: "from_listing" },
  permission: "member",
  writes: true,
  undo: undoCreate,
  handler: (ctx, i) => {
    checkQuota(ctx.env, ctx.caller, "wants");
    checkSchedule(ctx.env, ctx.caller, i.scheduleMinutes);
    const { listingId, ...rest } = strip(i);
    return created(
      ctx,
      wantFromListing(
        ctx.env.db,
        ctx.caller.userId,
        listingId,
        { ...rest, createdBy: ctx.caller.actor },
        ctx.at,
      ),
    );
  },
});

export const wantFromSearchOp = op({
  name: "want_from_search",
  summary:
    "Make a want from a search's words; a scratch search is archived, a saved search is kept",
  input: z.object({ searchId: Id }).strict(),
  output: CreatedOut,
  rest: { method: "POST", path: "/api/searches/:searchId/want" },
  mcp: { tool: "wants", action: "from_search" },
  permission: "member",
  writes: true,
  undo(ctx, e) {
    const { id, searchId, archived } = e.after as {
      id: number;
      searchId: number;
      archived?: boolean;
    };
    deleteWant(ctx.env.db, ctx.caller.userId, id);
    if (archived) unarchiveSearch(ctx.env.db, ctx.caller.userId, searchId);
  },
  handler(ctx, i) {
    checkQuota(ctx.env, ctx.caller, "wants");
    const c = searchToWant(ctx.env.db, ctx.caller.userId, i.searchId, ctx.caller.actor, ctx.at);
    if (c.lookup) ctx.env.lookups?.request(c.lookup);
    ctx.log({
      target: target(c.wantId),
      after: { id: c.wantId, searchId: i.searchId, archived: c.archived },
    });
    return {
      want: wantOut(ctx, requireWant(ctx, c.wantId)),
      temporary: c.temporary,
      matches: c.matches,
      lookup: c.lookup,
    };
  },
});

export const restoreWantOp = op({
  name: "restore_want",
  summary: "Restore an archived want: rebuild its searches from today's catalog and run them once",
  description:
    "A want nobody used for 90 days is archived: its searches are deleted and its listings may be pruned, but it stays listed with a snapshot of what it had found. Restoring makes it active again with freshly generated queries (merged products followed; products the catalog no longer has are dropped and listed in removedProducts), then runs it.",
  input: z.object({ wantId: Id }).strict(),
  output: z.object({
    want: WantOut,
    removedProducts: z.array(z.number()),
    runs: z.array(RunOut.nullable()),
    errors: z.array(z.string()),
  }),
  rest: { method: "POST", path: "/api/wants/:wantId/restore" },
  mcp: { tool: "wants", action: "restore" },
  permission: "member",
  writes: true,
  async: true,
  undo: "never",
  async handler(ctx, i) {
    requireWant(ctx, i.wantId);
    const r = restoreWant(ctx.env.db, ctx.caller.userId, i.wantId, ctx.at);
    ctx.log({ target: target(i.wantId), after: { restored: true, queries: r.queries } });
    const out = await runSearchesNow(
      ctx.env,
      ctx.caller.userId,
      r.searchIds,
      ctx.caller.actor === "agent" ? "agent" : "ui",
    );
    return {
      want: wantOut(ctx, requireWant(ctx, i.wantId)),
      removedProducts: r.removedProducts,
      runs: out.map((o) => o.result),
      errors: out.flatMap((o) => (o.error ? [o.error] : [])),
    };
  },
});

export const WANT_OPS = [
  listWants,
  createWantOp,
  updateWantOp,
  deleteWantOp,
  runWantOp,
  restoreWantOp,
  getWantMatches,
  wantFromListingOp,
  wantFromSearchOp,
];
