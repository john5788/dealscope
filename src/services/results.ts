// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranked results for a search or a want, with the filters and sorts of get_results (design §9.2).
import type { Database } from "bun:sqlite";
import { loadCatalog } from "../db/repo/catalog.ts";
import { userFeedbackFor } from "../db/repo/feedback.ts";
import { getListings, goneAmong, pricesFor, rawJsonFor } from "../db/repo/listings.ts";
import { getMarks, listMarks } from "../db/repo/marks.ts";
import { noteCounts } from "../db/repo/notes.ts";
import { hiddenListings, wrongInSearch } from "../db/repo/searches.ts";
import { getWant } from "../db/repo/wants.ts";
import { type Buying, buyingOf } from "../domain/buying.ts";
import { priceState, targetMet } from "../domain/derive.ts";
import { matchOrder } from "../domain/matching.ts";
import { byExactScore, type RankingWeights, type ScorePart } from "../domain/ranking.ts";
import { sameItems } from "../domain/same-item.ts";
import { postedLocally } from "./comps.ts";
import { distancesFor } from "./distance.ts";
import { viewsFor } from "./listing-facts.ts";
import { scoreListings } from "./ranking.ts";
import { remember } from "./remember.ts";
import { searchResults } from "./search-results.ts";
import { requireSearch } from "./searches.ts";
import { ServiceError } from "./service-error.ts";
import { wantResults } from "./wants.ts";

export type ResultSort = "score" | "price_asc" | "price_desc" | "biggest_drop";

export interface ResultsQuery {
  searchId?: number | undefined;
  wantId?: number | undefined;
  newOnly?: boolean | undefined;
  droppedOnly?: boolean | undefined;
  hidePassed?: boolean | undefined;
  hideTooMuch?: boolean | undefined;
  savedOnly?: boolean | undefined;
  includeHidden?: boolean | undefined;
  /** Gone listings are left out unless asked for. */
  includeGone?: boolean | undefined;
  sort?: ResultSort | undefined;
}

export interface ResultItem {
  listingId: number;
  source: string;
  title: string;
  url: string;
  imageUrl: string | null;
  location: string | null;
  /** Local sites: miles to its place, from the search or your home; null when unknown or shipped. */
  distanceMiles: number | null;
  /** A local site's listing whose place can't be found: kept, but check before driving. */
  distanceUnknown: boolean;
  price: number | null;
  /** Shipping cost when the site gave one: 0 is free, null unknown (or local pickup). */
  shipping: number | null;
  firstPrice: number | null;
  /** The price before this run's (in a search), or before the newest one (elsewhere). */
  previousPrice: number | null;
  /** When Dealscope first saw it. */
  firstSeenAt: string;
  new: boolean;
  missing: boolean;
  stillUp: boolean;
  gone: boolean;
  droppedThisRun: boolean;
  priceDropOverall: boolean;
  targetPrice: number | null;
  targetMet: boolean;
  verdict: string | null;
  tooMuch: boolean;
  hidden: boolean;
  /** Marked as the wrong product for this search (in a search's results only). */
  wrongProduct: boolean;
  /** eBay only: how it can be bought. */
  buying: Buying | null;
  /** The comparable price it was judged against: an auction's row says "usually ~$X". */
  typical: { price: number; label: string } | null;
  /** eBay's prices for its product are still being fetched. */
  pricesLoading: boolean;
  /** Dealscope warns of a scam: find_deals leaves it out. */
  possibleScam: boolean;
  /** How the score was reached, part by part: the score's tooltip. */
  scoreParts: ScorePart[];
  /** In a want's results: match, likely or mismatch. */
  level: string | null;
  modelId: number | null;
  model: string | null;
  score: number;
  /** The score before your own adjustments; the UI shows "was N" when they differ. */
  baseScore: number;
  reasons: string[];
  warnings: string[];
  /** Your own 👍/👎 (not your assistant's). */
  vote: 1 | -1 | null;
  noteCount: number;
  /** Other local listings here that are likely this same item: on another site, or posted again. */
  sameItem: { listingId: number; source: string }[];
}

