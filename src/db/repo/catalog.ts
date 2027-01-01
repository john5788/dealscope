// SPDX-License-Identifier: AGPL-3.0-or-later
// The product catalog (design §7.2): specific products, shared, mostly learned from eBay. Plain
// product facts only: names, lines, part numbers and barcodes. No eBay prices or counts are ever
// stored here (design §7.7). (The table and column names say "model"; each row is one product.)
import type { Database } from "bun:sqlite";
import type { Catalog, CatalogModel, ProductLine } from "../../domain/classify.ts";
import { clearAsking } from "./comps.ts";

export type ModelStatus = "provisional" | "established" | "rejected";

export interface ModelRow {
  id: number;
  key: string;
  brand: string;
  line: ProductLine | null;
  displayName: string;
  status: ModelStatus;
  mergedInto: number | null;
  firstSeenAt: string;
  updatedAt: string;
}

interface RawRow extends Omit<ModelRow, "line"> {
  lineKey: string | null;
  lineName: string | null;
}

const MODEL_COLUMNS = `id, canonical_key AS key, brand, line_key AS lineKey, line_name AS lineName,
  display_name AS displayName, status, merged_into AS mergedInto, first_seen_at AS firstSeenAt,
  updated_at AS updatedAt`;

function toRow(r: RawRow): ModelRow {
  const { lineKey, lineName, ...rest } = r;
  return { ...rest, line: lineKey && lineName ? { key: lineKey, name: lineName } : null };
}

export function catalogVersion(db: Database): number {
  return (
    db.query<{ v: number }, []>("SELECT version AS v FROM catalog_state WHERE id = 1").get()?.v ?? 1
  );
}

/** A catalog change: classifications made against an older version get re-run. */
export function bumpCatalogVersion(db: Database, at: string): number {
  // eBay's listings behind each cached asking price were sorted under the old catalog.
  clearAsking(db);
  const row = db
    .query<{ v: number }, [string]>(
      "UPDATE catalog_state SET version = version + 1, updated_at = ? WHERE id = 1 RETURNING version AS v",
    )
    .get(at);
  return row?.v ?? 1;
}

export function getModel(db: Database, id: number): ModelRow | null {
  const r = db
    .query<RawRow, [number]>(`SELECT ${MODEL_COLUMNS} FROM catalog_models WHERE id = ?`)
    .get(id);
  return r ? toRow(r) : null;
}

export function getModelByKey(db: Database, key: string): ModelRow | null {
  const r = db
    .query<RawRow, [string]>(`SELECT ${MODEL_COLUMNS} FROM catalog_models WHERE canonical_key = ?`)
    .get(key);
  return r ? toRow(r) : null;
}

/** The live product an id stands for today: merges are followed; rejected or unknown gives null. */
export function resolveModelId(db: Database, id: number): number | null {
  let cur = getModel(db, id);
  for (let guard = 0; cur && cur.mergedInto !== null && guard < 20; guard++) {
    cur = getModel(db, cur.mergedInto);
  }
  return cur && cur.status !== "rejected" && cur.mergedInto === null ? cur.id : null;
}

/** The product a part number or barcode belongs to, if any (merged-away or rejected included). */
export function modelByCode(db: Database, code: string): number | null {
  return (
    db
      .query<{ id: number }, [string]>("SELECT model_id AS id FROM catalog_codes WHERE code = ?")
      .get(code)?.id ?? null
  );
}

export interface NewModel {
  key: string;
  brand: string;
  line: ProductLine | null;
  displayName: string;
  status?: "provisional" | "established";
}

/**
 * Create a product, or find the one with this key. The UNIQUE key makes concurrent creates of the
 * same product safe: one insert wins, the other finds it.
 */
export function insertModel(
  db: Database,
  m: NewModel,
  at: string,
): { id: number; created: boolean } {
  const inserted = db
    .query<{ id: number }, (string | null)[]>(
      `INSERT INTO catalog_models (canonical_key, brand, line_key, line_name, display_name, status,
         first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (canonical_key) DO NOTHING RETURNING id`,
    )
    .get(
      m.key,
      m.brand,
      m.line?.key ?? null,
      m.line?.name ?? null,
      m.displayName,
      m.status ?? "provisional",
      at,
      at,
    );
  if (inserted) return { id: inserted.id, created: true };
  const existing = getModelByKey(db, m.key);
  if (!existing) throw new Error(`catalog product ${m.key} vanished`);
  return { id: existing.id, created: false };
}

