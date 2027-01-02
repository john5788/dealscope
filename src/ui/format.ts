// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure formatting and labelling for the views: prices, ages, badges, tags, sort cycling. No DOM,
// so these are tested on their own.
import { priceChange } from "../domain/derive.ts";
import type { OpOutput } from "./api.ts";

export type ResultItem = OpOutput<"get_results">["items"][number];
export type ResultSort = "score" | "price_asc" | "price_desc" | "biggest_drop";

export function money(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const whole = Number.isInteger(n);
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })}`;
}

/** "just now", "5 min ago", "3 h ago", "4 d ago". */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, (now - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** A time ahead: "in 5 min", "in 3 h", "in 2 d"; "now" once it has passed. */
export function until(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = (t - now) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `in ${Math.floor(s / 60)} min`;
  if (s < 48 * 3600) return `in ${Math.floor(s / 3600)} h`;
  return `in ${Math.floor(s / 86400)} d`;
}

/** The note for a schedule that won't run because the instance's scheduler is off. */
export const SCHEDULER_OFF = "scheduler off";

/**
 * A schedule with its next run: "Every 6 h, next in 3 h". `nextRunAt` "off": the thing would be
 * scheduled, but the instance's scheduler is off.
 */
export function scheduleWithNext(
  minutes: number | null | undefined,
  nextRunAt: string | null | undefined,
  now = Date.now(),
): string {
  const label = scheduleLabel(minutes);
  if (minutes && nextRunAt === "off") return `${label} (${SCHEDULER_OFF})`;
  if (!minutes || !nextRunAt) return label;
  const when = until(nextRunAt, now);
  return when === "now" ? `${label}, due now` : `${label}, next ${when}`;
}

/** A listing's age for the eBay section: "3 h", "12 d". */
export function age(iso: string | null | undefined, now = Date.now()): string {
  const a = ago(iso, now);
  return a === "just now" ? "new" : a.replace(/ ago$/, "");
}

export function scheduleLabel(minutes: number | null | undefined): string {
  if (!minutes) return "Manual";
  if (minutes % 60 === 0) return `Every ${minutes / 60} h`;
  return `Every ${minutes} min`;
}

/** The schedule choices offered: manual, or every N hours (design §13). */
export const SCHEDULES: { value: string; label: string }[] = [
  { value: "", label: "Manual" },
  ...[1, 2, 4, 6, 12, 24, 48, 168].map((h) => ({
    value: String(h * 60),
    label: h === 168 ? "Every week" : `Every ${h} h`,
  })),
];

const SOURCE_NAMES: Record<string, string> = {
  facebook: "Facebook",
  craigslist: "Craigslist",
  offerup: "OfferUp",
  ebay: "eBay",
};
export const sourceLabel = (name: string): string => SOURCE_NAMES[name] ?? name;

export interface Badge {
  text: string;
  kind:
    | "new"
    | "gone"
    | "missing"
    | "same"
    | "up"
    | "drop"
    | "toomuch"
    | "target"
    | "warn"
    | "auction"
    | "buying";
  title?: string;
}

/** An auction's time left: "ends in 40 min", "ends in 5h", "ends in 3d", or "ended". */
export function endsIn(iso: string | null | undefined, now = Date.now()): string | null {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return null;
  const min = Math.round((t - now) / 60_000);
  if (min <= 0) return "ended";
  if (min < 60) return `ends in ${min} min`;
  const hours = Math.round(min / 60);
  return hours < 48 ? `ends in ${hours}h` : `ends in ${Math.round(hours / 24)}d`;
}

/** Why a gone listing is gone: its own end passed, or else what its check found. */
export function goneText(b: ResultItem["buying"], now = Date.now()): string {
  return endsIn(b?.endsAt, now) === "ended" ? "Ended" : "Sold or removed";
}

/** Only an auction, no Buy It Now: its price is the current bid. */
export function isAuctionOnly(i: Pick<ResultItem, "buying">): boolean {
  const f = i.buying?.formats ?? [];
  return f.includes("auction") && !f.includes("buy_it_now");
}

/**
 * eBay's buying formats as badges: the auction's bids and time left (and what the product usually
 * goes for, when known), Buy It Now, Best Offer.
 */
export function buyingBadges(
  i: { buying: ResultItem["buying"]; typical?: ResultItem["typical"] },
  now = Date.now(),
): Badge[] {
  const b = i.buying;
  if (!b) return [];
  const out: Badge[] = [];
  if (b.formats.includes("auction")) {
    const parts = ["Auction"];
    if (b.bids !== null) parts.push(`${b.bids} ${b.bids === 1 ? "bid" : "bids"}`);
    const left = endsIn(b.endsAt, now);
    if (left) parts.push(left);
    out.push({
      text: parts.join(" · "),
      kind: "auction",
      title:
        left === "ended"
          ? "This auction has ended"
          : b.currentBid !== null
            ? `Current bid ${money(b.currentBid)}: the price will go up until it ends`
            : "An auction: the price will go up until it ends",
    });
    if (i.typical)
      out.push({
        text: `usually ~${money(i.typical.price)}`,
        kind: "buying",
        title: `What this product usually goes for: ${i.typical.label}`,
      });
  }
  if (b.formats.includes("buy_it_now"))
    out.push({ text: "Buy It Now", kind: "buying", title: "Can be bought at the listed price" });
  if (b.formats.includes("best_offer"))
    out.push({ text: "Best Offer", kind: "buying", title: "The seller takes offers" });
  return out;
}

/** The title badges (design §13): new, gone, not in latest results, also on another site, ↓ $X this run, too much, at or under your $X. */
export function badges(i: ResultItem, now = Date.now()): Badge[] {
  const out: Badge[] = [];
  if (i.new) out.push({ text: "new", kind: "new", title: "Found by the latest refresh" });
  if (i.gone) out.push({ text: "gone", kind: "gone", title: goneText(i.buying, now) });
  else if (i.missing && i.stillUp)
    out.push({
      text: "still up",
      kind: "up",
      title: "Not in the latest results, but its page is still up",
    });
  else if (i.missing)
    out.push({
      text: "not in latest results",
      kind: "missing",
      title: "The latest refresh didn't return it",
    });
  for (const text of new Set(
    i.sameItem.map((s) =>
      s.source === i.source ? "posted twice" : `also on ${sourceLabel(s.source)}`,
    ),
  ))
    out.push({
      text,
      kind: "same",
      title: "Likely the same item: the same title, price and place",
    });
  if (i.droppedThisRun && i.previousPrice !== null && i.price !== null)
    out.push({ text: `↓ ${money(i.previousPrice - i.price)} this run`, kind: "drop" });
  if (i.targetMet && i.targetPrice !== null)
    out.push({ text: `at or under your ${money(i.targetPrice)}`, kind: "target" });
  else if (i.tooMuch) out.push({ text: "too much", kind: "toomuch" });
  out.push(...buyingBadges(i, now));
  return out;
}

/** Shipping under the price: "free shipping", "+ $8.95 shipping", or nothing when unknown. */
export function shippingText(i: Pick<ResultItem, "shipping">): string | null {
  if (i.shipping === null) return null;
  return i.shipping === 0 ? "free shipping" : `+ ${money(i.shipping)} shipping`;
}

/** A local listing's distance: "12 mi", "distance unknown" (kept, check it), or null when shipped. */
export function distanceText(i: {
  distanceMiles: number | null;
  distanceUnknown: boolean;
}): string | null {
  if (i.distanceMiles !== null) return `${i.distanceMiles} mi`;
  return i.distanceUnknown ? "distance unknown" : null;
}

/** The tag beside the price: the change from the price before (this run, in a search). */
export function priceTag(i: ResultItem): { text: string; kind: "drop" | "rise" } | null {
  const change = priceChange(i.previousPrice, i.price);
  if (!change || i.price === null || i.previousPrice === null) return null;
  const d = money(Math.abs(i.price - i.previousPrice));
  return change === "price_drop"
    ? { text: `↓ ${d}`, kind: "drop" }
    : { text: `↑ ${d}`, kind: "rise" };
}

/** The score, and "was N" when your own adjustments moved it (design §13). */
/** Points as the tooltip shows them: signed, one decimal only when there is one. */
export function points(n: number): string {
  const r = Math.round(n * 10) / 10;
  return `${r < 0 ? "−" : "+"}${Math.abs(r)}`;
}

/**
 * The score, the base it started from, and its tooltip: how the score was reached, every part
 * with its points (the base deal score out of 100, then the adjustments), then any warnings.
 */
export function scoreParts(i: ResultItem): { score: number; was: number | null; title: string } {
  const score = Math.round(i.score);
  const base = Math.round(i.baseScore);
  const warnings = i.warnings.map((w) => `⚠ ${w}`);
  const parts = i.scoreParts ?? [];
  if (parts.length === 0) {
    return {
      score,
      was: base !== score ? base : null,
      title: [...i.reasons, ...warnings].join("\n"),
    };
  }
  const line = (p: { label: string; points: number }) => `  ${points(p.points)}  ${p.label}`;
  const baseParts = parts.filter((p) => p.kind === "base");
  const adjustments = parts.filter((p) => p.kind === "adjustment");
  const lines = [`Base deal score: ${base} of 100`, ...baseParts.map(line)];
  if (adjustments.length) {
    const sum = adjustments.reduce((a, p) => a + p.points, 0);
    lines.push(`Adjustments: ${points(sum)}`, ...adjustments.map(line));
  }
  lines.push(`Score: ${score}`);
  if (warnings.length) lines.push("", ...warnings);
  return { score, was: base !== score ? base : null, title: lines.join("\n") };
}

/** The price column header cycles: low→high, high→low, biggest drop, then back to score. */
export function nextPriceSort(s: ResultSort): ResultSort {
  const order: ResultSort[] = ["price_asc", "price_desc", "biggest_drop"];
  const i = order.indexOf(s);
  return i < 0 ? "price_asc" : (order[i + 1] ?? "score");
}

export function priceHeader(s: ResultSort): string {
  return (
    {
      price_asc: "Price ↑",
      price_desc: "Price ↓",
      biggest_drop: "Price (biggest drop)",
      score: "Price",
    } as const
  )[s];
}

/** The toast after a refresh: new, drops, at target, and missing ones being checked (design §13). */
export function refreshSummary(items: readonly ResultItem[], toCheck: number): string {
  const n = items.filter((i) => i.new).length;
  const drops = items.filter((i) => i.droppedThisRun).length;
  const target = items.filter((i) => i.targetMet && (i.new || i.droppedThisRun)).length;
  const parts = [`${n} new`, `${drops} ${drops === 1 ? "drop" : "drops"}`, `${target} at target`];
  const checking = toCheck
    ? ` Checking whether ${toCheck === 1 ? "a missing listing is" : `${toCheck} missing listings are`} still up.`
    : "";
  return `Refreshed: ${parts.join(", ")}.${checking}`;
}

/** "removed by -/+ filters: N": listings the search's operators dropped in its latest run. */
export function filteredByOperators(sourceResults: readonly unknown[]): number {
  let n = 0;
  for (const r of sourceResults) {
    const v = (r as { filteredByQuery?: unknown }).filteredByQuery;
    if (typeof v === "number") n += v;
  }
  return n;
}

export const FEEDBACK_REASONS: { value: string; label: string; factual: boolean }[] = [
  { value: "too_expensive", label: "Too expensive", factual: false },
  { value: "not_my_spec", label: "Not my spec", factual: false },
  { value: "too_far", label: "Too far", factual: false },
  { value: "not_interested", label: "Not interested", factual: false },
  { value: "damaged", label: "Damaged", factual: true },
  { value: "for_parts", label: "For parts", factual: true },
  { value: "bad_condition", label: "Bad condition", factual: true },
  { value: "scam", label: "Looks like a scam", factual: true },
  { value: "sold", label: "Already sold", factual: true },
];
export const reasonLabel = (r: string): string =>
  FEEDBACK_REASONS.find((x) => x.value === r)?.label ?? r.replaceAll("_", " ");

export const OBSERVATION_KINDS: {
  value: string;
  label: string;
  priced: "one" | "range" | "count" | "none";
}[] = [
  { value: "sold", label: "Sold price", priced: "one" },
  { value: "offer_accepted", label: "Offer accepted", priced: "one" },
  { value: "retail", label: "Retail price", priced: "one" },
  { value: "asking_elsewhere", label: "Asking price elsewhere", priced: "one" },
  { value: "trade_in", label: "Trade-in value", priced: "one" },
  { value: "bound", label: "Sells between", priced: "range" },
  { value: "velocity", label: "How fast it sells", priced: "count" },
  { value: "supply", label: "How many are for sale", priced: "count" },
  { value: "event", label: "Market event (new model, sale…)", priced: "none" },
  { value: "regional", label: "Regional difference", priced: "none" },
];
export const observationLabel = (k: string): string =>
  OBSERVATION_KINDS.find((x) => x.value === k)?.label ?? k;

export const NOTE_KINDS: { value: string; label: string }[] = [
  { value: "identify", label: "How to identify it" },
  { value: "issue", label: "Known issue (ask the seller)" },
  { value: "value_factor", label: "What changes its value" },
  { value: "scam_pattern", label: "Scam pattern" },
];
export const noteKindLabel = (k: string): string =>
  NOTE_KINDS.find((x) => x.value === k)?.label ?? k;

/** Where a listing's value came from (design §13: rules, your assistant, you, a friend). */
export function fromLabel(from: string | null): string {
  if (!from) return "";
  return (
    (
      {
        you: "you",
        owner: "the owner",
        people: "a friend",
        agent: "your assistant",
        rules: "rules",
      } as Record<string, string>
    )[from] ?? from
  );
}

/** Who made a claim: yours by name, other people's without saying who (design §7.4). */
export function claimSource(source: string, mine: boolean): string {
  if (mine) return source === "agent" ? "your assistant" : "you";
  return (
    (
      {
        rules: "rules",
        agent: "someone's assistant",
        user: "a friend",
        owner: "the owner",
      } as Record<string, string>
    )[source] ?? source
  );
}

const CHANGE_LABELS: Record<string, string> = {
  new: "New listing",
  price_drop: "Price dropped",
  price_rise: "Price went up",
  gone: "Sold or removed",
  back: "Back up",
  target_met: "At or under your target",
  want_match: "Matches a want",
};
export function changeLabel(c: {
  kind: string;
  oldValue: number | null;
  newValue: number | null;
}): string {
  const base = CHANGE_LABELS[c.kind] ?? c.kind.replaceAll("_", " ");
  if (
    (c.kind === "price_drop" || c.kind === "price_rise") &&
    c.oldValue !== null &&
    c.newValue !== null
  )
    return `${base}: ${money(c.oldValue)} → ${money(c.newValue)}`;
  return base;
}

const OP_LABELS: Record<string, string> = {
  create_search: "Created a search",
  update_search: "Changed a search",
  delete_search: "Deleted a search",
  run_search: "Ran a search",
  run_all: "Ran everything",
  find_deals: "Looked for deals",
  create_want: "Created a want",
  update_want: "Changed a want",
  delete_want: "Deleted a want",
  run_want: "Ran a want",
  want_from_listing: "Made a want from a listing",
  want_from_search: "Made a want from a search",
  mark_listing: "Marked a listing",
  hide_listing: "Hid listings",
  unhide_listing: "Unhid listings",
  add_note: "Added a note",
  delete_note: "Deleted a note",
  give_feedback: "Gave feedback",
  clear_feedback: "Cleared feedback",
  add_claim: "Said what a listing is",
  add_claims: "Said what several listings are",
  withdraw_claim: "Withdrew a claim",
  resolve_attribute: "Settled a disputed value",
  update_preferences: "Edited preferences",
  suggest_preference: "Suggested a preference",
  resolve_suggestion: "Answered a suggestion",
  update_settings: "Changed settings",
  update_instance_settings: "Changed instance settings",
  undo: "Undid a change",
};
export const opLabel = (op: string): string =>
  OP_LABELS[op] ?? op.charAt(0).toUpperCase() + op.slice(1).replaceAll("_", " ");

export const actorLabel = (actor: string, via: string | null): string =>
  actor === "agent" ? (via && via !== "local" ? via : "Your assistant") : "You";

/** Parse a money field: "" is null, otherwise a non-negative number or an error message. */
export function parseMoney(s: string | boolean | string[] | undefined): number | null | Error {
  if (typeof s !== "string" || s.trim() === "") return null;
  const n = Number(s.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : new Error(`"${s}" isn't a price`);
}

/** An id as Dealscope and your assistant refer to it: "#324". */
export function idText(id: number): string {
  return `#${id}`;
}
