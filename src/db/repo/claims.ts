// SPDX-License-Identifier: AGPL-3.0-or-later
// Claims about a listing's model or axes (design §7.4). Shared facts with an author; never
// overwritten: a new claim from the same author withdraws their previous one.
import type { Database } from "bun:sqlite";
import type { ClaimFact, ClaimSource } from "../../domain/claims.ts";
import { byListing, idList } from "../bulk.ts";

export interface NewClaim {
  listingId: number;
  attr: string;
  value: string;
  source: Exclude<ClaimSource, "rules">;
  userId: number;
  evidence: string | null;
  confidence: number;
}

export interface ClaimRow extends ClaimFact {
  listingId: number;
  createdAt: string;
  withdrawnAt: string | null;
}

const COLUMNS = `id, listing_id AS listingId, attr, value, source, user_id AS userId, evidence,
  confidence, withdrawn_at AS withdrawnAt, created_at AS createdAt`;

type Raw = Omit<ClaimRow, "withdrawn">;
const parse = (r: Raw): ClaimRow => ({ ...r, withdrawn: r.withdrawnAt !== null });

/**
 * Add a claim. The author's earlier active claim on the same attribute (from the same source) is
 * withdrawn; an owner resolution replaces any earlier resolution.
 */
export function addClaim(db: Database, c: NewClaim, at: string): number {
  if (c.source === "owner") {
    db.run(
      `UPDATE claims SET withdrawn_at = ? WHERE listing_id = ? AND attr = ? AND source = 'owner'
       AND withdrawn_at IS NULL`,
      [at, c.listingId, c.attr],
    );
  } else {
    db.run(
      `UPDATE claims SET withdrawn_at = ? WHERE listing_id = ? AND attr = ? AND source = ?
       AND user_id = ? AND withdrawn_at IS NULL`,
      [at, c.listingId, c.attr, c.source, c.userId],
    );
  }
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO claims (listing_id, attr, value, source, user_id, evidence, confidence, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(c.listingId, c.attr, c.value, c.source, c.userId, c.evidence, c.confidence, at);
  if (!row) throw new Error("insert into claims returned no id");
  return row.id;
}

export function getClaim(db: Database, id: number): ClaimRow | null {
  const r = db.query<Raw, [number]>(`SELECT ${COLUMNS} FROM claims WHERE id = ?`).get(id);
  return r ? parse(r) : null;
}

/** Withdraw one of the user's own claims (or an owner resolution, by the owner). */
export function withdrawClaim(db: Database, userId: number, claimId: number, at: string): boolean {
  const res = db.run(
    `UPDATE claims SET withdrawn_at = ? WHERE id = ? AND user_id = ? AND withdrawn_at IS NULL`,
    [at, claimId, userId],
  );
  return res.changes > 0;
}

/** Every claim on these listings, withdrawn ones included, oldest first. */
export function claimsFor(db: Database, listingIds: readonly number[]): Map<number, ClaimRow[]> {
  const rows = db
    .query<Raw, [string]>(
      `SELECT ${COLUMNS} FROM claims
       WHERE listing_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(idList(listingIds));
  return byListing(listingIds, rows, (r) => r.listingId, parse);
}

/** Listings with an active model claim naming any of these models. */
export function listingsClaimedAs(db: Database, modelIds: readonly number[]): number[] {
  if (modelIds.length === 0) return [];
  return db
    .query<{ id: number }, string[]>(
      `SELECT DISTINCT listing_id AS id FROM claims WHERE attr = 'model' AND withdrawn_at IS NULL
       AND value IN (${modelIds.map(() => "?").join(",")}) ORDER BY listing_id`,
    )
    .all(...modelIds.map(String))
    .map((r) => r.id);
}

/** The user's active claim on an attribute from one source (user or agent), if any. */
export function activeClaimOf(
  db: Database,
  userId: number,
  listingId: number,
  attr: string,
  source: "user" | "agent" | "owner",
): ClaimRow | null {
  const r = db
    .query<Raw, [number, number, string, string]>(
      `SELECT ${COLUMNS} FROM claims WHERE user_id = ? AND listing_id = ? AND attr = ? AND source = ?
       AND withdrawn_at IS NULL ORDER BY id DESC LIMIT 1`,
    )
    .get(userId, listingId, attr, source);
  return r ? parse(r) : null;
}

/** Take back a withdrawal of one of the user's own claims (undo). */
export function reinstateClaim(db: Database, userId: number, claimId: number): boolean {
  return (
    db.run(
      "UPDATE claims SET withdrawn_at = NULL WHERE id = ? AND user_id = ? AND withdrawn_at IS NOT NULL",
      [claimId, userId],
    ).changes > 0
  );
}
