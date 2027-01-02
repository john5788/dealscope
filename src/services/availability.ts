// SPDX-License-Identifier: AGPL-3.0-or-later
// Availability (design §5.2, §12): recording checks, the pass after each run, and checking one
// listing on demand. A check that fails is "unknown", never "gone".
import type { Database } from "bun:sqlite";
import { insertChange } from "../db/repo/changes.ts";
import {
  confirmedGone,
  currentPrice,
  getListings,
  insertCheck,
  listingEnded,
  listingTrackers,
  searchSpans,
} from "../db/repo/listings.ts";
import { listRuns, newestRunId } from "../db/repo/runs.ts";
import { hiddenListings } from "../db/repo/searches.ts";
import { searchListingStates } from "../domain/derive.ts";
import type {
  Availability,
  ListingRef,
  Source,
  SourceContext,
  SourceName,
} from "../sources/types.ts";
import { recalibrate } from "./comps.ts";

/** Ask a source whether a listing is still up. A failed check is "unknown", never "gone". */
export async function checkWithSource(
  source: Source<unknown>,
  ctx: SourceContext,
  listing: ListingRef,
): Promise<Availability> {
  if (!source.check)
    return { result: "unknown", detail: `${source.displayName} can't check listings` };
  try {
    return await source.check(listing, ctx);
  } catch (err) {
    return {
      result: "unknown",
      detail: `check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Store a check; when it newly confirms the listing gone, tell everyone following it. */
export function recordAvailabilityCheck(
  db: Database,
  listingId: number,
  availability: Availability,
  method: string,
  at: string,
): { checkId: number; becameGone: boolean } {
  return db.transaction(() => {
    const wasGone = confirmedGone(db, listingId);
    const checkId = insertCheck(db, {
      listingId,
      checkedAt: at,
      result: availability.result,
      method,
      detail: availability.detail || null,
      afterRunId: newestRunId(db),
    });
    const becameGone = !wasGone && confirmedGone(db, listingId);
    if (becameGone) {
      const lastPrice = currentPrice(db, listingId);
      for (const t of listingTrackers(db, listingId)) {
        insertChange(db, {
          userId: t.userId,
          searchId: t.searchId,
          listingId,
          kind: "gone",
          oldValue: lastPrice,
          runId: null,
          createdAt: at,
        });
      }
    }
    return { checkId, becameGone };
  })();
}

/** Missing listings checked after each run (design §12 step 7). */
export const PASS_LIMIT = 10;

export interface CheckDeps {
  db: Database;
  sources: readonly Source<unknown>[];
  contextFor: (name: SourceName) => SourceContext;
  /** Sources the owner turned off are never asked. */
  enabled?: (name: SourceName) => boolean;
  /** How many checks a source may be sent now; any number without it. */
  room?: (name: SourceName) => number;
  now?: () => Date;
}

export interface CheckTally {
  checked: number;
  live: number;
  gone: number;
  unknown: number;
}

/** A source that can check this listing now: it has checks, is on, and is set up. */
function checker(deps: CheckDeps, sourceName: string): Source<unknown> | null {
  const s = deps.sources.find((x) => x.name === sourceName);
  if (!s?.check || (deps.enabled && !deps.enabled(s.name))) return null;
  return s.configured(deps.contextFor(s.name).env).ok ? s : null;
}

async function checkAndRecord(
  deps: CheckDeps,
  listingIds: readonly number[],
  tally: CheckTally,
): Promise<void> {
  const iso = () => (deps.now ?? (() => new Date()))().toISOString();
  const listings = getListings(deps.db, listingIds);
  for (const id of listingIds) {
    const l = listings.get(id);
    const s = l ? checker(deps, l.source) : null;
    if (!l || !s) continue;
    // One whose own end has passed needs no request: it's recorded, so those following it hear.
    const ended = listingEnded(deps.db, id, iso());
    if (!ended && deps.room && deps.room(s.name) < 1) continue;
    const a: Availability = ended
      ? { result: "gone", detail: "listing ended" }
      : await checkWithSource(s, deps.contextFor(s.name), {
          sourceListingId: l.source_listing_id,
          url: l.url,
          title: l.title,
        });
    recordAvailabilityCheck(deps.db, id, a, `${s.name}:check`, iso());
    tally.checked++;
    tally[a.result]++;
  }
  // A listing confirmed gone is a local sale now: the calibration factor may move (design §8.2).
  if (tally.gone > 0) recalibrate(deps.db, iso());
}

/**
 * What the availability pass would check now: up to PASS_LIMIT of the search's missing listings,
 * oldest-seen first, skipping hidden and already-gone ones, from sources that can check. A source
 * gives no more than it has room for, which leaves the rest to the others.
 */
export function missingToCheck(deps: CheckDeps, searchId: number): number[] {
  const { db } = deps;
  const runs = listRuns(db, searchId);
  const spans = searchSpans(db, searchId);
  const listings = getListings(
    db,
    spans.map((s) => s.listingId),
  );
  const hidden = hiddenListings(db, searchId);
  const states = searchListingStates({
    runs,
    spans,
    sourceOf: (id) => listings.get(id)?.source ?? "",
    isGone: (id) => confirmedGone(db, id),
  });
  const candidates = states
    .filter((s) => s.missing && !s.gone && !hidden.has(s.listingId))
    .sort((a, b) => a.lastSeq - b.lastSeq || a.listingId - b.listingId);
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const left = new Map<SourceName, number>();
  const out: number[] = [];
  for (const { listingId } of candidates) {
    if (out.length === PASS_LIMIT) break;
    const s = checker(deps, listings.get(listingId)?.source ?? "");
    if (!s) continue;
    const room = left.get(s.name) ?? deps.room?.(s.name) ?? Number.POSITIVE_INFINITY;
    if (room >= 1) left.set(s.name, room - (listingEnded(db, listingId, at) ? 0 : 1));
    else if (!listingEnded(db, listingId, at)) continue;
    out.push(listingId);
  }
  return out;
}

/**
 * The availability pass (design §12 step 7): checks what missingToCheck gives.
 * Runs after the run is written, since checks go to the network.
 */
export async function availabilityPass(deps: CheckDeps, searchId: number): Promise<CheckTally> {
  const tally: CheckTally = { checked: 0, live: 0, gone: 0, unknown: 0 };
  await checkAndRecord(deps, missingToCheck(deps, searchId), tally);
  return tally;
}

/** Check one listing now ("already sold" feedback, a manual refresh). Null if no source can. */
export async function checkListingNow(
  deps: CheckDeps,
  listingId: number,
): Promise<CheckTally | null> {
  const l = getListings(deps.db, [listingId]).get(listingId);
  if (!l || !checker(deps, l.source)) return null;
  const tally: CheckTally = { checked: 0, live: 0, gone: 0, unknown: 0 };
  await checkAndRecord(deps, [listingId], tally);
  return tally;
}
