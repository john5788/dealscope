// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs nobody waits for (scheduled ones, and find_deals' refresh behind its answer) are spread out, for
// sites that refuse requests when they come too fast (design §12). A run someone asked for isn't held
// back: the owner's request budget is the only limit there.

import { getSearch } from "../db/repo/searches.ts";
import { getUserSettings, getUserSourceLayers } from "../db/repo/settings.ts";
import { getSourceHealth } from "../db/repo/source-health.ts";
import { requestsInLastHour } from "../db/repo/usage.ts";
import { sourceHold } from "../domain/schedule.ts";
import { SearchParamsSchema } from "../domain/source-settings.ts";
import type { Source } from "../sources/types.ts";
import type { Env } from "./env.ts";
import { effectiveFor } from "./runs.ts";

/** How many pages a run of this search would ask the site for now; 0 when it wouldn't. */
function pagesOf(env: Env, userId: number, searchId: number, s: Source<unknown>): number {
  const search = getSearch(env.db, userId, searchId);
  if (!search || sourceHold(getSourceHealth(env.db, s.name), env.now())) return 0;
  if (env.budget(s.name).exhausted || !s.configured(env.contextFor(s.name).env).ok) return 0;
  try {
    const eff = effectiveFor(
      s,
      { owner: env.ownerLimits() },
      getUserSettings(env.db, userId),
      getUserSourceLayers(env.db, userId).get(s.name),
      SearchParamsSchema.parse(JSON.parse(search.params_json)),
    );
    const ready = s.ready?.({ location: eff.location, settings: eff.options }).ok !== false;
    return eff.enabled && ready ? eff.maxPages : 0;
  } catch {
    return 0;
  }
}

/** The sites one run has to leave for later, and whether others are left for it to search. */
export interface Turn {
  full: Source<unknown>[];
  others: boolean;
  /** It runs, without the full ones: count its requests to the rest. */
  take(): void;
}

/**
 * Looks at each run's turn: which sites have had their share of requests this hour. Counts what each
 * was sent in the last hour, the runs already queued, and those taken here. A run that alone takes
 * more than the share goes when the site has had none.
 */
export function pacer(env: Env): (userId: number, searchId: number) => Turn {
  const left = new Map<Source<unknown>, number>();
  const cost = (userId: number, searchId: number, s: Source<unknown>) => {
    const pages = s.pace ? pagesOf(env, userId, searchId, s) : 0;
    return pages && s.pace ? Math.min(s.pace.perRun(pages), s.pace.perHour) : 0;
  };
  for (const s of env.sources) {
    if (!s.pace) continue;
    const queued = env.queue
      .jobs()
      .filter((j) => !j.skip?.includes(s.name))
      .reduce((n, j) => n + cost(j.userId, j.searchId, s), 0);
    left.set(s, s.pace.perHour - requestsInLastHour(env.db, s.name, env.now()) - queued);
  }
  return (userId, searchId) => {
    const needs = [...left.keys()].map((s) => ({ s, n: cost(userId, searchId, s) }));
    const full = needs.filter(({ s, n }) => n > (left.get(s) ?? 0)).map(({ s }) => s);
    return {
      full,
      others: env.sources.some((s) => !full.includes(s) && pagesOf(env, userId, searchId, s) > 0),
      take: () => {
        for (const { s, n } of needs) if (!full.includes(s)) left.set(s, (left.get(s) ?? 0) - n);
      },
    };
  };
}
