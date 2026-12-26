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
  last_used_at: string;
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
         expires_at, created_by, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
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

/** Mark listings as the wrong product for one of the user's searches; returns the ids newly marked. */
export function markWrongInSearch(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
  by: Actor,
  at: string,
): number[] {
  if (!getSearch(db, userId, searchId)) return [];
  return listingIds.filter(
    (id) =>
      db.run(
        `INSERT INTO search_wrong_products (search_id, listing_id, marked_at, by)
         SELECT ?, id, ?, ? FROM listings WHERE id = ? ON CONFLICT DO NOTHING`,
        [searchId, at, by, id],
      ).changes > 0,
  );
}

/** Take back "wrong product" in one of the user's searches; returns the ids that were marked. */
export function unmarkWrongInSearch(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
): number[] {
  if (!getSearch(db, userId, searchId)) return [];
  return listingIds.filter(
    (id) =>
      db.run("DELETE FROM search_wrong_products WHERE search_id = ? AND listing_id = ?", [
        searchId,
        id,
      ]).changes > 0,
  );
}

/** Listings marked as the wrong product for this search, with who marked them. */
export function wrongInSearch(db: Database, searchId: number): Map<number, "user" | "agent"> {
  return new Map(
    db
      .query<{ id: number; by: "user" | "agent" }, [number]>(
        "SELECT listing_id AS id, by FROM search_wrong_products WHERE search_id = ?",
      )
      .all(searchId)
      .map((r) => [r.id, r.by]),
  );
}

/** Delete one of the user's searches with its runs, links, hides and changes (cascades). */
export function deleteSearchRow(db: Database, userId: number, searchId: number): boolean {
  return (
    db.run("DELETE FROM searches WHERE id = ? AND user_id = ?", [searchId, userId]).changes > 0
  );
}

/** Hide listings in one of the user's searches; returns the ids newly hidden. */
export function hideInSearch(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
  by: Actor,
  at: string,
): number[] {
  if (!getSearch(db, userId, searchId)) return [];
  const out: number[] = [];
  for (const id of listingIds) {
    const r = db.run(
      `INSERT INTO search_hides (search_id, listing_id, hidden_at, by)
       SELECT ?, id, ?, ? FROM listings WHERE id = ? ON CONFLICT DO NOTHING`,
      [searchId, at, by, id],
    );
    if (r.changes > 0) out.push(id);
  }
  return out;
}

/** Unhide listings in one of the user's searches; returns the ids that were hidden. */
export function unhideInSearch(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
): number[] {
  if (!getSearch(db, userId, searchId)) return [];
  return listingIds.filter(
    (id) =>
      db.run("DELETE FROM search_hides WHERE search_id = ? AND listing_id = ?", [searchId, id])
        .changes > 0,
  );
}

/** Note that the user or their assistant used these searches now (design §5.3). */
export function touchSearches(
  db: Database,
  userId: number,
  searchIds: readonly number[],
  at: string,
): void {
  const stmt = db.prepare(
    "UPDATE searches SET last_used_at = ? WHERE id = ? AND user_id = ? AND last_used_at < ?",
  );
  for (const id of new Set(searchIds)) stmt.run(at, id, userId, at);
}

/** The want ids behind some of the user's searches (a want's own searches). */
export function wantsOfSearches(
  db: Database,
  userId: number,
  searchIds: readonly number[],
): number[] {
  const out = new Set<number>();
  const stmt = db.query<{ w: number | null }, [number, number]>(
    "SELECT want_id AS w FROM searches WHERE id = ? AND user_id = ?",
  );
  for (const id of new Set(searchIds)) {
    const w = stmt.get(id, userId)?.w;
    if (w != null) out.add(w);
  }
  return [...out];
}

/** SYSTEM QUERY: saved searches, anyone's, unused since the cutoff and not archived yet. */
export function unusedSavedSearches(
  db: Database,
  cutoff: string,
): { searchId: number; userId: number }[] {
  return db
    .query<{ searchId: number; userId: number }, [string]>(
      `SELECT id AS searchId, user_id AS userId FROM searches
       WHERE kind = 'saved' AND archived_at IS NULL AND last_used_at < ? ORDER BY id`,
    )
    .all(cutoff);
}

/** SYSTEM QUERY: drop an archived search's links; its listings lapse like any other. */
export function dropSearchLinks(db: Database, searchId: number): number {
  return db.run("DELETE FROM search_listings WHERE search_id = ?", [searchId]).changes;
}
