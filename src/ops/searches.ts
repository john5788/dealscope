// SPDX-License-Identifier: AGPL-3.0-or-later
// Searches, runs and results (design §9.2).
import { z } from "zod";
import {
  ASKING_WAIT_MS,
  loadingPrices,
  refreshAskingForListings,
  waitForAsking,
} from "../services/comparables.ts";
import { checkQuota, checkSchedule } from "../services/quotas.ts";
import { results } from "../services/results.ts";
import {
  createSearch,
  deleteSearch,
  editSearch,
  requireSearch,
  restoreArchivedSearch,
  restoreSearch,
  runAllTargets,
  runSearchesNow,
  runSearchNow,
  type SearchRow,
  searchRuns,
  searchSummaries,
  summarizeSearch,
} from "../services/searches.ts";
import { markUsed } from "../services/wants.ts";
import { Id, ListOpts, listOf, op, page } from "./op.ts";
import {
  ResultItemOut,
  RunOut,
  Schedule,
  SearchKindSchema,
  SearchOut,
  SearchParamsSchema,
} from "./schemas.ts";

const target = (id: number) => `search:${id}`;

export const listSearches = op({
  name: "list_searches",
  summary: "List your searches with their latest run and counts",
  description:
    'Your saved and scratch searches (and, with kind: "want", the ones wants generated), each with its latest run and how many listings are new, missing or gone. Archived searches (yours, or saved ones unused for 90 days) are left out unless includeArchived; restore one with restore_search. Use get_results for the listings themselves.',
  input: z
    .object({
      kind: SearchKindSchema.optional(),
      includeArchived: z.boolean().optional(),
      ...ListOpts,
    })
    .strict(),
  output: listOf(SearchOut),
  rest: { method: "GET", path: "/api/searches" },
  mcp: { tool: "searches", action: "list" },
  permission: "member",
  writes: false,
  handler: (ctx, i) =>
    page(
      searchSummaries(ctx.env.db, ctx.caller.userId, ctx.env.scheduling(), ctx.at, {
        ...(i.kind ? { kind: i.kind } : {}),
        ...(i.includeArchived ? { includeArchived: true } : {}),
      }).filter((s) => i.kind !== undefined || s.kind !== "want"),
      i,
    ),
});

export const createSearchOp = op({
  name: "create_search",
  summary: "Create a saved or scratch search",
  description:
    'A broad query to run across the marketplaces. Use kind "scratch" to explore wording (it expires in 7 days unless promoted). For a specific product, create a want instead. Query operators: -word excludes, +word requires, "a phrase" requires the phrase.',
  input: z
    .object({
      query: z.string().min(1),
      kind: z.enum(["saved", "scratch"]).default("saved"),
      name: z.string().optional(),
      params: SearchParamsSchema.optional(),
      scheduleMinutes: Schedule.optional(),
    })
    .strict(),
  output: SearchOut,
  rest: { method: "POST", path: "/api/searches" },
  mcp: { tool: "searches", action: "create" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const s = e.after as { id: number };
    deleteSearch(ctx.env.db, ctx.caller.userId, s.id, { actor: "user" });
  },
  handler(ctx, i) {
    checkQuota(ctx.env, ctx.caller, i.kind === "saved" ? "saved_searches" : "scratch_searches");
    checkSchedule(ctx.env, ctx.caller, i.scheduleMinutes);
    const s = createSearch(
      ctx.env.db,
      ctx.caller.userId,
      {
        query: i.query,
        kind: i.kind,
        ...(i.name !== undefined ? { name: i.name } : {}),
        ...(i.params ? { params: i.params } : {}),
        ...(i.scheduleMinutes !== undefined ? { scheduleMinutes: i.scheduleMinutes } : {}),
        createdBy: ctx.caller.actor,
      },
      ctx.at,
    );
    ctx.log({ target: target(s.id), after: { id: s.id, name: s.name } });
    return summarizeSearch(ctx.env.db, s, ctx.env.scheduling(), ctx.at);
  },
});

