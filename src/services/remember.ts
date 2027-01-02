// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranked answers kept for the next call (design §11). Ranking a search reads everything known of its
// listings, and an assistant asks for the same one again within minutes: another page, other filters,
// find_deals after get_context. A kept answer is used while nothing it was worked out from has been
// written (db/version.ts), and for a short time, because some of it changes with the clock.
import type { Database } from "bun:sqlite";
import { ASKING_TTL_MS, nextAskingExpiry } from "../db/repo/comps.ts";
import { resultsVersion } from "../db/version.ts";

/** How long an answer is kept: ages move on meanwhile, by far less than they're judged by. */
export const KEEP_MS = 15 * 60_000;
/**
 * An auction's score and "ends in" change as its end nears, so with one in it an answer is kept for
 * this share of the time the first to end has left (an hour: 5 minutes), and at least a minute.
 */
const KEEP_AUCTION_SHARE = 1 / 12;
const KEEP_AUCTION_MIN_MS = 60_000;
/** The most listings kept, over all answers: the least recently used go first. */
const MAX_LISTINGS = 20_000;

interface Kept {
  value: unknown;
  from: number;
  until: number;
  size: number;
}
interface Memory {
  version: string;
  answers: Map<string, Kept>;
}
const memories = new WeakMap<Database, Memory>();

export interface Answer<T> {
  value: T;
  /** How many listings it holds. */
  size: number;
  /** When it stops being right, if the clock alone changes it (an auction's end): ISO times. */
  ends?: readonly string[];
}

/**
 * The answer kept under `key`, or worked out now and kept. The key names everything it depends on
 * that isn't in the database: the user, what was asked, the ranking weights. Callers share the
 * value, so they don't change it. With renewMs, one that's only good for that much longer is worked
 * out again now, for a call expected later.
 */
export function remember<T>(
  db: Database,
  key: readonly unknown[],
  now: string,
  work: () => Answer<T>,
  opts: { renewMs?: number } = {},
): T {
  const version = resultsVersion(db);
  if (version === null) return work().value;
  let m = memories.get(db);
  if (m?.version !== version) {
    m = { version, answers: new Map() };
    memories.set(db, m);
  }
  const at = Date.parse(now);
  const k = JSON.stringify(key);
  const kept = m.answers.get(k);
  m.answers.delete(k);
  if (kept && kept.from <= at && at + (opts.renewMs ?? 0) < kept.until) {
    // Last in the map: the most recently used.
    m.answers.set(k, kept);
    return kept.value as T;
  }
  const a = work();
  const ends = (a.ends ?? []).map((e) => Date.parse(e)).filter((e) => e > at);
  const until = Math.min(
    at + KEEP_MS,
    ...ends.map((e) => at + Math.max(KEEP_AUCTION_MIN_MS, (e - at) * KEEP_AUCTION_SHARE)),
    ...ends,
    // eBay's prices may not be used past 6 hours (design §7.7), however they're kept.
    nextAskingExpiry(db, now, ASKING_TTL_MS) ?? Number.POSITIVE_INFINITY,
  );
  m.answers.set(k, { value: a.value, from: at, until, size: a.size });
  let total = [...m.answers.values()].reduce((n, x) => n + x.size, 0);
  for (const [old, x] of m.answers) {
    if (total <= MAX_LISTINGS || old === k) break;
    m.answers.delete(old);
    total -= x.size;
  }
  return a.value;
}
