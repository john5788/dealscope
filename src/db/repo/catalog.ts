// SPDX-License-Identifier: AGPL-3.0-or-later
// The product catalog (design §7.2): shared, mined, never hand-written. Plain product facts only:
// no eBay prices or counts are ever stored here (design §7.7).
import type { Database } from "bun:sqlite";
import type { AxisOrigin, Catalog, CatalogModel } from "../../domain/classify.ts";

export type ModelStatus = "provisional" | "established" | "rejected";

export interface ModelRow {
  id: number;
  key: string;
  brand: string;
  family: string;
  model: string;
  series: string | null;
  displayName: string;
  status: ModelStatus;
  mergedInto: number | null;
  firstSeenAt: string;
  updatedAt: string;
}

const MODEL_COLUMNS = `id, canonical_key AS key, brand, family, model, series,
  display_name AS displayName, status, merged_into AS mergedInto, first_seen_at AS firstSeenAt,
  updated_at AS updatedAt`;

export function catalogVersion(db: Database): number {
  return (
    db.query<{ v: number }, []>("SELECT version AS v FROM catalog_state WHERE id = 1").get()?.v ?? 1
  );
}

/** A catalog change: classifications made against an older version get re-run. */
export function bumpCatalogVersion(db: Database, at: string): number {
  const row = db
    .query<{ v: number }, [string]>(
      "UPDATE catalog_state SET version = version + 1, updated_at = ? WHERE id = 1 RETURNING version AS v",
    )
    .get(at);
  return row?.v ?? 1;
}

export function getModel(db: Database, id: number): ModelRow | null {
  return db
    .query<ModelRow, [number]>(`SELECT ${MODEL_COLUMNS} FROM catalog_models WHERE id = ?`)
    .get(id);
}

export function getModelByKey(db: Database, key: string): ModelRow | null {
  return db
    .query<ModelRow, [string]>(
      `SELECT ${MODEL_COLUMNS} FROM catalog_models WHERE canonical_key = ?`,
    )
    .get(key);
}

/** The live model an id stands for today: merges are followed; rejected or unknown gives null. */
export function resolveModelId(db: Database, id: number): number | null {
  let cur = getModel(db, id);
  for (let guard = 0; cur && cur.mergedInto !== null && guard < 20; guard++) {
    cur = getModel(db, cur.mergedInto);
  }
  return cur && cur.status !== "rejected" && cur.mergedInto === null ? cur.id : null;
}

export interface NewModel {
  key: string;
  brand: string;
  family: string;
  model: string;
  series: string | null;
  displayName: string;
  status?: "provisional" | "established";
}

/**
 * Create a model, or find the one with this canonical key. The UNIQUE key makes concurrent
 * creates of the same model safe: one insert wins, the other finds it.
 */
export function insertModel(
  db: Database,
  m: NewModel,
  at: string,
): { id: number; created: boolean } {
  const inserted = db
    .query<{ id: number }, (string | null)[]>(
      `INSERT INTO catalog_models (canonical_key, brand, family, model, series, display_name, status,
         first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (canonical_key) DO NOTHING RETURNING id`,
    )
    .get(
      m.key,
      m.brand,
      m.family,
      m.model,
      m.series,
      m.displayName,
      m.status ?? "provisional",
      at,
      at,
    );
  if (inserted) return { id: inserted.id, created: true };
  const existing = getModelByKey(db, m.key);
  if (!existing) throw new Error(`catalog model ${m.key} vanished`);
  return { id: existing.id, created: false };
}

export function setModelStatus(db: Database, id: number, status: ModelStatus, at: string): void {
  db.run("UPDATE catalog_models SET status = ?, updated_at = ? WHERE id = ?", [status, at, id]);
}

/** Adds aliases; returns the ones that were new. */
export function addAliases(db: Database, modelId: number, aliases: readonly string[]): string[] {
  const stmt = db.query<{ alias: string }, [number, string]>(
    "INSERT INTO catalog_aliases (model_id, alias) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING alias",
  );
  return aliases.map((a) => stmt.get(modelId, a)?.alias).filter((a): a is string => !!a);
}

/** Adds axis values; returns how many were new. */
export function addAxisValues(
  db: Database,
  modelId: number,
  axes: readonly { axis: string; value: string; origin: AxisOrigin }[],
): number {
  const stmt = db.query<{ v: string }, [number, string, string, string]>(
    `INSERT INTO catalog_axes (model_id, axis, value, origin) VALUES (?, ?, ?, ?)
     ON CONFLICT DO NOTHING RETURNING value AS v`,
  );
  return axes.filter((a) => stmt.get(modelId, a.axis, a.value, a.origin)).length;
}

