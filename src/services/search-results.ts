// SPDX-License-Identifier: AGPL-3.0-or-later
// A search's listings with their derived states (design §5.2), for one user.
import type { Database } from "bun:sqlite";
import {
  getListings,
  listingChecks,
  listingObservations,
  searchObservations,
} from "../db/repo/listings.ts";
import { getTargetPrice } from "../db/repo/marks.ts";
import { listRuns } from "../db/repo/runs.ts";
import { getSearch, wrongInSearch } from "../db/repo/searches.ts";
import { isGone, latestRun, priceState, searchListingStates, targetMet } from "../domain/derive.ts";
import { scoringText } from "../domain/query-syntax.ts";
import { byExactScore, type RankingWeights, type ScorePart } from "../domain/ranking.ts";
import { scoreListings } from "./ranking.ts";
import { SearchNotFoundError } from "./runs.ts";

export interface SearchResultListing {
  listingId: number;
  source: string;
  sourceListingId: string;
  title: string;
  url: string;
  imageUrl: string | null;
  location: string | null;
  new: boolean;
  seen: boolean;
  missing: boolean;
  gone: boolean;
  unchecked: boolean;
  /** Missing from the latest run, but a check since then found its page still up (design §5.2). */
  stillUp: boolean;
  firstSeq: number;
  lastSeq: number;
  currentPrice: number | null;
  firstPrice: number | null;
  droppedThisRun: boolean;
  priceDropOverall: boolean;
  targetPrice: number | null;
  targetMet: boolean;
  /** The ranking (design §11): the score, its base, and why. */
  score: number;
  baseScore: number;
  reasons: string[];
  warnings: string[];
  /** The comparable price it was judged against, when there was one. */
  typical: { price: number; label: string } | null;
  /** How the score was reached, part by part. */
  parts: ScorePart[];
}

export interface SearchResults {
  latestRun: { id: number; seq: number; status: string } | null;
  listings: SearchResultListing[];
}

export function searchResults(
  db: Database,
  userId: number,
  searchId: number,
  opts: { now?: string; sort?: "score"; weights?: RankingWeights } = {},
): SearchResults {
  const search = getSearch(db, userId, searchId);
  if (!search) throw new SearchNotFoundError(`no search ${searchId} for this user`);
  const runs = listRuns(db, search.id);
  const latest = latestRun(runs);
  const observations = searchObservations(db, search.id);
  const listings = getListings(db, [...new Set(observations.map((o) => o.listingId))]);

  const global = new Map(
    [...listings.keys()].map((id) => [id, listingObservations(db, id)] as const),
  );
  const states = searchListingStates({
    runs,
    observations,
    sourceOf: (id) => listings.get(id)?.source ?? "",
    isGone: (id) => isGone(listingChecks(db, id), global.get(id) ?? []),
  });

  const scores = scoreListings(db, userId, [...listings.keys()], {
    query: scoringText(search.query),
    wrongHere: wrongInSearch(db, searchId),
    now: opts.now ?? new Date().toISOString(),
    ...(opts.weights ? { weights: opts.weights } : {}),
  });
  const out: SearchResults = {
    latestRun: latest ? { id: latest.id, seq: latest.seq, status: latest.status } : null,
    listings: states.map((s) => {
      const l = listings.get(s.listingId);
      if (!l) throw new Error(`listing ${s.listingId} vanished`);
      const p = priceState(global.get(s.listingId) ?? [], latest?.id);
      const target = getTargetPrice(db, userId, s.listingId);
      const lastRun = Math.max(
        ...observations.filter((o) => o.listingId === s.listingId).map((o) => o.runId),
      );
      const newest = listingChecks(db, s.listingId)
        .filter((c) => c.result !== "unknown")
        .at(-1);
      const stillUp =
        s.missing && newest?.result === "live" && (newest.afterRunId ?? -1) >= lastRun;
      return {
        ...s,
        stillUp,
        source: l.source,
        sourceListingId: l.source_listing_id,
        title: l.title,
        url: l.url,
        imageUrl: l.image_url,
        location: l.location,
        currentPrice: p.current,
        firstPrice: p.first,
        droppedThisRun: p.droppedThisRun,
        priceDropOverall: p.dropOverall,
        targetPrice: target,
        targetMet: targetMet(target, p.current),
        score: scores.get(s.listingId)?.value ?? 0,
        baseScore: scores.get(s.listingId)?.base ?? 0,
        reasons: scores.get(s.listingId)?.reasons ?? [],
        warnings: scores.get(s.listingId)?.warnings ?? [],
        typical: scores.get(s.listingId)?.typical ?? null,
        parts: scores.get(s.listingId)?.parts ?? [],
      };
    }),
  };
  if (opts.sort === "score")
    out.listings.sort(
      (a, b) => b.score - a.score || byExactScore(a, b) || a.listingId - b.listingId,
    );
  return out;
}
