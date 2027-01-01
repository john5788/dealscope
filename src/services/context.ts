// SPDX-License-Identifier: AGPL-3.0-or-later
// The start of every conversation (get_context, design §9.2, §10.3) and catching up on the change
// log (whats_changed). Personal: everything here is the caller's own, plus shared facts.
import type { Database } from "bun:sqlite";
import { listChanges, newestChangeId } from "../db/repo/changes.ts";
import { currentPrice, getListings } from "../db/repo/listings.ts";
import { listMarks } from "../db/repo/marks.ts";
import { listNotes } from "../db/repo/notes.ts";
import { getPreferences, listSuggestions } from "../db/repo/preferences.ts";
import { getSourceHealth } from "../db/repo/source-health.ts";
import { getUser } from "../db/repo/users.ts";
import { listWants } from "../db/repo/wants.ts";
import { targetMet } from "../domain/derive.ts";
import { sourceHold } from "../domain/schedule.ts";
import { loadingPrices } from "./comparables.ts";
import type { Env } from "./env.ts";
import { rankAhead, results } from "./results.ts";
import { type SearchSummary, searchSummaries } from "./searches.ts";
import { sourceReadiness } from "./settings.ts";
import { wantTargets } from "./wants.ts";

const price = currentPrice;

export interface ContextView {
  user: { username: string; displayName: string; role: string };
  preferences: { body: string; updatedAt: string } | null;
  wants: {
    id: number;
    name: string;
    status: string;
    /** The products it wants, by name. */
    products: string[];
    /** The whole product line it wants, by name. */
    line: string | null;
    targetPrice: number | null;
    maxPrice: number | null;
    createdBy: string;
    best: {
      listingId: number;
      title: string;
      price: number | null;
      level: string;
      score: number;
    }[];
  }[];
  marked: {
    listingId: number;
    title: string;
    url: string;
    price: number | null;
    verdict: string | null;
    targetPrice: number | null;
    targetMet: boolean;
    tooMuch: boolean;
    notes: string[];
  }[];
  searches: Pick<SearchSummary, "id" | "kind" | "name" | "query" | "latestRun" | "counts">[];
  /**
   * status is "not_configured" when it can't search for you yet, with the reason (a location);
   * "degraded" or "blocked" says why, and whether runs skip it for now.
   */
  sources: { name: string; status: string; ownerEnabled: boolean; reason: string | null }[];
  suggestions: { id: number; body: string; rationale: string | null }[];
  /** The newest change-log id: pass it to whats_changed later to hear only what's new. */
  changesCursor: number;
}

/** How many of a want's best matches the context shows. */
export const CONTEXT_BEST = 3;
export const CONTEXT_MARKED = 50;

export async function getContext(env: Env, userId: number, now: string): Promise<ContextView> {
  const { db } = env;
  const user = getUser(db, userId);
  if (!user) throw new Error(`no user ${userId}`);
  const prefs = getPreferences(db, userId);
  const weights = env.rankingWeights();
  const active = listWants(db, userId).filter((w) => w.status === "active");
  await rankAhead(
    db,
    userId,
    active.map((w) => ({ wantId: w.id })),
    now,
    weights,
    loadingPrices(env),
  );
  const wants = listWants(db, userId).map((w) => {
    const found =
      w.status === "active"
        ? results(db, userId, { wantId: w.id }, now, weights, loadingPrices(env)).items
        : [];
    // A possible scam isn't a best match, and these short rows have no warnings to say it is one.
    const top = found
      .filter((r) => r.level !== "mismatch" && !r.possibleScam)
      .slice(0, CONTEXT_BEST);
    const ls = getListings(
      db,
      top.map((t) => t.listingId),
    );
    const targets = wantTargets(db, w);
    return {
      id: w.id,
      name: w.name,
      status: w.status,
      products: targets.products.map((p) => p.displayName),
      line: targets.line?.name ?? null,
      targetPrice: w.targetPrice,
      maxPrice: w.maxPrice,
      createdBy: w.createdBy,
      best: top.map((t) => ({
        listingId: t.listingId,
        title: ls.get(t.listingId)?.title ?? "",
        price: price(db, t.listingId),
        level: t.level ?? "match",
        score: t.score,
      })),
    };
  });
  const marks = listMarks(db, userId).slice(0, CONTEXT_MARKED);
  const ls = getListings(
    db,
    marks.map((m) => m.listingId),
  );
  const owner = env.ownerLimits();
  return {
    user: { username: user.username, displayName: user.display_name, role: user.role },
    preferences: prefs ? { body: prefs.body, updatedAt: prefs.updatedAt } : null,
    wants,
    marked: marks.map((m) => {
      const p = price(db, m.listingId);
      return {
        listingId: m.listingId,
        title: ls.get(m.listingId)?.title ?? "",
        url: ls.get(m.listingId)?.url ?? "",
        price: p,
        verdict: m.verdict,
        targetPrice: m.targetPrice,
        targetMet: targetMet(m.targetPrice, p),
        tooMuch: m.tooMuchAt !== null,
        notes: listNotes(db, userId, m.listingId).map((n) => n.body),
      };
    }),
    searches: searchSummaries(db, userId, env.scheduling(), now)
      .filter((s) => s.kind !== "want")
      .map(({ id, kind, name, query, latestRun, counts }) => ({
        id,
        kind,
        name,
        query,
        latestRun,
        counts,
      })),
    sources: env.sources.map((s) => {
      const ready = sourceReadiness(env, userId, s);
      const health = getSourceHealth(db, s.name);
      const hold = sourceHold(health, new Date(now));
      // Health is the instance's: no error text, which may hold someone else's search.
      const why = !ready.ok
        ? ready.reason
        : hold
          ? `${s.displayName} ${hold.reason}`
          : health?.status === "degraded"
            ? `${s.displayName} failed ${health.consecutive_failures} time${health.consecutive_failures === 1 ? "" : "s"} in a row; runs try it again`
            : null;
      return {
        name: s.name,
        status: ready.ok ? (health?.status ?? "ok") : "not_configured",
        ownerEnabled: owner[s.name].enabled,
        reason: why ?? null,
      };
    }),
    suggestions: listSuggestions(db, userId, "pending").map((s) => ({
      id: s.id,
      body: s.body,
      rationale: s.rationale,
    })),
    changesCursor: newestChangeId(db, userId),
  };
}

export interface ChangeView {
  id: number;
  kind: string;
  listingId: number;
  title: string;
  url: string;
  searchId: number | null;
  wantId: number | null;
  oldValue: number | null;
  newValue: number | null;
  createdAt: string;
}

/** Your change log after a cursor, oldest first, with the cursor to use next time. */
export function whatsChanged(
  db: Database,
  userId: number,
  since: number,
  limit: number,
): { changes: ChangeView[]; cursor: number; more: boolean } {
  const rows = listChanges(db, userId, { sinceId: since, limit: limit + 1 });
  const shown = rows.slice(0, limit);
  const ls = getListings(db, [...new Set(shown.map((c) => c.listingId))]);
  return {
    changes: shown.map((c) => ({
      id: c.id,
      kind: c.kind,
      listingId: c.listingId,
      title: ls.get(c.listingId)?.title ?? "",
      url: ls.get(c.listingId)?.url ?? "",
      searchId: c.searchId,
      wantId: c.wantId,
      oldValue: c.oldValue,
      newValue: c.newValue,
      createdAt: c.createdAt,
    })),
    cursor: shown.at(-1)?.id ?? since,
    more: rows.length > limit,
  };
}
