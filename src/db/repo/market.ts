// SPDX-License-Identifier: AGPL-3.0-or-later
// Market knowledge (design §7.9): observations, model notes and purchases. Shared unless marked
// private; a reader only ever gets shared items plus their own private ones.
import type { Database } from "bun:sqlite";
import type {
  MarketObservation,
  ModelNote,
  NoteKind,
  ObservationKind,
  Visibility,
} from "../../domain/market.ts";

// ------------------------------------------------------------------------------- observations

type RawObs = Omit<MarketObservation, "constraints"> & { constraints: string };
const OBS_COLUMNS = `id, reported_by AS reportedBy, kind, model_id AS modelId, scope,
  constraints_json AS constraints, listing_id AS listingId, price, price_low AS priceLow,
  price_high AS priceHigh, count, condition, period_start AS periodStart, period_end AS periodEnd,
  expires_at AS expiresAt, source_label AS sourceLabel, evidence, confidence, visibility,
  created_at AS createdAt, retired_at AS retiredAt`;
const parseObs = (r: RawObs): MarketObservation => ({
  ...r,
  constraints: JSON.parse(r.constraints),
});

export type NewObservation = Omit<MarketObservation, "id" | "createdAt" | "retiredAt">;

export function insertObservationRow(db: Database, o: NewObservation, at: string): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO market_observations (reported_by, kind, model_id, scope, constraints_json, listing_id,
         price, price_low, price_high, count, condition, period_start, period_end, expires_at,
         source_label, evidence, confidence, visibility, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      o.reportedBy,
      o.kind,
      o.modelId,
      o.scope,
      JSON.stringify(o.constraints),
      o.listingId,
      o.price,
      o.priceLow,
      o.priceHigh,
      o.count,
      o.condition,
      o.periodStart,
      o.periodEnd,
      o.expiresAt,
      o.sourceLabel,
      o.evidence,
      o.confidence,
      o.visibility,
      at,
    );
  if (!row) throw new Error("insert into market_observations returned no id");
  return row.id;
}

export function getObservation(db: Database, id: number): MarketObservation | null {
  const r = db
    .query<RawObs, [number]>(`SELECT ${OBS_COLUMNS} FROM market_observations WHERE id = ?`)
    .get(id);
  return r ? parseObs(r) : null;
}

/** Observations a user may see (shared, or their own), optionally for some models or kinds. */
export function visibleObservations(
  db: Database,
  userId: number,
  opts: {
    modelIds?: readonly number[];
    kinds?: readonly ObservationKind[];
    listingId?: number;
  } = {},
): MarketObservation[] {
  const where = ["(visibility = 'shared' OR reported_by = ?)"];
  const params: (string | number)[] = [userId];
  if (opts.modelIds) {
    if (opts.modelIds.length === 0) return [];
    where.push(`model_id IN (${opts.modelIds.map(() => "?").join(",")})`);
    params.push(...opts.modelIds);
  }
  if (opts.kinds) {
    where.push(`kind IN (${opts.kinds.map(() => "?").join(",")})`);
    params.push(...opts.kinds);
  }
  if (opts.listingId !== undefined) {
    where.push("listing_id = ?");
    params.push(opts.listingId);
  }
  return db
    .query<RawObs, (string | number)[]>(
      `SELECT ${OBS_COLUMNS} FROM market_observations WHERE ${where.join(" AND ")} ORDER BY id`,
    )
    .all(...params)
    .map(parseObs);
}

export type ObservationPatch = Partial<
  Pick<
    MarketObservation,
    | "price"
    | "priceLow"
    | "priceHigh"
    | "count"
    | "condition"
    | "periodStart"
    | "periodEnd"
    | "expiresAt"
    | "sourceLabel"
    | "evidence"
    | "confidence"
    | "visibility"
    | "constraints"
  >
>;

const OBS_PATCH_COLUMNS: Record<keyof ObservationPatch, string> = {
  price: "price",
  priceLow: "price_low",
  priceHigh: "price_high",
  count: "count",
  condition: "condition",
  periodStart: "period_start",
  periodEnd: "period_end",
  expiresAt: "expires_at",
  sourceLabel: "source_label",
  evidence: "evidence",
  confidence: "confidence",
  visibility: "visibility",
  constraints: "constraints_json",
};

