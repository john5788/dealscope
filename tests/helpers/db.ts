// SPDX-License-Identifier: AGPL-3.0-or-later
// A migrated database in its own temp folder, with the owner and a second user.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { openDatabase } from "../../src/db/connection.ts";
import { migrate } from "../../src/db/migrate.ts";
import { insertUser, insertUserSettings } from "../../src/db/repo/users.ts";
import { makeTempDir, onTempCleanup } from "./tmp.ts";

export const T0 = "2026-12-13T10:00:00.000Z";

export function testDb(): { db: Database; owner: number; friend: number } {
  const dir = makeTempDir("db");
  const db = openDatabase(join(dir, "dealscope.db"));
  onTempCleanup(() => db.close());
  migrate(db, { backupsDir: dir });
  const owner = insertUser(db, {
    username: "owner",
    displayName: "Owner",
    role: "owner",
    createdAt: T0,
  });
  const friend = insertUser(db, {
    username: "friend",
    displayName: "Friend",
    role: "member",
    createdAt: T0,
  });
  insertUserSettings(db, owner, T0);
  insertUserSettings(db, friend, T0);
  return { db, owner, friend };
}

/** A clock frozen at one instant: every run starts in the same second. */
export const frozenClock =
  (iso = T0) =>
  () =>
    new Date(iso);
