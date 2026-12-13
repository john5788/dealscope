// SPDX-License-Identifier: AGPL-3.0-or-later
// Recording availability checks (design §5.2, §12). The availability pass after each run arrives
// with milestone 6; this is the part the derived states and the change log depend on.
import type { Database } from "bun:sqlite";
import { insertChange } from "../db/repo/changes.ts";
import {
  insertCheck,
  listingChecks,
  listingObservations,
  listingTrackers,
} from "../db/repo/listings.ts";
import { newestRunId } from "../db/repo/runs.ts";
import { isGone } from "../domain/derive.ts";
import type { Availability, ListingRef, Source, SourceContext } from "../sources/types.ts";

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
    const observations = listingObservations(db, listingId);
    const wasGone = isGone(listingChecks(db, listingId), observations);
    const checkId = insertCheck(db, {
      listingId,
      checkedAt: at,
      result: availability.result,
      method,
      detail: availability.detail || null,
      afterRunId: newestRunId(db),
    });
    const becameGone = !wasGone && isGone(listingChecks(db, listingId), observations);
    if (becameGone) {
      const lastPrice = observations.at(-1)?.price ?? null;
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
