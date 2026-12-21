// SPDX-License-Identifier: AGPL-3.0-or-later
// Claims about a listing's model and axes (design §7.4), from people, their assistants and the owner.
import type { Database } from "bun:sqlite";
import { getModelByKey, loadCatalog, resolveModelId } from "../db/repo/catalog.ts";
import {
  activeClaimOf,
  type ClaimRow,
  getClaim,
  addClaim as insertClaim,
  withdrawClaim as markWithdrawn,
  reinstateClaim as reinstateRow,
} from "../db/repo/claims.ts";
import { getUser } from "../db/repo/users.ts";
import { titleTokens } from "../domain/normalize.ts";
import { viewsFor } from "./listing-facts.ts";
import { noteWantMatches } from "./wants.ts";

/** A claim the caller can fix; the message says how. */
export class ClaimError extends Error {}

export interface ClaimInput {
  listingId: number;
  /** "model", or an axis of the listing's model. */
  attr: string;
  /** For "model": a model id or canonical key. For an axis: one of its known values. */
  value: string;
  evidence?: string | null;
  confidence?: number;
  by: "user" | "agent";
}

/** Check and normalize a claim's value against the catalog and the listing's model (as you see it). */
function checkValue(db: Database, userId: number, c: ClaimInput): { attr: string; value: string } {
  const catalog = loadCatalog(db);
  if (c.attr === "model") {
    // "none": not any catalog model ("wrong product" feedback, design §7.5).
    if (c.value.trim().toLowerCase() === "none") return { attr: "model", value: "none" };
    const byId = /^\d+$/.test(c.value) ? resolveModelId(db, Number(c.value)) : null;
    const byKey = byId === null ? getModelByKey(db, c.value.trim().toLowerCase()) : null;
    const id = byId ?? (byKey ? resolveModelId(db, byKey.id) : null);
    if (id === null) {
      throw new ClaimError(
        "Unknown model. Find it with the catalog search, or ask for a catalog lookup.",
      );
    }
    return { attr: "model", value: String(id) };
  }
  const view = viewsFor(db, userId, [c.listingId], catalog).get(c.listingId);
  if (!view) throw new ClaimError("No such listing.");
  if (view.modelId === null) {
    throw new ClaimError("The listing's model is unknown. Claim the model first, then its axes.");
  }
  const model = catalog.models.find((m) => m.id === view.modelId);
  const attr = titleTokens(c.attr).join(" ");
  const known = (model?.axes ?? []).filter((a) => a.axis === attr).map((a) => a.value);
  if (known.length === 0) {
    const axes = [...new Set((model?.axes ?? []).map((a) => a.axis))];
    throw new ClaimError(
      `${model?.displayName ?? "This model"} has no "${c.attr}" axis. Known: ${axes.join(", ") || "none"}.`,
    );
  }
  const value = titleTokens(c.value).join(" ");
  if (!known.includes(value)) {
    throw new ClaimError(`"${c.value}" isn't a known ${attr}. Known: ${known.join(", ")}.`);
  }
  return { attr, value };
}

/** Add your claim (or your assistant's, for you). Your earlier claim on the same attribute is withdrawn. */
export function addClaim(db: Database, userId: number, c: ClaimInput, at: string): number {
  if (c.by === "agent" && !c.evidence?.trim()) {
    throw new ClaimError(
      'An assistant\'s claims need evidence, e.g. "case back photo shows 51mm".',
    );
  }
  const { attr, value } = checkValue(db, userId, c);
  return db.transaction(() => {
    const id = insertClaim(
      db,
      {
        listingId: c.listingId,
        attr,
        value,
        source: c.by,
        userId,
        evidence: c.evidence?.trim() || null,
        confidence: c.confidence ?? (c.by === "user" ? 1 : 0.8),
      },
      at,
    );
    noteWantMatches(db, { listingIds: [c.listingId], runId: null, at });
    return id;
  })();
}

export function withdrawClaim(db: Database, userId: number, claimId: number, at: string): void {
  const claim = getClaim(db, claimId);
  db.transaction(() => {
    if (!claim || !markWithdrawn(db, userId, claimId, at)) {
      throw new ClaimError("That isn't one of your active claims.");
    }
    noteWantMatches(db, { listingIds: [claim.listingId], runId: null, at });
  })();
}

/** The owner settles a disputed attribute for everyone who hasn't made their own claim. */
export function resolveAttribute(
  db: Database,
  userId: number,
  c: Omit<ClaimInput, "by">,
  at: string,
): number {
  if (getUser(db, userId)?.role !== "owner")
    throw new ClaimError("Only the owner can resolve a dispute.");
  const { attr, value } = checkValue(db, userId, { ...c, by: "user" });
  return db.transaction(() => {
    const id = insertClaim(
      db,
      {
        listingId: c.listingId,
        attr,
        value,
        source: "owner",
        userId,
        evidence: c.evidence?.trim() || null,
        confidence: 1,
      },
      at,
    );
    noteWantMatches(db, { listingIds: [c.listingId], runId: null, at });
    return id;
  })();
}

/** The attribute name as claims store it. */
export function normalizeAttr(attr: string): string {
  return attr === "model" ? "model" : titleTokens(attr).join(" ");
}

/** Your active claim on an attribute (before a new one replaces it), for undo. */
export function ownActiveClaim(
  db: Database,
  userId: number,
  listingId: number,
  attr: string,
  source: "user" | "agent" | "owner",
): ClaimRow | null {
  return activeClaimOf(db, userId, listingId, normalizeAttr(attr), source);
}

export function getClaimRow(db: Database, id: number): ClaimRow | null {
  return getClaim(db, id);
}

/** Undo a withdrawal: the claim stands again. */
export function reinstateClaim(db: Database, userId: number, claimId: number, at: string): void {
  const claim = getClaim(db, claimId);
  if (!claim || !reinstateRow(db, userId, claimId)) {
    throw new ClaimError("That isn't one of your withdrawn claims.");
  }
  noteWantMatches(db, { listingIds: [claim.listingId], runId: null, at });
}

/** Undo a claim: withdraw it, and bring back the one it replaced. */
export function takeBackClaim(
  db: Database,
  userId: number,
  claimId: number,
  replaced: number | null,
  at: string,
): void {
  const claim = getClaim(db, claimId);
  if (!claim) throw new ClaimError("No such claim.");
  db.transaction(() => {
    markWithdrawn(db, userId, claimId, at);
    if (replaced !== null) reinstateRow(db, userId, replaced);
    noteWantMatches(db, { listingIds: [claim.listingId], runId: null, at });
  })();
}
