// SPDX-License-Identifier: AGPL-3.0-or-later
// Catalog browsing for everyone, and the owner's tools for the rare ambiguous case (design §7.2):
// the new-models list, reject, merge (with undo), split and the catalog check report.
import type { Database } from "bun:sqlite";
import {
  addAliases,
  addAxisValues,
  aliasesOf,
  axesOf,
  bumpCatalogVersion,
  getModel,
  insertModel,
  listModels,
  type ModelRow,
  mpnsOf,
  resolveModelId,
  setModelStatus,
} from "../db/repo/catalog.ts";
import { listingsClassifiedAs } from "../db/repo/classifications.ts";
import { getListings } from "../db/repo/listings.ts";
import { getUser } from "../db/repo/users.ts";
import { repointWants } from "../db/repo/wants.ts";
import type { AxisOrigin } from "../domain/classify.ts";
import { titleTokens } from "../domain/normalize.ts";
import { reclassifyStale } from "./classification.ts";

export class CatalogError extends Error {}

function requireOwner(db: Database, userId: number): void {
  if (getUser(db, userId)?.role !== "owner")
    throw new CatalogError("Only the owner can change the catalog.");
}

function liveModel(db: Database, id: number): ModelRow {
  const m = getModel(db, id);
  if (!m || m.mergedInto !== null || m.status === "rejected") {
    throw new CatalogError(`Model ${id} isn't a live catalog model.`);
  }
  return m;
}

export interface ModelDetails extends ModelRow {
  aliases: string[];
  axes: { axis: string; value: string; origin: AxisOrigin }[];
  mpns: { mpn: string; axes: Record<string, string> }[];
  /** Where a merged-away model now points. */
  resolvesTo: number | null;
}

export function modelDetails(db: Database, id: number): ModelDetails | null {
  const m = getModel(db, id);
  if (!m) return null;
  const live = resolveModelId(db, id);
  const source = live ?? id;
  return {
    ...m,
    aliases: aliasesOf(db, source),
    axes: axesOf(db, source),
    mpns: mpnsOf(db, source),
    resolvesTo: live,
  };
}

/** Models whose name, key or aliases contain the words. */
/** Models matching a name or alias; with no text, every model, by name. Never rejected ones. */
export function searchCatalog(db: Database, text?: string): ModelRow[] {
  const live = listModels(db).filter((m) => m.status !== "rejected");
  if (text === undefined) return live.sort((a, b) => a.displayName.localeCompare(b.displayName));
  const q = titleTokens(text).join(" ");
  if (!q) return [];
  return live.filter(
    (m) =>
      m.key.replaceAll("|", " ").includes(q) ||
      titleTokens(m.displayName).join(" ").includes(q) ||
      aliasesOf(db, m.id).some((a) => a.includes(q)),
  );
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
 * lookup may learn it again. Its names, variants, part numbers and cached prices go with it, and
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
  const wants = count(`SELECT COUNT(*) AS n FROM wants WHERE model_id IN (${marks})`);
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
  axes: { axis: string; value: string; origin: AxisOrigin }[];
  mpns: string[];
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
 * Merge model `from` into `into`, in one transaction: `from` keeps resolving to `into`; its
 * aliases, axes and MPNs join `into`; wants, classifications and market knowledge are re-pointed;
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
  if (from === into) throw new CatalogError("Pick two different models to merge.");
  liveModel(db, from);
  liveModel(db, into);
  return db.transaction((): MergeRecord => {
    const aliases = addAliases(db, into, aliasesOf(db, from));
    const fromAxes = axesOf(db, from);
    const existing = new Set(axesOf(db, into).map((a) => `${a.axis}|${a.value}`));
    const axes = fromAxes.filter((a) => !existing.has(`${a.axis}|${a.value}`));
    addAxisValues(db, into, axes);
    const mpns = db
      .query<{ mpn: string }, [number, number]>(
        "UPDATE catalog_mpns SET model_id = ? WHERE model_id = ? RETURNING mpn_norm AS mpn",
      )
      .all(into, from)
      .map((r) => r.mpn);
    const record: MergeRecord = {
      from,
      into,
      aliases,
      axes,
      mpns,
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
    for (const a of r.axes) {
      db.run("DELETE FROM catalog_axes WHERE model_id = ? AND axis = ? AND value = ?", [
        r.into,
        a.axis,
        a.value,
      ]);
    }
    for (const m of r.mpns)
      db.run("UPDATE catalog_mpns SET model_id = ? WHERE mpn_norm = ?", [r.from, m]);
    repointIds(db, "classifications", r.classifications, r.from);
    for (const id of r.wants) db.run("UPDATE wants SET model_id = ? WHERE id = ?", [r.from, id]);
    repointIds(db, "market_observations", r.marketObservations, r.from);
    repointIds(db, "model_notes", r.modelNotes, r.from);
    repointIds(db, "purchases", r.purchases, r.from);
    bumpCatalogVersion(db, at);
    reclassifyStale(db, at);
  })();
}

/**
 * Split a model whose listings turn out to be two products: the given aliases move to a new
 * model (with the same axes), and affected listings are reclassified.
 */
export function splitModel(
  db: Database,
  userId: number,
  modelId: number,
  split: { aliases: string[]; displayName: string },
  at: string,
): { modelId: number; reclassified: number } {
  requireOwner(db, userId);
  const m = liveModel(db, modelId);
  const have = aliasesOf(db, modelId);
  const moving = [...new Set(split.aliases.map((a) => titleTokens(a).join(" ")))];
  const missing = moving.filter((a) => !have.includes(a));
  if (moving.length === 0 || missing.length) {
    throw new CatalogError(`Move some of the model's own aliases (${have.join(", ")}).`);
  }
  if (moving.length >= have.length)
    throw new CatalogError("Leave the original model at least one alias.");
  const tokens = (moving[0] as string).split(" ");
  return db.transaction(() => {
    const created = insertModel(
      db,
      {
        key: `${m.brand}|${tokens[0]}|${tokens.slice(1).join(" ")}`,
        brand: m.brand,
        family: tokens[0] as string,
        model: tokens.slice(1).join(" "),
        series: tokens[1] ?? null,
        displayName: split.displayName.trim() || (moving[0] as string),
        status: m.status === "established" ? "established" : "provisional",
      },
      at,
    );
    if (!created.created)
      throw new CatalogError("A model with that name already exists; merge instead.");
    for (const a of moving)
      db.run("DELETE FROM catalog_aliases WHERE model_id = ? AND alias = ?", [modelId, a]);
    addAliases(db, created.id, moving);
    addAxisValues(db, created.id, axesOf(db, modelId));
    bumpCatalogVersion(db, at);
    const reclassified = reclassifyStale(db, at);
    return { modelId: created.id, reclassified: reclassified.length };
  })();
}

export interface CatalogReport {
  /** The same alias on two live models. */
  overlappingAliases: { alias: string; models: { id: number; key: string }[] }[];
  /** Listings whose titles match two models equally well. */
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
