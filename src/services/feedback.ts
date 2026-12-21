// SPDX-License-Identifier: AGPL-3.0-or-later
// Feedback (design §7.5): one 👍/👎 per person per listing (and one from their assistant), with
// reasons. Personal reasons change only your view; factual ones also write the shared facts:
// a model claim, a condition signal, or a request for an availability check.
import type { Database } from "bun:sqlite";
import { claimsFor, withdrawClaim as markWithdrawn } from "../db/repo/claims.ts";
import { addSignal } from "../db/repo/conditions.ts";
import {
  deleteFeedback,
  type FeedbackRow,
  getFeedback,
  upsertFeedback,
} from "../db/repo/feedback.ts";
import { getListings, listingObservations } from "../db/repo/listings.ts";
import { setMark } from "../db/repo/marks.ts";
import type { Actor } from "../db/repo/searches.ts";
import { FACTUAL_REASONS, PERSONAL_REASONS, type Reason } from "../domain/feedback.ts";
import { type CheckDeps, type CheckTally, checkListingNow } from "./availability.ts";
import { addClaim } from "./claims.ts";
import { noteWantMatches } from "./wants.ts";

export class FeedbackError extends Error {}

const KNOWN = new Set<string>([...PERSONAL_REASONS, ...FACTUAL_REASONS]);
const SIGNAL_OF: Partial<Record<Reason, "damaged" | "for_parts" | "bad_condition" | "scam">> = {
  damaged: "damaged",
  for_parts: "for_parts",
  bad_condition: "bad_condition",
  scam: "scam",
};

export interface FeedbackInput {
  listingId: number;
  vote?: 1 | -1 | null;
  reasons?: readonly string[];
  note?: string | null;
  /** With "too expensive": the price you'd pay. */
  targetPrice?: number | null;
  /** With "wrong product": what it really is (a model id or key), if you know. */
  model?: string;
  by: Actor;
}

export interface FeedbackResult {
  /** "Already sold" asks for an availability check, which the caller runs (it needs the network). */
  checkAvailability: boolean;
}

/** Undo what this author's feedback wrote to the shared facts. */
function clearEffects(
  db: Database,
  userId: number,
  listingId: number,
  by: Actor,
  at: string,
): void {
  db.run("DELETE FROM condition_signals WHERE listing_id = ? AND user_id = ? AND source = ?", [
    listingId,
    userId,
    by,
  ]);
  for (const c of claimsFor(db, [listingId]).get(listingId) ?? []) {
    if (
      c.attr === "model" &&
      c.userId === userId &&
      c.source === by &&
      !c.withdrawn &&
      c.evidence?.startsWith("feedback:")
    ) {
      markWithdrawn(db, userId, c.id, at);
    }
  }
}

/** Give (or replace) feedback. Its effects on shared facts are replaced with it. */
export function giveFeedback(
  db: Database,
  userId: number,
  f: FeedbackInput,
  at: string,
): FeedbackResult {
  if (!getListings(db, [f.listingId]).has(f.listingId)) throw new FeedbackError("No such listing.");
  const reasons = [...new Set(f.reasons ?? [])];
  const unknown = reasons.filter((r) => !KNOWN.has(r));
  if (unknown.length) {
    throw new FeedbackError(
      `Unknown reason ${unknown.join(", ")}. Use: ${[...PERSONAL_REASONS, ...FACTUAL_REASONS].join(", ")}.`,
    );
  }
  if (f.vote === undefined && reasons.length === 0 && !f.note) {
    throw new FeedbackError("Give a 👍 or 👎, a reason, or a note.");
  }
  if (
    f.by === "agent" &&
    reasons.some((r) => (FACTUAL_REASONS as readonly string[]).includes(r)) &&
    !f.note?.trim()
  ) {
    throw new FeedbackError(
      'An assistant\'s factual reasons need a note saying what shows it, e.g. "photo 3 shows a cracked screen".',
    );
  }
  const price = listingObservations(db, f.listingId).at(-1)?.price ?? null;

  return db.transaction((): FeedbackResult => {
    clearEffects(db, userId, f.listingId, f.by, at);
    upsertFeedback(
      db,
      {
        userId,
        listingId: f.listingId,
        author: f.by,
        vote: f.vote ?? null,
        reasons,
        note: f.note?.trim() || null,
        priceAtFeedback: price,
      },
      at,
    );
    // Personal reasons: your marks.
    if (reasons.includes("too_expensive")) {
      setMark(db, userId, f.listingId, {
        tooMuch: { price },
        ...(f.targetPrice !== undefined ? { targetPrice: f.targetPrice } : {}),
        by: f.by,
        at,
      });
    }
    if (reasons.includes("not_interested"))
      setMark(db, userId, f.listingId, { verdict: "passed", by: f.by, at });
    // Factual reasons: shared facts.
    for (const r of reasons) {
      const signal = SIGNAL_OF[r as Reason];
      if (signal) {
        addSignal(
          db,
          {
            listingId: f.listingId,
            signal,
            value: null,
            source: f.by,
            userId,
            confidence: f.by === "user" ? 0.9 : 0.7,
          },
          at,
        );
      }
    }
    if (reasons.includes("wrong_product")) {
      addClaim(
        db,
        userId,
        {
          listingId: f.listingId,
          attr: "model",
          value: f.model ?? "none",
          evidence: `feedback: ${f.note?.trim() || "wrong product"}`,
          by: f.by,
        },
        at,
      );
    }
    noteWantMatches(db, { listingIds: [f.listingId], runId: null, at });
    return { checkAvailability: reasons.includes("sold") };
  })();
}

export function clearFeedback(
  db: Database,
  userId: number,
  listingId: number,
  by: Actor,
  at: string,
): void {
  db.transaction(() => {
    if (!getFeedback(db, userId, listingId, by))
      throw new FeedbackError("There's no feedback to clear.");
    clearEffects(db, userId, listingId, by, at);
    deleteFeedback(db, userId, listingId, by);
  })();
}

/** Give feedback; when it says "already sold", check the listing's page right away (design §7.5). */
export async function giveFeedbackAndCheck(
  deps: CheckDeps,
  userId: number,
  f: FeedbackInput,
  at: string,
): Promise<FeedbackResult & { check: CheckTally | null }> {
  const r = giveFeedback(deps.db, userId, f, at);
  return { ...r, check: r.checkAvailability ? await checkListingNow(deps, f.listingId) : null };
}

export function feedbackRow(
  db: Database,
  userId: number,
  listingId: number,
  by: Actor,
): FeedbackRow | null {
  return getFeedback(db, userId, listingId, by);
}

/**
 * Undo: put this author's feedback back as it was (or remove it), with its effects on the shared
 * facts redone to match.
 */
export function restoreFeedback(
  db: Database,
  userId: number,
  listingId: number,
  by: Actor,
  before: FeedbackRow | null,
  at: string,
): void {
  db.transaction(() => {
    if (getFeedback(db, userId, listingId, by)) clearFeedback(db, userId, listingId, by, at);
    if (before) {
      giveFeedback(
        db,
        userId,
        {
          listingId,
          vote: before.vote,
          reasons: before.reasons,
          note: before.note,
          by,
        },
        at,
      );
    }
  })();
}