export function updateObservationRow(db: Database, id: number, patch: ObservationPatch): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch) as [keyof ObservationPatch, unknown][]) {
    if (v === undefined) continue;
    sets.push(`${OBS_PATCH_COLUMNS[k]} = ?`);
    params.push(k === "constraints" ? JSON.stringify(v) : (v as string | number | null));
  }
  if (sets.length === 0) return;
  db.run(`UPDATE market_observations SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
}

export function deleteObservationRow(db: Database, id: number): void {
  db.run("DELETE FROM market_observations WHERE id = ?", [id]);
}

// -------------------------------------------------------------------------------- model notes

type RawNote = Omit<ModelNote, "structured"> & { structured: string | null };
const NOTE_COLUMNS = `id, reported_by AS reportedBy, model_id AS modelId, scope, kind, body,
  structured_json AS structured, source_label AS sourceLabel, evidence, confidence, visibility,
  created_at AS createdAt, retired_at AS retiredAt`;
const parseNote = (r: RawNote): ModelNote => ({
  ...r,
  structured: r.structured === null ? null : (JSON.parse(r.structured) as unknown),
});

export type NewNote = Omit<ModelNote, "id" | "createdAt" | "retiredAt">;

export function insertModelNote(db: Database, n: NewNote, at: string): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO model_notes (reported_by, model_id, scope, kind, body, structured_json, source_label,
         evidence, confidence, visibility, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      n.reportedBy,
      n.modelId,
      n.scope,
      n.kind,
      n.body,
      n.structured === null || n.structured === undefined ? null : JSON.stringify(n.structured),
      n.sourceLabel,
      n.evidence,
      n.confidence,
      n.visibility,
      at,
    );
  if (!row) throw new Error("insert into model_notes returned no id");
  return row.id;
}

export function getModelNote(db: Database, id: number): ModelNote | null {
  const r = db
    .query<RawNote, [number]>(`SELECT ${NOTE_COLUMNS} FROM model_notes WHERE id = ?`)
    .get(id);
  return r ? parseNote(r) : null;
}

export function visibleModelNotes(
  db: Database,
  userId: number,
  opts: {
    modelIds?: readonly number[];
    kinds?: readonly NoteKind[];
    includeRetired?: boolean;
  } = {},
): ModelNote[] {
  const where = ["(visibility = 'shared' OR reported_by = ?)"];
  const params: (string | number)[] = [userId];
  if (opts.modelIds) {
    if (opts.modelIds.length === 0) return [];
    where.push(`model_id IN (${opts.modelIds.map(() => "?").join(",")})`);
    params.push(...opts.modelIds);
  }
  if (opts.kinds) {
    where.push(`kind IN (${opts.kinds.map(() => "?").join(",")})`);
    params.push(...opts.kinds);
  }
  if (!opts.includeRetired) where.push("retired_at IS NULL");
  return db
    .query<RawNote, (string | number)[]>(
      `SELECT ${NOTE_COLUMNS} FROM model_notes WHERE ${where.join(" AND ")} ORDER BY id`,
    )
    .all(...params)
    .map(parseNote);
}

export function updateModelNoteRow(
  db: Database,
  id: number,
  patch: Partial<
    Pick<
      ModelNote,
      "body" | "structured" | "evidence" | "confidence" | "visibility" | "sourceLabel"
    >
  > & {
    retiredAt?: string | null;
  },
): void {
  const cols: Record<string, string> = {
    body: "body",
    structured: "structured_json",
    evidence: "evidence",
    confidence: "confidence",
    visibility: "visibility",
    sourceLabel: "source_label",
    retiredAt: "retired_at",
  };
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || !cols[k]) continue;
    sets.push(`${cols[k]} = ?`);
    params.push(
      k === "structured" ? (v === null ? null : JSON.stringify(v)) : (v as string | number | null),
    );
  }
  if (sets.length === 0) return;
  db.run(`UPDATE model_notes SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
}

// ---------------------------------------------------------------------------------- purchases

export interface PurchaseRow {
  id: number;
  userId: number;
  listingId: number | null;
  modelId: number | null;
  constraints: Record<string, string>;
  price: number;
  condition: string | null;
  boughtAt: string;
  share: boolean;
}

type RawPurchase = Omit<PurchaseRow, "constraints" | "share"> & {
  constraints: string;
  share: number;
};
const PURCHASE_COLUMNS = `id, user_id AS userId, listing_id AS listingId, model_id AS modelId,
  constraints_json AS constraints, price, condition, bought_at AS boughtAt, share`;
const parsePurchase = (r: RawPurchase): PurchaseRow => ({
  ...r,
  constraints: JSON.parse(r.constraints) as Record<string, string>,
  share: r.share === 1,
});

export function insertPurchase(db: Database, p: Omit<PurchaseRow, "id">): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO purchases (user_id, listing_id, model_id, constraints_json, price, condition, bought_at, share)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      p.userId,
      p.listingId,
      p.modelId,
      JSON.stringify(p.constraints),
      p.price,
      p.condition,
      p.boughtAt,
      p.share ? 1 : 0,
    );
  if (!row) throw new Error("insert into purchases returned no id");
  return row.id;
}

export function listPurchases(db: Database, userId: number): PurchaseRow[] {
  return db
    .query<RawPurchase, [number]>(
      `SELECT ${PURCHASE_COLUMNS} FROM purchases WHERE user_id = ? ORDER BY id`,
    )
    .all(userId)
    .map(parsePurchase);
}

/** Purchases usable as comparables for this user: everyone's shared ones, plus their own. */
export function comparablePurchases(
  db: Database,
  userId: number,
  modelIds: readonly number[],
): PurchaseRow[] {
  if (modelIds.length === 0) return [];
  return db
    .query<RawPurchase, (number | string)[]>(
      `SELECT ${PURCHASE_COLUMNS} FROM purchases
       WHERE (share = 1 OR user_id = ?) AND model_id IN (${modelIds.map(() => "?").join(",")})`,
    )
    .all(userId, ...modelIds)
    .map(parsePurchase);
}

export type { Visibility };

/** Undo helpers. A purchase or note row is removed outright; an observation goes back as it was. */
export function deletePurchaseRow(db: Database, userId: number, id: number): boolean {
  return db.run("DELETE FROM purchases WHERE id = ? AND user_id = ?", [id, userId]).changes > 0;
}

export function deleteModelNoteRow(db: Database, id: number): void {
  db.run("DELETE FROM model_notes WHERE id = ?", [id]);
}

/** Re-insert an observation exactly as it was, under its old id (undoing a delete). */
export function restoreObservationRow(db: Database, o: MarketObservation): void {
  const { id, createdAt, retiredAt, ...rest } = o;
  const newId = insertObservationRow(db, rest, createdAt);
  db.run("UPDATE market_observations SET id = ?, retired_at = ? WHERE id = ?", [
    id,
    retiredAt,
    newId,
  ]);
}
