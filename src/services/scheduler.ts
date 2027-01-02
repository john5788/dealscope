// SPDX-License-Identifier: AGPL-3.0-or-later
// The scheduler (design §12): a timer loop inside the daemon.
//   - Every minute it finds saved searches and active wants whose schedule has passed since their
//     last run (±10%), most overdue first, and queues them. A want is as old as its least recently
//     run search, and queues all its searches.
//   - It never bursts: while 2 scheduled runs are already waiting it adds no more, so catching up
//     after downtime goes at the queue's pace. The first tick waits a little after startup.
//   - It spreads runs out for a site that refuses requests when they come too fast (pacing.ts).
//   - Scheduled runs skip failing and blocked sources (the run executor applies the hold); when no
//     source is usable at all, nothing is queued.
//   - After a want's scheduled runs, its live eBay asking prices are refreshed if they've expired.
//   - Daily, and at startup: expired scratch searches are deleted with their orphaned listings, and
//     provisional models that active wants point at get another catalog sample.
import {
  expiredScratchSearches,
  provisionalWantedProducts,
  scheduledSearches,
  scheduledWants,
} from "../db/repo/schedule.ts";
import { deleteSearchRow } from "../db/repo/searches.ts";
import { getSourceHealth } from "../db/repo/source-health.ts";
import { searchDue, sourceHold, wantDue } from "../domain/schedule.ts";
import { type CleanupResult, cleanup } from "./cleanup.ts";
import { refreshWantAsking } from "./comparables.ts";
import type { Env } from "./env.ts";
import { pacer } from "./pacing.ts";
import type { RunResult } from "./runs.ts";

export const TICK_MS = 60_000;
/** The first tick after startup, so starting up isn't also a burst of runs. */
export const FIRST_TICK_MS = 30_000;
export const MAINTENANCE_MS = 24 * 3600_000;
/** Scheduled runs allowed to wait in the queue; due ones beyond this wait for a later tick. */
export const MAX_WAITING_SCHEDULED = 2;

export interface DueItem {
  kind: "search" | "want";
  id: number;
  userId: number;
  /** The searches to run: the search itself, or the want's searches not already queued. */
  searchIds: number[];
  dueAt: string;
}

export interface TickResult {
  queued: DueItem[];
  /**
   * Due but left for a later tick, wholly or in part: enough scheduled runs are already waiting, or
   * a site has had its share of requests this hour (pacing.ts).
   */
  deferred: number;
  /** Why nothing was queued, when that's the case for a reason other than nothing being due. */
  skipped: string | null;
}

export interface MaintenanceResult {
  scratchDeleted: number;
  lookupsRequested: number;
  /** The daily cleanup (design §5.3). */
  cleanup: CleanupResult;
}

export interface SchedulerLog {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
}

export interface Scheduler {
  /** One pass: queue what's due. The timer calls this every minute. */
  tick(): TickResult;
  /** Scratch cleanup and provisional models' catalog samples. */
  maintenance(): MaintenanceResult;
  /** What's due now, most overdue first (not yet queued). */
  due(): DueItem[];
  start(): void;
  stop(): void;
}

/** Saved searches and wants due now, most overdue first. */
export function dueItems(env: Env): DueItem[] {
  const now = env.now();
  const busy = (id: number) => env.queue.busy(id);
  const out: DueItem[] = [];
  const last = (id: number | null, at: string | null) =>
    id !== null && at !== null ? { id, startedAt: at } : null;
  for (const s of scheduledSearches(env.db)) {
    if (busy(s.searchId)) continue;
    const at = searchDue(s.searchId, s.scheduleMinutes, last(s.lastRunId, s.lastRunAt));
    if (at > now) continue;
    out.push({
      kind: "search",
      id: s.searchId,
      userId: s.userId,
      searchIds: [s.searchId],
      dueAt: at.toISOString(),
    });
  }
  for (const w of scheduledWants(env.db)) {
    // Not those run in the last three quarters of its interval: a want's searches may run in parts,
    // as pacing lets them, and one part isn't due with the other. The least recently run come first.
    const lately = now.getTime() - w.scheduleMinutes * 60_000 * 0.75;
    const idle = w.searches
      .filter((s) => !busy(s.searchId) && Date.parse(s.lastRunAt ?? "1970-01-01") <= lately)
      .sort((a, b) => (a.lastRunAt ?? "").localeCompare(b.lastRunAt ?? ""));
    if (!idle.length) continue;
    const lasts = w.searches.map((s) => last(s.lastRunId, s.lastRunAt));
    const at = wantDue(w.wantId, w.scheduleMinutes, lasts);
    if (at > now) continue;
    out.push({
      kind: "want",
      id: w.wantId,
      userId: w.userId,
      searchIds: idle.map((s) => s.searchId),
      dueAt: at.toISOString(),
    });
  }
  return out.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id - b.id);
}

/**
 * Sources scheduled runs could use now: on for the instance, not held back after failures, and
 * with request budget left (design §12: when it's used up, scheduled runs wait).
 */
