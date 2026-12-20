// SPDX-License-Identifier: AGPL-3.0-or-later
// Who the marketplaces' requests are for, and the shared request budget (design §12, §4.5).
//   - Every request to a source counts against the instance's hourly and daily budget for it,
//     whoever caused it: everything comes from one server address, so politeness is global.
//   - Each request is also counted for the person it was made for (a run, a details fetch, a
//     source test), for the owner's usage page. Work that's nobody's counts as the instance's (0).
//   - The daily budget is the UTC day; the hourly one the current UTC hour.

import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { listUsers } from "../db/repo/auth.ts";
import {
  addRequest,
  countsByUser,
  hourOf,
  pruneRequests,
  requestsByUser,
  requestsSince,
  runsByUser,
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

export interface BudgetLimits {
  hourly: number;
  daily: number;
}

export interface BudgetState {
  source: string;
  hourly: { used: number; limit: number };
  daily: { used: number; limit: number };
  /** Which limit is reached, if any; 0 means no limit. */
  exhausted: "hourly" | "daily" | null;
  /** When requests can go again, when exhausted. */
  resetsAt: string | null;
}

export function budgetState(
  db: Database,
  source: string,
  limits: BudgetLimits,
  now: Date,
): BudgetState {
  const iso = now.toISOString();
  const hourUsed = requestsSince(db, source, hourOf(iso));
  const dayUsed = requestsSince(db, source, `${iso.slice(0, 10)}T00`);
  const nextHour = new Date(Date.parse(`${hourOf(iso)}:00:00.000Z`) + 3600_000).toISOString();
  const nextDay = new Date(
    Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`) + 86_400_000,
  ).toISOString();
  const daily = limits.daily > 0 && dayUsed >= limits.daily;
  const hourly = limits.hourly > 0 && hourUsed >= limits.hourly;
  return {
    source,
    hourly: { used: hourUsed, limit: limits.hourly },
    daily: { used: dayUsed, limit: limits.daily },
    exhausted: daily ? "daily" : hourly ? "hourly" : null,
    resetsAt: daily ? nextDay : hourly ? nextHour : null,
  };
}

/** Why a source can't be used now, in words, or null. */
export function budgetMessage(b: BudgetState, displayName: string): string | null {
  if (!b.exhausted || !b.resetsAt) return null;
  return `${displayName}'s ${b.exhausted} request budget for this Dealscope is used up (${
    b.exhausted === "hourly" ? b.hourly.limit : b.daily.limit
  } requests); it resets at ${b.resetsAt}.`;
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