export interface Results {
  latestRun: { id: number; seq: number; status: string } | null;
  items: ResultItem[];
  /** With groupByProduct: listing ids per catalog model, in result order. */
  groups: { modelId: number | null; model: string; listingIds: number[] }[] | null;
}

function base(
  db: Database,
  userId: number,
  q: ResultsQuery,
  now: string,
  weights?: RankingWeights,
  loading: ReadonlySet<string> = NONE,
) {
  if (q.searchId !== undefined && q.wantId !== undefined) {
    throw new ServiceError(
      "Give a searchId or a wantId, not both (or neither: your marked listings).",
    );
  }
  if (q.searchId === undefined && q.wantId === undefined) {
    // Neither: the listings you marked (saved, passed, bought, too much), as the Saved view shows.
    const ids = listMarks(db, userId).map((m) => m.listingId);
    const gone = goneAmong(db, ids, now);
    const scores = scoreListings(db, userId, ids, {
      query: null,
      now,
      ...(weights ? { weights } : {}),
      loading,
    });
    return {
      latestRun: null,
      runId: undefined,
      rows: ids.map((id) => {
        const s = scores.get(id);
        return {
          listingId: id,
          seen: false,
          new: false,
          missing: false,
          stillUp: false,
          gone: gone.has(id),
          droppedThisRun: false,
          hidden: false,
          wrongProduct: false,
          level: null as string | null,
          score: s?.value ?? 0,
          baseScore: s?.base ?? 0,
          reasons: s?.reasons ?? [],
          warnings: s?.warnings ?? [],
          typical: s?.typical ?? null,
          pricesLoading: !!s?.pricesLoading,
          possibleScam: !!s?.possibleScam,
          scoreParts: s?.parts ?? [],
        };
      }),
    };
  }
  if (q.searchId !== undefined) {
    requireSearch(db, userId, q.searchId);
    const r = searchResults(db, userId, q.searchId, {
      now,
      sort: "score",
      ...(weights ? { weights } : {}),
      loading,
    });
    const hidden = hiddenListings(db, q.searchId);
    const wrong = wrongInSearch(db, q.searchId);
    return {
      latestRun: r.latestRun,
      runId: r.latestRun?.id,
      rows: r.listings.map((l) => ({
        listingId: l.listingId,
        seen: l.seen,
        new: l.new,
        missing: l.missing,
        stillUp: l.stillUp,
        gone: l.gone,
        droppedThisRun: l.droppedThisRun,
        hidden: hidden.has(l.listingId),
        wrongProduct: wrong.has(l.listingId),
        level: null as string | null,
        score: l.score,
        baseScore: l.baseScore,
        reasons: l.reasons,
        warnings: l.warnings,
        typical: l.typical,
        pricesLoading: l.pricesLoading,
        possibleScam: l.possibleScam,
        scoreParts: l.parts,
      })),
    };
  }
  const wantId = q.wantId as number;
  const want = getWant(db, userId, wantId);
  if (!want) throw new ServiceError("No such want.", "not_found");
  if (want.status === "archived")
    throw new ServiceError(
      "This want is archived, so it has no results now; its snapshot says what it had found. Restore it with restore_want.",
    );
  const matches = wantResults(db, userId, wantId, now, weights, {
    includeGone: true,
    loading,
  });
  const gone = goneAmong(
    db,
    matches.map((w) => w.listingId),
    now,
  );
  return {
    latestRun: null,
    runId: undefined,
    later: new Set(matches.filter((w) => w.later).map((w) => w.listingId)),
    rows: matches.map((w) => ({
      listingId: w.listingId,
      seen: false,
      new: false,
      missing: false,
      stillUp: false,
      gone: gone.has(w.listingId),
      droppedThisRun: false,
      hidden: false,
      wrongProduct: false,
      level: w.level as string | null,
      score: w.score,
      baseScore: w.baseScore,
      reasons: w.reasons,
      warnings: w.warnings,
      typical: w.typical,
      pricesLoading: w.pricesLoading,
      possibleScam: w.possibleScam,
      scoreParts: w.parts,
    })),
  };
}

