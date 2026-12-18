// SPDX-License-Identifier: AGPL-3.0-or-later
// Comparisons (design §9.2, §13): a few listings side by side, with a note on each. Personal.
import type { Database } from "bun:sqlite";
import {
  type ComparisonItem,
  type ComparisonRow,
  deleteComparison as deleteRow,
  getComparison,
  insertComparison,
  listComparisons,
  renameComparison,
  setComparisonItems,
} from "../db/repo/comparisons.ts";
import { getListings, listingObservations } from "../db/repo/listings.ts";
import { ServiceError } from "./service-error.ts";

export type { ComparisonRow };

export const MAX_ITEMS = 20;

export interface ComparisonView extends ComparisonRow {
  listings: {
    listingId: number;
    title: string;
    url: string;
    price: number | null;
    note: string | null;
  }[];
}

function view(db: Database, c: ComparisonRow): ComparisonView {
  const ls = getListings(
    db,
    c.items.map((i) => i.listingId),
  );
  return {
    ...c,
    listings: c.items.map((i) => ({
      listingId: i.listingId,
      title: ls.get(i.listingId)?.title ?? "",
      url: ls.get(i.listingId)?.url ?? "",
      price: listingObservations(db, i.listingId).at(-1)?.price ?? null,
      note: i.note,
    })),
  };
}

function requireComparison(db: Database, userId: number, id: number): ComparisonRow {
  const c = getComparison(db, userId, id);
  if (!c) throw new ServiceError("No such comparison.", "not_found");
  return c;
}

function checkItems(db: Database, items: readonly ComparisonItem[]): void {
  if (items.length > MAX_ITEMS)
    throw new ServiceError(`A comparison holds at most ${MAX_ITEMS} listings.`);
  const ids = items.map((i) => i.listingId);
  const known = getListings(db, ids);
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length)
    throw new ServiceError(`No such listing: ${missing.join(", ")}.`, "not_found");
}

export function comparisonsFor(db: Database, userId: number): ComparisonView[] {
  return listComparisons(db, userId).map((c) => view(db, c));
}

export function comparisonView(db: Database, userId: number, id: number): ComparisonView {
  return view(db, requireComparison(db, userId, id));
}

export function createComparison(
  db: Database,
  userId: number,
  input: { name: string; listingIds?: readonly number[] },
  at: string,
): ComparisonView {
  const name = input.name.trim();
  if (!name) throw new ServiceError("Give the comparison a name.");
  const items = [...new Set(input.listingIds ?? [])].map((listingId) => ({
    listingId,
    note: null,
  }));
  checkItems(db, items);
  const id = insertComparison(db, userId, name, at);
  setComparisonItems(db, userId, id, items);
  return comparisonView(db, userId, id);
}

export interface ComparisonEdit {
  name?: string;
  add?: readonly number[];
  remove?: readonly number[];
  /** A note per listing; null clears it. */
  notes?: Record<string, string | null>;
}

export function editComparison(
  db: Database,
  userId: number,
  id: number,
  e: ComparisonEdit,
): { before: ComparisonRow; after: ComparisonView } {
  const before = requireComparison(db, userId, id);
  let items = before.items.filter((i) => !(e.remove ?? []).includes(i.listingId));
  for (const listingId of e.add ?? []) {
    if (!items.some((i) => i.listingId === listingId)) items.push({ listingId, note: null });
  }
  for (const [key, note] of Object.entries(e.notes ?? {})) {
    const listingId = Number(key);
    const it = items.find((i) => i.listingId === listingId);
    if (!it) throw new ServiceError(`Listing ${key} isn't in this comparison; add it first.`);
    items = items.map((i) => (i === it ? { ...i, note: note?.trim() || null } : i));
  }
  checkItems(db, items);
  if (e.name !== undefined) {
    if (!e.name.trim()) throw new ServiceError("Give the comparison a name.");
    renameComparison(db, userId, id, e.name.trim());
  }
  setComparisonItems(db, userId, id, items);
  return { before, after: comparisonView(db, userId, id) };
}

/** Put a comparison back as it was, under its old id if it was deleted (undo). */
export function restoreComparison(db: Database, userId: number, c: ComparisonRow): void {
  if (!getComparison(db, userId, c.id)) insertComparison(db, userId, c.name, c.createdAt, c.id);
  else renameComparison(db, userId, c.id, c.name);
  setComparisonItems(
    db,
    userId,
    c.id,
    c.items.filter((i) => getListings(db, [i.listingId]).has(i.listingId)),
  );
}

export function deleteComparison(db: Database, userId: number, id: number): ComparisonRow {
  const c = requireComparison(db, userId, id);
  deleteRow(db, userId, id);
  return c;
}
