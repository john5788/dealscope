// SPDX-License-Identifier: AGPL-3.0-or-later
// Feedback (design §7.5): personal rows, one per user, listing and author (you, or your assistant for
// you). Other users only ever see factual reasons, through the system query below.
import type { Database } from "bun:sqlite";
import { isFactual } from "../../domain/feedback.ts";
import { byListing, idList } from "../bulk.ts";
import type { Actor } from "./searches.ts";

export interface FeedbackRow {
  userId: number;
  listingId: number;
  author: Actor;
  vote: 1 | -1 | null;
  reasons: string[];
  note: string | null;
  priceAtFeedback: number | null;
  createdAt: string;
  updatedAt: string;
}

type Raw = Omit<FeedbackRow, "reasons"> & { reasons: string };

const COLUMNS = `user_id AS userId, listing_id AS listingId, author, vote, reasons_json AS reasons,
  note, price_at_feedback AS priceAtFeedback, created_at AS createdAt, updated_at AS updatedAt`;
const parse = (r: Raw): FeedbackRow => ({ ...r, reasons: JSON.parse(r.reasons) as string[] });

export function upsertFeedback(
  db: Database,
  f: Omit<FeedbackRow, "createdAt" | "updatedAt">,
  at: string,
): void {
  db.run(
    `INSERT INTO feedback (user_id, listing_id, author, vote, reasons_json, note, price_at_feedback,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, listing_id, author) DO UPDATE SET vote = excluded.vote,
       reasons_json = excluded.reasons_json, note = excluded.note,
       price_at_feedback = excluded.price_at_feedback, updated_at = excluded.updated_at`,
    [
      f.userId,
      f.listingId,
      f.author,
      f.vote,
      JSON.stringify(f.reasons),
      f.note,
      f.priceAtFeedback,
      at,
      at,
    ],
  );
}

export function getFeedback(
  db: Database,
  userId: number,
  listingId: number,
  author: Actor,
): FeedbackRow | null {
  const r = db
    .query<Raw, [number, number, string]>(
      `SELECT ${COLUMNS} FROM feedback WHERE user_id = ? AND listing_id = ? AND author = ?`,
    )
    .get(userId, listingId, author);
  return r ? parse(r) : null;
}

export function deleteFeedback(
  db: Database,
  userId: number,
  listingId: number,
  author: Actor,
): boolean {
  return (
    db.run("DELETE FROM feedback WHERE user_id = ? AND listing_id = ? AND author = ?", [
      userId,
      listingId,
      author,
    ]).changes > 0
  );
}

/** Your feedback (and your assistant's for you) on these listings. */
export function userFeedbackFor(
  db: Database,
  userId: number,
  listingIds: readonly number[],
): Map<number, { mine: FeedbackRow | null; agent: FeedbackRow | null }> {
  const rows = db
    .query<Raw, [number, string]>(
      `SELECT ${COLUMNS} FROM feedback
       WHERE user_id = ? AND listing_id IN (SELECT value FROM json_each(?))`,
    )
    .all(userId, idList(listingIds));
  const out = new Map<number, { mine: FeedbackRow | null; agent: FeedbackRow | null }>();
  for (const [id, said] of byListing(listingIds, rows, (r) => r.listingId, parse))
    out.set(id, {
      mine: said.find((r) => r.author === "user") ?? null,
      agent: said.find((r) => r.author === "agent") ?? null,
    });
  return out;
}

/** All of a user's own feedback, for finding patterns. */
export function allUserFeedback(db: Database, userId: number): FeedbackRow[] {
  return db
    .query<Raw, [number]>(`SELECT ${COLUMNS} FROM feedback WHERE user_id = ?`)
    .all(userId)
    .map(parse);
}

/**
 * SYSTEM QUERY (crosses users on purpose): factual reasons on listings, for friend warnings.
 * Personal reasons, votes and notes never leave this function.
 */
export function factualReasonsFor(
  db: Database,
  listingIds: readonly number[],
): Map<number, { userId: number; reasons: string[] }[]> {
  const rows = db
    .query<{ listingId: number; userId: number; reasons: string }, [string]>(
      `SELECT listing_id AS listingId, user_id AS userId, reasons_json AS reasons FROM feedback
       WHERE listing_id IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
    )
    .all(idList(listingIds))
    .map((r) => ({ ...r, reasons: (JSON.parse(r.reasons) as string[]).filter(isFactual) }))
    .filter((r) => r.reasons.length > 0);
  return byListing(
    listingIds,
    rows,
    (r) => r.listingId,
    ({ userId, reasons }) => ({ userId, reasons }),
  );
}

/** SYSTEM QUERY: listings anyone said were already sold (strengthens local sales, design §8.1). */
export function soldReported(db: Database, listingIds: readonly number[]): Set<number> {
  const rows = db
    .query<{ id: number }, [string]>(
      `SELECT DISTINCT listing_id AS id FROM feedback, json_each(feedback.reasons_json) r
       WHERE listing_id IN (SELECT value FROM json_each(?)) AND r.value = 'sold'`,
    )
    .all(idList(listingIds));
  return new Set(rows.map((r) => r.id));
}