/** No prices being fetched. */
const NONE: ReadonlySet<string> = new Set();

interface Ranked {
  latestRun: Results["latestRun"];
  /** Every listing, hidden and gone ones too, in no order. */
  items: readonly ResultItem[];
  /** In a want's results: listings of a later version than it names. */
  later: ReadonlySet<number>;
}

/** Everything results() filters and sorts, kept for the next call (remember.ts): don't change it. */
function rankedItems(
  db: Database,
  userId: number,
  q: Pick<ResultsQuery, "searchId" | "wantId">,
  now: string,
  weights?: RankingWeights,
  loading: ReadonlySet<string> = NONE,
  renewMs = 0,
): Ranked {
  const { searchId, wantId } = q;
  const key = ["results", userId, { searchId, wantId }, weights ?? null, [...loading].sort()];
  const work = () => {
    const value = rankNow(db, userId, { searchId, wantId }, now, weights, loading);
    return {
      value,
      size: value.items.length,
      ends: value.items.flatMap((i) => i.buying?.endsAt ?? []),
    };
  };
  return remember(db, key, now, work, { renewMs });
}

function rankNow(
  db: Database,
  userId: number,
  q: Pick<ResultsQuery, "searchId" | "wantId">,
  now: string,
  weights?: RankingWeights,
  loading: ReadonlySet<string> = NONE,
): Ranked {
  const b = base(db, userId, q, now, weights, loading);
  const ids = b.rows.map((r) => r.listingId);
  const listings = getListings(db, ids);
  const raws = rawJsonFor(db, ids);
  const prices = pricesFor(db, ids);
  const marks = getMarks(db, userId, ids);
  const catalog = loadCatalog(db);
  const views = viewsFor(db, userId, ids, catalog);
  const feedback = userFeedbackFor(db, userId, ids);
  const notes = noteCounts(db, userId, ids);
  const names = new Map(catalog.models.map((m) => [m.id, m.displayName]));
  const distances = distancesFor(db, userId, listings);
  const same = sameItems(postedLocally(listings.values()));
  const items = b.rows.map((r): ResultItem => {
    const l = listings.get(r.listingId);
    const obs = prices.get(r.listingId) ?? [];
    const p = priceState(obs, b.runId);
    // In a search, the price before this run's (the same price when this run saw it unchanged);
    // elsewhere, the one before the newest.
    const previousPrice =
      b.runId !== undefined
        ? p.inRun !== undefined
          ? p.previous
          : r.seen
            ? p.current
            : null
        : obs.length > 1
          ? (obs.at(-2)?.price ?? null)
          : null;
    const m = marks.get(r.listingId);
    const modelId = views.get(r.listingId)?.modelId ?? null;
    return {
      ...r,
      source: l?.source ?? "",
      title: l?.title ?? "",
      url: l?.url ?? "",
      imageUrl: l?.image_url ?? null,
      location: l?.location ?? null,
      distanceMiles: distances.get(r.listingId)?.miles ?? null,
      distanceUnknown: distances.get(r.listingId)?.unknown ?? false,
      price: p.current,
      shipping: l?.shipping ?? null,
      firstPrice: p.first,
      previousPrice,
      firstSeenAt: l?.first_seen_at ?? "",
      priceDropOverall: p.dropOverall,
      targetPrice: m?.targetPrice ?? null,
      targetMet: targetMet(m?.targetPrice ?? null, p.current),
      verdict: m?.verdict ?? null,
      tooMuch: !!m?.tooMuchAt,
      modelId,
      model: modelId === null ? null : (names.get(modelId) ?? null),
      buying: buyingOf(l?.source ?? "", raws.get(r.listingId)),
      vote: feedback.get(r.listingId)?.mine?.vote ?? null,
      noteCount: notes.get(r.listingId) ?? 0,
      sameItem: (same.get(r.listingId) ?? []).map((id) => ({
        listingId: id,
        source: listings.get(id)?.source ?? "",
      })),
    };
  });
  return { latestRun: b.latestRun, items, later: b.later ?? new Set() };
}

