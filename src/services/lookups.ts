// SPDX-License-Identifier: AGPL-3.0-or-later
// Catalog lookups in the background (design §7.2, §12). Runs ask for them when most of what came
// back matched no model, and for models found in marketplace titles; a want on a provisional
// model asks for another sample. They're mined one at a time, after a pause, and a phrase sampled
// in the last week isn't sampled again: eBay's catalog doesn't change that fast.
import { lastSampleAt } from "../db/repo/catalog.ts";
import { titleTokens } from "../domain/normalize.ts";
import { type CatalogDeps, type LookupResult, lookupCatalog } from "./catalog.ts";

export const LOOKUP_COOLDOWN_MS = 7 * 24 * 3600_000;
/** After a failed lookup (eBay down, say), the phrase waits this long before another try. */
export const LOOKUP_RETRY_MS = 3600_000;
/** The gap between two background lookups. */
export const LOOKUP_GAP_MS = 10_000;
/** Requests beyond this many waiting are dropped; they come back with the next run. */
export const MAX_WAITING_LOOKUPS = 20;

export interface LookupQueue {
  /** Ask for a phrase to be mined. False when it was dropped: empty, waiting, or sampled lately. */
  request(phrase: string): boolean;
  /** Normalized phrases waiting or being mined. */
  pending(): string[];
  /** Resolves once nothing is waiting or being mined. */
  idle(): Promise<void>;
  close(): void;
}

export interface LookupQueueOptions {
  deps: () => CatalogDeps;
  now: () => Date;
  gapMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onDone?: (r: LookupResult) => void;
  onError?: (phrase: string, err: unknown) => void;
}

export function createLookupQueue(o: LookupQueueOptions): LookupQueue {
  const gap = o.gapMs ?? LOOKUP_GAP_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waiting: string[] = [];
  const failedAt = new Map<string, number>();
  let current: string | null = null;
  let worker: Promise<void> | null = null;
  let closed = false;

  const work = async () => {
    while (!closed) {
      const phrase = waiting.shift();
      if (phrase === undefined) break;
      current = phrase;
      try {
        const result = await lookupCatalog(o.deps(), phrase);
        o.onDone?.(result);
      } catch (err) {
        failedAt.set(phrase, o.now().getTime());
        o.onError?.(phrase, err);
      }
      current = null;
      if (waiting.length && !closed) await sleep(gap);
    }
  };

  const kick = () => {
    if (worker || closed || !waiting.length) return;
    worker = work().finally(() => {
      worker = null;
      kick();
    });
  };

  return {
    request(phrase) {
      const query = titleTokens(phrase).join(" ");
      if (closed || !query || current === query || waiting.includes(query)) return false;
      if (waiting.length >= MAX_WAITING_LOOKUPS) return false;
      const now = o.now().getTime();
      const failed = failedAt.get(query);
      if (failed !== undefined && now - failed < LOOKUP_RETRY_MS) return false;
      const last = lastSampleAt(o.deps().db, query);
      if (last && now - Date.parse(last) < LOOKUP_COOLDOWN_MS) return false;
      waiting.push(query);
      kick();
      return true;
    },
    pending: () => [...(current ? [current] : []), ...waiting],
    idle: async () => {
      while (worker) await worker;
    },
    close() {
      closed = true;
      waiting.length = 0;
    },
  };
}
