// SPDX-License-Identifier: AGPL-3.0-or-later
// Schedules and source backoff (design §6.1, §12), as pure functions of the clock.
//   - A search or want is due when its schedule has passed since its last run, give or take 10%.
//     The jitter is fixed for each (thing, last run), so a due time doesn't move between ticks.
//   - Scheduled runs skip a source that is failing: for a while after errors (doubling with each
//     failure in a row), and for good once it's blocked, until a manual test succeeds.

export const JITTER = 0.1;
/** The first pause after a failure; each further failure in a row doubles it. */
export const BACKOFF_BASE_MS = 3600_000;
export const BACKOFF_MAX_MS = 24 * 3600_000;

/** A stable number in [-JITTER, JITTER] for a key (FNV-1a). */
export function jitterFactor(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h / 0xffffffff) * 2 * JITTER - JITTER;
}

/**
 * When a scheduled thing is next due. Never run: due at once. `key` names the thing and its last
 * run, so the jitter is drawn once per interval.
 */
export function nextDue(lastRunAt: string | null, minutes: number, key: string): Date {
  if (lastRunAt === null) return new Date(0);
  const interval = minutes * 60_000;
  return new Date(Date.parse(lastRunAt) + interval * (1 + jitterFactor(key)));
}

export interface LastRun {
  id: number;
  startedAt: string;
}

/** When a scheduled saved search is next due (its latest run of any status counts). */
export function searchDue(searchId: number, minutes: number, last: LastRun | null): Date {
  return nextDue(last?.startedAt ?? null, minutes, `search:${searchId}:${last?.id ?? 0}`);
}

/**
 * When a scheduled want is next due: it's as old as its least recently run search, and then runs
 * all of them together. A search that never ran makes it due at once.
 */
export function wantDue(wantId: number, minutes: number, lasts: (LastRun | null)[]): Date {
  if (!lasts.length || lasts.some((l) => l === null)) return new Date(0);
  const oldest = (lasts as LastRun[]).reduce((a, b) => (a.startedAt <= b.startedAt ? a : b));
  return nextDue(oldest.startedAt, minutes, `want:${wantId}:${oldest.id}`);
}

export interface HealthLike {
  status: string;
  last_error_at: string | null;
  consecutive_failures: number;
}

export interface SourceHold {
  /** When scheduled runs use the source again; null: not until a manual test succeeds. */
  until: string | null;
  reason: string;
}

/**
 * Whether runs skip this source now (design §6.1): every run, scheduled or asked for, so a site
 * that's limiting us isn't hit again before it's had time. Tests never do, and a success clears it.
 */
export function sourceHold(health: HealthLike | null, now: Date): SourceHold | null {
  if (!health) return null;
  if (health.status === "blocked") {
    return { until: null, reason: "is blocked: runs skip it until a test succeeds" };
  }
  if (health.status !== "degraded" || !health.last_error_at || health.consecutive_failures < 1) {
    return null;
  }
  const pause = Math.min(BACKOFF_BASE_MS * 2 ** (health.consecutive_failures - 1), BACKOFF_MAX_MS);
  const until = new Date(Date.parse(health.last_error_at) + pause);
  if (until <= now) return null;
  return {
    until: until.toISOString(),
    reason: `${health.consecutive_failures} failure${health.consecutive_failures === 1 ? "" : "s"} in a row: paused until ${until.toISOString()}; test it from Sources to try now`,
  };
}
