// SPDX-License-Identifier: AGPL-3.0-or-later
// Market knowledge (design §7.9, §9.2): observations, model notes and purchases. Shared unless
// marked private; only the reporter or the owner can change an item.
import { z } from "zod";
import type { MarketObservation, ModelNote } from "../domain/market.ts";
import { getMarkRow, putMarkBack } from "../services/listings.ts";
import {
  addMarketObservations,
  addModelNote,
  deleteMarketObservation,
  modelNoteForEdit,
  modelNotesVisible,
  observationForEdit,
  observationsVisible,
  purchasesOf,
  putModelNoteBack,
  putObservationBack,
  recordPurchase,
  removeModelNote,
  removeObservations,
  removePurchase,
  retireModelNote,
  updateMarketObservation,
  updateModelNote,
} from "../services/market.ts";
import { Id, ListOpts, listOf, type OpContext, op, page } from "./op.ts";
import {
  Constraints,
  ModelNoteOut,
  Money,
  NoteKindSchema,
  ObservationKindSchema,
  ObservationOut,
  Scope,
  Visibility,
} from "./schemas.ts";

const obsOut = (ctx: OpContext, o: MarketObservation) => {
  const { reportedBy, ...rest } = o;
  return { ...rest, mine: reportedBy === ctx.caller.userId };
};
const noteOut = (ctx: OpContext, n: ModelNote) => {
  const { reportedBy, ...rest } = n;
  return { ...rest, mine: reportedBy === ctx.caller.userId };
};

const ObservationIn = z
  .object({
    kind: ObservationKindSchema,
    modelId: Id.nullable().optional(),
    scope: Scope.optional(),
    constraints: Constraints.optional(),
    listingId: Id.nullable().optional(),
    price: Money.nullable().optional(),
    priceLow: Money.nullable().optional(),
    priceHigh: Money.nullable().optional(),
    count: z.number().int().min(1).nullable().optional(),
    condition: z.string().nullable().optional(),
    periodStart: z.string().nullable().optional(),
    periodEnd: z.string().nullable().optional(),
    expiresAt: z.string().nullable().optional(),
    sourceLabel: z.string().nullable().optional(),
    evidence: z.string().nullable().optional(),
    confidence: z.number().min(0).max(1).optional(),
    visibility: Visibility.optional(),
  })
  .strict();

const defined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };

export const addObservations = op({
  name: "add_market_observations",
  summary:
    "Record market facts: sales, accepted offers, retail and trade-in prices, bounds, supply, events",
  description:
    "One or many observations, saved together or not at all. Show the user what you understood and save only after they confirm; never invent figures. Map each to a catalog model and axes (get_model). Sold prices teach the calibration factor. Seller-specific remarks go in add_note with topic seller, never here.",
  input: z.object({ items: z.array(ObservationIn).min(1).max(100) }).strict(),
  output: z.object({ ids: z.array(z.number()) }),
  rest: { method: "POST", path: "/api/market/observations" },
  mcp: { tool: "market", action: "add_observations" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => removeObservations(ctx.env.db, (e.after as { ids: number[] }).ids, ctx.at),
  handler(ctx, i) {
    const ids = addMarketObservations(ctx.env.db, ctx.caller.userId, i.items.map(defined), ctx.at);
    ctx.log({ target: `observations:${ids.join(",")}`, after: { ids } });
    return { ids };
  },
});

export const listObservations = op({
  name: "list_market_observations",
  summary: "Market observations you can see: everyone's shared ones and your private ones",
  input: z
    .object({
      modelId: Id.optional(),
      listingId: Id.optional(),
      kinds: z.array(ObservationKindSchema).optional(),
      ...ListOpts,
    })
    .strict(),
  output: listOf(ObservationOut),
  rest: { method: "GET", path: "/api/market/observations" },
  mcp: { tool: "market", action: "list" },
  permission: "member",
  writes: false,
  handler: (ctx, i) =>
    page(
      observationsVisible(ctx.env.db, ctx.caller.userId, {
        ...(i.modelId !== undefined ? { modelIds: [i.modelId] } : {}),
        ...(i.listingId !== undefined ? { listingId: i.listingId } : {}),
        ...(i.kinds ? { kinds: i.kinds } : {}),
      })
        .reverse()
        .map((o) => obsOut(ctx, o)),
      i,
    ),
});

export const updateObservation = op({
  name: "update_market_observation",
  summary: "Correct a market observation (yours, or any as the owner)",
  input: ObservationIn.omit({ kind: true, modelId: true, scope: true, listingId: true })
    .partial()
    .extend({ observationId: Id })
    .strict(),
  output: ObservationOut,
  rest: { method: "PATCH", path: "/api/market/observations/:observationId" },
  mcp: { tool: "market", action: "update" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => putObservationBack(ctx.env.db, e.before as MarketObservation, ctx.at),
  handler(ctx, i) {
    const { observationId, ...patch } = i;
    const before = observationForEdit(ctx.env.db, ctx.caller.userId, observationId);
    updateMarketObservation(ctx.env.db, ctx.caller.userId, observationId, defined(patch));
    ctx.log({ target: `observation:${observationId}`, before, after: patch });
    return obsOut(ctx, observationForEdit(ctx.env.db, ctx.caller.userId, observationId));
  },
});

export const deleteObservation = op({
  name: "delete_market_observation",
  summary: "Delete a market observation (yours, or any as the owner)",
  input: z.object({ observationId: Id }).strict(),
  output: z.object({ deleted: z.number() }),
  rest: { method: "DELETE", path: "/api/market/observations/:observationId" },
  mcp: { tool: "market", action: "delete" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => putObservationBack(ctx.env.db, e.before as MarketObservation, ctx.at),
  handler(ctx, i) {
    const before = observationForEdit(ctx.env.db, ctx.caller.userId, i.observationId);
    deleteMarketObservation(ctx.env.db, ctx.caller.userId, i.observationId);
    ctx.log({ target: `observation:${i.observationId}`, before });
    return { deleted: i.observationId };
  },
});

const ModelNoteIn = z
  .object({
    modelId: Id,
    kind: NoteKindSchema,
    body: z.string().min(1).max(4000),
    scope: Scope.optional(),
    structured: z.unknown().optional(),
    sourceLabel: z.string().nullable().optional(),
    evidence: z.string().nullable().optional(),
    confidence: z.number().min(0).max(1).optional(),
    visibility: Visibility.optional(),
  })
  .strict();

export const addModelNoteOp = op({
  name: "add_model_note",
  summary:
    "Record product knowledge about a model: valid combinations, how to identify it, known issues, value factors, scam patterns",
  input: ModelNoteIn,
  output: z.object({ id: z.number() }),
  rest: { method: "POST", path: "/api/market/notes" },
  mcp: { tool: "market", action: "add_note" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => removeModelNote(ctx.env.db, (e.after as { id: number }).id),
  handler(ctx, i) {
    const id = addModelNote(ctx.env.db, ctx.caller.userId, defined(i), ctx.at);
    ctx.log({ target: `model_note:${id}`, after: { id } });
    return { id };
  },
});

export const listModelNotes = op({
  name: "list_model_notes",
  summary: "Model notes you can see",
  input: z
    .object({ modelId: Id.optional(), kinds: z.array(NoteKindSchema).optional(), ...ListOpts })
    .strict(),
  output: listOf(ModelNoteOut),
  rest: { method: "GET", path: "/api/market/notes" },
  mcp: { tool: "market", action: "list_notes" },
  permission: "member",
  writes: false,
  handler: (ctx, i) =>
    page(
      modelNotesVisible(ctx.env.db, ctx.caller.userId, {
        ...(i.modelId !== undefined ? { modelIds: [i.modelId] } : {}),
        ...(i.kinds ? { kinds: i.kinds } : {}),
      }).map((n) => noteOut(ctx, n)),
      i,
    ),
});

export const updateModelNoteOp = op({
  name: "update_model_note",
  summary: "Correct a model note (yours, or any as the owner)",
  input: ModelNoteIn.pick({
    body: true,
    structured: true,
    sourceLabel: true,
    evidence: true,
    confidence: true,
    visibility: true,
  })
    .partial()
    .extend({ noteId: Id })
    .strict(),
  output: ModelNoteOut,
  rest: { method: "PATCH", path: "/api/market/notes/:noteId" },
  mcp: { tool: "market", action: "update_note" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => putModelNoteBack(ctx.env.db, e.before as ModelNote),
  handler(ctx, i) {
    const { noteId, ...patch } = i;
    const before = modelNoteForEdit(ctx.env.db, ctx.caller.userId, noteId);
    updateModelNote(ctx.env.db, ctx.caller.userId, noteId, defined(patch));
    ctx.log({ target: `model_note:${noteId}`, before, after: patch });
    return noteOut(ctx, modelNoteForEdit(ctx.env.db, ctx.caller.userId, noteId));
  },
});

export const retireModelNoteOp = op({
  name: "retire_model_note",
  summary: "Retire a model note that's no longer true",
  input: z.object({ noteId: Id }).strict(),
  output: z.object({ retired: z.number() }),
  rest: { method: "POST", path: "/api/market/notes/:noteId/retire" },
  mcp: { tool: "market", action: "retire_note" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => putModelNoteBack(ctx.env.db, e.before as ModelNote),
  handler(ctx, i) {
    const before = modelNoteForEdit(ctx.env.db, ctx.caller.userId, i.noteId);
    retireModelNote(ctx.env.db, ctx.caller.userId, i.noteId, ctx.at);
    ctx.log({ target: `model_note:${i.noteId}`, before });
    return { retired: i.noteId };
  },
});

const PurchaseOut = z.object({
  id: z.number(),
  listingId: z.number().nullable(),
  modelId: z.number().nullable(),
  constraints: Constraints,
  price: z.number(),
  condition: z.string().nullable(),
  boughtAt: z.string(),
  share: z.boolean(),
});

export const recordPurchaseOp = op({
  name: "record_purchase",
  summary: '"Bought it": the price you paid, a local sale for comparables',
  input: z
    .object({
      listingId: Id.nullable().optional(),
      modelId: Id.nullable().optional(),
      constraints: Constraints.optional(),
      price: z.number().positive(),
      condition: z.string().nullable().optional(),
      boughtAt: z.string().optional(),
      share: z.boolean().optional(),
    })
    .strict(),
  output: z.object({ id: z.number() }),
  rest: { method: "POST", path: "/api/purchases" },
  mcp: { tool: "market", action: "record_purchase" },
  permission: "member",
  writes: true,
  undo(ctx, e) {
    const b = e.before as {
      id: number;
      listingId: number | null;
      mark: ReturnType<typeof getMarkRow>;
    };
    removePurchase(ctx.env.db, ctx.caller.userId, b.id, ctx.at);
    if (b.listingId !== null) putMarkBack(ctx.env.db, ctx.caller.userId, b.listingId, b.mark);
  },
  handler(ctx, i) {
    const listingId = i.listingId ?? null;
    const mark = listingId === null ? null : getMarkRow(ctx.env.db, ctx.caller.userId, listingId);
    const id = recordPurchase(ctx.env.db, ctx.caller.userId, defined(i), ctx.at);
    ctx.log({ target: `purchase:${id}`, before: { id, listingId, mark } });
    return { id };
  },
});

export const listPurchasesOp = op({
  name: "list_purchases",
  summary: "Your purchases",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(PurchaseOut),
  rest: { method: "GET", path: "/api/purchases" },
  mcp: { tool: "market", action: "list_purchases" },
  permission: "member",
  writes: false,
  handler: (ctx, i) =>
    page(
      purchasesOf(ctx.env.db, ctx.caller.userId)
        .reverse()
        .map(({ userId: _u, ...p }) => p),
      i,
    ),
});

export const MARKET_OPS = [
  addObservations,
  listObservations,
  updateObservation,
  deleteObservation,
  addModelNoteOp,
  listModelNotes,
  updateModelNoteOp,
  retireModelNoteOp,
  recordPurchaseOp,
  listPurchasesOp,
];