export const updateSearchOp = op({
  name: "update_search",
  summary: "Rename, change the query, params or schedule, archive, or promote a scratch search",
  input: z
    .object({
      searchId: Id,
      name: z.string().optional(),
      query: z.string().min(1).optional(),
      params: SearchParamsSchema.optional(),
      scheduleMinutes: Schedule.optional(),
      archived: z.boolean().optional(),
      promote: z.literal(true).optional(),
    })
    .strict(),
  output: SearchOut,
  rest: { method: "PATCH", path: "/api/searches/:searchId" },
  mcp: { tool: "searches", action: "update" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => restoreSearch(ctx.env.db, ctx.caller.userId, e.before as SearchRow),
  handler(ctx, i) {
    const { searchId, ...edit } = i;
    const current = requireSearch(ctx.env.db, ctx.caller.userId, searchId);
    if (i.promote && current.kind === "scratch") checkQuota(ctx.env, ctx.caller, "saved_searches");
    if (i.archived === false && current.archived_at && current.kind !== "want") {
      checkQuota(
        ctx.env,
        ctx.caller,
        current.kind === "saved" ? "saved_searches" : "scratch_searches",
      );
    }
    checkSchedule(ctx.env, ctx.caller, i.scheduleMinutes);
    const { before, after } = editSearch(
      ctx.env.db,
      ctx.caller.userId,
      searchId,
      Object.fromEntries(Object.entries(edit).filter(([, v]) => v !== undefined)),
      ctx.at,
    );
    ctx.log({ target: target(searchId), before, after: edit });
    return summarizeSearch(ctx.env.db, after, ctx.env.scheduling(), ctx.at);
  },
});

export const deleteSearchOp = op({
  name: "delete_search",
  summary: "Delete a search with its runs and history",
  description:
    "Deletes the search, its runs and its change history; this can't be undone. You may delete only your own scratch searches, unless the user explicitly asked (then pass userAsked: true). Prefer archiving (update_search with archived: true).",
  input: z.object({ searchId: Id, userAsked: z.boolean().optional() }).strict(),
  output: z.object({ deleted: z.number() }),
  rest: { method: "DELETE", path: "/api/searches/:searchId" },
  mcp: { tool: "searches", action: "delete" },
  permission: "member",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const s = deleteSearch(ctx.env.db, ctx.caller.userId, i.searchId, {
      actor: ctx.caller.actor,
      ...(i.userAsked ? { userAsked: true } : {}),
    });
    ctx.log({ target: target(s.id), before: { name: s.name, query: s.query, kind: s.kind } });
    return { deleted: s.id };
  },
});

export const runSearchOp = op({
  name: "run_search",
  summary: "Run a search now",
  description:
    "Searches every enabled marketplace now and returns when the run finishes: what each source returned and how many changes it found. If the search is already queued or running, this waits for that run. Listings it no longer found are checked after the answer (availability.pending is how many, at most): get_results then says which are gone. When most results matched no catalog model, catalogLookup is the phrase, and catalogLookupQueued says whether it's being mined in the background.",
  input: z.object({ searchId: Id }).strict(),
  output: RunOut,
  rest: { method: "POST", path: "/api/searches/:searchId/run" },
  mcp: { tool: "searches", action: "run" },
  permission: "member",
  writes: true,
  async: true,
  undo: "never",
  async handler(ctx, i) {
    const r = await runSearchNow(
      ctx.env,
      ctx.caller.userId,
      i.searchId,
      ctx.caller.actor === "agent" ? "agent" : "ui",
    );
    ctx.log({
      target: `run:${r.runId}`,
      after: { searchId: i.searchId, status: r.status, changes: r.changes },
    });
    return r;
  },
});

