// SPDX-License-Identifier: AGPL-3.0-or-later
// Market knowledge (design §7.9): price signals, supply and timing, product knowledge, and seller
// notes. Reported by people, often through their assistant. Shared unless marked private; only the reporter
// or the owner can change an item.
import type { Database } from "bun:sqlite";
import { loadCatalog, resolveModelId } from "../db/repo/catalog.ts";
import { getListings, listingObservations } from "../db/repo/listings.ts";
import {
  deleteModelNoteRow,
  deleteObservationRow,
  deletePurchaseRow,
  getModelNote,
  getObservation,
  insertModelNote,
  insertObservationRow,
  insertPurchase,
  listPurchases,
  type NewObservation,
  type ObservationPatch,
  restoreObservationRow,
  updateModelNoteRow,
  updateObservationRow,
  visibleModelNotes,
  visibleObservations,
} from "../db/repo/market.ts";
import { setMark } from "../db/repo/marks.ts";
import { insertNote, type NoteTopic, deleteNote as removeNote } from "../db/repo/notes.ts";
import type { Actor } from "../db/repo/searches.ts";
import { getUser } from "../db/repo/users.ts";
import type { CatalogModel } from "../domain/classify.ts";
import type {
  MarketObservation,
  ModelNote,
  NoteKind,
  ObservationKind,
  Visibility,
} from "../domain/market.ts";
import { titleTokens } from "../domain/normalize.ts";
import { recalibrate } from "./comps.ts";

export class MarketError extends Error {}

const OBSERVATION_KINDS: readonly ObservationKind[] = [
  "sold",
  "offer_accepted",
  "retail",
  "asking_elsewhere",
  "trade_in",
  "bound",
  "velocity",
  "supply",
  "event",
  "regional",
];
const NOTE_KINDS: readonly NoteKind[] = [
  "valid_combo",
  "identify",
  "issue",
  "value_factor",
  "scam_pattern",
];
const PRICE_KINDS: readonly ObservationKind[] = [
  "sold",
  "offer_accepted",
  "retail",
  "asking_elsewhere",
  "trade_in",
];

const norm = (v: string) => titleTokens(v).join(" ");

function liveModel(db: Database, modelId: number): CatalogModel {
  const live = resolveModelId(db, modelId);
  const m = loadCatalog(db).models.find((x) => x.id === live);
  if (!m)
    throw new MarketError(
      "Unknown model. Find it with the catalog search, or ask for a catalog lookup.",
    );
  return m;
}

function checkConstraints(model: CatalogModel, c: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [axis, value] of Object.entries(c)) {
    const a = norm(axis);
    const known = model.axes.filter((x) => x.axis === a).map((x) => x.value);
    if (!known.includes(norm(value))) {
      throw new MarketError(
        known.length
          ? `"${value}" isn't a known ${a} for ${model.displayName}. Known: ${known.join(", ")}.`
          : `${model.displayName} has no "${axis}" axis.`,
      );
    }
    out[a] = norm(value);
  }
  return out;
}

export interface ObservationInput {
  kind: ObservationKind;
  modelId?: number | null;
  scope?: "model" | "series" | "family";
  constraints?: Record<string, string>;
  listingId?: number | null;
  price?: number | null;
  priceLow?: number | null;
  priceHigh?: number | null;
  count?: number | null;
  condition?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  expiresAt?: string | null;
  sourceLabel?: string | null;
  evidence?: string | null;
  confidence?: number;
  visibility?: Visibility;
}

function toRow(db: Database, userId: number, o: ObservationInput): NewObservation {
  if (!OBSERVATION_KINDS.includes(o.kind)) {
    throw new MarketError(`Unknown kind "${o.kind}". Use: ${OBSERVATION_KINDS.join(", ")}.`);
  }
  if (PRICE_KINDS.includes(o.kind) && (o.price === undefined || o.price === null || o.price <= 0)) {
    throw new MarketError(`A ${o.kind} observation needs a price.`);
  }
  if (o.kind === "bound" && o.priceLow == null && o.priceHigh == null) {
    throw new MarketError("A bound needs a low price, a high price, or both.");
  }
  const model = o.modelId == null ? null : liveModel(db, o.modelId);
  if (!model && o.kind !== "regional" && o.kind !== "event" && o.listingId == null) {
    throw new MarketError("Say which model (or listing) this is about.");
  }
  if (o.listingId != null && !getListings(db, [o.listingId]).has(o.listingId)) {
    throw new MarketError("No such listing.");
  }
  return {
    reportedBy: userId,
    kind: o.kind,
    modelId: model?.id ?? null,
    scope: o.scope ?? (model ? "model" : null),
    constraints: model ? checkConstraints(model, o.constraints ?? {}) : {},
    listingId: o.listingId ?? null,
    price: o.price ?? null,
    priceLow: o.priceLow ?? null,
    priceHigh: o.priceHigh ?? null,
    count: o.count ?? null,
    condition: o.condition ?? null,
    periodStart: o.periodStart ?? null,
    periodEnd: o.periodEnd ?? null,
    expiresAt: o.expiresAt ?? null,
    sourceLabel: o.sourceLabel ?? null,
    evidence: o.evidence ?? null,
    confidence: Math.max(0, Math.min(1, o.confidence ?? 0.8)),
    visibility: o.visibility ?? "shared",
  };
}

