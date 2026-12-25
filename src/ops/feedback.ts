// SPDX-License-Identifier: AGPL-3.0-or-later
// Feedback and claims (design §7.4, §7.5, §9.2): judgments and facts about listings.
import { z } from "zod";
import { FACTUAL_REASONS, PERSONAL_REASONS } from "../domain/feedback.ts";
import { checkListingNow } from "../services/availability.ts";
import {
  addClaim,
  getClaimRow,
  normalizeAttr,
  ownActiveClaim,
  reinstateClaim,
  resolveAttribute,
  takeBackClaim,
  withdrawClaim,
} from "../services/claims.ts";
import { checkDeps } from "../services/env.ts";
import { clearFeedback, feedbackRow, giveFeedback, restoreFeedback } from "../services/feedback.ts";
import { getMarkRow, putMarkBack } from "../services/listings.ts";
import { Id, notFound, op, type UndoContext } from "./op.ts";
import { Money } from "./schemas.ts";

const REASONS = [...PERSONAL_REASONS, ...FACTUAL_REASONS] as [string, ...string[]];

interface FeedbackBefore {
  listingId: number;
  by: "user" | "agent";
  feedback: ReturnType<typeof feedbackRow>;
  mark: ReturnType<typeof getMarkRow>;
}

function undoFeedback(ctx: UndoContext, e: { before: unknown }): void {
  const b = e.before as FeedbackBefore;
  restoreFeedback(ctx.env.db, ctx.caller.userId, b.listingId, b.by, b.feedback, ctx.at);
  putMarkBack(ctx.env.db, ctx.caller.userId, b.listingId, b.mark);
}

const before = (ctx: UndoContext, listingId: number): FeedbackBefore => ({
  listingId,
  by: ctx.caller.actor,
  feedback: feedbackRow(ctx.env.db, ctx.caller.userId, listingId, ctx.caller.actor),
  mark: getMarkRow(ctx.env.db, ctx.caller.userId, listingId),
});

export const giveFeedbackOp = op({
  name: "give_feedback",
  summary: "👍/👎 on a listing, with reasons",
  description: `Record a judgment on a listing: vote 1 or -1, and reasons. Personal reasons (${PERSONAL_REASONS.join(", ")}) change only your ranking. Factual reasons (${FACTUAL_REASONS.join(", ")}) are facts others see as warnings; an assistant must say what shows it in note ("photo 3 shows a cracked screen"). too_expensive takes targetPrice; sold checks the listing's page at once. Replaces the earlier feedback from the same author.`,
  input: z
    .object({
      listingId: Id,
      vote: z
        .union([z.literal(1), z.literal(-1)])
        .nullable()
        .optional(),
      reasons: z.array(z.enum(REASONS)).optional(),
      note: z.string().max(2000).nullable().optional(),
      targetPrice: Money.nullable().optional(),
    })
    .strict(),
  output: z.object({
    listingId: z.number(),
    availability: z
      .object({ checked: z.number(), live: z.number(), gone: z.number(), unknown: z.number() })
      .nullable(),
  }),
  rest: { method: "PUT", path: "/api/listings/:listingId/feedback" },
  mcp: { tool: "give_feedback" },
  permission: "member",
  writes: true,
  async: true,
  undo: undoFeedback,
  async handler(ctx, i) {
    const b = before(ctx, i.listingId);
    const { listingId, ...f } = i;
    const r = ctx.env.db.transaction(() =>
      giveFeedback(
        ctx.env.db,
        ctx.caller.userId,
        {
          listingId,
          ...(f.vote !== undefined ? { vote: f.vote } : {}),
          ...(f.reasons ? { reasons: f.reasons } : {}),
          ...(f.note !== undefined ? { note: f.note } : {}),
          ...(f.targetPrice !== undefined ? { targetPrice: f.targetPrice } : {}),
          by: ctx.caller.actor,
        },
        ctx.at,
      ),
    )();
    ctx.log({ target: `feedback:${listingId}:${ctx.caller.actor}`, before: b, after: f });
    // "Already sold": check the page now (design §7.5); it needs the network, so after the write.
    const availability = r.checkAvailability
      ? await checkListingNow(checkDeps(ctx.env), listingId)
      : null;
    return { listingId, availability };
  },
});