export const runAllOp = op({
  name: "run_all",
  summary: "Run all your saved searches and active wants now",
  input: z.object({}).strict(),
  output: z.object({
    runs: z.array(
      z.object({
        searchId: z.number(),
        status: z.string(),
        changes: z.number(),
        error: z.string().nullable(),
      }),
    ),
  }),
  rest: { method: "POST", path: "/api/searches/run-all" },
  mcp: { tool: "searches", action: "run_all" },
  permission: "member",
  writes: true,
  async: true,
  undo: "never",
  async handler(ctx) {
    const ids = runAllTargets(ctx.env.db, ctx.caller.userId);
    const out = await runSearchesNow(
      ctx.env,
      ctx.caller.userId,
      ids,
      ctx.caller.actor === "agent" ? "agent" : "ui",
    );
    const runs = out.map((o) => ({
      searchId: o.searchId,
      status: o.result?.status ?? "failed",
      changes: o.result?.changes ?? 0,
      error: o.error ?? o.result?.error ?? null,
    }));
    ctx.log({ target: "runs:all", after: { searches: ids.length } });
    return { runs };
  },
});

export const listRunsOp = op({
  name: "list_runs",
  summary: "A search's runs, newest first, with per-source results",
  input: z.object({ searchId: Id, ...ListOpts }).strict(),
  output: listOf(
    z.object({
      id: z.number(),
      seq: z.number(),
      trigger: z.string(),
      status: z.string(),
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      sourceResults: z.array(z.unknown()),
    }),
  ),
  rest: { method: "GET", path: "/api/searches/:searchId/runs" },
  mcp: { tool: "searches", action: "list_runs" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => page(searchRuns(ctx.env.db, ctx.caller.userId, i.searchId), i, 20),
});

/** In a short row when they say something: not null, false, 0 or an empty list. */
const WHEN_TRUE = [
  "new",
  "missing",
  "stillUp",
  "gone",
  "droppedThisRun",
  "hidden",
  "wrongProduct",
  "distanceUnknown",
  "targetMet",
  "tooMuch",
  "verdict",
  "level",
  "model",
  "modelId",
  "location",
  "typical",
  "targetPrice",
  "warnings",
  "sameItem",
  "vote",
  "noteCount",
] as const;

/** A result as an assistant gets it unless it names fields: what a shortlist needs. */
function briefResult(item: Record<string, unknown>): Record<string, unknown> {
  const i = item as unknown as z.output<typeof ResultItemOut>;
  const says = (v: unknown) => !!v && !(Array.isArray(v) && v.length === 0);
  // Buy It Now at the price shown is what a listing is unless it says otherwise.
  const otherwise = i.buying?.formats.some((f) => f !== "buy_it_now");
  return {
    listingId: i.listingId,
    source: i.source,
    title: i.title,
    url: i.url,
    price: i.price,
    // 0 is free shipping, and 0 miles is here.
    ...(i.shipping !== null ? { shipping: i.shipping } : {}),
    ...(i.distanceMiles !== null ? { distanceMiles: i.distanceMiles } : {}),
    ...(i.firstPrice !== i.price ? { firstPrice: i.firstPrice } : {}),
    score: i.score,
    reasons: i.reasons,
    ...Object.fromEntries(WHEN_TRUE.filter((k) => says(i[k])).map((k) => [k, i[k]])),
    ...(otherwise ? { buying: i.buying } : {}),
  };
}

export const getResults = op({
  name: "get_results",
  summary: "Ranked results for a search, a want, or your marked listings, with filters",
  description:
    "Listings for one search (searchId) or want (wantId), or with neither the listings you marked (saved, passed, bought, too much), ranked by score with the reasons behind it. Filters: newOnly, droppedOnly, hidePassed, hideTooMuch, savedOnly, includeHidden, includeGone. Sort: score (default), price_asc, price_desc, biggest_drop. groupByProduct groups listing ids by catalog model. Rows are short and leave out what is empty, false or unchanged (no `gone` means it isn't; no `firstPrice` means the price never changed). Name fields for others: scoreParts (how the score was reached), baseScore, imageUrl, previousPrice, firstSeenAt; or \"all\". pricesPending: eBay's asking prices are still coming, so scores may change.",
  input: z
    .object({
      searchId: Id.optional(),
      wantId: Id.optional(),
      newOnly: z.boolean().optional(),
      droppedOnly: z.boolean().optional(),
      hidePassed: z.boolean().optional(),
      hideTooMuch: z.boolean().optional(),
      savedOnly: z.boolean().optional(),
      includeHidden: z.boolean().optional(),
      includeGone: z.boolean().optional(),
      sort: z.enum(["score", "price_asc", "price_desc", "biggest_drop"]).optional(),
      groupByProduct: z.boolean().optional(),
      ...ListOpts,
    })
    .strict(),
  output: listOf(ResultItemOut).extend({
    latestRun: z.object({ id: z.number(), seq: z.number(), status: z.string() }).nullable(),
    groups: z
      .array(
        z.object({
          modelId: z.number().nullable(),
          model: z.string(),
          listingIds: z.array(z.number()),
        }),
      )
      .nullable(),
    pricesPending: z
      .boolean()
      .describe(
        "eBay's asking prices for some of these are still being fetched: scores may change, so ask again in a little while if they matter.",
      ),
  }),
  brief: briefResult,
  rest: { method: "GET", path: "/api/results" },
  mcp: { tool: "get_results" },
  permission: "member",
  writes: false,
  // Expired eBay asking prices are fetched before the listings are scored (design §8.2).
  async: true,
  async handler(ctx, i) {
    if (i.searchId !== undefined) requireSearch(ctx.env.db, ctx.caller.userId, i.searchId);
    markUsed(
      ctx.env.db,
      ctx.caller.userId,
      {
        ...(i.searchId !== undefined ? { searchIds: [i.searchId] } : {}),
        ...(i.wantId !== undefined ? { wantIds: [i.wantId] } : {}),
      },
      ctx.at,
    );
    const get = () =>
      results(
        ctx.env.db,
        ctx.caller.userId,
        i,
        ctx.at,
        ctx.env.rankingWeights(),
        loadingPrices(ctx.env),
      );
    const ids = get().items.map((x) => x.listingId);
    const pricesPending = await waitForAsking(
      refreshAskingForListings(ctx.env, ctx.caller.userId, ids),
      ctx.caller.actor === "agent" ? ASKING_WAIT_MS : null,
    );
    // The same answer, kept, unless new prices came.
    const r = get();
    return { ...page(r.items, i), latestRun: r.latestRun, groups: r.groups, pricesPending };
  },
});

export const restoreSearchOp = op({
  name: "restore_search",
  summary: "Restore an archived search and run it once",
  description:
    "A saved search nobody used for 90 days is archived: it stops running and lets go of its listings, but stays listed (list_searches with includeArchived). Restoring makes it run again on its schedule, and runs it now.",
  input: z.object({ searchId: Id }).strict(),
  output: z.object({ search: SearchOut, run: RunOut.nullable(), error: z.string().nullable() }),
  rest: { method: "POST", path: "/api/searches/:searchId/restore" },
  mcp: { tool: "searches", action: "restore" },
  permission: "member",
  writes: true,
  async: true,
  undo: "never",
  async handler(ctx, i) {
    const current = requireSearch(ctx.env.db, ctx.caller.userId, i.searchId);
    if (current.kind !== "want" && current.archived_at)
      checkQuota(
        ctx.env,
        ctx.caller,
        current.kind === "saved" ? "saved_searches" : "scratch_searches",
      );
    restoreArchivedSearch(ctx.env.db, ctx.caller.userId, i.searchId, ctx.at);
    ctx.log({ target: target(i.searchId), after: { restored: true } });
    const [r] = await runSearchesNow(
      ctx.env,
      ctx.caller.userId,
      [i.searchId],
      ctx.caller.actor === "agent" ? "agent" : "ui",
    );
    return {
      search: summarizeSearch(
        ctx.env.db,
        requireSearch(ctx.env.db, ctx.caller.userId, i.searchId),
        ctx.env.scheduling(),
        ctx.at,
      ),
      run: r?.result ?? null,
      error: r?.error ?? null,
    };
  },
});

export const SEARCH_OPS = [
  listSearches,
  createSearchOp,
  updateSearchOp,
  deleteSearchOp,
  restoreSearchOp,
  runSearchOp,
  runAllOp,
  listRunsOp,
  getResults,
];
