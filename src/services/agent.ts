// SPDX-License-Identifier: AGPL-3.0-or-later
// The assistant's own operations (design §10): find_deals, "did you find anything good for me?" in one call,
// and a listing's photos as images. Personal: everything here is the caller's view.
import type { Database } from "bun:sqlite";
import { getAgentState, setAgentState } from "../db/repo/agent-state.ts";
import { listChanges, newestChangeId } from "../db/repo/changes.ts";
import { userFeedbackFor } from "../db/repo/feedback.ts";
import { getDetails, getListings } from "../db/repo/listings.ts";
import { listRuns } from "../db/repo/runs.ts";
import { getSearch, listSearches } from "../db/repo/searches.ts";
import { listWants } from "../db/repo/wants.ts";
import { part, unmeasured } from "../db/timing.ts";
import { latestRun, priceChange } from "../domain/derive.ts";
import { sameItems } from "../domain/same-item.ts";
import {
  ASKING_WAIT_MS,
  loadingPrices,
  refreshAskingForWants,
  waitForAsking,
} from "./comparables.ts";
import { listingPricing, postedLocally, pricingData } from "./comps.ts";
import type { Env } from "./env.ts";
import { pacer } from "./pacing.ts";
import { MAX_CONCURRENT_RUNS } from "./queue.ts";
import { type ResultItem, rankAhead, results } from "./results.ts";
import { runAllTargets, runSearchNow } from "./searches.ts";
import { ServiceError } from "./service-error.ts";
import { markUsed } from "./wants.ts";
import { dealViews, keepWarm } from "./warm.ts";

/** The change-log cursor find_deals reads from and moves on (agent_state key). */
export const CURSOR_KEY = "find_deals.changes_cursor";

export interface FindDealsOptions {
  /** Refresh stale searches (default true): behind the answer, unless `wait`. */
  refresh: boolean;
  /** Wait for the refresh, and answer from what it found. */
  wait: boolean;
  /** A search is stale when its last finished run is older than this (design §10.1: 2 h). */
  maxAgeHours: number;
  /** Waiting: stop starting new runs after this long, so the call returns in time. */
  budgetMs: number;
  /** The most candidates to return. */
  limit: number;
}

export const FIND_DEALS_DEFAULTS: FindDealsOptions = {
  refresh: true,
  wait: false,
  maxAgeHours: 2,
  budgetMs: 60_000,
  limit: 20,
};

/**
 * How many candidates one want or one search contributes first, so one busy want can't fill the
 * list. Under the limit, the rest fill up from what's left, in the same order.
 */
const PER_GROUP = 5;
/** How many of a search's best listings the assistant hasn't judged yet are offered for review. */
const UNREVIEWED_PER_SEARCH = 3;

export interface DealCandidate {
  listingId: number;
  title: string;
  url: string;
  source: string;
  location: string | null;
  price: number | null;
  score: number;
  /**
   * Why it's on the list: new, a drop, a target met, a want match, or not reviewed yet. And that its price
   * isn't judged, when there's nothing to compare it with.
   */
  why: string[];
  /** The score's reasons, strongest first. */
  reasons: string[];
  /** Friends' factual warnings and scam patterns. */
  warnings: string[];
  want: { id: number; name: string; level: string } | null;
  search: { id: number; name: string } | null;
  /** What the price is judged against (design §8): real sales, or the estimate from asking prices. */
  comparable: {
    kind: "local sold" | "reported sold" | "estimated from asking prices";
    low: number;
    /** The median of real sales, or the estimate itself. */
    typical: number;
    high: number;
    count: number;
    note: string;
  } | null;
  suggestedOffer: { offer: number; reason: string } | null;
  /** Questions to ask the seller, from known issues with the model. */
  questions: string[];
  /** Whether the assistant has already given its feedback on it. */
  reviewedByAgent: boolean;
}

