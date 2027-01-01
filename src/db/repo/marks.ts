// SPDX-License-Identifier: AGPL-3.0-or-later
// Personal marks on listings (design §5): verdicts and target prices, per user.
import type { Database } from "bun:sqlite";
import { idList, oneEach } from "../bulk.ts";
import type { Actor } from "./searches.ts";

export type Verdict = "saved" | "passed" | "bought";

export function setMark(
  db: Database,
  userId: number,
  listingId: number,
  mark: {
    verdict?: Verdict | null;
    targetPrice?: number | null;
    /** "Too much": records when, and the price it was at then. */
    tooMuch?: { price: number | null } | null;
    by: Actor;
    at: string;
  },
): void {
  db.run(
    `INSERT INTO listing_marks (user_id, listing_id, verdict, target_price, price_at_too_much,
       too_much_at, updated_by, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (user_id, listing_id) DO UPDATE SET
       verdict = CASE WHEN ?9 THEN excluded.verdict ELSE verdict END,
       target_price = CASE WHEN ?10 THEN excluded.target_price ELSE target_price END,
       price_at_too_much = CASE WHEN ?11 THEN excluded.price_at_too_much ELSE price_at_too_much END,
       too_much_at = CASE WHEN ?11 THEN excluded.too_much_at ELSE too_much_at END,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    [
      userId,
      listingId,
      mark.verdict ?? null,
      mark.targetPrice ?? null,
      mark.tooMuch?.price ?? null,
      mark.tooMuch ? mark.at : null,
      mark.by,
      mark.at,
      mark.verdict !== undefined ? 1 : 0,
      mark.targetPrice !== undefined ? 1 : 0,
      mark.tooMuch !== undefined ? 1 : 0,
    ],
  );
  // A mark with nothing left on it is no mark: it would still list the listing as marked.
  db.run(
    `DELETE FROM listing_marks WHERE user_id = ? AND listing_id = ?
       AND verdict IS NULL AND target_price IS NULL AND too_much_at IS NULL`,
    [userId, listingId],
  );
}

export interface MarkRow {
  verdict: Verdict | null;
  targetPrice: number | null;
  priceAtTooMuch: number | null;
  tooMuchAt: string | null;
}

export function getMarks(
  db: Database,
  userId: number,
  listingIds: readonly number[],
): Map<number, MarkRow> {
  const rows = db
    .query<MarkRow & { listingId: number }, [number, string]>(
      `SELECT listing_id AS listingId, verdict, target_price AS targetPrice,
         price_at_too_much AS priceAtTooMuch, too_much_at AS tooMuchAt FROM listing_marks
       WHERE user_id = ? AND listing_id IN (SELECT value FROM json_each(?))`,
    )
    .all(userId, idList(listingIds));
  return oneEach(
    listingIds,
    rows,
    (r) => r.listingId,
    ({ listingId: _, ...mark }) => mark,
  );
}

export function getTargetPrice(db: Database, userId: number, listingId: number): number | null {
  return (
    db
      .query<{ t: number | null }, [number, number]>(
        "SELECT target_price AS t FROM listing_marks WHERE user_id = ? AND listing_id = ?",
      )
      .get(userId, listingId)?.t ?? null
  );
}

/**
 * SYSTEM QUERY (crosses users on purpose): every user's target price on one listing, for the
 * change log's target_met rows. Returns user ids and targets only.
 */
export function listingTargets(
  db: Database,
  listingId: number,
): { userId: number; targetPrice: number }[] {
  return db
    .query<{ userId: number; targetPrice: number }, [number]>(
      `SELECT user_id AS userId, target_price AS targetPrice FROM listing_marks
       WHERE listing_id = ? AND target_price IS NOT NULL ORDER BY user_id`,
    )
    .all(listingId);
}

/** The whole mark row, as stored, for undo. */
export interface StoredMark extends MarkRow {
  updatedBy: Actor;
  updatedAt: string;
}

export function getStoredMark(db: Database, userId: number, listingId: number): StoredMark | null {
  return db
    .query<StoredMark, [number, number]>(
      `SELECT verdict, target_price AS targetPrice, price_at_too_much AS priceAtTooMuch,
         too_much_at AS tooMuchAt, updated_by AS updatedBy, updated_at AS updatedAt
       FROM listing_marks WHERE user_id = ? AND listing_id = ?`,
    )
    .get(userId, listingId);
}

/** Put a mark row back exactly as it was (null: no mark at all). */
export function restoreMark(
  db: Database,
  userId: number,
  listingId: number,
  m: StoredMark | null,
): void {
  db.run("DELETE FROM listing_marks WHERE user_id = ? AND listing_id = ?", [userId, listingId]);
  if (!m) return;
  db.run(
    `INSERT INTO listing_marks (user_id, listing_id, verdict, target_price, price_at_too_much,
       too_much_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      listingId,
      m.verdict,
      m.targetPrice,
      m.priceAtTooMuch,
      m.tooMuchAt,
      m.updatedBy,
      m.updatedAt,
    ],
  );
}

/** Every listing the user has marked, newest first. */
export function listMarks(db: Database, userId: number): (MarkRow & { listingId: number })[] {
  return db
    .query<MarkRow & { listingId: number }, [number]>(
      `SELECT listing_id AS listingId, verdict, target_price AS targetPrice,
         price_at_too_much AS priceAtTooMuch, too_much_at AS tooMuchAt
       FROM listing_marks WHERE user_id = ? ORDER BY updated_at DESC, listing_id DESC`,
    )
    .all(userId);
}
