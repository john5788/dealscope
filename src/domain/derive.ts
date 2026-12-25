// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived states (design §5.2): pure functions over runs, observations and availability checks.
// Order comes from run seq (within a search) and run id (across searches), never timestamps:
// two runs in the same second would make timestamps unreliable.

export type RunStatus = "running" | "ok" | "partial" | "failed";

export interface DerivedRun {
  id: number;
  seq: number;
  status: RunStatus;
  /** Sources that finished every page without an error in this run. */
  completeSources: readonly string[];
}

export interface DerivedObservation {
  runId: number;
  listingId: number;
  price: number | null;
  /** Shipping cost when the site gave one: 0 is free, null unknown. */
  shipping?: number | null;
}

export interface DerivedCheck {
  id: number;
  listingId: number;
  result: "live" | "gone" | "unknown";
  /** The newest run id when the check was recorded; observations from later runs come after it. */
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
 * Gone: the newest conclusive check (live or gone) says gone, and no observation came after it.
 * An unknown result (a failed or inconclusive check) carries no information either way.
 */
export function isGone(
  checks: readonly DerivedCheck[],
  observations: readonly DerivedObservation[],
): boolean {
  let newest: DerivedCheck | null = null;
  for (const c of checks) {
    if (c.result !== "unknown" && (newest === null || c.id > newest.id)) newest = c;
  }
  if (newest?.result !== "gone") return false;
  const after = newest.afterRunId ?? Number.NEGATIVE_INFINITY;
  return !observations.some((o) => o.runId > after);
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

/** States for every listing a search has observed, relative to its latest run. */
export function searchListingStates(input: {
  runs: readonly DerivedRun[];
  /** This search's observations. */
  observations: readonly DerivedObservation[];
  sourceOf: (listingId: number) => string;
  isGone: (listingId: number) => boolean;
}): SearchListingState[] {
  const latest = latestRun(input.runs);
  if (!latest) return [];
  const seqOf = new Map<number, number>();
  for (const r of input.runs) if (isCompleted(r.status)) seqOf.set(r.id, r.seq);

  const span = new Map<number, { first: number; last: number }>();
  for (const o of input.observations) {
    const seq = seqOf.get(o.runId);
    if (seq === undefined) continue;
    const s = span.get(o.listingId);
    if (!s) span.set(o.listingId, { first: seq, last: seq });
    else {
      s.first = Math.min(s.first, seq);
      s.last = Math.max(s.last, seq);
    }
  }

  const complete = new Set(latest.completeSources);
  const out: SearchListingState[] = [];
  for (const [listingId, { first, last }] of span) {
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
  /** The price in the newest observation, from any search. */
  current: number | null;
  /** The first known price. */
  first: number | null;
  /** The price in the given run; undefined when the listing wasn't observed there. */
  inRun: number | null | undefined;
  /** The price in the observation just before the given run's, from any search. */
  previous: number | null;
  droppedThisRun: boolean;
  dropOverall: boolean;
}

/** Price facts for one listing, from its observations in finished runs across all searches. */
export function priceState(
  observations: readonly DerivedObservation[],
  runId?: number,
): PriceState {
  const sorted = [...observations].sort((a, b) => a.runId - b.runId);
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
    dropOverall: current !== null && first !== null && current < first,
  };
}

export function priceChange(
  previous: number | null | undefined,
  next: number | null | undefined,
): "price_drop" | "price_rise" | null {
  if (previous == null || next == null || previous === next) return null;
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