/** Record observations, all or none. The assistant shows what it understood and saves after you confirm. */
export function addMarketObservations(
  db: Database,
  userId: number,
  items: readonly ObservationInput[],
  at: string,
): number[] {
  if (items.length === 0) throw new MarketError("Nothing to record.");
  const rows = items.map((o) => toRow(db, userId, o));
  return db.transaction(() => {
    const ids = rows.map((r) => insertObservationRow(db, r, at));
    // New sales teach the calibration factor (design §8.2 step 3).
    if (rows.some((r) => r.kind === "sold" || r.kind === "offer_accepted")) recalibrate(db, at);
    return ids;
  })();
}

function canEdit(db: Database, userId: number, reportedBy: number): boolean {
  return reportedBy === userId || getUser(db, userId)?.role === "owner";
}

function editableObservation(db: Database, userId: number, id: number): MarketObservation {
  const o = getObservation(db, id);
  // Someone else's private observation doesn't exist, as far as this user can tell.
  if (!o || (o.visibility === "private" && o.reportedBy !== userId))
    throw new MarketError("No such observation.");
  if (!canEdit(db, userId, o.reportedBy))
    throw new MarketError("Only whoever reported it, or the owner, can change it.");
  return o;
}

export function updateMarketObservation(
  db: Database,
  userId: number,
  id: number,
  patch: ObservationPatch,
): void {
  const o = editableObservation(db, userId, id);
  const p = { ...patch };
  if (p.constraints && o.modelId !== null)
    p.constraints = checkConstraints(liveModel(db, o.modelId), p.constraints);
  updateObservationRow(db, id, p);
}

export function deleteMarketObservation(db: Database, userId: number, id: number): void {
  editableObservation(db, userId, id);
  deleteObservationRow(db, id);
}

export interface ModelNoteInput {
  modelId: number;
  kind: NoteKind;
  body: string;
  scope?: "model" | "series" | "family";
  structured?: unknown;
  sourceLabel?: string | null;
  evidence?: string | null;
  confidence?: number;
  visibility?: Visibility;
}

export function addModelNote(db: Database, userId: number, n: ModelNoteInput, at: string): number {
  if (!NOTE_KINDS.includes(n.kind))
    throw new MarketError(`Unknown kind "${n.kind}". Use: ${NOTE_KINDS.join(", ")}.`);
  if (!n.body.trim()) throw new MarketError("Say what the note is.");
  const model = liveModel(db, n.modelId);
  if (n.kind === "valid_combo") {
    const s = n.structured as { axis?: unknown; excluded?: unknown } | undefined;
    if (!s || typeof s.axis !== "string" || typeof s.excluded !== "string") {
      throw new MarketError(
        'A valid_combo note needs structured {axis, excluded, when?}, e.g. {"axis":"display type","excluded":"solar","when":{"size":"43mm"}}.',
      );
    }
  }
  return insertModelNote(
    db,
    {
      reportedBy: userId,
      modelId: model.id,
      scope: n.scope ?? "model",
      kind: n.kind,
      body: n.body.trim(),
      structured: n.structured ?? null,
      sourceLabel: n.sourceLabel ?? null,
      evidence: n.evidence ?? null,
      confidence: n.confidence ?? 0.8,
      visibility: n.visibility ?? "shared",
    },
    at,
  );
}

function editableNote(db: Database, userId: number, id: number): ModelNote {
  const n = getModelNote(db, id);
  if (!n || (n.visibility === "private" && n.reportedBy !== userId))
    throw new MarketError("No such note.");
  if (!canEdit(db, userId, n.reportedBy))
    throw new MarketError("Only whoever reported it, or the owner, can change it.");
  return n;
}

export function updateModelNote(
  db: Database,
  userId: number,
  id: number,
  patch: Partial<
    Pick<
      ModelNote,
      "body" | "structured" | "evidence" | "confidence" | "visibility" | "sourceLabel"
    >
  >,
): void {
  editableNote(db, userId, id);
  updateModelNoteRow(db, id, patch);
}

/** Model notes don't expire; they're retired. */
export function retireModelNote(db: Database, userId: number, id: number, at: string): void {
  editableNote(db, userId, id);
  updateModelNoteRow(db, id, { retiredAt: at });
}

