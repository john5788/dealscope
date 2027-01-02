// SPDX-License-Identifier: AGPL-3.0-or-later
// Who the marketplaces' requests are for, and the shared request budget (design §12, §4.5).
//   - Every request to a source counts against the instance's hourly and daily budget for it,
//     whoever caused it: everything comes from one server address, so politeness is global.
//   - Each request is also counted for the person it was made for (a run, a details fetch, a
//     source test), for the owner's usage page. Work that's nobody's counts as the instance's (0).
//   - The hourly budget is the last 60 minutes. The daily one is the site's own day, where it has
//     a daily limit that resets at some midnight (eBay's, Pacific), else the UTC day.
//   - When a site says its own daily limit is used up, that counts like a used-up budget until it
//     resets, whoever used it: other programs may share the site's API keys.

import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { listUsers } from "../db/repo/auth.ts";
import { getReference, putReference } from "../db/repo/source-reference.ts";
import {
  addRequest,
  countsByUser,
  hourOf,
  pruneRequests,
  requestsByUser,
  requestsInLastHour,
  requestsSince,
  runsByUser,
  underInLastHourAt,
} from "../db/repo/usage.ts";
import { SourceBudgetExhausted } from "../sources/types.ts";

const acting = new AsyncLocalStorage<number>();

/** Run `fn` on someone's behalf: requests it makes count as theirs. */
export function actingFor<T>(userId: number, fn: () => T): T {
  return acting.run(userId, fn);
}

/** Who the current work is for; 0 for the instance's own. */
export function actingUser(): number {
  return acting.getStore() ?? 0;
}

const sending = new AsyncLocalStorage<Record<string, number>>();

/** Run `fn` and count the requests it makes to each site, retries included, for the log. */
export async function countingRequests<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; requests: Record<string, number> }> {
  const requests: Record<string, number> = {};
  return { result: await sending.run(requests, fn), requests };
}

export interface BudgetLimits {
  hourly: number;
  daily: number;
  /** Whose midnight starts the day; UTC when left out. */
  dayZone?: string | undefined;
}

export interface BudgetState {
  source: string;
  hourly: { used: number; limit: number };
  daily: { used: number; limit: number };
  /** Which limit is reached, if any; 0 means no limit. */
  exhausted: "hourly" | "daily" | null;
  /** The site's own daily limit is what's used up, not this instance's budget. */
  siteLimit: boolean;
  /** When requests can go again, when exhausted. */
  resetsAt: string | null;
}

const HOUR_MS = 3600_000;

/** The day around `now` in a time zone: its first hour and the next day's. */
function dayAround(now: Date, zone: string): { start: Date; end: Date } {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, dateStyle: "short" });
  const date = (ms: number) => format.format(ms);
  const hour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const today = date(hour);
  let start = hour;
  while (date(start - HOUR_MS) === today) start -= HOUR_MS;
  let end = hour + HOUR_MS;
  while (date(end) === today) end += HOUR_MS;
  return { start: new Date(start), end: new Date(end) };
}

/** Remember that a site's own daily limit is used up, across restarts too. */
export function siteUsedUpUntil(db: Database, source: string, until: string, now: Date): void {
  putReference(db, source, "used_up_until", until, now.toISOString());
}

/** When the site's own used-up limit resets, or null when it isn't used up. */
function siteLimitUntil(db: Database, source: string, now: Date): string | null {
  const until = getReference(db, source, "used_up_until")?.value;
  return typeof until === "string" && Date.parse(until) > now.getTime() ? until : null;
}

export function budgetState(
  db: Database,
  source: string,
  limits: BudgetLimits,
  now: Date,
): BudgetState {
  const hourUsed = requestsInLastHour(db, source, now);
  const day = dayAround(now, limits.dayZone ?? "UTC");
  const dayUsed = requestsSince(db, source, hourOf(day.start.toISOString()));
  const site = siteLimitUntil(db, source, now);
  const daily = limits.daily > 0 && dayUsed >= limits.daily;
  const hourly = limits.hourly > 0 && hourUsed >= limits.hourly;
  return {
    source,
    hourly: { used: hourUsed, limit: limits.hourly },
    daily: { used: dayUsed, limit: limits.daily },
    exhausted: site || daily ? "daily" : hourly ? "hourly" : null,
    siteLimit: site !== null,
    resetsAt:
      site ??
      (daily
        ? day.end.toISOString()
        : hourly
          ? underInLastHourAt(db, source, limits.hourly, now).toISOString()
          : null),
  };
}

/** Why a source can't be used now, in words, or null. */
export function budgetMessage(b: BudgetState, displayName: string): string | null {
  if (!b.exhausted || !b.resetsAt) return null;
  if (b.siteLimit)
    return `${displayName} says its own daily request limit is used up; it resets at ${b.resetsAt}.`;
  return b.exhausted === "hourly"
    ? `${displayName}'s hourly request budget for this Dealscope is used up (${b.hourly.limit} requests); it has room again at ${b.resetsAt}.`
    : `${displayName}'s daily request budget for this Dealscope is used up (${b.daily.limit} requests); it resets at ${b.resetsAt}.`;
}

/**
 * Count one request to a source for whoever it's for, or refuse it when the budget is used up.
 * Called by the source's HTTP client before every request.
 */
export function meterRequest(db: Database, source: string, limits: BudgetLimits, now: Date): void {
  const b = budgetState(db, source, limits, now);
  const why = budgetMessage(b, source);
  if (why) throw new SourceBudgetExhausted(why);
  addRequest(db, source, actingUser(), now.toISOString());
  const counts = sending.getStore();
  if (counts) counts[source] = (counts[source] ?? 0) + 1;
}

export interface UsageRow {
  userId: number;
  username: string;
  status: string;
  runs30d: number;
  requests24h: Record<string, number>;
  requests30d: Record<string, number>;
  savedSearches: number;
  scratchSearches: number;
  wants: number;
}

/** The owner's usage page: per person, and the instance's own background work (userId 0). */
export function usageReport(db: Database, now: Date): UsageRow[] {
  const day = hourOf(new Date(now.getTime() - 24 * 3600_000).toISOString());
  const month = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const r24 = requestsByUser(db, day);
  const r30 = requestsByUser(db, hourOf(month));
  const runs = new Map(runsByUser(db, month).map((r) => [r.userId, r.runs]));
  const counts = new Map(countsByUser(db).map((c) => [c.userId, c]));
  const per = (rows: typeof r24, userId: number) =>
    Object.fromEntries(rows.filter((r) => r.userId === userId).map((r) => [r.source, r.requests]));
  const people: UsageRow[] = listUsers(db).map((u) => ({
    userId: u.id,
    username: u.username,
    status: u.status,
    runs30d: runs.get(u.id) ?? 0,
    requests24h: per(r24, u.id),
    requests30d: per(r30, u.id),
    savedSearches: counts.get(u.id)?.savedSearches ?? 0,
    scratchSearches: counts.get(u.id)?.scratchSearches ?? 0,
    wants: counts.get(u.id)?.wants ?? 0,
  }));
  const instance = per(r30, 0);
  if (Object.keys(instance).length) {
    people.push({
      userId: 0,
      username: "(background)",
      status: "active",
      runs30d: 0,
      requests24h: per(r24, 0),
      requests30d: instance,
      savedSearches: 0,
      scratchSearches: 0,
      wants: 0,
    });
  }
  return people;
}

/** Daily: keep 35 days of counts. */
export function pruneUsage(db: Database, now: Date): number {
  return pruneRequests(db, hourOf(new Date(now.getTime() - 35 * 86_400_000).toISOString()));
}
