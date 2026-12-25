// SPDX-License-Identifier: AGPL-3.0-or-later
// One listing: everything about it, its details, your marks, hides and notes (design §9.2).
import { z } from "zod";
import { refreshAskingForListings } from "../services/comparables.ts";
import {
  fetchListingDetails,
  getListingView,
  getMarkRow,
  getNote,
  hideListings,
  type ListingView,
  markListing,
  markWrongProduct,
  putMarkBack,
  restoreNote,
  unhideListings,
  unmarkWrongProduct,
} from "../services/listings.ts";
import { addListingNote, deleteListingNote } from "../services/market.ts";
import { requireSearch } from "../services/searches.ts";
import { Id, notFound, op, typed } from "./op.ts";
import { MarkOut, Money } from "./schemas.ts";

const DetailsOut = z
  .object({
    description: z.string().nullable(),
    photos: z.array(z.string()),
    postedAt: z.string().nullable(),
    fetchedAt: z.string(),
  })
  .nullable();

export const getListing = op({
  name: "get_listing",
  summary: "Everything about one listing, as you see it",
  description:
    "Price history, availability checks, fetched details, your mark and notes, the classification with claims and disputes, condition signals, your and your assistant's feedback with friends' warnings, which of your wants it matches, comparables with the suggested offer, seller questions, timing advice, scam warnings, and the score with its reasons. Use get_listing_details to fetch the description and photos first.",
  input: z.object({ listingId: Id }).strict(),
  output: typed<ListingView>(),
  rest: { method: "GET", path: "/api/listings/:listingId" },
  mcp: { tool: "get_listing" },
  permission: "member",
  writes: false,
  // Expired eBay asking prices for its product are fetched first (design §8.2).
  async: true,
  async handler(ctx, i) {
    await refreshAskingForListings(ctx.env, ctx.caller.userId, [i.listingId]);
    return getListingView(
      ctx.env.db,
      ctx.caller.userId,
      i.listingId,
      ctx.at,
      ctx.env.rankingWeights(),
    );
  },
});

export const getListingDetails = op({
  name: "get_listing_details",
  summary: "A listing's description and photos, fetched from its site if missing or stale",
  input: z.object({ listingId: Id, refresh: z.boolean().optional() }).strict(),
  output: z.object({
    details: DetailsOut,
    fetched: z.boolean(),
    error: z.string().nullable(),
    note: z.string().nullable().describe("What this site's details never include."),
  }),
  rest: { method: "POST", path: "/api/listings/:listingId/details" },
  mcp: { tool: "listings", action: "details" },
  permission: "member",
  // A shared fact cache, not a personal write: nothing to undo.
  writes: false,
  async: true,
  handler: (ctx, i) =>
    fetchListingDetails(ctx.env, i.listingId, i.refresh ? { refresh: true } : {}),
});

export const markListingOp = op({
  name: "mark_listing",
  summary: 'Set or clear your verdict, target price, or "too much" on a listing',
  description:
    "verdict: saved, passed or bought (null clears). targetPrice: the price you'd pay (null clears). tooMuch: true records \"too much\" at today's price; false clears it.",
  input: z
    .object({
      listingId: Id,
      verdict: z.enum(["saved", "passed", "bought"]).nullable().optional(),
      targetPrice: Money.nullable().optional(),
      tooMuch: z.boolean().optional(),
    })
    .strict(),
  output: z.object({ listingId: z.number(), mark: MarkOut }),
  rest: { method: "PUT", path: "/api/listings/:listingId/mark" },
  mcp: { tool: "listings", action: "mark" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const { listingId, mark } = e.before as {
      listingId: number;
      mark: Parameters<typeof putMarkBack>[3];
    };
    putMarkBack(ctx.env.db, ctx.caller.userId, listingId, mark);
  },
  handler(ctx, i) {
    const { listingId, ...m } = i;
    const { before } = markListing(
      ctx.env.db,
      ctx.caller.userId,
      listingId,
      {
        ...(m.verdict !== undefined ? { verdict: m.verdict } : {}),
        ...(m.targetPrice !== undefined ? { targetPrice: m.targetPrice } : {}),
        ...(m.tooMuch !== undefined ? { tooMuch: m.tooMuch } : {}),
      },
      ctx.caller.actor,
      ctx.at,
    );
    ctx.log({ target: `mark:${listingId}`, before: { listingId, mark: before }, after: m });
    const mark = getMarkRow(ctx.env.db, ctx.caller.userId, listingId);
    return {
      listingId,
      mark: mark && {
        verdict: mark.verdict,
        targetPrice: mark.targetPrice,
        priceAtVerdict: mark.priceAtVerdict,
        tooMuchAt: mark.tooMuchAt,
      },
    };
  },
});

const HideIn = z.object({ searchId: Id, listingIds: z.array(Id).min(1).max(500) }).strict();
const HideOut = z.object({ searchId: z.number(), changed: z.array(z.number()) });

export const hideListingOp = op({
  name: "hide_listing",
  summary: "Hide listings in one of your searches",
  input: HideIn,
  output: HideOut,
  rest: { method: "POST", path: "/api/searches/:searchId/hide" },
  mcp: { tool: "listings", action: "hide" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const { searchId, changed } = e.after as { searchId: number; changed: number[] };
    unhideListings(ctx.env.db, ctx.caller.userId, searchId, changed);
  },
  handler(ctx, i) {
    requireSearch(ctx.env.db, ctx.caller.userId, i.searchId);
    const changed = hideListings(
      ctx.env.db,
      ctx.caller.userId,
      i.searchId,
      i.listingIds,
      ctx.caller.actor,
      ctx.at,
    );
    ctx.log({ target: `hides:${i.searchId}`, after: { searchId: i.searchId, changed } });
    return { searchId: i.searchId, changed };
  },
});

