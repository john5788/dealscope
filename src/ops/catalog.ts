// SPDX-License-Identifier: AGPL-3.0-or-later
// The product catalog and comparables (design §7.2, §8, §9.2). Browsing and lookups are for
// everyone; reject, merge, split, rename, moving lines and the report are the owner's.
import { z } from "zod";
import { addProductByHand, findProduct, lookupCatalog } from "../services/catalog.ts";
import {
  catalogReport,
  deleteModel,
  lineFor,
  listingCount,
  listRejectedModels,
  type MergeRecord,
  mergeModels,
  modelDetails,
  moveModelLine,
  listNewModels as newModels,
  productListings,
  recheckAllListings,
  rejectModel,
  renameModel,
  restoreModel,
  restoreRejected,
  searchCatalog,
  splitModel,
  undoMerge,
} from "../services/catalog-admin.ts";
import { type ComparablesView, comparablesFor } from "../services/comparables.ts";
import { Id, ListOpts, listOf, notFound, op, page, typed } from "./op.ts";

const LineOut = z.object({ key: z.string(), name: z.string() });

const ModelOut = z.object({
  id: z.number(),
  key: z.string(),
  brand: z.string(),
  /** The product line it belongs to ("Garmin Fenix 8"), when known. */
  line: LineOut.nullable(),
  displayName: z.string(),
  status: z.enum(["provisional", "established", "rejected"]),
  mergedInto: z.number().nullable(),
});

const modelOut = (m: z.infer<typeof ModelOut>) => ({
  id: m.id,
  key: m.key,
  brand: m.brand,
  line: m.line,
  displayName: m.displayName,
  status: m.status,
  mergedInto: m.mergedInto,
});

export const searchCatalogOp = op({
  name: "search_catalog",
  summary:
    "Find catalog products by name, line, seller name or part number; without q, list them all",
  description:
    "Each result is one specific product (a part number you could buy), with its line. Use before create_want or add_claim to get a product's id. If nothing matches, request_catalog_lookup mines eBay for it. Never invent product names.",
  input: z.object({ q: z.string().min(1).optional(), ...ListOpts }).strict(),
  /** listings: how many listings are sorted into it. */
  output: listOf(ModelOut.extend({ listings: z.number() })),
  rest: { method: "GET", path: "/api/catalog" },
  mcp: { tool: "catalog", action: "search" },
  permission: "member",
  writes: false,
  handler: (ctx, i) =>
    page(
      searchCatalog(ctx.env.db, i.q).map((m) => ({
        ...modelOut(m),
        listings: listingCount(ctx.env.db, m.id),
      })),
      i,
      20,
    ),
});

export const getProductOp = op({
  name: "get_product",
  summary: "A catalog product: its line, part numbers, barcodes, the names sellers use, and status",
  input: z.object({ modelId: Id }).strict(),
  output: ModelOut.extend({
    aliases: z.array(z.string()),
    partNumbers: z.array(z.string()),
    barcodes: z.array(z.string()),
    resolvesTo: z.number().nullable(),
    /** How many listings are sorted into it, and the newest few. */
    listingCount: z.number(),
    listings: z.array(z.object({ listingId: z.number(), title: z.string() })),
  }),
  rest: { method: "GET", path: "/api/catalog/models/:modelId" },
  mcp: { tool: "catalog", action: "get_product" },
  permission: "member",
  writes: false,
  handler(ctx, i) {
    const m = modelDetails(ctx.env.db, i.modelId);
    if (!m) throw notFound("product");
    return {
      ...modelOut(m),
      aliases: m.aliases,
      partNumbers: m.partNumbers,
      barcodes: m.barcodes,
      resolvesTo: m.resolvesTo,
      listingCount: listingCount(ctx.env.db, m.resolvesTo ?? m.id),
      listings: productListings(ctx.env.db, m.resolvesTo ?? m.id),
    };
  },
});

