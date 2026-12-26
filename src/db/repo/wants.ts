// SPDX-License-Identifier: AGPL-3.0-or-later
// Wants (design §7.1): personal, so every read takes the user.
import type { Database } from "bun:sqlite";
import type { Actor } from "./searches.ts";

export type WantStatus = "active" | "paused" | "found" | "archived";

/** What an archived want had found, kept when its listings are pruned (design §5.3). */
export interface WantSnapshot {
  /** Matches and likely matches still up when it was archived. */
  matches: number;
  likely: number;
  /** The lowest current price among its matches, and the middle one. */
  bestPrice: number | null;
  typicalPrice: number | null;
}

export interface WantRow {
  id: number;
  userId: number;
  name: string;
  /** The specific products it wants, in the order they were added. */
  productIds: number[];
  /** A whole product line, by key. */
  line: string | null;
  textFilter: string | null;
  targetPrice: number | null;
  maxPrice: number | null;
  condition: string | null;
  paramsJson: string;
  status: WantStatus;
  scheduleMinutes: number | null;
  createdBy: Actor;
  createdAt: string;
  updatedAt: string;
  /** When you or your assistant last used it; scheduled runs don't count (design §5.3). */
  lastUsedAt: string;
  archivedAt: string | null;
  snapshot: WantSnapshot | null;
}

type Raw = Omit<WantRow, "productIds" | "snapshot"> & {
  products: string | null;
  snapshot: string | null;
};

const COLUMNS = `id, user_id AS userId, name, line_key AS line,
  (SELECT group_concat(model_id) FROM (SELECT model_id FROM want_products p
     WHERE p.want_id = wants.id ORDER BY rowid)) AS products,
  text_filter AS textFilter, target_price AS targetPrice,
  max_price AS maxPrice, condition, params_json AS paramsJson, status,
  schedule_minutes AS scheduleMinutes, created_by AS createdBy, created_at AS createdAt,
  updated_at AS updatedAt, last_used_at AS lastUsedAt, archived_at AS archivedAt,
  snapshot_json AS snapshot`;

const parse = ({ products, snapshot, ...r }: Raw): WantRow => ({
  ...r,
  productIds: products ? products.split(",").map(Number) : [],
  snapshot: snapshot ? (JSON.parse(snapshot) as WantSnapshot) : null,
});

export interface NewWant {
  userId: number;
  name: string;
  productIds: readonly number[];
  line: string | null;
  textFilter: string | null;
  targetPrice?: number | null;
  maxPrice?: number | null;
  condition?: string | null;
  paramsJson?: string;
  scheduleMinutes?: number | null;
  createdBy: Actor;
  createdAt: string;
}

export function insertWant(db: Database, w: NewWant): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO wants (user_id, name, line_key, text_filter, target_price,
         max_price, condition, params_json, schedule_minutes, created_by, created_at, updated_at,
         last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      w.userId,
      w.name,
      w.line,
      w.textFilter,
      w.targetPrice ?? null,
      w.maxPrice ?? null,
      w.condition ?? null,
      w.paramsJson ?? "{}",
      w.scheduleMinutes ?? null,
      w.createdBy,
      w.createdAt,
      w.createdAt,
      w.createdAt,
    );
  if (!row) throw new Error("insert into wants returned no id");
  setWantProducts(db, row.id, w.productIds);
  return row.id;
}

/** Replace a want's products (the caller has checked the want is the user's). */
export function setWantProducts(db: Database, wantId: number, productIds: readonly number[]): void {
  db.run("DELETE FROM want_products WHERE want_id = ?", [wantId]);
  for (const id of new Set(productIds))
    db.run("INSERT INTO want_products (want_id, model_id) VALUES (?, ?)", [wantId, id]);
}

export function getWant(db: Database, userId: number, wantId: number): WantRow | null {
  const r = db
    .query<Raw, [number, number]>(`SELECT ${COLUMNS} FROM wants WHERE id = ? AND user_id = ?`)
    .get(wantId, userId);
  return r ? parse(r) : null;
}

export function listWants(db: Database, userId: number): WantRow[] {
  return db
    .query<Raw, [number]>(`SELECT ${COLUMNS} FROM wants WHERE user_id = ? ORDER BY id`)
    .all(userId)
    .map(parse);
}

export interface WantPatch {
  name?: string;
  productIds?: readonly number[];
  line?: string | null;
  textFilter?: string | null;
  targetPrice?: number | null;
  maxPrice?: number | null;
  condition?: string | null;
  /** Archiving has its own path (archiveWantRow), since it keeps a snapshot. */
  status?: Exclude<WantStatus, "archived">;
  scheduleMinutes?: number | null;
}

export function updateWant(
  db: Database,
  userId: number,
  wantId: number,
  patch: WantPatch,
  at: string,
): boolean {
  const cols: Record<Exclude<keyof WantPatch, "productIds">, string> = {
    name: "name",
    line: "line_key",
    textFilter: "text_filter",
    targetPrice: "target_price",
    maxPrice: "max_price",
    condition: "condition",
    status: "status",
    scheduleMinutes: "schedule_minutes",
  };
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const { productIds, ...rest } = patch;
  for (const [k, v] of Object.entries(rest) as [keyof typeof cols, unknown][]) {
    if (v === undefined) continue;
    sets.push(`${cols[k]} = ?`);
    params.push(v as string | number | null);
  }
  sets.push("updated_at = ?");
  params.push(at, wantId, userId);
  const ok =
    db.run(`UPDATE wants SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`, params).changes > 0;
  if (ok && productIds !== undefined) setWantProducts(db, wantId, productIds);
  return ok;
}

