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

export function listSearches(
  db: Database,
  userId: number,
  opts: { kind?: SearchKind; wantId?: number; includeArchived?: boolean } = {},
): SearchRow[] {
  const where = ["user_id = ?"];
  const params: (string | number)[] = [userId];
  if (opts.kind) {
    where.push("kind = ?");
    params.push(opts.kind);
  }
  if (opts.wantId !== undefined) {
    where.push("want_id = ?");
    params.push(opts.wantId);
  }
  if (!opts.includeArchived) where.push("archived_at IS NULL");
  return db
    .query<SearchRow, (string | number)[]>(
      `SELECT * FROM searches WHERE ${where.join(" AND ")} ORDER BY id`,
    )
    .all(...params);
}

export interface SearchPatch {
  kind?: SearchKind;
  name?: string;
  query?: string;
  paramsJson?: string;
  scheduleMinutes?: number | null;
  expiresAt?: string | null;
  archivedAt?: string | null;
}

export function updateSearch(
  db: Database,
  userId: number,
  searchId: number,
  patch: SearchPatch,
): boolean {
  const cols: Record<keyof SearchPatch, string> = {
    kind: "kind",
    name: "name",
    query: "query",
    paramsJson: "params_json",
    scheduleMinutes: "schedule_minutes",
    expiresAt: "expires_at",
    archivedAt: "archived_at",
  };
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch) as [keyof SearchPatch, string | number | null][]) {
    if (v === undefined) continue;
    sets.push(`${cols[k]} = ?`);
    params.push(v);
  }
  if (sets.length === 0) return false;
  params.push(searchId, userId);
  return (
    db.run(`UPDATE searches SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`, params).changes >
    0
  );
}

/** Listings hidden in this search (hides are per search; the search carries the user). */
export function hiddenListings(db: Database, searchId: number): Set<number> {
  return new Set(
    db
      .query<{ id: number }, [number]>(
        "SELECT listing_id AS id FROM search_hides WHERE search_id = ?",
      )
      .all(searchId)
      .map((r) => r.id),
  );
}
