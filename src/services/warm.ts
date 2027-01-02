// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranks what find_deals reads ahead of the next call (design §11). What it just set going, the
// searches' runs and eBay's prices, changes the scores after the answer, and some change with the
// clock. On a small server ranking it all again takes seconds; this spends them while nobody waits.
// It asks a site for nothing the next call wouldn't.
import type { Database } from "bun:sqlite";
import { listSearches } from "../db/repo/searches.ts";
import { listWants } from "../db/repo/wants.ts";
import { unmeasured } from "../db/timing.ts";
import {
  askingDone,
  loadingPrices,
  planWantsAsking,
  refreshAskingForWants,
} from "./comparables.ts";
import type { Env } from "./env.ts";
import { rankAhead } from "./results.ts";

/** For this long after a call, its rankings are kept ready for the next. */
const WARM_FOR_MS = 2 * 3600_000;
/** How often they're looked at; one that would end before the next look is made again. */
const EVERY_MS = 5 * 60_000;

/** The active wants and saved searches find_deals reads, and each one's view. */
export function dealViews(db: Database, userId: number) {
  const activeWants = listWants(db, userId).filter((x) => x.status === "active");
  const saved = listSearches(db, userId, { kind: "saved" });
  return {
    activeWants,
    saved,
    views: [
      ...activeWants.map((w) => ({ wantId: w.id })),
      ...saved.map((s) => ({ searchId: s.id })),
    ],
  };
}

const rounds = new WeakMap<Env, Map<number, number>>();

/**
 * Once what this call set going is done, fetch the prices the runs' finds are missing and rank it
 * all; then keep it ranked until WARM_FOR_MS after the last call.
 */
export function keepWarm(env: Env, userId: number, going: readonly Promise<unknown>[]): void {
  const mine = rounds.get(env) ?? new Map<number, number>();
  rounds.set(env, mine);
  const round = (mine.get(userId) ?? 0) + 1;
  mine.set(userId, round);
  const until = Date.now() + WARM_FOR_MS;
  const over = () => mine.get(userId) !== round || env.queue.closed() || Date.now() > until;
  const rank = async () => {
    planWantsAsking(env, userId, EVERY_MS);
    await rankAhead(
      env.db,
      userId,
      dealViews(env.db, userId).views,
      env.now().toISOString(),
      env.rankingWeights(),
      loadingPrices(env),
      EVERY_MS,
    );
  };
  const look = async (first: boolean): Promise<void> => {
    if (over()) return;
    if (first) await askingDone(env);
    if (over()) return;
    if (first && going.length) await refreshAskingForWants(env, userId, { all: true });
    if (over()) return;
    await rank();
    if (over()) return;
    setTimeout(() => run(false), EVERY_MS).unref();
  };
  const run = (first: boolean) =>
    void look(first).catch((err: unknown) =>
      env.log?.warn("ranking ahead of the next find_deals failed", { error: String(err) }),
    );
  unmeasured(() => void Promise.allSettled(going).then(() => run(true)));
}
