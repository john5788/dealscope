// SPDX-License-Identifier: AGPL-3.0-or-later
// The change log (design §5): per user; the id doubles as the "since" cursor.
import type { Database } from "bun:sqlite";

export type ChangeKind =
  | "new"
  | "price_drop"
  | "price_rise"
  | "target_met"
  | "want_match"
  | "gone"
  | "back";

export interface ChangeInput {
  userId: number;
  searchId: number | null;
  wantId?: number | null;
  listingId: number;
  kind: ChangeKind;
  oldValue?: number | null;
  newValue?: number | null;
  runId: number | null;
  createdAt: string;
}

export interface ChangeRow {
  id: number;
  userId: number;
  searchId: number | null;
  wantId: number | null;
  listingId: number;
  kind: ChangeKind;
  oldValue: number | null;
  newValue: number | null;
  runId: number | null;
  createdAt: string;
}

export function insertChange(db: Database, c: ChangeInput): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO changes (user_id, search_id, want_id, listing_id, kind, old_value, new_value,
         run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      c.userId,
      c.searchId,
      c.wantId ?? null,
      c.listingId,
      c.kind,
      c.oldValue ?? null,
      c.newValue ?? null,
      c.runId,
      c.createdAt,
    );
  if (!row) throw new Error("insert into changes returned no id");
  return row.id;
}

/** A user's changes after the cursor, oldest first. */
export function listChanges(
  db: Database,
  userId: number,
  opts: { sinceId?: number; limit?: number } = {},
): ChangeRow[] {
  return db
    .query<ChangeRow, [number, number, number]>(
      `SELECT id, user_id AS userId, search_id AS searchId, want_id AS wantId,
         listing_id AS listingId, kind, old_value AS oldValue, new_value AS newValue,
         run_id AS runId, created_at AS createdAt
       FROM changes WHERE user_id = ? AND id > ? ORDER BY id LIMIT ?`,
    )
    .all(userId, opts.sinceId ?? 0, opts.limit ?? 500);
}

/** The newest change id for the user: the cursor that means "nothing new yet". */
export function newestChangeId(db: Database, userId: number): number {
  return (
    db
      .query<{ id: number | null }, [number]>("SELECT MAX(id) AS id FROM changes WHERE user_id = ?")
      .get(userId)?.id ?? 0
  );
}
