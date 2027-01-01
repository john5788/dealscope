// SPDX-License-Identifier: AGPL-3.0-or-later
// A search's listings with their derived states (design §5.2), for one user.
import type { Database } from "bun:sqlite";
import { checksFor, getListings, goneAmong, pricesFor, searchSpans } from "../db/repo/listings.ts";
import { getMarks } from "../db/repo/marks.ts";
import { listRuns } from "../db/repo/runs.ts";
import { getSearch, wrongInSearch } from "../db/repo/searches.ts";
import { latestRun, priceState, searchListingStates, targetMet } from "../domain/derive.ts";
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
  /** eBay's prices for its product are still being fetched. */
  pricesLoading: boolean;
  /** Dealscope warns of a scam: find_deals leaves it out. */
  possibleScam: boolean;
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
  opts: {
    now?: string;
    sort?: "score";
    weights?: RankingWeights;
    loading?: ReadonlySet<string>;
  } = {},
): SearchResults {
  const now = opts.now ?? new Date().toISOString();
  const search = getSearch(db, userId, searchId);
  if (!search) throw new SearchNotFoundError(`no search ${searchId} for this user`);
  const runs = listRuns(db, search.id);
  const latest = latestRun(runs);
  const spans = searchSpans(db, search.id);
  const listings = getListings(
    db,
    spans.map((s) => s.listingId),
  );
  const lastRunOf = new Map(spans.map((s) => [s.listingId, s.lastRunId]));
  const ids = [...listings.keys()];
  const gone = goneAmong(db, ids, now);
  const states = searchListingStates({
    runs,
    spans,
    sourceOf: (id) => listings.get(id)?.source ?? "",
    isGone: (id) => gone.has(id),
  });

  const scores = scoreListings(db, userId, ids, {
    query: scoringText(search.query),
    wrongHere: wrongInSearch(db, searchId),
    now,
    ...(opts.weights ? { weights: opts.weights } : {}),
    ...(opts.loading ? { loading: opts.loading } : {}),
  });
  const prices = pricesFor(db, ids);
  const marks = getMarks(db, userId, ids);
  const checks = checksFor(db, ids);
  const out: SearchResults = {
    latestRun: latest ? { id: latest.id, seq: latest.seq, status: latest.status } : null,
    listings: states.map((s) => {
      const l = listings.get(s.listingId);
      if (!l) throw new Error(`listing ${s.listingId} vanished`);
      const p = priceState(prices.get(s.listingId) ?? [], latest?.id);
      const target = marks.get(s.listingId)?.targetPrice ?? null;
      const lastRun = lastRunOf.get(s.listingId) ?? -1;
      const newest = checks.get(s.listingId)?.findLast((c) => c.result !== "unknown");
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
        pricesLoading: !!scores.get(s.listingId)?.pricesLoading,
        possibleScam: !!scores.get(s.listingId)?.possibleScam,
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