export interface PurchaseInput {
  listingId?: number | null;
  modelId?: number | null;
  constraints?: Record<string, string>;
  price: number;
  condition?: string | null;
  boughtAt?: string;
  /** Share the price as a local sale for friends' comparables (default yes). */
  share?: boolean;
}

/** "Bought it": the price actually paid, a local sale (design §8.1). Marks the listing bought. */
export function recordPurchase(db: Database, userId: number, p: PurchaseInput, at: string): number {
  if (!(p.price > 0)) throw new MarketError("Give the price you paid.");
  if (p.listingId == null && p.modelId == null)
    throw new MarketError("Say which listing or model you bought.");
  if (p.listingId != null && !getListings(db, [p.listingId]).has(p.listingId))
    throw new MarketError("No such listing.");
  const model = p.modelId == null ? null : liveModel(db, p.modelId);
  return db.transaction(() => {
    const id = insertPurchase(db, {
      userId,
      listingId: p.listingId ?? null,
      modelId: model?.id ?? null,
      constraints: model ? checkConstraints(model, p.constraints ?? {}) : {},
      price: p.price,
      condition: p.condition ?? "used",
      boughtAt: p.boughtAt ?? at,
      share: p.share ?? true,
    });
    if (p.listingId != null) {
      setMark(db, userId, p.listingId, { verdict: "bought", by: "user", at });
    }
    recalibrate(db, at);
    return id;
  })();
}

/** Notes on a listing; seller notes (topic "seller") are always personal (design §7.9 group 4). */
export function addListingNote(
  db: Database,
  userId: number,
  n: { listingId: number; body: string; topic?: NoteTopic; by: Actor },
  at: string,
): number {
  if (!n.body.trim()) throw new MarketError("Say what the note is.");
  if (!getListings(db, [n.listingId]).has(n.listingId)) throw new MarketError("No such listing.");
  return insertNote(db, {
    userId,
    listingId: n.listingId,
    author: n.by,
    topic: n.topic ?? "general",
    body: n.body.trim(),
    createdAt: at,
  });
}

export function deleteListingNote(db: Database, userId: number, noteId: number): void {
  if (!removeNote(db, userId, noteId)) throw new MarketError("That isn't one of your notes.");
}

/** The current price, for recording what a listing cost when something was said about it. */
export const currentPrice = (db: Database, listingId: number) =>
  listingObservations(db, listingId).at(-1)?.price ?? null;

// ------------------------------------------------------------------------------ reads and undo

/** An observation you may change, as it is now (for undo). */
export function observationForEdit(db: Database, userId: number, id: number): MarketObservation {
  return editableObservation(db, userId, id);
}

export function modelNoteForEdit(db: Database, userId: number, id: number): ModelNote {
  return editableNote(db, userId, id);
}

export function observationsVisible(
  db: Database,
  userId: number,
  opts: { modelIds?: number[]; kinds?: ObservationKind[]; listingId?: number } = {},
): MarketObservation[] {
  return visibleObservations(db, userId, opts);
}

export function modelNotesVisible(
  db: Database,
  userId: number,
  opts: { modelIds?: number[]; kinds?: NoteKind[] } = {},
): ModelNote[] {
  return visibleModelNotes(db, userId, opts);
}

export function purchasesOf(db: Database, userId: number) {
  return listPurchases(db, userId);
}

/** Undo add_market_observations: the rows go, and calibration is re-learned. */
export function removeObservations(db: Database, ids: readonly number[], at: string): void {
  db.transaction(() => {
    for (const id of ids) deleteObservationRow(db, id);
    recalibrate(db, at);
  })();
}

/** Undo an edit or a delete: the observation as it was. */
export function putObservationBack(db: Database, o: MarketObservation, at: string): void {
  db.transaction(() => {
    if (getObservation(db, o.id)) deleteObservationRow(db, o.id);
    restoreObservationRow(db, o);
    recalibrate(db, at);
  })();
}

export function removeModelNote(db: Database, id: number): void {
  deleteModelNoteRow(db, id);
}

export function putModelNoteBack(db: Database, n: ModelNote): void {
  updateModelNoteRow(db, n.id, {
    body: n.body,
    structured: n.structured,
    evidence: n.evidence,
    confidence: n.confidence,
    visibility: n.visibility,
    sourceLabel: n.sourceLabel,
    retiredAt: n.retiredAt,
  });
}

/** Undo "Bought it": the purchase goes, and the listing's mark goes back as it was. */
export function removePurchase(db: Database, userId: number, id: number, at: string): void {
  db.transaction(() => {
    if (!deletePurchaseRow(db, userId, id)) throw new MarketError("No such purchase.");
    recalibrate(db, at);
  })();
}
