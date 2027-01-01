// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived states (design §5.2): pure functions over runs, search links, price history and
// availability checks. Order comes from run seq (within a search) and run id (across searches),
// never timestamps: two runs in the same second would make timestamps unreliable.

export type RunStatus = "running" | "ok" | "partial" | "failed";

export interface DerivedRun {
  id: number;
  seq: number;
  status: RunStatus;
  /** Sources that finished every page without an error in this run. */
  completeSources: readonly string[];
}

/**
 * One row of a listing's price history (design §5.1): written when it's first seen and whenever its
 * price or shipping changes, by the run that saw it.
 */
export interface PricePoint {
  runId: number;
  listingId: number;
  price: number | null;
  /** Shipping cost when the site gave one: 0 is free, null unknown. */
  shipping?: number | null;
}

/** A search's link to a listing: the first and last of its runs (by seq) that saw it. */
export interface SearchSpan {
  listingId: number;
  firstSeq: number;
  lastSeq: number;
}

export interface DerivedCheck {
  id: number;
  listingId: number;
  result: "live" | "gone" | "unknown";
  /** The newest run id when the check was recorded; a sighting in a later run comes after it. */
  afterRunId: number | null;
}

export function isCompleted(status: RunStatus): boolean {
  return status === "ok" || status === "partial";
}

/** The run with the highest seq that finished ok or partial. */
export function latestRun<R extends { seq: number; status: RunStatus }>(
  runs: readonly R[],
): R | null {
  let best: R | null = null;
  for (const r of runs) {
    if (isCompleted(r.status) && (best === null || r.seq > best.seq)) best = r;
  }
  return best;
}

/**
 * Gone: the newest conclusive check (live or gone) says gone, and no run has seen the listing since
 * (`lastRunId`: the newest run that saw it, from any search). An unknown result (a failed or
 * inconclusive check) carries no information either way.
 */
export function isGone(checks: readonly DerivedCheck[], lastRunId: number | null): boolean {
  let newest: DerivedCheck | null = null;
  for (const c of checks) {
    if (c.result !== "unknown" && (newest === null || c.id > newest.id)) newest = c;
  }
  if (newest?.result !== "gone") return false;
  const after = newest.afterRunId ?? Number.NEGATIVE_INFINITY;
  return lastRunId === null || lastRunId <= after;
}

export interface SearchListingState {
  listingId: number;
  /** First observed in this search in its latest run. */
  new: boolean;
  /** Observed in the latest run. */
  seen: boolean;
  /** Observed earlier, not in the latest run, its source did search, and not confirmed gone. */
  missing: boolean;
  gone: boolean;
  /** Not in the latest run because its source didn't complete there: absence says nothing. */
  unchecked: boolean;
  firstSeq: number;
  lastSeq: number;
}

/** States for every listing a search links to, relative to its latest run. */
export function searchListingStates(input: {
  runs: readonly DerivedRun[];
  /** This search's links. */
  spans: readonly SearchSpan[];
  sourceOf: (listingId: number) => string;
  isGone: (listingId: number) => boolean;
}): SearchListingState[] {
  const latest = latestRun(input.runs);
  if (!latest) return [];
  const complete = new Set(latest.completeSources);
  const out: SearchListingState[] = [];
  for (const { listingId, firstSeq: first, lastSeq: last } of input.spans) {
    const seen = last === latest.seq;
    const gone = input.isGone(listingId);
    const unchecked = !seen && !complete.has(input.sourceOf(listingId));
    out.push({
      listingId,
      new: first === latest.seq,
      seen,
      missing: !seen && !unchecked && !gone,
      gone,
      unchecked,
      firstSeq: first,
      lastSeq: last,
    });
  }
  return out.sort((a, b) => a.listingId - b.listingId);
}

export interface PriceState {
  /** The newest price, from any search. */
  current: number | null;
  /** The first known price. */
  first: number | null;
  /** The price the given run recorded; undefined when the price didn't change in that run. */
  inRun: number | null | undefined;
  /** The price before the given run's, from any search. */
  previous: number | null;
  droppedThisRun: boolean;
  dropOverall: boolean;
}

/** Price facts for one listing, from its price history across all searches. */
export function priceState(history: readonly PricePoint[], runId?: number): PriceState {
  const sorted = [...history].sort((a, b) => a.runId - b.runId);
  const current = sorted.at(-1)?.price ?? null;
  const first = sorted.find((o) => o.price !== null)?.price ?? null;
  let inRun: number | null | undefined;
  let previous: number | null = null;
  if (runId !== undefined) {
    const i = sorted.findIndex((o) => o.runId === runId);
    if (i >= 0) {
      inRun = sorted[i]?.price ?? null;
      previous = i > 0 ? (sorted[i - 1]?.price ?? null) : null;
    }
  }
  return {
    current,
    first,
    inRun,
    previous,
    droppedThisRun: priceChange(previous, inRun ?? null) === "price_drop",
    dropOverall: priceChange(first, current) === "price_drop",
  };
}

/** A change under $1, or under 1%, says nothing: sellers' tools move prices by a cent. */
const MIN_CHANGE = 1;
const MIN_CHANGE_SHARE = 0.01;

/** Whether a price went down or up by enough to mention. */
export function priceChange(
  previous: number | null | undefined,
  next: number | null | undefined,
): "price_drop" | "price_rise" | null {
  if (previous == null || next == null) return null;
  const by = Math.round(Math.abs(next - previous) * 100) / 100;
  if (by < MIN_CHANGE || by < previous * MIN_CHANGE_SHARE) return null;
  return next < previous ? "price_drop" : "price_rise";
}

export function targetMet(target: number | null | undefined, current: number | null): boolean {
  return target != null && current !== null && current <= target;
}

/** The price moved from above the target (or unknown) to at or below it. */
export function crossedTarget(
  target: number | null | undefined,
  previous: number | null | undefined,
  next: number | null,
): boolean {
  return targetMet(target, next) && !targetMet(target, previous ?? null);
}
