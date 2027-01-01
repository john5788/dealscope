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

/** Whether a run of this search would send the site requests now. */
function uses(env: Env, userId: number, searchId: number, s: Source<unknown>): boolean {
  const search = getSearch(env.db, userId, searchId);
  if (!search || sourceHold(getSourceHealth(env.db, s.name), env.now())) return false;
  if (env.budget(s.name).exhausted || !s.configured(env.contextFor(s.name).env).ok) return false;
  try {
    const eff = effectiveFor(
      s,
      { owner: env.ownerLimits() },
      getUserSettings(env.db, userId),
      getUserSourceLayers(env.db, userId).get(s.name),
      SearchParamsSchema.parse(JSON.parse(search.params_json)),
    );
    return eff.enabled && s.ready?.({ location: eff.location, settings: eff.options }).ok !== false;
  } catch {
    return false;
  }
}

/**
 * Take room for one more run now: null when there is, or the name of the site it has to wait for.
 * Counts what each site was sent in the last hour, the runs already queued, and those taken here.
 */
export function pacer(env: Env): (userId: number, searchId: number) => string | null {
  const paced = env.sources.flatMap((s) => {
    if (!s.pace) return [];
    const queued = env.queue.waiting() + env.queue.running();
    const used = requestsInLastHour(env.db, s.name, env.now()) + queued * s.pace.perRun;
    return [{ source: s, pace: s.pace, left: s.pace.perHour - used }];
  });
  return (userId, searchId) => {
    const needed = paced.filter((p) => uses(env, userId, searchId, p.source));
    const full = needed.find((p) => p.left < p.pace.perRun);
    if (full) return full.source.displayName;
    for (const p of needed) p.left -= p.pace.perRun;
    return null;
  };
}