export function usableSources(env: Env): string[] {
  const owner = env.ownerLimits();
  const now = env.now();
  return env.sources
    .filter((s) => owner[s.name]?.enabled !== false)
    .filter((s) => !sourceHold(getSourceHealth(env.db, s.name), now))
    .filter((s) => !env.budget(s.name).exhausted)
    .map((s) => s.name);
}

export function createScheduler(
  env: Env,
  opts: { log?: SchedulerLog; enabled?: () => boolean } = {},
): Scheduler {
  const log = opts.log;
  const enabled = opts.enabled ?? (() => true);
  let timers: ReturnType<typeof setTimeout>[] = [];
  let lastSkip: string | null = null;

  const failed = (searchId: number) => (err: unknown) => {
    log?.warn("scheduled run failed", { searchId, error: String(err) });
    return null;
  };

  const queueItem = (item: DueItem) => {
    const runs = item.searchIds.map((searchId) =>
      env.queue
        .run({ userId: item.userId, searchId, trigger: "schedule" })
        .then((r) => {
          log?.info("scheduled run finished", {
            searchId,
            run: r.runId,
            status: r.status,
            changes: r.changes,
          });
          return r;
        })
        .catch(failed(searchId)),
    );
    if (item.kind !== "want") return;
    void Promise.all(runs).then(async (results: (RunResult | null)[]) => {
      if (!results.some((r) => r && r.status !== "failed") || !env.ebay()) return;
      try {
        await refreshWantAsking(env, item.userId, item.id);
      } catch (err) {
        log?.warn("refreshing a want's asking prices failed", {
          wantId: item.id,
          error: String(err),
        });
      }
    });
  };

  const tick = (): TickResult => {
    const result: TickResult = { queued: [], deferred: 0, skipped: null };
    if (!enabled()) return { ...result, skipped: "the scheduler is turned off" };
    const due = dueItems(env);
    if (!due.length) return result;
    if (!usableSources(env).length) {
      result.skipped = "no source can be used by scheduled runs right now";
      if (lastSkip !== result.skipped) log?.warn(`scheduler: ${result.skipped}`);
      lastSkip = result.skipped;
      return result;
    }
    lastSkip = null;
    const turnOf = pacer(env);
    for (const item of due) {
      if (env.queue.waiting("schedule") >= MAX_WAITING_SCHEDULED) {
        result.deferred++;
        continue;
      }
      // Spread out, for a site that refuses requests when they come too fast. Nobody is waiting, so
      // it runs when it can search every site, rather than now without some.
      const searchIds = item.searchIds.filter((id) => {
        const turn = turnOf(item.userId, id);
        if (turn.full.length) return false;
        turn.take();
        return true;
      });
      if (searchIds.length < item.searchIds.length) result.deferred++;
      if (!searchIds.length) continue;
      queueItem({ ...item, searchIds });
      result.queued.push({ ...item, searchIds });
    }
    if (result.queued.length) {
      log?.info("queued scheduled runs", {
        searches: result.queued.flatMap((q) => q.searchIds),
        deferred: result.deferred,
      });
    }
    return result;
  };

  const maintenance = (): MaintenanceResult => {
    const now = env.now().toISOString();
    const expired = expiredScratchSearches(env.db, now).filter((s) => !env.queue.busy(s.searchId));
    if (expired.length) {
      env.db.transaction(() => {
        for (const s of expired) deleteSearchRow(env.db, s.userId, s.searchId);
      })();
      log?.info("deleted expired scratch searches", { searches: expired.length });
    }
    const tidied = cleanup(env.db, env.now(), (id) => env.queue.busy(id));
    if (Object.values(tidied).some((n) => n > 0)) log?.info("daily cleanup", { ...tidied });
    let lookupsRequested = 0;
    if (env.lookups) {
      for (const name of provisionalWantedProducts(env.db)) {
        if (env.lookups.request(name)) lookupsRequested++;
      }
    }
    return { scratchDeleted: expired.length, lookupsRequested, cleanup: tidied };
  };

  const guarded = (what: string, f: () => unknown) => () => {
    try {
      f();
    } catch (err) {
      log?.warn(`scheduler ${what} failed`, { error: String(err) });
    }
  };

  return {
    tick,
    maintenance,
    due: () => dueItems(env),
    start() {
      if (timers.length) return;
      const doTick = guarded("tick", tick);
      const doMaintenance = guarded("maintenance", maintenance);
      doMaintenance();
      const first = setTimeout(() => {
        doTick();
        const every = setInterval(doTick, TICK_MS);
        every.unref?.();
        timers.push(every);
      }, FIRST_TICK_MS);
      const daily = setInterval(doMaintenance, MAINTENANCE_MS);
      first.unref?.();
      daily.unref?.();
      timers = [first, daily];
    },
    stop() {
      for (const t of timers) clearTimeout(t);
      timers = [];
    },
  };
}
