// SPDX-License-Identifier: AGPL-3.0-or-later
// The activity log (design §5, §9): one row per write, for the person it acted for. Undo is
// driven by the operation registry, which knows how to reverse each write; this module keeps the
// rows and enforces the rules that don't depend on the operation.
import type { Database } from "bun:sqlite";
import {
  type ActivityRow,
  getActivity,
  insertActivity,
  laterOnTarget,
  listActivity,
  markUndone,
} from "../db/repo/activity.ts";
import { ServiceError } from "./service-error.ts";

export type { ActivityRow };

export function recordActivity(
  db: Database,
  a: Omit<ActivityRow, "id" | "undoneAt" | "createdAt">,
  at: string,
): number {
  return insertActivity(db, a, at);
}

export function activityFor(
  db: Database,
  userId: number,
  opts: { actor?: "user" | "agent"; op?: string } = {},
): ActivityRow[] {
  return listActivity(db, userId, opts);
}

/**
 * The row to undo, if it can be: yours, not undone yet, not an undo itself, and not overtaken by
 * a later write to the same thing (undo that first, so nothing newer is silently lost).
 */
export function undoable(db: Database, userId: number, id: number): ActivityRow {
  const row = getActivity(db, userId, id);
  if (!row) throw new ServiceError("No such activity.", "not_found");
  if (row.undoneAt) throw new ServiceError("That was already undone.", "conflict");
  if (row.op === "undo")
    throw new ServiceError("An undo can't be undone; redo the change instead.");
  if (row.target) {
    const later = laterOnTarget(db, userId, id, row.target);
    if (later.length) {
      throw new ServiceError(
        `A later change (activity ${later.map((l) => l.id).join(", ")}, ${later[0]?.op}) touched the same thing; undo that first.`,
        "conflict",
      );
    }
  }
  return row;
}

/**
 * The rows a later change to the same thing blocks from undo, as undoable() would refuse them:
 * one pass over the whole log, newest first.
 */
export function blockedByLater(db: Database, userId: number): Set<number> {
  const blocked = new Set<number>();
  const touched = new Set<string>();
  for (const a of listActivity(db, userId, {})) {
    if (!a.target) continue;
    if (touched.has(a.target)) blocked.add(a.id);
    if (!a.undoneAt && a.op !== "undo") touched.add(a.target);
  }
  return blocked;
}

export function markActivityUndone(db: Database, userId: number, id: number, at: string): void {
  if (!markUndone(db, userId, id, at))
    throw new ServiceError("That was already undone.", "conflict");
}