export interface FindDealsResult {
  /**
   * When the least recently run of the searches behind this last finished a run: everything here is
   * at least that fresh. Null when one hasn't run yet, or there are none.
   */
  asOf: string | null;
  /** Searches over maxAgeHours old, running now behind this answer: the next call has their news. */
  refreshing: {
    searchId: number;
    name: string;
    lastRunAt: string | null;
    /** Sites this run leaves out, which have had their share of requests: a later one searches them. */
    without?: string[];
  }[];
  /** With wait: the searches run before answering. */
  refreshed: { searchId: number; name: string; status: string; error: string | null }[];
  notRefreshed: { searchId: number; name: string; reason: string }[];
  /**
   * Those whose price was judged first, then the rest ("price not judged" in `why`); in each, your wants'
   * matches, then your saved searches, then targets met (design §10.1).
   */
  deals: DealCandidate[];
  /** eBay's asking prices for some of these are still being fetched: their scores may change. */
  pricesPending: boolean;
  /** Candidates that didn't fit under the limit. */
  more: number;
  /** The change-log cursor now saved for next time; whats_changed takes it too. */
  cursor: number;
  previousCursor: number;
}

const KIND_LABEL = {
  local_sold: "local sold",
  reported_sold: "reported sold",
  estimated: "estimated from asking prices",
} as const;

const money = (n: number) => `$${Math.round(n)}`;

/**
 * Whether something says what a listing is worth: comparable prices, or a target of yours that it meets.
 * Next to a search's other results alone, a cheap part looks like a bargain.
 */
const isJudged = (i: ResultItem) => i.typical !== null || i.targetMet;

interface Picked {
  item: ResultItem;
  why: string[];
  want: DealCandidate["want"];
  search: DealCandidate["search"];
}

/**
 * One item on two sites, or taken down and posted again, is one deal (sameItems), whichever searches found
 * its listings: the first picked, or the newest posting on its own site. `alsoOn`: the other sites it's on.
 */
function eachItemOnce(db: Database, candidates: Picked[]) {
  const ids = candidates.flatMap(({ item: i }) => [
    i.listingId,
    ...i.sameItem.map((s) => s.listingId),
  ]);
  const listings = getListings(db, [...new Set(ids)]);
  const same = sameItems(postedLocally(listings.values()));
  const among = new Set(candidates.map((p) => p.item.listingId));
  const kept = new Set<number>();
  const all = candidates.filter(({ item: i }) => {
    const mine = listings.get(i.listingId);
    const others = (same.get(i.listingId) ?? []).filter((x) => among.has(x));
    const postedSince = others.some((x) => {
      const l = listings.get(x);
      return !!l && !!mine && l.source === mine.source && l.first_seen_at > mine.last_seen_at;
    });
    if (postedSince || others.some((x) => kept.has(x))) return false;
    kept.add(i.listingId);
    return true;
  });
  const alsoOn = (i: ResultItem) =>
    [
      ...new Set((same.get(i.listingId) ?? []).map((x) => listings.get(x)?.source ?? i.source)),
    ].filter((source) => source !== i.source);
  return { all, alsoOn };
}

interface Target {
  searchId: number;
  name: string;
  lastRunAt: string | null;
  /** When a run last searched the sites with a pace of their own (pacing.ts), or "". */
  lastPacedAt: string;
}

/** What find_deals reads: every saved search and active want's, the least recently run first. */
function targets(env: Env, userId: number): Target[] {
  const paced = env.sources.filter((s) => s.pace).map((s) => s.name);
  return runAllTargets(env.db, userId)
    .map((searchId) => {
      const runs = listRuns(env.db, searchId);
      const last = latestRun(runs);
      const full = latestRun(runs.filter((r) => paced.every((p) => r.completeSources.includes(p))));
      return {
        searchId,
        name: getSearch(env.db, userId, searchId)?.name ?? `search ${searchId}`,
        lastRunAt: last?.finishedAt ?? last?.startedAt ?? null,
        lastPacedAt: full?.startedAt ?? "",
      };
    })
    .sort((a, b) => (a.lastRunAt ?? "").localeCompare(b.lastRunAt ?? ""));
}

