// SPDX-License-Identifier: AGPL-3.0-or-later
// The daily cleanup (design §5.3), run with the scheduler's maintenance whether or not scheduled
// runs are on. In order:
//   1. Saved searches and wants nobody used for 90 days are archived: a search loses its links, a
//      want keeps a snapshot of what it found and loses its searches. Both stay listed.
//   2. Search links not seen for 30 days lapse, and runs older than that go (each search keeps its
//      newest).
//   3. Listings nothing needs any more are deleted with their price history.
// Anything being run right now is left for the next day.
import type { Database } from "bun:sqlite";
import { LAPSE_DAYS, lapseLinks, pruneListings } from "../db/repo/listings.ts";
import { pruneRuns } from "../db/repo/runs.ts";
import {
  dropSearchLinks,
  listSearches,
  unusedSavedSearches,
  updateSearch,
} from "../db/repo/searches.ts";
import { unusedWants } from "../db/repo/wants.ts";
import { archiveWant } from "./wants.ts";

/** A saved search or want unused this long is archived. */
export const UNUSED_DAYS = 90;

export interface CleanupResult {
  searchesArchived: number;
  wantsArchived: number;
  linksLapsed: number;
  runsPruned: number;
  listingsPruned: number;
}

const daysBefore = (now: Date, days: number) =>
  new Date(now.getTime() - days * 24 * 3600_000).toISOString();

export function cleanup(
  db: Database,
  now: Date,
  /** Whether a search is queued or running now. */
  busy: (searchId: number) => boolean = () => false,
): CleanupResult {
  const at = now.toISOString();
  const unused = daysBefore(now, UNUSED_DAYS);
  const lapsed = daysBefore(now, LAPSE_DAYS);
  const out: CleanupResult = {
    searchesArchived: 0,
    wantsArchived: 0,
    linksLapsed: 0,
    runsPruned: 0,
    listingsPruned: 0,
  };
  for (const s of unusedSavedSearches(db, unused)) {
    if (busy(s.searchId)) continue;
    db.transaction(() => {
      updateSearch(db, s.userId, s.searchId, { archivedAt: at });
      dropSearchLinks(db, s.searchId);
    })();
    out.searchesArchived++;
  }
  for (const w of unusedWants(db, unused)) {
    const searches = listSearches(db, w.userId, { wantId: w.wantId, includeArchived: true });
    if (searches.some((s) => busy(s.id))) continue;
    archiveWant(db, w.userId, w.wantId, at);
    out.wantsArchived++;
  }
  db.transaction(() => {
    out.linksLapsed = lapseLinks(db, lapsed);
    out.runsPruned = pruneRuns(db, lapsed);
    out.listingsPruned = pruneListings(db, lapsed);
  })();
  return out;
}