/**
 * SYSTEM QUERY (crosses users on purpose): every active want, for recalculating matches after a
 * run or a catalog change. Each want is only ever matched for its own user.
 */
export function activeWants(db: Database): WantRow[] {
  return db
    .query<Raw, []>(`SELECT ${COLUMNS} FROM wants WHERE status = 'active' ORDER BY id`)
    .all()
    .map(parse);
}

/**
 * SYSTEM QUERY: re-point wants from one product to another (catalog merge, undo). Returns the
 * wants that changed.
 */
export function repointWants(db: Database, from: number, to: number): number[] {
  const ids = db
    .query<{ id: number }, [number]>("SELECT want_id AS id FROM want_products WHERE model_id = ?")
    .all(from)
    .map((r) => r.id);
  for (const id of ids) {
    db.run("INSERT OR IGNORE INTO want_products (want_id, model_id) VALUES (?, ?)", [id, to]);
    db.run("DELETE FROM want_products WHERE want_id = ? AND model_id = ?", [id, from]);
  }
  return ids;
}

/** SYSTEM QUERY: how many wants, anyone's, name this product. */
export function wantsUsingProduct(db: Database, modelId: number): number {
  return (
    db
      .query<{ n: number }, [number]>(
        "SELECT COUNT(DISTINCT want_id) AS n FROM want_products WHERE model_id = ?",
      )
      .get(modelId)?.n ?? 0
  );
}

/** Listings this want's own generated searches link to. */
export function wantObservedListings(db: Database, userId: number, wantId: number): number[] {
  return db
    .query<{ id: number }, [number, number]>(
      `SELECT DISTINCT sl.listing_id AS id FROM search_listings sl
       JOIN searches s ON s.id = sl.search_id
       WHERE s.want_id = ? AND s.user_id = ? ORDER BY sl.listing_id`,
    )
    .all(wantId, userId)
    .map((r) => r.id);
}

/** Has this user already been told this listing matches this want? */
export function wantMatchNoted(
  db: Database,
  userId: number,
  wantId: number,
  listingId: number,
): boolean {
  return (
    db
      .query<{ n: number }, [number, number, number]>(
        `SELECT COUNT(*) AS n FROM changes
         WHERE user_id = ? AND want_id = ? AND listing_id = ? AND kind = 'want_match'`,
      )
      .get(userId, wantId, listingId)?.n !== 0
  );
}

/** Delete one of the user's wants; its generated searches (and their runs) go with it. */
export function deleteWantRow(db: Database, userId: number, wantId: number): boolean {
  return db.run("DELETE FROM wants WHERE id = ? AND user_id = ?", [wantId, userId]).changes > 0;
}

export function updateWantParams(
  db: Database,
  userId: number,
  wantId: number,
  paramsJson: string,
  at: string,
): boolean {
  return (
    db.run("UPDATE wants SET params_json = ?, updated_at = ? WHERE id = ? AND user_id = ?", [
      paramsJson,
      at,
      wantId,
      userId,
    ]).changes > 0
  );
}

/** Note that the user or their assistant used these wants now (design §5.3). */
export function touchWants(
  db: Database,
  userId: number,
  wantIds: readonly number[],
  at: string,
): void {
  const stmt = db.prepare(
    "UPDATE wants SET last_used_at = ? WHERE id = ? AND user_id = ? AND last_used_at < ?",
  );
  for (const id of new Set(wantIds)) stmt.run(at, id, userId, at);
}

/** Archive a want with what it had found; the caller deletes its searches. */
export function archiveWantRow(
  db: Database,
  userId: number,
  wantId: number,
  snapshot: WantSnapshot,
  at: string,
): boolean {
  return (
    db.run(
      `UPDATE wants SET status = 'archived', archived_at = ?, snapshot_json = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND status <> 'archived'`,
      [at, JSON.stringify(snapshot), at, wantId, userId],
    ).changes > 0
  );
}

/** Bring an archived want back to active, used now; the caller regenerates its searches. */
export function restoreWantRow(db: Database, userId: number, wantId: number, at: string): boolean {
  return (
    db.run(
      `UPDATE wants SET status = 'active', archived_at = NULL, snapshot_json = NULL,
         updated_at = ?, last_used_at = ?
       WHERE id = ? AND user_id = ? AND status = 'archived'`,
      [at, at, wantId, userId],
    ).changes > 0
  );
}

/** SYSTEM QUERY: wants, anyone's, unused since the cutoff and not archived yet. */
export function unusedWants(db: Database, cutoff: string): { wantId: number; userId: number }[] {
  return db
    .query<{ wantId: number; userId: number }, [string]>(
      `SELECT id AS wantId, user_id AS userId FROM wants
       WHERE status <> 'archived' AND last_used_at < ? ORDER BY id`,
    )
    .all(cutoff);
}
