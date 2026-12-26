// SPDX-License-Identifier: AGPL-3.0-or-later
// A migrated database in its own temp folder, with the owner and a second user.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { openDatabase } from "../../src/db/connection.ts";
import { migrate } from "../../src/db/migrate.ts";
import { linkListing, recordSighting } from "../../src/db/repo/listings.ts";
import { getRun } from "../../src/db/repo/runs.ts";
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

/**
 * What a run writes when it sees a listing (design §5.1): the price history (on change), the
 * listing's newest run, and the search's link. For tests that build runs by hand.
 */
export function sight(
  db: Database,
  s: {
    runId: number;
    listingId: number;
    price: number | null;
    shipping?: number | null;
    at?: string;
  },
): void {
  const run = getRun(db, s.runId);
  if (!run) throw new Error(`no run ${s.runId}`);
  const at = s.at ?? run.startedAt;
  recordSighting(db, {
    listingId: s.listingId,
    runId: s.runId,
    price: s.price,
    shipping: s.shipping ?? null,
    at,
  });
  linkListing(db, {
    searchId: run.searchId,
    listingId: s.listingId,
    seq: run.seq,
    runId: s.runId,
    distanceMiles: null,
    at,
  });
}