/**
 * Rank several views ahead of a call that reads them all, letting other requests in between: each
 * is kept (remember.ts), so the call itself is quick and reads them as of one moment.
 */
export async function rankAhead(
  db: Database,
  userId: number,
  views: readonly Pick<ResultsQuery, "searchId" | "wantId">[],
  now: string,
  weights?: RankingWeights,
  loading: ReadonlySet<string> = NONE,
  renewMs = 0,
): Promise<void> {
  for (const v of views) {
    try {
      rankedItems(db, userId, v, now, weights, loading, renewMs);
    } catch {
      // Deleted or archived since: the call itself reads what there is then.
    }
    await new Promise((r) => setImmediate(r));
  }
}

export function results(
  db: Database,
  userId: number,
  q: ResultsQuery & { groupByProduct?: boolean | undefined },
  now: string,
  weights?: RankingWeights,
  loading: ReadonlySet<string> = NONE,
): Results {
  const ranked = rankedItems(db, userId, q, now, weights, loading);
  const items = ranked.items.filter(
    (i) =>
      (q.includeHidden || !i.hidden) &&
      (q.includeGone || !i.gone) &&
      (!q.newOnly || i.new) &&
      (!q.droppedOnly || i.droppedThisRun || i.priceDropOverall) &&
      (!q.hidePassed || i.verdict !== "passed") &&
      (!q.hideTooMuch || !i.tooMuch || i.targetMet) &&
      (!q.savedOnly || i.verdict === "saved"),
  );
  const price = (i: ResultItem, dir: 1 | -1) =>
    i.price === null ? Number.POSITIVE_INFINITY : dir * i.price;
  const drop = (i: ResultItem) =>
    i.price !== null && i.firstPrice !== null ? i.firstPrice - i.price : Number.NEGATIVE_INFINITY;
  const sorts: Record<ResultSort, (a: ResultItem, b: ResultItem) => number> = {
    score: (a, b) =>
      b.score - a.score || byExactScore({ parts: a.scoreParts }, { parts: b.scoreParts }),
    price_asc: (a, b) => price(a, 1) - price(b, 1),
    price_desc: (a, b) => price(a, -1) - price(b, -1),
    biggest_drop: (a, b) => drop(b) - drop(a),
  };
  // A want's results keep their level order (matches first) under the chosen sort.
  const levelOrder = (i: ResultItem) =>
    matchOrder({ level: i.level, later: ranked.later.has(i.listingId) });
  const sort = sorts[q.sort ?? "score"];
  // Listings marked the wrong product for this search come after every one that isn't, under any
  // sort: their score is capped at 0, but unmarked mismatches can be at 0 too (design §7.5).
  const marked = (i: ResultItem) => (i.wrongProduct ? 1 : 0);
  items.sort(
    (a, b) =>
      marked(a) - marked(b) ||
      levelOrder(a) - levelOrder(b) ||
      sort(a, b) ||
      a.listingId - b.listingId,
  );

  let groups: Results["groups"] = null;
  if (q.groupByProduct) {
    const by = new Map<string, { modelId: number | null; model: string; listingIds: number[] }>();
    for (const i of items) {
      const key = String(i.modelId);
      const g = by.get(key) ?? {
        modelId: i.modelId,
        model: i.model ?? "Unknown product",
        listingIds: [],
      };
      g.listingIds.push(i.listingId);
      by.set(key, g);
    }
    groups = [...by.values()];
  }
  return { latestRun: ranked.latestRun, items, groups };
}