export const requestLookup = op({
  name: "request_catalog_lookup",
  summary: "Mine eBay for a product phrase now, adding specific products to the catalog",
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

const ProductName = {
  brand: z.string().min(1).max(60),
  name: z.string().min(1).max(120),
  /** Its part number, e.g. "48-11-1865". */
  partNumber: z.string().min(1).max(40).nullable().optional(),
};

export const findProductOp = op({
  name: "find_product",
  summary: "The catalog product a part number, or a brand and name, stand for exactly, or null",
  description:
    'Exact, unlike search_catalog: a part number finds the product that has it; otherwise brand "Garmin" and name "Fenix 8 51mm AMOLED" find a product added under exactly that name. Use it after request_catalog_lookup to see whether the lookup learned the product.',
  input: z.object(ProductName).strict(),
  output: z
    .object({ modelId: z.number(), key: z.string(), displayName: z.string(), status: z.string() })
    .nullable(),
  rest: { method: "GET", path: "/api/catalog/find" },
  mcp: { tool: "catalog", action: "find" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => findProduct(ctx.env.db, i),
});

export const addProductOp = op({
  name: "add_product",
  summary: "Add a specific product to the catalog by hand, when a lookup couldn't learn it",
  description:
    'Only after request_catalog_lookup found nothing for the product, and only for a product the user named. Give the brand and the product\'s name as sellers write it ("M18 High Output XC6.0 battery", not just "M18"), its line ("Milwaukee M18") and its part number when known. It starts provisional; a later lookup with eBay fills in this same product when the part number matches. Never invent products or part numbers.',
  input: z
    .object({ ...ProductName, line: z.string().min(1).max(80).nullable().optional() })
    .strict(),
  output: z.object({
    modelId: z.number(),
    key: z.string(),
    displayName: z.string(),
    created: z.boolean(),
    reclassified: z.number(),
  }),
  rest: { method: "POST", path: "/api/catalog/models" },
  mcp: { tool: "catalog", action: "add_product" },
  permission: "member",
  // Shared catalog, like a lookup: logged as activity; the owner can reject or merge the product.
  writes: true,
  undo: "never",
  handler(ctx, i) {
    const r = addProductByHand(ctx.env.db, i, ctx.at);
    ctx.log({ target: `model:${r.modelId}`, after: { key: r.key, created: r.created } });
    return r;
  },
});

export const listNewModelsOp = op({
  name: "list_new_models",
  summary: "Recently found provisional products, with example listing titles",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(ModelOut.extend({ examples: z.array(z.string()) })),
  rest: { method: "GET", path: "/api/catalog/new" },
  mcp: { tool: "catalog", action: "list_new" },
  permission: "member",
  writes: false,
  handler: (ctx, i) =>
    page(
      newModels(ctx.env.db, 200).map((m) => ({ ...modelOut(m), examples: m.examples })),
      i,
      20,
    ),
});

export const rejectModelOp = op({
  name: "reject_model",
  summary: "Reject a mined product: classification stops using it (owner)",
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
  handler: (ctx, i) => page(listRejectedModels(ctx.env.db).map(modelOut), i, 50),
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
    "Unlike reject_model, nothing remembers it. Its names, part numbers and barcodes go with it, claims that listings are it are withdrawn, and its listings are re-checked. Refused while wants or price notes use it. Can't be undone.",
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
  summary: "Merge one product into another (owner); undo puts everything back",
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
  summary: "Split some part numbers off into a new product in the same line (owner)",
  description:
    "For a product whose part numbers turn out to be two products, e.g. a body and a kit. Barcodes can be moved too. Listings are re-sorted.",
  input: z
    .object({
      modelId: Id,
      codes: z.array(z.string().min(1)).min(1),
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
      { codes: i.codes, displayName: i.displayName },
      ctx.at,
    );
    ctx.log({ target: `model:${i.modelId}`, after: r });
    return r;
  },
});

export const renameProductOp = op({
  name: "rename_product",
  summary: "Rename a catalog product (owner)",
  input: z.object({ modelId: Id, displayName: z.string().min(1).max(120) }).strict(),
  output: z.object({ modelId: z.number(), displayName: z.string() }),
  rest: { method: "POST", path: "/api/catalog/models/:modelId/rename" },
  mcp: { tool: "admin", action: "rename_product" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => {
    const b = e.before as { modelId: number; displayName: string };
    renameModel(ctx.env.db, ctx.caller.userId, b.modelId, b.displayName, ctx.at);
  },
  handler(ctx, i) {
    const before = renameModel(ctx.env.db, ctx.caller.userId, i.modelId, i.displayName, ctx.at);
    const name = i.displayName.trim().replace(/\s+/g, " ");
    // The same name changes nothing, so there's nothing to log or undo.
    if (name === before) ctx.unchanged();
    else
      ctx.log({
        target: `model:${i.modelId}`,
        before: { modelId: i.modelId, displayName: before },
        after: { displayName: name },
      });
    return { modelId: i.modelId, displayName: name };
  },
});

export const moveProductLineOp = op({
  name: "move_product_line",
  summary: "Move a product to another product line, or out of any (owner)",
  description:
    'Give the line\'s name, e.g. "Milwaukee M18" or "Garmin Fenix 8"; an existing line with the same words is used. null takes it out of any line. Wants for a whole line follow the line.',
  input: z.object({ modelId: Id, line: z.string().max(80).nullable() }).strict(),
  output: z.object({ modelId: z.number(), line: LineOut.nullable() }),
  rest: { method: "POST", path: "/api/catalog/models/:modelId/line" },
  mcp: { tool: "admin", action: "move_product_line" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => {
    const b = e.before as { modelId: number; line: { key: string; name: string } | null };
    moveModelLine(ctx.env.db, ctx.caller.userId, b.modelId, b.line, ctx.at);
  },
  handler(ctx, i) {
    const m = modelDetails(ctx.env.db, i.modelId);
    if (!m || m.resolvesTo !== m.id) throw notFound("product");
    const line = lineFor(ctx.env.db, m.brand, i.line);
    const before = moveModelLine(ctx.env.db, ctx.caller.userId, i.modelId, line, ctx.at);
    ctx.log({
      target: `model:${i.modelId}`,
      before: { modelId: i.modelId, line: before },
      after: { line },
    });
    return { modelId: i.modelId, line };
  },
});

export const catalogReportOp = op({
  name: "catalog_report",
  summary:
    "Catalog checks: seller names on two products, listings that could be several products (owner)",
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
  summary: "Comparables for a listing, a want for one product, or a product",
  description:
    "The comparable range from the strongest source with enough data (local sales, reported sales, then the estimated sale price from live asking prices: the listings found on every marketplace, with an eBay search's added when they're fewer than 10), for the product itself or, when it has too little, its whole line (the range says so), bounds, the calibration factor, and for a listing the suggested offer. Say which kind of comparable a price is judged against: sold, asking or local gone. Asking prices are never sold prices.",
  input: z
    .object({
      listingId: Id.optional(),
      wantId: Id.optional(),
      modelId: Id.optional(),
      condition: z.enum(["used", "new"]).optional(),
      /** Add an eBay search's asking prices even when a fresh one is cached (only when the live listings are too few). */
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
  getProductOp,
  requestLookup,
  findProductOp,
  addProductOp,
  listRejectedModelsOp,
  restoreModelOp,
  deleteModelOp,
  recheckListingsOp,
  listNewModelsOp,
  rejectModelOp,
  mergeModelsOp,
  splitModelOp,
  renameProductOp,
  moveProductLineOp,
  catalogReportOp,
  getComparables,
];
