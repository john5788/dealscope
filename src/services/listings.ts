// SPDX-License-Identifier: AGPL-3.0-or-later
// One listing as one user sees it (get_listing, design §9.2): history, checks, details, your marks
// and notes, the classification with claims and disputes, condition signals, feedback with friend
// warnings, want matches, pricing and the score. Plus the per-user writes on listings: marks,
// hides and notes, each with what undo needs.
import type { Database } from "bun:sqlite";
import { getModel, loadCatalog } from "../db/repo/catalog.ts";
import { factualReasonsFor, getFeedback } from "../db/repo/feedback.ts";
import {
  checkHistory,
  currentPrice,
  getDetails,
  getListings,
  listingGone,
  listingPrices,
  priceHistory,
  putDetails,
  rawJsonFor,
} from "../db/repo/listings.ts";
import { getStoredMark, restoreMark, type StoredMark, setMark } from "../db/repo/marks.ts";
import { getNoteRow, insertNote, listNotes, type NoteRow } from "../db/repo/notes.ts";
import {
  type Actor,
  hideInSearch,
  markWrongInSearch,
  unhideInSearch,
  unmarkWrongInSearch,
} from "../db/repo/searches.ts";
import { type Buying, buyingOf } from "../domain/buying.ts";
import type { ClaimFact } from "../domain/claims.ts";
import { priceState } from "../domain/derive.ts";
import { friendWarnings, warningTexts } from "../domain/feedback.ts";
import type { RankingWeights } from "../domain/ranking.ts";
import { classifyListings } from "./classification.ts";
import { type ListingPricing, listingPricing } from "./comps.ts";
import { distancesFor } from "./distance.ts";
import type { Env } from "./env.ts";
import { viewsFor } from "./listing-facts.ts";
import { scoreListings } from "./ranking.ts";
import { ServiceError } from "./service-error.ts";
import { markUsed, wantLevelsForListing } from "./wants.ts";

export interface ClaimView {
  id: number;
  value: string;
  source: ClaimFact["source"];
  /** Yours (or your assistant's for you); other people's claims show without who made them. */
  mine: boolean;
  evidence: string | null;
  confidence: number;
}

export interface ListingView {
  listing: {
    id: number;
    source: string;
    sourceListingId: string;
    url: string;
    title: string;
    imageUrl: string | null;
    location: string | null;
    /** Local sites: miles to its place, from your search or home; null when unknown or shipped. */
    distanceMiles: number | null;
    /** A local site's listing whose place can't be found. */
    distanceUnknown: boolean;
    condition: string | null;
    seller: string | null;
    firstSeenAt: string;
    lastSeenAt: string;
  };
  price: {
    current: number | null;
    /** Shipping cost when the site gave one: 0 is free, null unknown (or local pickup). */
    shipping: number | null;
    first: number | null;
    dropOverall: boolean;
    history: { runId: number; price: number | null; at: string }[];
  };
  /** eBay only: auction (bids, end), Buy It Now, Best Offer. An auction's price is its bid. */
  buying: Buying | null;
  /** The comparable price it was judged against, when there was one. */
  typical: { price: number; label: string } | null;
  availability: {
    gone: boolean;
    checks: { checkedAt: string; result: string; method: string; detail: string | null }[];
  };
  details: {
    description: string | null;
    photos: string[];
    postedAt: string | null;
    fetchedAt: string;
  } | null;
  classification: {
    modelId: number | null;
    modelName: string | null;
    /** When the product isn't clear: the products it could be. */
    candidates: { id: number; name: string }[];
    /** Its product line, when known. */
    line: { key: string; name: string } | null;
    disputed: string[];
    flags: string[];
    attributes: Record<
      string,
      { value: string | null; disputed: boolean; from: string | null; claims: ClaimView[] }
    >;
  };
  signals: string[];
  mark: {
    verdict: string | null;
    targetPrice: number | null;
    /** The price when you marked it "too much"; null when you haven't. */
    priceAtTooMuch: number | null;
    tooMuchAt: string | null;
  } | null;
  notes: { id: number; author: Actor; topic: string; body: string; createdAt: string }[];
  feedback: {
    yours: FeedbackView | null;
    agent: FeedbackView | null;
    friendWarnings: Record<string, number>;
    warnings: string[];
  };
  wantMatches: { wantId: number; name: string; level: string; reasons: string[] }[];
  pricing: ListingPricing | null;
  score: { value: number; base: number; reasons: string[]; warnings: string[] };
}

export interface FeedbackView {
  vote: 1 | -1 | null;
  reasons: string[];
  note: string | null;
  priceAtFeedback: number | null;
  updatedAt: string;
}

