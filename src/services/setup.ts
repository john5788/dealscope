// SPDX-License-Identifier: AGPL-3.0-or-later
// First-run setup: the owner account (design §4.5), without a password until the owner sets one
// on the Account page (auth/accounts.ts), and recovering runs a stop interrupted.
import type { Database } from "bun:sqlite";
import { failInterruptedRuns } from "../db/repo/runs.ts";
import { findOwner, insertUser, insertUserSettings, type UserRow } from "../db/repo/users.ts";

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
