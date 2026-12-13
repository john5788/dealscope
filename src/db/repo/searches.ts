// SPDX-License-Identifier: AGPL-3.0-or-later
// Searches are personal: every read takes the user (design §5.1).
import type { Database } from "bun:sqlite";

export type SearchKind = "saved" | "scratch" | "want";
export type Actor = "user" | "agent";

export interface SearchRow {
  id: number;
  user_id: number;
  kind: SearchKind;
  want_id: number | null;
  name: string;
  query: string;
  params_json: string;
  schedule_minutes: number | null;
  expires_at: string | null;
  created_by: Actor;
  created_at: string;
  archived_at: string | null;
}

export interface NewSearch {
  userId: number;
  kind: SearchKind;
  wantId?: number | null;
  name: string;
  query: string;
  paramsJson?: string;
  scheduleMinutes?: number | null;
  expiresAt?: string | null;
  createdBy: Actor;
  createdAt: string;
}

export function insertSearch(db: Database, s: NewSearch): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO searches (user_id, kind, want_id, name, query, params_json, schedule_minutes,
         expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      s.userId,
      s.kind,
      s.wantId ?? null,
      s.name,
      s.query,
      s.paramsJson ?? "{}",
      s.scheduleMinutes ?? null,
      s.expiresAt ?? null,
      s.createdBy,
      s.createdAt,
    );
  if (!row) throw new Error("insert into searches returned no id");
  return row.id;
}

export function getSearch(db: Database, userId: number, searchId: number): SearchRow | null {
  return db
    .query<SearchRow, [number, number]>("SELECT * FROM searches WHERE id = ? AND user_id = ?")
    .get(searchId, userId);
}