/** Ties an MPN to a model; a later sample may move it. Returns true when anything changed. */
export function upsertMpn(
  db: Database,
  mpn: string,
  modelId: number,
  axes: Record<string, string>,
): boolean {
  const json = JSON.stringify(axes);
  const prev = db
    .query<{ modelId: number; axes: string }, [string]>(
      "SELECT model_id AS modelId, axes_json AS axes FROM catalog_mpns WHERE mpn_norm = ?",
    )
    .get(mpn);
  if (prev && prev.modelId === modelId && prev.axes === json) return false;
  db.run(
    `INSERT INTO catalog_mpns (mpn_norm, model_id, axes_json) VALUES (?, ?, ?)
     ON CONFLICT (mpn_norm) DO UPDATE SET model_id = excluded.model_id, axes_json = excluded.axes_json`,
    [mpn, modelId, json],
  );
  return true;
}

export function recordSample(
  db: Database,
  s: { query: string; fetchedAt: string; items: number; details: number },
): number {
  const row = db
    .query<{ id: number }, (string | number)[]>(
      "INSERT INTO catalog_samples (query, fetched_at, items, details) VALUES (?, ?, ?, ?) RETURNING id",
    )
    .get(s.query, s.fetchedAt, s.items, s.details);
  if (!row) throw new Error("insert into catalog_samples returned no id");
  return row.id;
}

/** When a query was last sampled, if ever. */
export function lastSampleAt(db: Database, query: string): string | null {
  return (
    db
      .query<{ at: string | null }, [string]>(
        "SELECT max(fetched_at) AS at FROM catalog_samples WHERE query = ?",
      )
      .get(query)?.at ?? null
  );
}

export function aliasesOf(db: Database, modelId: number): string[] {
  return db
    .query<{ alias: string }, [number]>(
      "SELECT alias FROM catalog_aliases WHERE model_id = ? ORDER BY rowid",
    )
    .all(modelId)
    .map((r) => r.alias);
}

export function axesOf(
  db: Database,
  modelId: number,
): { axis: string; value: string; origin: AxisOrigin }[] {
  return db
    .query<{ axis: string; value: string; origin: AxisOrigin }, [number]>(
      "SELECT axis, value, origin FROM catalog_axes WHERE model_id = ? ORDER BY axis, value",
    )
    .all(modelId);
}

export function mpnsOf(
  db: Database,
  modelId: number,
): { mpn: string; axes: Record<string, string> }[] {
  return db
    .query<{ mpn: string; axes: string }, [number]>(
      "SELECT mpn_norm AS mpn, axes_json AS axes FROM catalog_mpns WHERE model_id = ? ORDER BY mpn_norm",
    )
    .all(modelId)
    .map((r) => ({ mpn: r.mpn, axes: JSON.parse(r.axes) as Record<string, string> }));
}

export function listModels(
  db: Database,
  opts: { status?: ModelStatus; includeMerged?: boolean } = {},
): ModelRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (opts.status) {
    where.push("status = ?");
    params.push(opts.status);
  }
  if (!opts.includeMerged) where.push("merged_into IS NULL");
  return db
    .query<ModelRow, string[]>(
      `SELECT ${MODEL_COLUMNS} FROM catalog_models ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY canonical_key`,
    )
    .all(...params);
}

/** The live catalog (not rejected, not merged away), ready for classification. */
export function loadCatalog(db: Database): Catalog {
  const rows = db
    .query<ModelRow, []>(
      `SELECT ${MODEL_COLUMNS} FROM catalog_models
       WHERE status <> 'rejected' AND merged_into IS NULL ORDER BY id`,
    )
    .all();
  const models: CatalogModel[] = rows.map((r) => ({
    id: r.id,
    key: r.key,
    brand: r.brand,
    family: r.family,
    model: r.model,
    series: r.series,
    displayName: r.displayName,
    status: r.status as "provisional" | "established",
    aliases: aliasesOf(db, r.id),
    axes: axesOf(db, r.id).map(({ axis, value }) => ({ axis, value })),
  }));
  const live = new Set(models.map((m) => m.id));
  const mpns = new Map<string, { modelId: number; axes: Record<string, string> }>();
  for (const r of db
    .query<{ mpn: string; modelId: number; axes: string }, []>(
      "SELECT mpn_norm AS mpn, model_id AS modelId, axes_json AS axes FROM catalog_mpns",
    )
    .all()) {
    if (live.has(r.modelId)) mpns.set(r.mpn, { modelId: r.modelId, axes: JSON.parse(r.axes) });
  }
  return { version: catalogVersion(db), models, mpns };
}
