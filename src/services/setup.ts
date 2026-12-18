// SPDX-License-Identifier: AGPL-3.0-or-later
// First-run setup: the owner account (design §4.5). Sign-in credentials come in milestone 11.
import type { Database } from "bun:sqlite";
import { failInterruptedRuns } from "../db/repo/runs.ts";
import {
  countUsers,
  findOwner,
  insertUser,
  insertUserSettings,
  type UserRow,
} from "../db/repo/users.ts";

export function ensureOwner(
  db: Database,
  now: () => Date = () => new Date(),
): { owner: UserRow; created: boolean } {
  const existing = findOwner(db);
  if (existing) return { owner: existing, created: false };
  const at = now().toISOString();
  db.transaction(() => {
    const id = insertUser(db, {
      username: "owner",
      displayName: "Owner",
      role: "owner",
      createdAt: at,
    });
    insertUserSettings(db, id, at);
  })();
  const owner = findOwner(db);
  if (!owner) throw new Error("owner was not created");
  return { owner, created: true };
}

/** Runs left 'running' when the process last stopped can never finish: mark them failed. */
export function recoverInterruptedRuns(db: Database, now: () => Date = () => new Date()): number {
  return failInterruptedRuns(db, now().toISOString());
}

/**
 * Local convenience (design §4.2): on loopback with sign-in off, every request acts as the owner.
 * Refused (null) once a second user exists, since requests can't then say who they are.
 */
export function localOwner(db: Database): { userId: number; role: "owner" } | null {
  if (countUsers(db) > 1) return null;
  const owner = findOwner(db);
  return owner ? { userId: owner.id, role: "owner" } : null;
}