type Refresh = Pick<FindDealsResult, "refreshing" | "refreshed" | "notRefreshed">;
/** With the runs still going behind the answer. */
type Started = Refresh & { going: Promise<unknown>[] };

/**
 * Start the stale searches' runs and don't wait for them. A site that's had its share of requests is
 * left out of the rest, and goes first to those that have gone without it longest.
 */
function startRefresh(env: Env, userId: number, stale: readonly Target[]): Started {
  const going: Promise<unknown>[] = [];
  const out: Refresh = { refreshing: [], refreshed: [], notRefreshed: [] };
  const turnOf = pacer(env);
  for (const t of stale.toSorted((a, b) => a.lastPacedAt.localeCompare(b.lastPacedAt))) {
    const { searchId, name, lastRunAt } = t;
    const turn = env.queue.busy(searchId) ? null : turnOf(userId, searchId);
    const without = turn?.full.map((s) => s.displayName) ?? [];
    if (without.length && !turn?.others) {
      out.notRefreshed.push({
        searchId,
        name,
        reason: `${without.join(" and ")} has had its share of requests for now; a later call or the schedule runs it, or searches → run if it matters`,
      });
      continue;
    }
    turn?.take();
    out.refreshing.push({ searchId, name, lastRunAt, ...(without.length ? { without } : {}) });
    const skip = turn?.full.map((s) => s.name) ?? [];
    const run = unmeasured(() =>
      env.queue.run({
        userId,
        searchId,
        trigger: "agent",
        background: true,
        ...(skip.length ? { skip } : {}),
      }),
    ).catch((err: unknown) =>
      env.log?.warn("refreshing a search behind find_deals failed", {
        searchId,
        error: String(err),
      }),
    );
    going.push(run);
  }
  return { ...out, going };
}

