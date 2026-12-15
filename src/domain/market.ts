// SPDX-License-Identifier: AGPL-3.0-or-later
// Market knowledge (design §7.9): what people report about prices, supply and timing, and what
// they know about products. Pure rules over already-loaded observations and notes.
import { ageWeight } from "./estimate.ts";
import { findPhrase, titleTokens } from "./normalize.ts";

export type ObservationKind =
  | "sold"
  | "offer_accepted"
  | "retail"
  | "asking_elsewhere"
  | "trade_in"
  | "bound"
  | "velocity"
  | "supply"
  | "event"
  | "regional";

export type NoteKind = "valid_combo" | "identify" | "issue" | "value_factor" | "scam_pattern";
export type Visibility = "shared" | "private";

export interface MarketObservation {
  id: number;
  reportedBy: number;
  kind: ObservationKind;
  modelId: number | null;
  scope: string | null;
  constraints: Record<string, string>;
  listingId: number | null;
  /** The price: a sale, retail, the accepted price of an offer, a trade-in value. */
  price: number | null;
  /** A reported low (bound), or the low end of a sold range. */
  priceLow: number | null;
  /** A reported high (bound), the asking price behind an accepted offer, or a velocity ceiling. */
  priceHigh: number | null;
  /** Sales it stands for ("14 sold"). */
  count: number | null;
  condition: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  expiresAt: string | null;
  sourceLabel: string | null;
  evidence: string | null;
  confidence: number;
  visibility: Visibility;
  createdAt: string;
  retiredAt: string | null;
}

export interface ModelNote {
  id: number;
  reportedBy: number;
  modelId: number;
  scope: string | null;
  kind: NoteKind;
  body: string;
  structured: unknown;
  sourceLabel: string | null;
  evidence: string | null;
  confidence: number;
  visibility: Visibility;
  createdAt: string;
  retiredAt: string | null;
}

const DAY = 86_400_000;

export function visibleTo(
  item: { visibility: Visibility; reportedBy: number },
  userId: number,
): boolean {
  return item.visibility === "shared" || item.reportedBy === userId;
}

/** Days since the observation was true: the end of its period, else when it was reported. */
export function observationAge(o: MarketObservation, now: string): number {
  return Math.max(0, (Date.parse(now) - Date.parse(o.periodEnd ?? o.createdAt)) / DAY);
}

/** Not retired, not past its window, and not stale. */
export function isLive(o: MarketObservation, now: string): boolean {
  if (o.retiredAt) return false;
  if (o.expiresAt && Date.parse(o.expiresAt) <= Date.parse(now)) return false;
  return ageWeight(observationAge(o, now)) > 0;
}

export interface MarketBounds {
  retail?: number;
  tradeIn?: number;
  low?: number;
  high?: number;
}

