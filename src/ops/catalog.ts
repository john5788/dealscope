// SPDX-License-Identifier: AGPL-3.0-or-later
// The product catalog and comparables (design §7.2, §8, §9.2). Browsing and lookups are for
// everyone; reject, merge, split and the report are the owner's.
import { z } from "zod";
import { addModelByHand, findModelByName, lookupCatalog } from "../services/catalog.ts";
import {
  catalogReport,
  deleteModel,
  listRejectedModels,
  type MergeRecord,
  mergeModels,
  modelDetails,
  listNewModels as newModels,
  recheckAllListings,
  rejectModel,
  restoreModel,
  restoreRejected,
  searchCatalog,
  splitModel,
  undoMerge,
} from "../services/catalog-admin.ts";
import { type ComparablesView, comparablesFor } from "../services/comparables.ts";
import { Id, ListOpts, listOf, notFound, op, page, typed } from "./op.ts";
import { Constraints } from "./schemas.ts";

const ModelOut = z.object({
  id: z.number(),
  key: z.string(),
  brand: z.string(),
  family: z.string(),
  model: z.string(),
  series: z.string().nullable(),
  displayName: z.string(),
  status: z.enum(["provisional", "established", "rejected"]),
  mergedInto: z.number().nullable(),
});

export const searchCatalogOp = op({
  name: "search_catalog",
  summary: "Find catalog models by name or alias; without q, list them all",
  description:
    "Use before create_want or add_claim to get a model's id. If nothing matches, request_catalog_lookup mines eBay for it. Never invent model names.",
  input: z.object({ q: z.string().min(1).optional(), ...ListOpts }).strict(),
  output: listOf(ModelOut),
  rest: { method: "GET", path: "/api/catalog" },
  mcp: { tool: "catalog", action: "search" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => page(searchCatalog(ctx.env.db, i.q), i, 20),
});

export const getModelOp = op({
  name: "get_model",
  summary: "A catalog model: its axes and their values, aliases, MPNs and status",
  input: z.object({ modelId: Id }).strict(),
  output: ModelOut.extend({
    aliases: z.array(z.string()),
    axes: z.array(z.object({ axis: z.string(), value: z.string(), origin: z.string() })),
    mpns: z.array(z.object({ mpn: z.string(), axes: Constraints })),
    resolvesTo: z.number().nullable(),
  }),
  rest: { method: "GET", path: "/api/catalog/models/:modelId" },
  mcp: { tool: "catalog", action: "get_model" },
  permission: "member",
  writes: false,
  handler(ctx, i) {
    const m = modelDetails(ctx.env.db, i.modelId);
    if (!m) throw notFound("model");
    return m;
  },
});

export const requestLookup = op({
  name: "request_catalog_lookup",
  summary: "Mine eBay for a product phrase now, adding models and axes to the catalog",
  input: z.object({ phrase: z.string().min(2).max(120) }).strict(),
  output: z.object({
    query: z.string(),
    method: z.enum(["ebay", "titles"]),
    sampled: z.number(),
    created: z.array(z.string()),
    established: z.array(z.string()),
    reclassified: z.number(),
    /** Every product the sample named, new or already known, most listings first. */
    models: z.array(z.object({ id: z.number(), displayName: z.string() })),
    /** Products the sample named that the owner rejected: restore_model brings one back. */
    rejected: z.array(z.object({ id: z.number(), displayName: z.string() })),
  }),
  rest: { method: "POST", path: "/api/catalog/lookup" },
  mcp: { tool: "catalog", action: "lookup" },
  permission: "member",
  // Shared catalog mining: logged as activity, not personal state to undo.
  writes: true,
  async: true,
  undo: "never",
  async handler(ctx, i) {
    const r = await lookupCatalog(
      { db: ctx.env.db, ebay: ctx.env.ebay(), now: ctx.env.now },
      i.phrase,
    );
    ctx.log({
      target: `lookup:${r.query}`,
      after: { method: r.method, created: r.created.length },
    });
    return {
      query: r.query,
      method: r.method,
      sampled: r.sampled,
      created: r.created.map(String),
      established: r.established.map(String),
      reclassified: r.reclassified,
      models: r.models,
      rejected: r.rejected,
    };
  },
});

const ModelName = { brand: z.string().min(1).max(60), name: z.string().min(1).max(120) };

export const findModelOp = op({
  name: "find_model",
  summary: "The catalog model a brand and model name stand for exactly, or null",
  description:
    'Exact, unlike search_catalog: brand "Garmin" and name "Fenix 8" find the Fenix 8 and never the Fenix 8 Pro. Use it after request_catalog_lookup to see whether the lookup learned the product.',
  input: z.object(ModelName).strict(),
  output: z
    .object({ modelId: z.number(), key: z.string(), displayName: z.string(), status: z.string() })
    .nullable(),
  rest: { method: "GET", path: "/api/catalog/find" },
  mcp: { tool: "catalog", action: "find" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => findModelByName(ctx.env.db, i),
});

export const addModelOp = op({
  name: "add_model",
  summary: "Add a model to the catalog by hand, when a lookup couldn't learn it",
  description:
    'Only after request_catalog_lookup found nothing for the product, and only for a product the user named. Give the brand and the model\'s name as sellers write it ("Fenix 8", not just "Fenix"). It starts provisional with no axes; a later lookup with eBay fills in this same model. Never invent models.',
  input: z.object({ brand: z.string().min(1).max(60), name: z.string().min(1).max(120) }).strict(),
  output: z.object({
    modelId: z.number(),
    key: z.string(),
    displayName: z.string(),
    created: z.boolean(),
    reclassified: z.number(),
  }),
  rest: { method: "POST", path: "/api/catalog/models" },
  mcp: { tool: "catalog", action: "add_model" },
  permission: "member",
  // Shared catalog, like a lookup: logged as activity; the owner can reject or merge the model.
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const r = addModelByHand(ctx.env.db, i, ctx.at);
    ctx.log({ target: `model:${r.modelId}`, after: { key: r.key, created: r.created } });
    return r;
  },
});

export const listNewModelsOp = op({
  name: "list_new_models",
  summary: "Recently found provisional models, with example listing titles",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(ModelOut.extend({ examples: z.array(z.string()) })),
  rest: { method: "GET", path: "/api/catalog/new" },
  mcp: { tool: "catalog", action: "list_new" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => page(newModels(ctx.env.db, 200), i, 20),
});

export const rejectModelOp = op({
  name: "reject_model",
  summary: "Reject a mined model: classification stops using it (owner)",
  input: z.object({ modelId: Id }).strict(),
  output: z.object({ modelId: z.number(), previous: z.string() }),
  rest: { method: "POST", path: "/api/catalog/models/:modelId/reject" },
  mcp: { tool: "admin", action: "reject_model" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => {
    const b = e.before as { modelId: number; status: "provisional" | "established" };
    restoreModel(ctx.env.db, ctx.caller.userId, b.modelId, b.status, ctx.at);
  },
  handler(ctx, i) {
    const previous = rejectModel(ctx.env.db, ctx.caller.userId, i.modelId, ctx.at);
    ctx.log({ target: `model:${i.modelId}`, before: { modelId: i.modelId, status: previous } });
    return { modelId: i.modelId, previous };
  },
});

export const listRejectedModelsOp = op({
  name: "list_rejected_models",
  summary: "Products the owner rejected, latest first (owner)",
  description:
    "A rejected product isn't used to sort listings, and lookups don't learn it again. restore_model brings one back.",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(ModelOut),
  rest: { method: "GET", path: "/api/catalog/rejected" },
  mcp: { tool: "admin", action: "list_rejected_models" },
  permission: "owner",
  writes: false,
  handler: (ctx, i) => page(listRejectedModels(ctx.env.db), i, 50),
});

export const restoreModelOp = op({
  name: "restore_model",
  summary: "Bring back a rejected product (owner); listings are re-sorted",
  input: z.object({ modelId: Id }).strict(),
  output: z.object({ modelId: z.number() }),
  rest: { method: "POST", path: "/api/catalog/models/:modelId/restore" },
  mcp: { tool: "admin", action: "restore_model" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => {
    const { modelId } = e.after as { modelId: number };
    rejectModel(ctx.env.db, ctx.caller.userId, modelId, ctx.at);
  },
  handler(ctx, i) {
    restoreRejected(ctx.env.db, ctx.caller.userId, i.modelId, ctx.at);
    ctx.log({ target: `model:${i.modelId}`, after: { modelId: i.modelId } });
    return { modelId: i.modelId };
  },
});

export const deleteModelOp = op({
  name: "delete_model",
  summary: "Delete a product for good (owner); a later lookup may learn it again",
  description:
    "Unlike reject_model, nothing remembers it. Its names, variants and part numbers go with it, claims that listings are it are withdrawn, and its listings are re-checked. Refused while wants or price notes use it. Can't be undone.",
  input: z.object({ modelId: Id }).strict(),
  output: z.object({
    deleted: z.array(z.number()),
    displayName: z.string(),
    rechecked: z.number(),
    claimsWithdrawn: z.number(),
  }),
  rest: { method: "DELETE", path: "/api/catalog/models/:modelId" },
  mcp: { tool: "admin", action: "delete_model" },
  permission: "owner",
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const r = deleteModel(ctx.env.db, ctx.caller.userId, i.modelId, ctx.at);
    ctx.log({ target: `model:${i.modelId}`, after: r });
    return r;
  },
});

export const recheckListingsOp = op({
  name: "recheck_listings",
  summary: "Re-check every listing against the catalog as it is now (owner)",
  description:
    "Listings are normally re-checked only as the catalog changes. Use this after the matching rules change, or when listings look sorted under the wrong product.",
  input: z.object({}).strict(),
  output: z.object({ rechecked: z.number() }),
  rest: { method: "POST", path: "/api/catalog/recheck" },
  mcp: { tool: "admin", action: "recheck_listings" },
  permission: "owner",
  // Re-checking only brings classifications up to date; there's nothing to put back.
  writes: true,
  undo: "never",
  handler(ctx) {
    const rechecked = recheckAllListings(ctx.env.db, ctx.caller.userId, ctx.at);
    ctx.log({ target: "catalog", after: { rechecked } });
    return { rechecked };
  },
});

export const mergeModelsOp = op({
  name: "merge_models",
  summary: "Merge one model into another (owner); undo puts everything back",
  input: z.object({ from: Id, into: Id }).strict(),
  output: z.object({
    from: z.number(),
    into: z.number(),
    classifications: z.number(),
    wants: z.number(),
  }),
  rest: { method: "POST", path: "/api/catalog/merge" },
  mcp: { tool: "admin", action: "merge_models" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => undoMerge(ctx.env.db, ctx.caller.userId, e.after as MergeRecord, ctx.at),
  handler(ctx, i) {
    const r = mergeModels(ctx.env.db, ctx.caller.userId, i.from, i.into, ctx.at);
    ctx.log({ target: `model:${i.from}`, after: r });
    return {
      from: r.from,
      into: r.into,
      classifications: r.classifications.length,
      wants: r.wants.length,
    };
  },
});

export const splitModelOp = op({
  name: "split_model",
  summary: "Split some aliases off into a new model (owner)",
  input: z
    .object({
      modelId: Id,
      aliases: z.array(z.string().min(1)).min(1),
      displayName: z.string().min(1),
    })
    .strict(),
  output: z.object({ modelId: z.number(), reclassified: z.number() }),
  rest: { method: "POST", path: "/api/catalog/models/:modelId/split" },
  mcp: { tool: "admin", action: "split_model" },
  permission: "owner",
  writes: true,
  // A split can be reversed with a merge; an exact undo would need every reclassification.
  undo: "never",
  handler(ctx, i) {
    const r = splitModel(
      ctx.env.db,
      ctx.caller.userId,
      i.modelId,
      { aliases: i.aliases, displayName: i.displayName },
      ctx.at,
    );
    ctx.log({ target: `model:${i.modelId}`, after: r });
    return r;
  },
});

export const catalogReportOp = op({
  name: "catalog_report",
  summary: "Catalog checks: aliases on two models, listings matching two models (owner)",
  input: z.object({}).strict(),
  output: z.object({
    overlappingAliases: z.array(
      z.object({
        alias: z.string(),
        models: z.array(z.object({ id: z.number(), key: z.string() })),
      }),
    ),
    ambiguousListings: z.array(z.object({ listingId: z.number(), title: z.string() })),
  }),
  rest: { method: "GET", path: "/api/catalog/report" },
  mcp: { tool: "admin", action: "catalog_report" },
  permission: "owner",
  writes: false,
  handler: (ctx) => catalogReport(ctx.env.db, ctx.caller.userId),
});

export const getComparables = op({
  name: "get_comparables",
  summary: "Comparables for a listing, a want, or a model plus constraints",
  description:
    "The comparable range from the strongest source with enough data (local sales, reported sales, then the estimated sale price from live eBay asking prices), bounds, the calibration factor, and for a listing the suggested offer. Say which kind of comparable a price is judged against: sold, asking or local gone. Asking prices are never sold prices.",
  input: z
    .object({
      listingId: Id.optional(),
      wantId: Id.optional(),
      modelId: Id.optional(),
      constraints: Constraints.optional(),
      condition: z.enum(["used", "new"]).optional(),
      /** Fetch live eBay asking prices even when a fresh summary is cached. */
      refresh: z.boolean().optional(),
    })
    .strict(),
  output: typed<ComparablesView>(),
  rest: { method: "GET", path: "/api/comparables" },
  mcp: { tool: "comparables", action: "get" },
  permission: "member",
  writes: false,
  async: true,
  handler: (ctx, i) => {
    const { refresh, ...t } = i;
    return comparablesFor(ctx.env, ctx.caller.userId, t, refresh ? { refresh: true } : {});
  },
});

export const CATALOG_OPS = [
  searchCatalogOp,
  getModelOp,
  requestLookup,
  findModelOp,
  addModelOp,
  listRejectedModelsOp,
  restoreModelOp,
  deleteModelOp,
  recheckListingsOp,
  listNewModelsOp,
  rejectModelOp,
  mergeModelsOp,
  splitModelOp,
  catalogReportOp,
  getComparables,
];
