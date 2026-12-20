// SPDX-License-Identifier: AGPL-3.0-or-later
// Members' quotas (design §4.5), checked when searches and wants are created, promoted, brought
// back or rescheduled. The owner sets them in config.toml (or the Admin page) and has none.
import { listSearches } from "../db/repo/searches.ts";
import { listWants } from "../db/repo/wants.ts";
import type { Env } from "./env.ts";
import { ServiceError } from "./service-error.ts";

interface Who {
  userId: number;
  role: "owner" | "member";
}

export type QuotaKind = "saved_searches" | "scratch_searches" | "wants";

const LABELS: Record<QuotaKind, string> = {
  saved_searches: "saved searches",
  scratch_searches: "active scratch searches",
  wants: "wants",
};

function used(env: Env, userId: number, kind: QuotaKind): number {
  if (kind === "wants") return listWants(env.db, userId).length;
  return listSearches(env.db, userId, {
    kind: kind === "saved_searches" ? "saved" : "scratch",
  }).length;
}

/** Refuse one more of something when a member is at their limit. */
export function checkQuota(env: Env, who: Who, kind: QuotaKind, adding = 1): void {
  if (who.role === "owner") return;
  const limit = env.instance.get().quotas[kind];
  if (used(env, who.userId, kind) + adding > limit) {
    throw new ServiceError(
      `You can have at most ${limit} ${LABELS[kind]} on this Dealscope. ${
        kind === "wants" ? "Delete one" : "Archive or delete one"
      } first, or ask the owner for more.`,
      "conflict",
    );
  }
}

/** Refuse a schedule more frequent than members may use. Manual (null) is always fine. */
export function checkSchedule(env: Env, who: Who, minutes: number | null | undefined): void {
  if (who.role === "owner" || minutes === null || minutes === undefined) return;
  const hours = env.instance.get().quotas.min_schedule_hours;
  if (minutes < hours * 60) {
    throw new ServiceError(
      `Schedules on this Dealscope can't be more often than every ${hours} h.`,
    );
  }
}