export const clearFeedbackOp = op({
  name: "clear_feedback",
  summary: "Remove your feedback on a listing (an assistant removes its own)",
  input: z.object({ listingId: Id }).strict(),
  output: z.object({ listingId: z.number() }),
  rest: { method: "DELETE", path: "/api/listings/:listingId/feedback" },
  mcp: { tool: "listings", action: "clear_feedback" },
  permission: "member",
  writes: true,
  undo: undoFeedback,
  handler(ctx, i) {
    const b = before(ctx, i.listingId);
    clearFeedback(ctx.env.db, ctx.caller.userId, i.listingId, ctx.caller.actor, ctx.at);
    ctx.log({ target: `feedback:${i.listingId}:${ctx.caller.actor}`, before: b });
    return { listingId: i.listingId };
  },
});

const ClaimIn = z
  .object({
    listingId: Id,
    /** "model": which product the listing is. */
    attr: z.literal("model"),
    /** A product id or key, or "none" for no catalog product (the wrong product). */
    value: z.string().min(1),
    evidence: z.string().max(2000).nullable().optional(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .strict();
const ClaimOut = z.object({
  claimId: z.number(),
  listingId: z.number(),
  attr: z.string(),
  value: z.string(),
});

function claimOut(ctx: UndoContext, id: number) {
  const c = getClaimRow(ctx.env.db, id);
  if (!c) throw notFound("claim");
  return { claimId: c.id, listingId: c.listingId, attr: c.attr, value: c.value };
}

export const addClaimOp = op({
  name: "add_claim",
  summary: "Say which catalog product a listing is, with evidence",
  description:
    "A fact about the listing everyone's want matching and comparables use (your own claim always wins in your view). Use it to settle a listing that could be one of several products. An assistant's claims need evidence (\"case back photo shows 51mm\"). The product must be in the catalog: see search_catalog; never invent one. Replaces your earlier claim.",
  input: ClaimIn,
  output: ClaimOut,
  rest: { method: "POST", path: "/api/listings/:listingId/claims" },
  mcp: { tool: "claims", action: "add" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const { claimId, replaced } = e.after as { claimId: number; replaced: number | null };
    takeBackClaim(ctx.env.db, ctx.caller.userId, claimId, replaced, ctx.at);
  },
  handler(ctx, i) {
    const replaced = ownActiveClaim(
      ctx.env.db,
      ctx.caller.userId,
      i.listingId,
      i.attr,
      ctx.caller.actor,
    );
    const id = addClaim(
      ctx.env.db,
      ctx.caller.userId,
      {
        listingId: i.listingId,
        attr: i.attr,
        value: i.value,
        ...(i.evidence !== undefined ? { evidence: i.evidence } : {}),
        ...(i.confidence !== undefined ? { confidence: i.confidence } : {}),
        by: ctx.caller.actor,
      },
      ctx.at,
    );
    ctx.log({
      target: `claim:${i.listingId}:${normalizeAttr(i.attr)}:${ctx.caller.actor}`,
      after: { claimId: id, replaced: replaced?.id ?? null },
    });
    return claimOut(ctx, id);
  },
});

/** Most listings one add_claims call may cover. */
const MAX_BULK_CLAIMS = 200;

export const addClaimsOp = op({
  name: "add_claims",
  summary: "Say the same thing about several listings at once, with one piece of evidence",
  description:
    "For pruning: value \"none\" says each listing is no catalog product at all (an accessory, a repair part, a manual), which takes it out of everyone's wants and price comparisons. A product id says they're all that product. Up to 200 listings; it's one action in the activity log, undone together. An assistant's claims need evidence. For listings that are real products of another kind, mark_wrong_product in that search is usually the better tool.",
  input: z
    .object({
      listingIds: z.array(Id).min(1).max(MAX_BULK_CLAIMS),
      attr: z.literal("model"),
      value: z.string().min(1),
      evidence: z.string().max(2000).nullable().optional(),
    })
    .strict(),
  output: z.object({ claims: z.array(ClaimOut) }),
  rest: { method: "POST", path: "/api/claims" },
  mcp: { tool: "claims", action: "add_many" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    const { items } = e.after as { items: { claimId: number; replaced: number | null }[] };
    for (const it of [...items].reverse())
      takeBackClaim(ctx.env.db, ctx.caller.userId, it.claimId, it.replaced, ctx.at);
  },
  handler(ctx, i) {
    const items: { claimId: number; replaced: number | null }[] = [];
    for (const listingId of [...new Set(i.listingIds)]) {
      const replaced = ownActiveClaim(
        ctx.env.db,
        ctx.caller.userId,
        listingId,
        i.attr,
        ctx.caller.actor,
      );
      const claimId = addClaim(
        ctx.env.db,
        ctx.caller.userId,
        {
          listingId,
          attr: i.attr,
          value: i.value,
          ...(i.evidence !== undefined ? { evidence: i.evidence } : {}),
          by: ctx.caller.actor,
        },
        ctx.at,
      );
      items.push({ claimId, replaced: replaced?.id ?? null });
    }
    ctx.log({
      target: `claims:${normalizeAttr(i.attr)}:${ctx.caller.actor}`,
      after: { items },
    });
    return { claims: items.map((it) => claimOut(ctx, it.claimId)) };
  },
});

export const withdrawClaimOp = op({
  name: "withdraw_claim",
  summary: "Withdraw one of your claims",
  input: z.object({ claimId: Id }).strict(),
  output: z.object({ claimId: z.number() }),
  rest: { method: "DELETE", path: "/api/claims/:claimId" },
  mcp: { tool: "claims", action: "withdraw" },
  permission: "member",
  writes: true,
  undo: (ctx, e) =>
    reinstateClaim(
      ctx.env.db,
      ctx.caller.userId,
      (e.before as { claimId: number }).claimId,
      ctx.at,
    ),
  handler(ctx, i) {
    const c = getClaimRow(ctx.env.db, i.claimId);
    withdrawClaim(ctx.env.db, ctx.caller.userId, i.claimId, ctx.at);
    ctx.log({
      target: c ? `claim:${c.listingId}:${c.attr}:${c.source}` : `claim:${i.claimId}`,
      before: { claimId: i.claimId },
    });
    return { claimId: i.claimId };
  },
});

export const resolveAttributeOp = op({
  name: "resolve_attribute",
  summary: "Settle a disputed attribute for everyone without their own claim (owner)",
  input: ClaimIn.omit({ confidence: true }),
  output: ClaimOut,
  rest: { method: "POST", path: "/api/listings/:listingId/resolve" },
  mcp: { tool: "claims", action: "resolve" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => {
    const { claimId, replaced } = e.after as { claimId: number; replaced: number | null };
    takeBackClaim(ctx.env.db, ctx.caller.userId, claimId, replaced, ctx.at);
  },
  handler(ctx, i) {
    const replaced = ownActiveClaim(ctx.env.db, ctx.caller.userId, i.listingId, i.attr, "owner");
    const id = resolveAttribute(
      ctx.env.db,
      ctx.caller.userId,
      {
        listingId: i.listingId,
        attr: i.attr,
        value: i.value,
        ...(i.evidence !== undefined ? { evidence: i.evidence } : {}),
      },
      ctx.at,
    );
    ctx.log({
      target: `claim:${i.listingId}:${normalizeAttr(i.attr)}:owner`,
      after: { claimId: id, replaced: replaced?.id ?? null },
    });
    return claimOut(ctx, id);
  },
});

export const FEEDBACK_OPS = [
  giveFeedbackOp,
  clearFeedbackOp,
  addClaimOp,
  addClaimsOp,
  withdrawClaimOp,
  resolveAttributeOp,
];
