// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparisons (design §5, §13): a named set of listings side by side, with a note per item.
// Personal: a comparison carries the user, and items are only reached through it.
import type { Database } from "bun:sqlite";

export interface ComparisonItem {
  listingId: number;
  note: string | null;
}

export interface ComparisonRow {
  id: number;
  name: string;
  createdAt: string;
  items: ComparisonItem[];
}

export function insertComparison(
  db: Database,
  userId: number,
  name: string,
  at: string,
  id: number | null = null,
): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      "INSERT INTO comparisons (id, user_id, name, created_at) VALUES (?, ?, ?, ?) RETURNING id",
    )
    .get(id, userId, name, at);
  if (!row) throw new Error("insert into comparisons returned no id");
  return row.id;
}

function items(db: Database, comparisonId: number): ComparisonItem[] {
  return db
    .query<ComparisonItem, [number]>(
      "SELECT listing_id AS listingId, note FROM comparison_items WHERE comparison_id = ? ORDER BY rowid",
    )
    .all(comparisonId);
}

export function getComparison(db: Database, userId: number, id: number): ComparisonRow | null {
  const r = db
    .query<{ id: number; name: string; createdAt: string }, [number, number]>(
      "SELECT id, name, created_at AS createdAt FROM comparisons WHERE id = ? AND user_id = ?",
    )
    .get(id, userId);
  return r ? { ...r, items: items(db, r.id) } : null;
}

export function listComparisons(db: Database, userId: number): ComparisonRow[] {
  return db
    .query<{ id: number; name: string; createdAt: string }, [number]>(
      "SELECT id, name, created_at AS createdAt FROM comparisons WHERE user_id = ? ORDER BY id",
    )
    .all(userId)
    .map((r) => ({ ...r, items: items(db, r.id) }));
}

export function renameComparison(db: Database, userId: number, id: number, name: string): boolean {
  return (
    db.run("UPDATE comparisons SET name = ? WHERE id = ? AND user_id = ?", [name, id, userId])
      .changes > 0
  );
}

/** Replace the items of one of the user's comparisons. */
export function setComparisonItems(
  db: Database,
  userId: number,
  id: number,
  list: readonly ComparisonItem[],
): boolean {
  if (!getComparison(db, userId, id)) return false;
  db.run("DELETE FROM comparison_items WHERE comparison_id = ?", [id]);
  for (const it of list) {
    db.run("INSERT INTO comparison_items (comparison_id, listing_id, note) VALUES (?, ?, ?)", [
      id,
      it.listingId,
      it.note,
    ]);
  }
  return true;
}

export function deleteComparison(db: Database, userId: number, id: number): boolean {
  return db.run("DELETE FROM comparisons WHERE id = ? AND user_id = ?", [id, userId]).changes > 0;
}
