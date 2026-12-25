// SPDX-License-Identifier: AGPL-3.0-or-later
// Catalog browsing for everyone, and the owner's tools for the rare ambiguous case (design §7.2):
// the new-products list, reject, merge (with undo), split by part number, rename, move to another
// line, and the catalog check report.
import type { Database } from "bun:sqlite";
import {
  addAliases,
  aliasesOf,
  bumpCatalogVersion,
  codesOf,
  getModel,
  insertModel,
  listModels,
  type ModelRow,
  modelByCode,
  moveCodes,
  resolveModelId,
  setModelNames,
  setModelStatus,
} from "../db/repo/catalog.ts";
import { countClassifiedAs, listingsClassifiedAs } from "../db/repo/classifications.ts";
import { getListings } from "../db/repo/listings.ts";
import { getUser } from "../db/repo/users.ts";
import { repointWants } from "../db/repo/wants.ts";
import type { ProductLine } from "../domain/classify.ts";
import { normalizeMpns, titleTokens } from "../domain/normalize.ts";
import { reclassifyStale } from "./classification.ts";

export class CatalogError extends Error {}

function requireOwner(db: Database, userId: number): void {
  if (getUser(db, userId)?.role !== "owner")
    throw new CatalogError("Only the owner can change the catalog.");
}

function liveModel(db: Database, id: number): ModelRow {
  const m = getModel(db, id);
  if (!m || m.mergedInto !== null || m.status === "rejected") {
    throw new CatalogError(`Product ${id} isn't a live catalog product.`);
  }
  return m;
}

export interface ModelDetails extends ModelRow {
  /** The names sellers use for it. */
  aliases: string[];
  /** Part numbers, normalized ("48111865"). */
  partNumbers: string[];
  /** Barcodes (UPC, EAN), digits only. */
  barcodes: string[];
  /** Where a merged-away product now points. */
  resolvesTo: number | null;
}

/** Part numbers and barcodes apart: barcodes are stored as "G" + their digits. */
export function splitCodes(codes: readonly string[]): {
  partNumbers: string[];
  barcodes: string[];
} {
  return {
    partNumbers: codes.filter((c) => !c.startsWith("G")),
    barcodes: codes.filter((c) => c.startsWith("G")).map((c) => c.slice(1)),
  };
}

export function modelDetails(db: Database, id: number): ModelDetails | null {
  const m = getModel(db, id);
  if (!m) return null;
  const live = resolveModelId(db, id);
  const source = live ?? id;
  return {
    ...m,
    aliases: aliasesOf(db, source),
    ...splitCodes(codesOf(db, source)),
    resolvesTo: live,
  };
}

/** How many listings are sorted into a product. */
export const listingCount = (db: Database, id: number) => countClassifiedAs(db, id);

/** The newest listings sorted into a product, for its page. */
export function productListings(
  db: Database,
  id: number,
  limit = 10,
): { listingId: number; title: string }[] {
  const ids = listingsClassifiedAs(db, [id]).slice(-limit).reverse();
  const listings = getListings(db, ids);
  return ids.map((l) => ({ listingId: l, title: listings.get(l)?.title ?? "" }));
}

/**
 * Products matching a name, line, seller name or part number; with no text, every product, by
 * line and name. Never rejected ones.
 */
export function searchCatalog(db: Database, text?: string): ModelRow[] {
  const live = listModels(db).filter((m) => m.status !== "rejected");
  if (text === undefined)
    return live.sort(
      (a, b) =>
        (a.line?.name ?? "~").localeCompare(b.line?.name ?? "~") ||
        a.displayName.localeCompare(b.displayName),
    );
  const words = titleTokens(text);
  if (words.length === 0) return [];
  const byCode = new Set(
    normalizeMpns(text)
      .map((c) => modelByCode(db, c))
      .filter((id): id is number => id !== null)
      .map((id) => resolveModelId(db, id)),
  );
  // Every word somewhere in its name, line or seller names, in any order: "fenix 8 amoled 51mm"
  // finds "Fenix 8 51mm AMOLED". A word may be cut short as it's typed ("fen").
  return live.filter((m) => {
    if (byCode.has(m.id)) return true;
    const text = [m.displayName, m.line?.name ?? "", ...aliasesOf(db, m.id)]
      .flatMap((t) => titleTokens(t))
      .join(" ");
    return words.every((w) => text.includes(w));
  });
}

/** Recent provisional models, newest first, with a few example listing titles. */
export function listNewModels(db: Database, limit = 20): (ModelRow & { examples: string[] })[] {
  return listModels(db, { status: "provisional" })
    .sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt) || b.id - a.id)
    .slice(0, limit)
    .map((m) => {
      const ids = listingsClassifiedAs(db, [m.id]).slice(0, 3);
      return { ...m, examples: [...getListings(db, ids).values()].map((l) => l.title) };
    });
}