export const unhideListingOp = op({
  name: "unhide_listing",
  summary: "Show hidden listings again in one of your searches",
  input: HideIn,
  output: HideOut,
  rest: { method: "POST", path: "/api/searches/:searchId/unhide" },
  mcp: { tool: "listings", action: "unhide" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const { searchId, changed } = e.after as { searchId: number; changed: number[] };
    hideListings(ctx.env.db, ctx.caller.userId, searchId, changed, "user", ctx.at);
  },
  handler(ctx, i) {
    requireSearch(ctx.env.db, ctx.caller.userId, i.searchId);
    const changed = unhideListings(ctx.env.db, ctx.caller.userId, i.searchId, i.listingIds);
    ctx.log({ target: `hides:${i.searchId}`, after: { searchId: i.searchId, changed } });
    return { searchId: i.searchId, changed };
  },
});

export const markWrongProductOp = op({
  name: "mark_wrong_product",
  summary: "Say listings are the wrong product for one of your searches: they sink there only",
  description:
    "For listings that aren't what this search looks for (a Fenix 5 in a search for the Fenix 8). They rank lower in this search and nowhere else; your feedback, other searches and wants aren't affected. To say what a listing really is, everywhere, use add_claim.",
  input: HideIn,
  output: HideOut,
  rest: { method: "POST", path: "/api/searches/:searchId/wrong-product" },
  mcp: { tool: "listings", action: "wrong_product" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const { searchId, changed } = e.after as { searchId: number; changed: number[] };
    unmarkWrongProduct(ctx.env.db, ctx.caller.userId, searchId, changed);
  },
  handler(ctx, i) {
    requireSearch(ctx.env.db, ctx.caller.userId, i.searchId);
    const changed = markWrongProduct(
      ctx.env.db,
      ctx.caller.userId,
      i.searchId,
      i.listingIds,
      ctx.caller.actor,
      ctx.at,
    );
    ctx.log({ target: `wrong:${i.searchId}`, after: { searchId: i.searchId, changed } });
    return { searchId: i.searchId, changed };
  },
});

export const unmarkWrongProductOp = op({
  name: "unmark_wrong_product",
  summary: 'Take back "wrong product" for listings in one of your searches',
  input: HideIn,
  output: HideOut,
  rest: { method: "POST", path: "/api/searches/:searchId/right-product" },
  mcp: { tool: "listings", action: "not_wrong_product" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const { searchId, changed } = e.after as { searchId: number; changed: number[] };
    markWrongProduct(ctx.env.db, ctx.caller.userId, searchId, changed, "user", ctx.at);
  },
  handler(ctx, i) {
    requireSearch(ctx.env.db, ctx.caller.userId, i.searchId);
    const changed = unmarkWrongProduct(ctx.env.db, ctx.caller.userId, i.searchId, i.listingIds);
    ctx.log({ target: `wrong:${i.searchId}`, after: { searchId: i.searchId, changed } });
    return { searchId: i.searchId, changed };
  },
});

const NoteOut = z.object({
  id: z.number(),
  listingId: z.number(),
  author: z.enum(["user", "agent"]),
  topic: z.enum(["general", "seller"]),
  body: z.string(),
  createdAt: z.string(),
});

export const addNote = op({
  name: "add_note",
  summary: 'Add a note to a listing (topic "seller" for remarks about the seller, always private)',
  input: z
    .object({
      listingId: Id,
      body: z.string().min(1).max(4000),
      topic: z.enum(["general", "seller"]).optional(),
    })
    .strict(),
  output: NoteOut,
  rest: { method: "POST", path: "/api/listings/:listingId/notes" },
  mcp: { tool: "listings", action: "add_note" },
  permission: "member",
  writes: true,
  undo: (ctx, e) =>
    deleteListingNote(ctx.env.db, ctx.caller.userId, (e.after as { id: number }).id),
  handler(ctx, i) {
    const id = addListingNote(
      ctx.env.db,
      ctx.caller.userId,
      {
        listingId: i.listingId,
        body: i.body,
        ...(i.topic ? { topic: i.topic } : {}),
        by: ctx.caller.actor,
      },
      ctx.at,
    );
    ctx.log({ target: `note:${id}`, after: { id } });
    const n = getNote(ctx.env.db, ctx.caller.userId, id);
    if (!n) throw notFound("note");
    return n;
  },
});

export const deleteNote = op({
  name: "delete_note",
  summary: "Delete one of your notes",
  input: z.object({ noteId: Id }).strict(),
  output: z.object({ deleted: z.number() }),
  rest: { method: "DELETE", path: "/api/notes/:noteId" },
  mcp: { tool: "listings", action: "delete_note" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => restoreNote(ctx.env.db, e.before as NonNullable<ReturnType<typeof getNote>>),
  handler(ctx, i) {
    const n = getNote(ctx.env.db, ctx.caller.userId, i.noteId);
    if (!n) throw notFound("note");
    deleteListingNote(ctx.env.db, ctx.caller.userId, i.noteId);
    ctx.log({ target: `note:${n.id}`, before: n });
    return { deleted: n.id };
  },
});

export const LISTING_OPS = [
  getListing,
  getListingDetails,
  markListingOp,
  hideListingOp,
  unhideListingOp,
  markWrongProductOp,
  unmarkWrongProductOp,
  addNote,
  deleteNote,
];