/** The newest live retail and trade-in prices, the lowest reported low and the highest high. */
export function boundsFrom(observations: readonly MarketObservation[], now: string): MarketBounds {
  const live = observations.filter((o) => isLive(o, now));
  const newest = (kind: ObservationKind) =>
    live
      .filter((o) => o.kind === kind && o.price !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.price ?? undefined;
  const lows = live
    .filter((o) => o.kind === "bound" && o.priceLow !== null)
    .map((o) => o.priceLow as number);
  const highs = live
    .filter((o) => o.kind === "bound" && o.priceHigh !== null)
    .map((o) => o.priceHigh as number);
  const out: MarketBounds = {};
  const retail = newest("retail");
  const tradeIn = newest("trade_in");
  if (retail !== undefined) out.retail = retail;
  if (tradeIn !== undefined) out.tradeIn = tradeIn;
  if (lows.length) out.low = Math.min(...lows);
  if (highs.length) out.high = Math.max(...highs);
  return out;
}

const textOf = (o: MarketObservation) => o.evidence ?? o.sourceLabel ?? o.kind;

/** Advice from live event, supply and regional observations (design §7.9 group 2). */
export function timingAdvice(observations: readonly MarketObservation[], now: string): string[] {
  const out: string[] = [];
  for (const o of observations) {
    if (!isLive(o, now)) continue;
    if (o.kind === "event") out.push(`prices may drop soon: ${textOf(o)}`);
    else if (o.kind === "supply") out.push(`plenty of supply: ${textOf(o)}`);
    else if (o.kind === "regional") out.push(`try a wider area: ${textOf(o)}`);
  }
  return out;
}

/** "Priced to go" when the price is under a reported fast-selling price. */
export function pricedToGo(
  price: number | null,
  observations: readonly MarketObservation[],
  now: string,
): string | null {
  if (price === null) return null;
  const v = observations.find(
    (o) => o.kind === "velocity" && isLive(o, now) && o.priceHigh !== null && price <= o.priceHigh,
  );
  return v ? `priced to go (${textOf(v)})` : null;
}

interface ValidCombo {
  axis: string;
  excluded: string;
  when?: Record<string, string>;
}

function asCombo(s: unknown): ValidCombo | null {
  if (!s || typeof s !== "object") return null;
  const o = s as Record<string, unknown>;
  if (typeof o.axis !== "string" || typeof o.excluded !== "string") return null;
  const when =
    o.when && typeof o.when === "object"
      ? Object.fromEntries(
          Object.entries(o.when as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        )
      : undefined;
  return { axis: o.axis, excluded: o.excluded, ...(when ? { when } : {}) };
}

const same = (a: string, b: string) => titleTokens(a).join(" ") === titleTokens(b).join(" ");

/** Axis values a valid_combo note says can't go together (design §7.9 group 3). */
export function impossibleCombos(
  axes: Record<string, string>,
  notes: readonly ModelNote[],
): string[] {
  const out: string[] = [];
  for (const n of notes) {
    if (n.kind !== "valid_combo" || n.retiredAt) continue;
    const c = asCombo(n.structured);
    const value = c ? axes[c.axis] : undefined;
    if (!c || value === undefined || !same(value, c.excluded)) continue;
    const when = Object.entries(c.when ?? {});
    if (when.every(([a, v]) => axes[a] !== undefined && same(axes[a] as string, v))) {
      out.push(`impossible combination: ${n.body}`);
    }
  }
  return out;
}

/** Questions to ask the seller, from issue notes. */
export function sellerQuestions(notes: readonly ModelNote[]): string[] {
  return notes
    .filter((n) => n.kind === "issue" && !n.retiredAt)
    .map((n) => {
      const q = (n.structured as { question?: unknown } | null)?.question;
      return typeof q === "string" && q.trim() ? q.trim() : `Ask about: ${n.body}`;
    });
}

/**
 * Warnings from scam_pattern notes. A note's structured part says what to match: a price below,
 * marketplaces, words in the title. Every criterion given must match; a note with none matches
 * nothing (a vague note stays a note).
 */
export function scamWarnings(
  listing: { title: string; price: number | null; source: string },
  notes: readonly ModelNote[],
): string[] {
  const out: string[] = [];
  const tokens = titleTokens(listing.title);
  for (const n of notes) {
    if (n.kind !== "scam_pattern" || n.retiredAt) continue;
    const s = (n.structured ?? {}) as { price_below?: unknown; sources?: unknown; words?: unknown };
    const checks: boolean[] = [];
    if (typeof s.price_below === "number")
      checks.push(listing.price !== null && listing.price < s.price_below);
    if (Array.isArray(s.sources)) checks.push(s.sources.includes(listing.source));
    if (Array.isArray(s.words)) {
      checks.push(
        s.words.some((w) => typeof w === "string" && findPhrase(tokens, titleTokens(w)) !== null),
      );
    }
    if (checks.length && checks.every(Boolean))
      out.push(`matches a reported scam pattern: ${n.body}`);
  }
  return out;
}