export function setModelStatus(db: Database, id: number, status: ModelStatus, at: string): void {
  db.run("UPDATE catalog_models SET status = ?, updated_at = ? WHERE id = ?", [status, at, id]);
}

/** A product's name, and its line; returns whether anything changed. */
export function setModelNames(
  db: Database,
  id: number,
  patch: { displayName?: string; line?: ProductLine | null },
  at: string,
): boolean {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.displayName !== undefined) {
    sets.push("display_name = ?");
    params.push(patch.displayName);
  }
  if (patch.line !== undefined) {
    sets.push("line_key = ?", "line_name = ?");
    params.push(patch.line?.key ?? null, patch.line?.name ?? null);
  }
  if (!sets.length) return false;
  params.push(at, id);
  return (
    db.run(`UPDATE catalog_models SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`, params)
      .changes > 0
  );
}

/** Adds names; returns the ones that were new. */
export function addAliases(db: Database, modelId: number, aliases: readonly string[]): string[] {
  const stmt = db.query<{ alias: string }, [number, string]>(
    "INSERT INTO catalog_aliases (model_id, alias) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING alias",
  );
  return aliases.map((a) => stmt.get(modelId, a)?.alias).filter((a): a is string => !!a);
}

/**
 * Ties part numbers and barcodes to a product. A code another product already has stays with it.
 * Returns the codes that were new.
 */
export function addCodes(db: Database, modelId: number, codes: readonly string[]): string[] {
  const stmt = db.query<{ code: string }, [string, number]>(
    "INSERT INTO catalog_codes (code, model_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING code",
  );
  return codes.map((c) => stmt.get(c, modelId)?.code).filter((c): c is string => !!c);
}

/** Move codes to another product (split, merge undo). */
export function moveCodes(db: Database, codes: readonly string[], modelId: number): void {
  for (const c of codes)
    db.run("UPDATE catalog_codes SET model_id = ? WHERE code = ?", [modelId, c]);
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

/** A product's part numbers and barcodes, part numbers first. */
export function codesOf(db: Database, modelId: number): string[] {
  return db
    .query<{ code: string }, [number]>(
      "SELECT code FROM catalog_codes WHERE model_id = ? ORDER BY code LIKE 'G%', code",
    )
    .all(modelId)
    .map((r) => r.code);
}

export function listModels(
  db: Database,
  opts: { status?: ModelStatus; includeMerged?: boolean; line?: string } = {},
): ModelRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (opts.status) {
    where.push("status = ?");
    params.push(opts.status);
  }
  if (opts.line) {
    where.push("line_key = ?");
    params.push(opts.line);
  }
  if (!opts.includeMerged) where.push("merged_into IS NULL");
  return db
    .query<RawRow, string[]>(
      `SELECT ${MODEL_COLUMNS} FROM catalog_models ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY coalesce(line_name, display_name), display_name`,
    )
    .all(...params)
    .map(toRow);
}

/** The brands of the catalog's products. */
export function brandNames(db: Database): string[] {
  return db
    .query<{ brand: string }, []>(
      `SELECT DISTINCT brand FROM catalog_models
       WHERE status <> 'rejected' AND merged_into IS NULL ORDER BY brand`,
    )
    .all()
    .map((r) => r.brand);
}

/** The live catalog (not rejected, not merged away), ready for classification. */
export function loadCatalog(db: Database): Catalog {
  const rows = db
    .query<RawRow, []>(
      `SELECT ${MODEL_COLUMNS} FROM catalog_models
       WHERE status <> 'rejected' AND merged_into IS NULL ORDER BY id`,
    )
    .all()
    .map(toRow);
  const aliases = new Map<number, string[]>(rows.map((r) => [r.id, []]));
  for (const a of db
    .query<{ modelId: number; alias: string }, []>(
      "SELECT model_id AS modelId, alias FROM catalog_aliases ORDER BY rowid",
    )
    .all())
    aliases.get(a.modelId)?.push(a.alias);
  const models: CatalogModel[] = rows.map((r) => ({
    id: r.id,
    key: r.key,
    brand: r.brand,
    line: r.line,
    displayName: r.displayName,
    status: r.status as "provisional" | "established",
    aliases: aliases.get(r.id) ?? [],
  }));
  const live = new Set(models.map((m) => m.id));
  const codes = new Map<string, number>();
  for (const r of db
    .query<{ code: string; modelId: number }, []>(
      "SELECT code, model_id AS modelId FROM catalog_codes",
    )
    .all()) {
    if (live.has(r.modelId)) codes.set(r.code, r.modelId);
  }
  return { version: catalogVersion(db), models, codes };
}
