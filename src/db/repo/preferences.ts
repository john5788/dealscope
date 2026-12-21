// SPDX-License-Identifier: AGPL-3.0-or-later
// Preferences (design §7.5): the free-text note, and suggestions your assistant proposes. An accepted
// suggestion carrying a rule becomes an explicit, visible ranking rule; nothing is applied
// silently. Personal: every call takes the user.
import type { Database } from "bun:sqlite";
import type { PreferenceRule } from "../../domain/feedback.ts";
import type { Actor } from "./searches.ts";

export function getPreferences(
  db: Database,
  userId: number,
): { body: string; updatedAt: string; updatedBy: Actor } | null {
  return db
    .query<{ body: string; updatedAt: string; updatedBy: Actor }, [number]>(
      "SELECT body, updated_at AS updatedAt, updated_by AS updatedBy FROM preferences WHERE user_id = ?",
    )
    .get(userId);
}

export function setPreferences(
  db: Database,
  userId: number,
  body: string,
  by: Actor,
  at: string,
): void {
  db.run(
    `INSERT INTO preferences (user_id, body, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
    [userId, body, at, by],
  );
}

export type SuggestionStatus = "pending" | "accepted" | "dismissed";

export interface SuggestionRow {
  id: number;
  userId: number;
  body: string;
  rationale: string | null;
  rule: PreferenceRule | null;
  status: SuggestionStatus;
  createdAt: string;
  resolvedAt: string | null;
}

type Raw = Omit<SuggestionRow, "rule"> & { rule: string | null };
const COLUMNS = `id, user_id AS userId, body, rationale, rule_json AS rule, status,
  created_at AS createdAt, resolved_at AS resolvedAt`;
const parse = (r: Raw): SuggestionRow => ({
  ...r,
  rule: r.rule ? (JSON.parse(r.rule) as PreferenceRule) : null,
});

export function insertSuggestion(
  db: Database,
  s: { userId: number; body: string; rationale: string | null; rule: PreferenceRule | null },
  at: string,
): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO preference_suggestions (user_id, body, rationale, rule_json, created_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(s.userId, s.body, s.rationale, s.rule ? JSON.stringify(s.rule) : null, at);
  if (!row) throw new Error("insert into preference_suggestions returned no id");
  return row.id;
}

export function listSuggestions(
  db: Database,
  userId: number,
  status?: SuggestionStatus,
): SuggestionRow[] {
  const rows = status
    ? db
        .query<Raw, [number, string]>(
          `SELECT ${COLUMNS} FROM preference_suggestions WHERE user_id = ? AND status = ? ORDER BY id`,
        )
        .all(userId, status)
    : db
        .query<Raw, [number]>(
          `SELECT ${COLUMNS} FROM preference_suggestions WHERE user_id = ? ORDER BY id`,
        )
        .all(userId);
  return rows.map(parse);
}

export function resolveSuggestionRow(
  db: Database,
  userId: number,
  id: number,
  status: "accepted" | "dismissed",
  at: string,
): boolean {
  return (
    db.run(
      "UPDATE preference_suggestions SET status = ?, resolved_at = ? WHERE id = ? AND user_id = ? AND status = 'pending'",
      [status, at, id, userId],
    ).changes > 0
  );
}

/** The user's accepted rules, with the words they accepted. */
export function acceptedRules(
  db: Database,
  userId: number,
): { rule: PreferenceRule; text: string }[] {
  return listSuggestions(db, userId, "accepted")
    .filter((s): s is SuggestionRow & { rule: PreferenceRule } => s.rule !== null)
    .map((s) => ({ rule: s.rule, text: s.body }));
}

/** Undo helpers: remove a suggestion, or put a resolved one back to pending. */
export function deleteSuggestion(db: Database, userId: number, id: number): boolean {
  return (
    db.run("DELETE FROM preference_suggestions WHERE id = ? AND user_id = ?", [id, userId])
      .changes > 0
  );
}

export function reopenSuggestion(db: Database, userId: number, id: number): boolean {
  return (
    db.run(
      "UPDATE preference_suggestions SET status = 'pending', resolved_at = NULL WHERE id = ? AND user_id = ?",
      [id, userId],
    ).changes > 0
  );
}

/** Put the note back as it was (null: no note at all). */
export function restorePreferences(
  db: Database,
  userId: number,
  p: { body: string; updatedAt: string; updatedBy: Actor } | null,
): void {
  db.run("DELETE FROM preferences WHERE user_id = ?", [userId]);
  if (p) setPreferences(db, userId, p.body, p.updatedBy, p.updatedAt);
}