function requireListing(db: Database, listingId: number) {
  const l = getListings(db, [listingId]).get(listingId);
  if (!l) throw new ServiceError("No such listing.", "not_found");
  return l;
}

const feedbackView = (f: ReturnType<typeof getFeedback>): FeedbackView | null =>
  f
    ? {
        vote: f.vote,
        reasons: f.reasons,
        note: f.note,
        priceAtFeedback: f.priceAtFeedback,
        updatedAt: f.updatedAt,
      }
    : null;

export function getListingView(
  db: Database,
  userId: number,
  listingId: number,
  now: string,
  weights?: RankingWeights,
): ListingView {
  const l = requireListing(db, listingId);
  const catalog = loadCatalog(db);
  const view = viewsFor(db, userId, [listingId], catalog).get(listingId);
  const p = priceState(listingPrices(db, listingId), undefined);
  const distance = distancesFor(db, userId, new Map([[l.id, l]])).get(l.id);
  const mark = getStoredMark(db, userId, listingId);
  const warnings = friendWarnings(factualReasonsFor(db, [listingId]).get(listingId) ?? [], userId);
  const score = scoreListings(db, userId, [listingId], {
    query: null,
    now,
    ...(weights ? { weights } : {}),
  }).get(listingId);
  const attributes: ListingView["classification"]["attributes"] = {};
  for (const [attr, a] of Object.entries(view?.attributes ?? {})) {
    attributes[attr] = {
      value: a.value,
      disputed: a.disputed,
      from: a.from,
      claims: a.claims.map((c) => ({
        id: c.id,
        value: c.value,
        source: c.source,
        mine: c.userId === userId,
        evidence: c.evidence,
        confidence: c.confidence,
      })),
    };
  }
  const modelId = view?.modelId ?? null;
  return {
    listing: {
      id: l.id,
      source: l.source,
      sourceListingId: l.source_listing_id,
      url: l.url,
      title: l.title,
      imageUrl: l.image_url,
      location: l.location,
      distanceMiles: distance?.miles ?? null,
      distanceUnknown: distance?.unknown ?? false,
      condition: l.condition,
      seller: l.source === "ebay" ? null : l.seller,
      firstSeenAt: l.first_seen_at,
      lastSeenAt: l.last_seen_at,
    },
    price: {
      current: p.current,
      shipping: l.shipping,
      first: p.first,
      dropOverall: p.dropOverall,
      history: priceHistory(db, listingId),
    },
    buying: buyingOf(l.source, rawJsonFor(db, [listingId]).get(listingId)),
    typical: score?.typical ?? null,
    availability: {
      gone: listingGone(db, listingId, now),
      checks: checkHistory(db, listingId),
    },
    details: getDetails(db, listingId),
    classification: {
      modelId,
      modelName: modelId === null ? null : (getModel(db, modelId)?.displayName ?? null),
      candidates: (view?.candidates ?? []).map((id) => ({
        id,
        name: catalog.models.find((m) => m.id === id)?.displayName ?? `Product ${id}`,
      })),
      line: view?.line
        ? (catalog.models.find((m) => m.line?.key === view.line)?.line ?? null)
        : null,
      disputed: view?.disputed ?? [],
      flags: view?.flags ?? [],
      attributes,
    },
    signals: view?.signals ?? [],
    mark: mark
      ? {
          verdict: mark.verdict,
          targetPrice: mark.targetPrice,
          priceAtTooMuch: mark.priceAtTooMuch,
          tooMuchAt: mark.tooMuchAt,
        }
      : null,
    notes: listNotes(db, userId, listingId).map((n) => ({
      id: n.id,
      author: n.author,
      topic: n.topic,
      body: n.body,
      createdAt: n.createdAt,
    })),
    feedback: {
      yours: feedbackView(getFeedback(db, userId, listingId, "user")),
      agent: feedbackView(getFeedback(db, userId, listingId, "agent")),
      friendWarnings: warnings,
      warnings: warningTexts(warnings),
    },
    wantMatches: wantLevelsForListing(db, userId, listingId),
    pricing: listingPricing(db, userId, listingId, now),
    score: {
      value: score?.value ?? 0,
      base: score?.base ?? 0,
      reasons: score?.reasons ?? [],
      warnings: score?.warnings ?? [],
    },
  };
}

/** Details are refetched when older than this. */
export const DETAILS_MAX_AGE_HOURS = 24;

/**
 * A listing's details (description, photos), fetched from its source when missing or stale
 * (get_listing_details). A fetch that fails keeps what was there and says why.
 */
export async function fetchListingDetails(
  env: Env,
  listingId: number,
  opts: { refresh?: boolean } = {},
): Promise<{
  details: ListingView["details"];
  fetched: boolean;
  error: string | null;
  /** What this site's details never include. */
  note: string | null;
}> {
  const l = requireListing(env.db, listingId);
  const note = env.sources.find((s) => s.name === l.source)?.detailsLimit ?? null;
  const r = await fetchFromSource(env, l, opts);
  return { ...r, note };
}

