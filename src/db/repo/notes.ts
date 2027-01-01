// SPDX-License-Identifier: AGPL-3.0-or-later
// Notes on listings, from you or your assistant (design §5). Seller notes are about private individuals,
// so they are always personal and never shared (design §7.9 group 4): notes have no shared form.
import type { Database } from "bun:sqlite";
import { idList } from "../bulk.ts";
import type { Actor } from "./searches.ts";

export type NoteTopic = "general" | "seller";

export interface NoteRow {
  id: number;
  userId: number;
  listingId: number;
  author: Actor;
  topic: NoteTopic;
  body: string;
  createdAt: string;
}

const COLUMNS =
  "id, user_id AS userId, listing_id AS listingId, author, topic, body, created_at AS createdAt";

export function insertNote(db: Database, n: Omit<NoteRow, "id">): number {
  const row = db
    .query<{ id: number }, (string | number)[]>(
      "INSERT INTO notes (user_id, listing_id, author, topic, body, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .get(n.userId, n.listingId, n.author, n.topic, n.body, n.createdAt);
  if (!row) throw new Error("insert into notes returned no id");
  return row.id;
}

export function listNotes(db: Database, userId: number, listingId: number): NoteRow[] {
  return db
    .query<NoteRow, [number, number]>(
      `SELECT ${COLUMNS} FROM notes WHERE user_id = ? AND listing_id = ? ORDER BY id`,
    )
    .all(userId, listingId);
}

export function deleteNote(db: Database, userId: number, noteId: number): boolean {
  return db.run("DELETE FROM notes WHERE id = ? AND user_id = ?", [noteId, userId]).changes > 0;
}

export function getNoteRow(db: Database, userId: number, noteId: number): NoteRow | null {
  return db
    .query<NoteRow, [number, number]>(`SELECT ${COLUMNS} FROM notes WHERE id = ? AND user_id = ?`)
    .get(noteId, userId);
}

/** How many notes the user has on each of these listings (listings without notes are left out). */
export function noteCounts(
  db: Database,
  userId: number,
  listingIds: readonly number[],
): Map<number, number> {
  const rows = db
    .query<{ id: number; n: number }, [number, string]>(
      `SELECT listing_id AS id, COUNT(*) AS n FROM notes
       WHERE user_id = ? AND listing_id IN (SELECT value FROM json_each(?)) GROUP BY listing_id`,
    )
    .all(userId, idList(listingIds));
  return new Map(rows.map((r) => [r.id, r.n]));
}