/** Run the stale searches, as many at once as the queue allows, until the time is up. */
async function waitForRefresh(
  env: Env,
  userId: number,
  stale: readonly Target[],
  budgetMs: number,
): Promise<Refresh> {
  const out: Refresh = { refreshing: [], refreshed: [], notRefreshed: [] };
  const started = performance.now();
  const todo = [...stale];
  const next = async (): Promise<void> => {
    const t = todo.shift();
    if (!t) return;
    const { searchId, name } = t;
    if (performance.now() - started > budgetMs) {
      out.notRefreshed.push({
        searchId,
        name,
        reason: "out of time this call; run it with searches → run if it matters",
      });
      return next();
    }
    try {
      const r = await runSearchNow(env, userId, searchId, "agent");
      out.refreshed.push({ searchId, name, status: r.status, error: r.error ?? null });
    } catch (err) {
      out.refreshed.push({
        searchId,
        name,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return next();
  };
  await part("waiting", () => Promise.all(Array.from({ length: MAX_CONCURRENT_RUNS }, next)));
  return out;
}

async function refreshStale(env: Env, userId: number, o: FindDealsOptions): Promise<Started> {
  const cutoff = env.now().getTime() - o.maxAgeHours * 3600_000;
  const stale = o.refresh
    ? targets(env, userId).filter((t) => t.lastRunAt === null || Date.parse(t.lastRunAt) < cutoff)
    : [];
  if (!o.wait) return startRefresh(env, userId, stale);
  return { ...(await waitForRefresh(env, userId, stale, o.budgetMs)), going: [] };
}

/**
 * "Did you find anything good for me?" (design §10.1): start refreshing what's stale (or wait for it),
 * and collect from the listings already found what's worth a look since the assistant last asked: new
 * or likely want matches, new and dropped listings, targets met, and the best listings the assistant
 * hasn't judged yet. Passed, gone, hidden, thumbs-downed and scam-flagged listings (flagged by you,
 * your assistant or Dealscope's own warnings) are left out, and
 * so are those pruned from the search. Moves the assistant's change-log cursor on.
 */
export async function findDeals(
  env: Env,
  userId: number,
  opts: Partial<FindDealsOptions> = {},
): Promise<FindDealsResult> {
  const o = { ...FIND_DEALS_DEFAULTS, ...opts };
  const { db } = env;
  const { going, ...runs } = await refreshStale(env, userId, o);
  // Expired eBay asking prices for the wants' products, so their listings are judged against an
  // estimate (design §8.2); refresh: false skips the runs, not this.
  const pricesPending = await waitForAsking(
    refreshAskingForWants(env, userId),
    o.wait ? null : ASKING_WAIT_MS,
  );
  const asOf = targets(env, userId)[0]?.lastRunAt ?? null;

  const now = env.now().toISOString();
  const weights = env.rankingWeights();
  const loading = loadingPrices(env);
  const { views } = dealViews(db, userId);
  await rankAhead(db, userId, views, now, weights, loading);
  const { activeWants, saved } = dealViews(db, userId);
  const previousCursor = Number(getAgentState(db, userId, CURSOR_KEY) ?? 0) || 0;
  const cursor = newestChangeId(db, userId);
  // What changed since the assistant last looked, per listing.
  const changed = new Map<number, Set<string>>();
  for (const c of listChanges(db, userId, { sinceId: previousCursor, limit: 5000 })) {
    // Releases before 4.1.0 logged changes of a cent.
    const small =
      (c.kind === "price_drop" || c.kind === "price_rise") &&
      priceChange(c.oldValue, c.newValue) === null;
    if (small) continue;
    const kinds = changed.get(c.listingId) ?? new Set<string>();
    kinds.add(c.kind);
    changed.set(c.listingId, kinds);
  }

  const seen = new Set<number>();
  const picked: Picked[] = [];
  // Past a group's first PER_GROUP: used only when the limit has room.
  const spill: Picked[] = [];
  const feedbackOf = (ids: number[]) => userFeedbackFor(db, userId, ids);
  const excluded = (i: ResultItem, fb: ReturnType<typeof feedbackOf>) => {
    const f = fb.get(i.listingId);
    const reasons = [...(f?.mine?.reasons ?? []), ...(f?.agent?.reasons ?? [])];
    return (
      i.gone ||
      i.hidden ||
      // Only in the search it was marked in: another one may still be for it.
      i.wrongProduct ||
      i.verdict === "passed" ||
      f?.mine?.vote === -1 ||
      f?.agent?.vote === -1 ||
      reasons.includes("scam") ||
      // Dealscope's own warnings, whatever the news: a price too good to be true, a counterfeit.
      i.possibleScam
    );
  };
  const whyOf = (i: ResultItem, reviewed: boolean, level: string | null) => {
    const kinds = changed.get(i.listingId) ?? new Set<string>();
    const why: string[] = [];
    if (kinds.has("want_match")) why.push(level === "likely" ? "new likely match" : "new match");
    if (kinds.has("new")) why.push("new");
    if (kinds.has("price_drop")) {
      const was = i.previousPrice;
      why.push(
        was !== null && i.price !== null && was > i.price
          ? `price dropped ${money(was - i.price)}`
          : "price dropped",
      );
    }
    if (kinds.has("back")) why.push("back on sale");
    if (kinds.has("target_met") && i.targetMet)
      why.push(`at or under your ${money(i.targetPrice ?? 0)} target`);
    if (level === "likely" && !why.some((w) => w.includes("likely")))
      why.push("likely match: check the details");
    if (!reviewed) why.push("not reviewed by you yet");
    if (!isJudged(i))
      why.push(
        i.pricesLoading
          ? "price not judged yet: eBay's prices for it are still loading"
          : "price not judged: no comparable prices for it yet",
      );
    return why;
  };
  const take = (
    items: ResultItem[],
    group: { want?: { id: number; name: string }; search?: { id: number; name: string } },
    keep: (i: ResultItem, reviewed: boolean) => boolean,
    cap: number,
  ) => {
    const fb = feedbackOf(items.map((i) => i.listingId));
    let n = 0;
    for (const i of items) {
      if (seen.has(i.listingId) || excluded(i, fb)) continue;
      const reviewed = !!fb.get(i.listingId)?.agent;
      if (!keep(i, reviewed)) continue;
      // A spilled listing can still be picked by a later group, within its first PER_GROUP.
      if (n < cap) seen.add(i.listingId);
      (n < cap ? picked : spill).push({
        item: i,
        why: whyOf(i, reviewed, i.level),
        want: group.want ? { ...group.want, level: i.level ?? "match" } : null,
        search: group.search ?? null,
      });
      n++;
    }
  };
  // News is what the change log says happened since the assistant last asked, so nothing repeats.
  const isNews = (i: ResultItem) => {
    const kinds = changed.get(i.listingId);
    return !!kinds && [...kinds].some((k) => k !== "price_rise" && k !== "gone");
  };

  // Your assistant reads every active want and saved search here: each counts as used (§5.3).
  markUsed(
    db,
    userId,
    {
      searchIds: saved.map((s) => s.id),
      wantIds: activeWants.map((w) => w.id),
    },
    now,
  );
  // 1. Wants: new or likely matches, drops and targets met, and matches the assistant hasn't judged.
  for (const w of activeWants) {
    const r = results(db, userId, { wantId: w.id, hidePassed: true }, now, weights, loading);
    take(
      r.items.filter((i) => i.level === "match" || i.level === "likely"),
      { want: { id: w.id, name: w.name } },
      (i, reviewed) => isNews(i) || !reviewed,
      PER_GROUP,
    );
  }
  // 2. Saved searches: new and dropped listings, targets met, and the best ones not judged yet.
  for (const s of saved) {
    const r = results(db, userId, { searchId: s.id, hidePassed: true }, now, weights, loading);
    const unreviewed = new Set(
      r.items
        .filter((i) => !i.gone && !i.hidden && !i.possibleScam)
        .slice(0, UNREVIEWED_PER_SEARCH)
        .map((i) => i.listingId),
    );
    take(
      r.items,
      { search: { id: s.id, name: s.name } },
      (i, reviewed) => isNews(i) || (!reviewed && unreviewed.has(i.listingId)),
      PER_GROUP,
    );
  }
  // 3. Your marked listings whose price just met your target.
  const marked = results(db, userId, {}, now, weights, loading).items.filter(
    (i) => i.targetMet && changed.get(i.listingId)?.has("target_met"),
  );
  take(marked, {}, () => true, PER_GROUP);

  const spilled = new Set<number>();
  const rest = spill.filter((p) => {
    const keep = !seen.has(p.item.listingId) && !spilled.has(p.item.listingId);
    spilled.add(p.item.listingId);
    return keep;
  });
  const { all, alsoOn } = eachItemOnce(db, [...picked, ...rest]);
  // What fits is chosen in the order above, so a want's match isn't dropped for an unknown price.
  const fits = all.slice(0, o.limit);
  const shown = [...fits.filter((p) => isJudged(p.item)), ...fits.filter((p) => !isJudged(p.item))];
  const more = all.length - shown.length;
  const listings = getListings(
    db,
    shown.map((p) => p.item.listingId),
  );
  const fb = feedbackOf(shown.map((p) => p.item.listingId));
  const siteName = (source: string) =>
    env.sources.find((s) => s.name === source)?.displayName ?? source;
  const prices = pricingData(db, now);
  const deals = shown.map(({ item: i, why, want, search }): DealCandidate => {
    const pricing = listingPricing(db, userId, i.listingId, now, prices);
    const range = pricing?.comparables?.range ?? null;
    const est = pricing?.comparables?.estimate ?? null;
    const comparable: DealCandidate["comparable"] = range
      ? {
          kind: KIND_LABEL[range.source],
          low: range.low,
          typical: range.typical,
          high: range.high,
          count: range.count,
          note: range.note,
        }
      : est
        ? {
            kind: KIND_LABEL.estimated,
            low: est.low,
            typical: est.value,
            high: est.high,
            count: est.count,
            note: est.basis,
          }
        : null;
    return {
      listingId: i.listingId,
      title: i.title,
      url: i.url,
      source: i.source,
      location: listings.get(i.listingId)?.location ?? i.location,
      price: i.price,
      score: Math.round(i.score),
      why: [...why, ...alsoOn(i).map((source) => `also on ${siteName(source)}`)],
      reasons: i.reasons.slice(0, 6),
      warnings: [...new Set([...i.warnings, ...(pricing?.scam ?? [])])],
      want,
      search,
      comparable,
      suggestedOffer: pricing?.offer ?? null,
      questions: pricing?.questions ?? [],
      reviewedByAgent: !!fb.get(i.listingId)?.agent,
    };
  });

  setAgentState(db, userId, CURSOR_KEY, String(cursor), now);
  keepWarm(env, userId, going);
  return { asOf, ...runs, deals, pricesPending, more, cursor, previousCursor };
}

// ------------------------------------------------------------------------------------- photos

/** Photos larger than this are skipped rather than sent (assistants commonly limit images to about 5 MB). */
export const MAX_PHOTO_BYTES = 3.5 * 1024 * 1024;
export const MAX_PHOTOS = 8;

export interface ListingPhotos {
  listingId: number;
  /** Every photo address known for the listing, in order. */
  total: number;
  images: { url: string; mimeType: string; data: string }[];
  skipped: { url: string; reason: string }[];
  note: string | null;
}

/**
 * A listing's photos as image data (design §10.5), through the photo cache: the fetched details'
 * photos, or only the thumbnail when its details haven't been fetched yet.
 */
export async function listingPhotos(
  env: Env,
  listingId: number,
  opts: { max: number; offset: number },
): Promise<ListingPhotos> {
  const listing = getListings(env.db, [listingId]).get(listingId);
  if (!listing) throw new ServiceError(`No such listing ${listingId}.`, "not_found");
  if (!env.images) throw new ServiceError("Photos aren't available on this server.", "conflict");
  const details = getDetails(env.db, listingId);
  const all = details?.photos.length
    ? details.photos
    : listing.image_url
      ? [listing.image_url]
      : [];
  // Only some sites can be asked for a listing's details: elsewhere the thumbnail is all there is.
  const source = env.sources.find((s) => s.name === listing.source);
  const canFetch = source?.capabilities.has("details");
  const note =
    details && source?.detailsLimit
      ? source.detailsLimit
      : !details
        ? canFetch
          ? "Only the thumbnail: fetch the description and every photo with listings → details first."
          : `Only the thumbnail: ${listing.source} listings' details can't be fetched, so open the listing on its site for more photos.`
        : all.length === 0
          ? "This listing has no photos."
          : null;
  const images: ListingPhotos["images"] = [];
  const skipped: ListingPhotos["skipped"] = [];
  for (const url of all.slice(opts.offset, opts.offset + Math.min(opts.max, MAX_PHOTOS))) {
    try {
      const img = await env.images.get(url);
      const file = Bun.file(img.path);
      if (file.size > MAX_PHOTO_BYTES) {
        skipped.push({ url, reason: `larger than ${MAX_PHOTO_BYTES / 1024 / 1024} MB` });
        continue;
      }
      const data = Buffer.from(await file.arrayBuffer()).toString("base64");
      images.push({ url, mimeType: img.contentType, data });
    } catch (err) {
      skipped.push({ url, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { listingId, total: all.length, images, skipped, note };
}