async function fetchFromSource(
  env: Env,
  l: ReturnType<typeof requireListing>,
  opts: { refresh?: boolean },
): Promise<{ details: ListingView["details"]; fetched: boolean; error: string | null }> {
  const listingId = l.id;
  const have = getDetails(env.db, listingId);
  const now = env.now();
  const fresh =
    have && now.getTime() - Date.parse(have.fetchedAt) < DETAILS_MAX_AGE_HOURS * 3600_000;
  if (fresh && !opts.refresh) return { details: have, fetched: false, error: null };
  const source = env.sources.find((s) => s.name === l.source);
  if (!source?.details || !env.ownerLimits()[source.name].enabled) {
    return { details: have, fetched: false, error: `${l.source} can't fetch listing details` };
  }
  const ctx = env.contextFor(source.name);
  const ready = source.configured(ctx.env);
  if (!ready.ok) return { details: have, fetched: false, error: ready.reason ?? "not set up" };
  try {
    const d = await source.details(
      { sourceListingId: l.source_listing_id, url: l.url, title: l.title },
      ctx,
    );
    if (!d) return { details: have, fetched: false, error: "the listing page had no details" };
    const at = now.toISOString();
    env.db.transaction(() => {
      putDetails(
        env.db,
        listingId,
        { description: d.description, photos: d.photos, postedAt: d.postedAt },
        at,
      );
      // The description often settles the product (a part number, a size) the title left open.
      classifyListings(env.db, [listingId], at);
    })();
    return { details: getDetails(env.db, listingId), fetched: true, error: null };
  } catch (err) {
    return {
      details: have,
      fetched: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// --------------------------------------------------------------------------------------- marks

export interface MarkInput {
  verdict?: "saved" | "passed" | "bought" | null;
  targetPrice?: number | null;
  /** True: "too much" at today's price. False: clear it. */
  tooMuch?: boolean;
}

/** Set or clear your verdict, target or "too much"; returns the mark before and after. */
export function markListing(
  db: Database,
  userId: number,
  listingId: number,
  m: MarkInput,
  by: Actor,
  at: string,
): { before: StoredMark | null; after: StoredMark | null } {
  requireListing(db, listingId);
  if (m.verdict === undefined && m.targetPrice === undefined && m.tooMuch === undefined) {
    throw new ServiceError("Give a verdict, a target price, or tooMuch.");
  }
  const before = getStoredMark(db, userId, listingId);
  const price = currentPrice(db, listingId);
  setMark(db, userId, listingId, {
    ...(m.verdict !== undefined ? { verdict: m.verdict } : {}),
    ...(m.targetPrice !== undefined ? { targetPrice: m.targetPrice } : {}),
    ...(m.tooMuch !== undefined ? { tooMuch: m.tooMuch ? { price } : null } : {}),
    by,
    at,
  });
  return { before, after: getStoredMark(db, userId, listingId) };
}

export function putMarkBack(
  db: Database,
  userId: number,
  listingId: number,
  mark: StoredMark | null,
): void {
  restoreMark(db, userId, listingId, mark);
}

export function getMarkRow(db: Database, userId: number, listingId: number): StoredMark | null {
  return getStoredMark(db, userId, listingId);
}

// --------------------------------------------------------------------------------------- hides

export function hideListings(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
  by: Actor,
  at: string,
): number[] {
  markUsed(db, userId, { searchIds: [searchId] }, at);
  return hideInSearch(db, userId, searchId, listingIds, by, at);
}

export function unhideListings(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
): number[] {
  return unhideInSearch(db, userId, searchId, listingIds);
}

/** "Wrong product for this search": the listings sink in this search and nowhere else. */
export function markWrongProduct(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
  by: Actor,
  at: string,
): number[] {
  markUsed(db, userId, { searchIds: [searchId] }, at);
  return markWrongInSearch(db, userId, searchId, listingIds, by, at);
}

export function unmarkWrongProduct(
  db: Database,
  userId: number,
  searchId: number,
  listingIds: readonly number[],
): number[] {
  return unmarkWrongInSearch(db, userId, searchId, listingIds);
}

// --------------------------------------------------------------------------------------- notes

export function getNote(db: Database, userId: number, noteId: number): NoteRow | null {
  return getNoteRow(db, userId, noteId);
}

/** Put a deleted note back, under its old id (undo). */
export function restoreNote(db: Database, note: NoteRow): void {
  const id = insertNote(db, { ...note });
  db.run("UPDATE notes SET id = ? WHERE id = ?", [note.id, id]);
}