/** Reject a model: classification stops using it. Returns its previous status, for undo. */
export function rejectModel(
  db: Database,
  userId: number,
  modelId: number,
  at: string,
): ModelRow["status"] {
  requireOwner(db, userId);
  const m = liveModel(db, modelId);
  db.transaction(() => {
    setModelStatus(db, modelId, "rejected", at);
    bumpCatalogVersion(db, at);
    reclassifyStale(db, at);
  })();
  return m.status;
}

/**
 * Rejected products, latest first (not merged-away ones). They stay out of classification and
 * aren't learned again by lookups, so the owner needs to see them to bring one back.
 */
export function listRejectedModels(db: Database): ModelRow[] {
  return listModels(db, { status: "rejected" })
    .filter((m) => m.mergedInto === null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
}

/** Restore a rejected product (restore_model): it's "Still learning" again, and listings re-sorted. */
export function restoreRejected(db: Database, userId: number, modelId: number, at: string): void {
  requireOwner(db, userId);
  const m = getModel(db, modelId);
  if (!m || m.mergedInto !== null || m.status !== "rejected")
    throw new CatalogError(`Model ${modelId} isn't a rejected catalog model.`);
  restoreModel(db, userId, modelId, "provisional", at);
}

export interface DeletedModel {
  /** The product and any products merged into it, all gone. */
  deleted: number[];
  displayName: string;
  /** Listings that were filed under it, now re-checked against what's left. */
  rechecked: number;
  claimsWithdrawn: number;
}

/**
 * Delete a product for good (delete_model): unlike a reject, nothing remembers it, so a later
 * lookup may learn it again. Its names, part numbers, barcodes and cached prices go with it, and
 * so do products merged into it. Claims that listings are it are withdrawn, reported sales and
 * purchases stay but no longer point at a product, and listings filed under it are re-checked.
 * Refused while wants or price notes use it: those are people's own, and would break.
 */
export function deleteModel(
  db: Database,
  userId: number,
  modelId: number,
  at: string,
): DeletedModel {
  requireOwner(db, userId);
  const m = getModel(db, modelId);
  if (!m || m.mergedInto !== null)
    throw new CatalogError(`Model ${modelId} isn't a catalog product.`);
  const ids = [modelId, ...mergedInto(db, modelId)];
  const marks = ids.map(() => "?").join(",");
  const count = (sql: string) => db.query<{ n: number }, number[]>(sql).get(...ids)?.n ?? 0;
  const wants = count(
    `SELECT COUNT(DISTINCT want_id) AS n FROM want_products WHERE model_id IN (${marks})`,
  );
  const notes = count(`SELECT COUNT(*) AS n FROM model_notes WHERE model_id IN (${marks})`);
  if (wants || notes) {
    const what = [
      wants && `${wants} ${wants === 1 ? "want" : "wants"}`,
      notes && `${notes} price ${notes === 1 ? "note" : "notes"}`,
    ]
      .filter(Boolean)
      .join(" and ");
    throw new CatalogError(
      `${m.displayName} is used by ${what}. Delete or change those first, or reject it instead.`,
    );
  }
  return db.transaction((): DeletedModel => {
    const filed = listingsClassifiedAs(db, ids);
    const claims = db.run(
      `UPDATE claims SET withdrawn_at = ?
       WHERE attr = 'model' AND withdrawn_at IS NULL AND value IN (${marks})`,
      [at, ...ids.map(String)],
    ).changes;
    db.run(`DELETE FROM classifications WHERE model_id IN (${marks})`, ids);
    db.run(`UPDATE market_observations SET model_id = NULL WHERE model_id IN (${marks})`, ids);
    db.run(`UPDATE purchases SET model_id = NULL WHERE model_id IN (${marks})`, ids);
    // Merged-away products first: they point at the one being deleted.
    for (const id of [...ids].reverse()) db.run("DELETE FROM catalog_models WHERE id = ?", [id]);
    bumpCatalogVersion(db, at);
    reclassifyStale(db, at);
    return {
      deleted: ids,
      displayName: m.displayName,
      rechecked: filed.length,
      claimsWithdrawn: claims,
    };
  })();
}

/** Products merged into this one, directly or through others. */
function mergedInto(db: Database, id: number): number[] {
  const out: number[] = [];
  let frontier = [id];
  while (frontier.length) {
    const next = db
      .query<{ id: number }, number[]>(
        `SELECT id FROM catalog_models WHERE merged_into IN (${frontier.map(() => "?").join(",")})`,
      )
      .all(...frontier)
      .map((r) => r.id)
      .filter((x) => !out.includes(x) && x !== id);
    out.push(...next);
    frontier = next;
  }
  return out;
}

/**
 * Re-check every listing against the catalog as it is now (recheck_listings): normally only
 * listings classified against an older catalog are re-checked, as catalog changes happen.
 */
export function recheckAllListings(db: Database, userId: number, at: string): number {
  requireOwner(db, userId);
  return db.transaction(() => {
    bumpCatalogVersion(db, at);
    return reclassifyStale(db, at).length;
  })();
}

export function restoreModel(
  db: Database,
  userId: number,
  modelId: number,
  status: "provisional" | "established",
  at: string,
): void {
  requireOwner(db, userId);
  db.transaction(() => {
    setModelStatus(db, modelId, status, at);
    bumpCatalogVersion(db, at);
    reclassifyStale(db, at);
  })();
}

/** What a merge changed, so it can be undone exactly. */
export interface MergeRecord {
  from: number;
  into: number;
  aliases: string[];
  codes: string[];
  classifications: number[];
  wants: number[];
  marketObservations: number[];
  modelNotes: number[];
  purchases: number[];
}

function repoint(db: Database, table: string, from: number, to: number): number[] {
  return db
    .query<{ id: number }, [number, number]>(
      `UPDATE ${table} SET model_id = ? WHERE model_id = ? RETURNING ${table === "classifications" ? "listing_id" : "id"} AS id`,
    )
    .all(to, from)
    .map((r) => r.id);
}

function repointIds(db: Database, table: string, ids: readonly number[], to: number): void {
  const col = table === "classifications" ? "listing_id" : "id";
  for (const id of ids) db.run(`UPDATE ${table} SET model_id = ? WHERE ${col} = ?`, [to, id]);
}

/**
 * Merge product `from` into `into`, in one transaction: `from` keeps resolving to `into`; its
 * seller names, part numbers and barcodes join `into`; wants, classifications and market knowledge are re-pointed;
 * its cached comparables are dropped (they're recomputed). Returns what undo needs.
 */
export function mergeModels(
  db: Database,
  userId: number,
  from: number,
  into: number,
  at: string,
): MergeRecord {
  requireOwner(db, userId);
  if (from === into) throw new CatalogError("Pick two different products to merge.");
  liveModel(db, from);
  liveModel(db, into);
  return db.transaction((): MergeRecord => {
    const aliases = addAliases(db, into, aliasesOf(db, from));
    const codes = codesOf(db, from);
    moveCodes(db, codes, into);
    const record: MergeRecord = {
      from,
      into,
      aliases,
      codes,
      classifications: repoint(db, "classifications", from, into),
      wants: repointWants(db, from, into),
      marketObservations: repoint(db, "market_observations", from, into),
      modelNotes: repoint(db, "model_notes", from, into),
      purchases: repoint(db, "purchases", from, into),
    };
    db.run("DELETE FROM comps_cache WHERE model_id = ?", [from]);
    db.run("UPDATE catalog_models SET merged_into = ?, updated_at = ? WHERE id = ?", [
      into,
      at,
      from,
    ]);
    bumpCatalogVersion(db, at);
    reclassifyStale(db, at);
    return record;
  })();
}

export function undoMerge(db: Database, userId: number, r: MergeRecord, at: string): void {
  requireOwner(db, userId);
  db.transaction(() => {
    db.run("UPDATE catalog_models SET merged_into = NULL, updated_at = ? WHERE id = ?", [
      at,
      r.from,
    ]);
    for (const a of r.aliases) {
      db.run("DELETE FROM catalog_aliases WHERE model_id = ? AND alias = ?", [r.into, a]);
    }
    moveCodes(db, r.codes, r.from);
    repointIds(db, "classifications", r.classifications, r.from);
    for (const id of r.wants) {
      db.run("INSERT OR IGNORE INTO want_products (want_id, model_id) VALUES (?, ?)", [id, r.from]);
      db.run("DELETE FROM want_products WHERE want_id = ? AND model_id = ?", [id, r.into]);
    }
    repointIds(db, "market_observations", r.marketObservations, r.from);
    repointIds(db, "model_notes", r.modelNotes, r.from);
    repointIds(db, "purchases", r.purchases, r.from);
    bumpCatalogVersion(db, at);
    reclassifyStale(db, at);
  })();
}

/**
 * Split a product whose part numbers turn out to be two products (split_model): the given part
 * numbers and barcodes move to a new product in the same line, and listings are reclassified.
 */
export function splitModel(
  db: Database,
  userId: number,
  modelId: number,
  split: { codes: string[]; displayName: string },
  at: string,
): { modelId: number; reclassified: number } {
  requireOwner(db, userId);
  const m = liveModel(db, modelId);
  const have = codesOf(db, modelId);
  const shown = (c: string) => (c.startsWith("G") ? c.slice(1) : c);
  const moving = [
    ...new Set(
      split.codes.flatMap((c) => {
        const digits = c.replace(/\D/g, "");
        const asBarcode = /^\d{8,14}$/.test(c.trim()) ? `G${digits.replace(/^0+/, "")}` : null;
        return asBarcode && have.includes(asBarcode) ? [asBarcode] : normalizeMpns(c);
      }),
    ),
  ];
  const missing = moving.filter((c) => !have.includes(c));
  if (moving.length === 0 || missing.length)
    throw new CatalogError(
      `Move some of the product's own part numbers (${have.map(shown).join(", ") || "it has none"}).`,
    );
  if (moving.length >= have.length)
    throw new CatalogError("Leave the original product at least one part number.");
  const name = split.displayName.trim();
  if (!name) throw new CatalogError("Name the new product.");
  return db.transaction(() => {
    const created = insertModel(
      db,
      {
        key: `code:${moving.find((c) => !c.startsWith("G")) ?? moving[0]}`,
        brand: m.brand,
        line: m.line,
        displayName: name,
        status: m.status === "established" ? "established" : "provisional",
      },
      at,
    );
    if (!created.created)
      throw new CatalogError("A product with that part number already exists; merge instead.");
    moveCodes(db, moving, created.id);
    bumpCatalogVersion(db, at);
    const reclassified = reclassifyStale(db, at);
    return { modelId: created.id, reclassified: reclassified.length };
  })();
}

/** Rename a product (rename_product). Returns the old name, for undo. */
export function renameModel(
  db: Database,
  userId: number,
  modelId: number,
  displayName: string,
  at: string,
): string {
  requireOwner(db, userId);
  const m = liveModel(db, modelId);
  const name = displayName.trim().replace(/\s+/g, " ");
  if (!name) throw new CatalogError("Give the product a name.");
  // A product's name is how titles are matched to it by words: listings are sorted again.
  db.transaction(() => {
    setModelNames(db, modelId, { displayName: name }, at);
    if (name !== m.displayName) {
      bumpCatalogVersion(db, at);
      reclassifyStale(db, at);
    }
  })();
  return m.displayName;
}

/**
 * The line a typed name stands for, in the product's brand: an existing line with the same words
 * keeps its name; otherwise a new one, named as typed. Empty means no line.
 */
export function lineFor(db: Database, brand: string, name: string | null): ProductLine | null {
  const typed = (name ?? "").trim().replace(/\s+/g, " ");
  if (!typed) return null;
  const brandTokens = brand.split(" ");
  let tokens = titleTokens(typed);
  if (brandTokens.every((t, i) => tokens[i] === t)) tokens = tokens.slice(brandTokens.length);
  if (tokens.length === 0) throw new CatalogError("Give the line a name besides the brand.");
  const key = `${brand}|${tokens.join(" ")}`;
  const known = listModels(db).find((m) => m.line?.key === key)?.line;
  return known ?? { key, name: typed };
}

/**
 * Move a product to another line, or out of any (move_product_line). Returns its old line, for
 * undo. Line wants follow the line, so they gain or lose this product.
 */
export function moveModelLine(
  db: Database,
  userId: number,
  modelId: number,
  line: ProductLine | null,
  at: string,
): ProductLine | null {
  requireOwner(db, userId);
  const m = liveModel(db, modelId);
  db.transaction(() => {
    setModelNames(db, modelId, { line }, at);
    bumpCatalogVersion(db, at);
    reclassifyStale(db, at);
  })();
  return m.line;
}

export interface CatalogReport {
  /** The same seller name on two live products. */
  overlappingAliases: { alias: string; models: { id: number; key: string }[] }[];
  /** Listings that could be one of several products. */
  ambiguousListings: { listingId: number; title: string }[];
}

export function catalogReport(db: Database, userId: number): CatalogReport {
  requireOwner(db, userId);
  const owners = new Map<string, { id: number; key: string }[]>();
  for (const m of listModels(db)) {
    if (m.status === "rejected") continue;
    for (const a of aliasesOf(db, m.id))
      owners.set(a, [...(owners.get(a) ?? []), { id: m.id, key: m.key }]);
  }
  const overlappingAliases = [...owners]
    .filter(([, ms]) => ms.length > 1)
    .map(([alias, models]) => ({ alias, models }));
  const ambiguous = db
    .query<{ id: number }, []>(
      `SELECT listing_id AS id FROM classifications
       WHERE EXISTS (SELECT 1 FROM json_each(flags_json, '$.flags') WHERE value = 'ambiguous')
       ORDER BY listing_id LIMIT 100`,
    )
    .all()
    .map((r) => r.id);
  const listings = getListings(db, ambiguous);
  return {
    overlappingAliases,
    ambiguousListings: ambiguous.map((id) => ({
      listingId: id,
      title: listings.get(id)?.title ?? "",
    })),
  };
}
