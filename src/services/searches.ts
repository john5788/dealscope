// SPDX-License-Identifier: AGPL-3.0-or-later
// Saved and scratch searches (design §7.1). Scratch searches let the agent explore wording
// without cluttering the sidebar; they expire unless promoted.
import type { Database } from "bun:sqlite";
import { getListings, goneAmong, searchSpans } from "../db/repo/listings.ts";
import { listRuns, type RunRow, type RunTrigger } from "../db/repo/runs.ts";
import {
  type Actor,
  deleteSearchRow,
  dropSearchLinks,
  getSearch,
  insertSearch,
  listSearches,
  type SearchKind,
  type SearchPatch,
  type SearchRow,
  touchSearches,
  updateSearch,
} from "../db/repo/searches.ts";
import { listWants } from "../db/repo/wants.ts";
import { latestRun, searchListingStates } from "../domain/derive.ts";
import { parseQuery } from "../domain/query-syntax.ts";
import { searchDue } from "../domain/schedule.ts";
import { type SearchParams, SearchParamsSchema } from "../domain/source-settings.ts";
import type { Env } from "./env.ts";
import type { RunResult } from "./runs.ts";
import { createWant, type WantCreated } from "./wants.ts";

export type { RunRow, SearchRow };

export const SCRATCH_DAYS = 7;

export class SearchError extends Error {}

export interface SearchInput {
  query: string;
  kind: "saved" | "scratch";
  name?: string;
  params?: SearchParams;
  scheduleMinutes?: number | null;
  createdBy: Actor;
}

export function createSearch(
  db: Database,
  userId: number,
  input: SearchInput,
  at: string,
): SearchRow {
  try {
    parseQuery(input.query);
  } catch (err) {
    throw new SearchError((err as Error).message);
  }
  const params = SearchParamsSchema.parse(input.params ?? {});
  const expiresAt =
    input.kind === "scratch"
      ? new Date(Date.parse(at) + SCRATCH_DAYS * 24 * 3600 * 1000).toISOString()
      : null;
  const id = insertSearch(db, {
    userId,
    kind: input.kind,
    name: input.name?.trim() || input.query.trim(),
    query: input.query.trim(),
    paramsJson: JSON.stringify(params),
    scheduleMinutes: input.scheduleMinutes ?? null,
    expiresAt,
    createdBy: input.createdBy,
    createdAt: at,
  });
  return getSearch(db, userId, id) as SearchRow;
}

function scratch(db: Database, userId: number, searchId: number): SearchRow {
  const s = getSearch(db, userId, searchId);
  if (!s || s.archived_at) throw new SearchError("No such search.");
  if (s.kind !== "scratch") throw new SearchError("Only scratch searches can be promoted.");
  return s;
}

/** Keep a scratch search: it becomes a saved search and no longer expires. */
export function promoteSearch(db: Database, userId: number, searchId: number): SearchRow {
  scratch(db, userId, searchId);
  updateSearch(db, userId, searchId, { kind: "saved", expiresAt: null });
  return getSearch(db, userId, searchId) as SearchRow;
}

/** Turn a scratch search into a want from its words; the scratch search is archived. */
/**
 * A want from a search's words. A scratch search is archived, its exploring done; a saved search
 * stays, since you chose to keep it. A want's own searches can't be turned into another want.
 */
export function searchToWant(
  db: Database,
  userId: number,
  searchId: number,
  createdBy: Actor,
  at: string,
): WantCreated & { archived: boolean } {
  const s = getSearch(db, userId, searchId);
  if (!s || s.archived_at) throw new SearchError("No such search.");
  if (s.kind === "want") throw new SearchError("This search already belongs to a want.");
  return db.transaction(() => {
    const created = createWant(
      db,
      userId,
      {
        spec: parseQuery(s.query).text,
        params: SearchParamsSchema.parse(JSON.parse(s.params_json)),
        createdBy,
      },
      at,
    );
    const archived = s.kind === "scratch";
    if (archived) updateSearch(db, userId, searchId, { archivedAt: at });
    return { ...created, archived };
  })();
}

// ------------------------------------------------------------------- listing, editing, deleting

export interface SearchSummary {
  id: number;
  kind: SearchKind;
  wantId: number | null;
  name: string;
  query: string;
  params: SearchParams;
  scheduleMinutes: number | null;
  expiresAt: string | null;
  createdBy: Actor;
  createdAt: string;
  archivedAt: string | null;
  lastUsedAt: string;
  latestRun: { id: number; seq: number; status: string; finishedAt: string | null } | null;
  /**
   * When the scheduler next runs this saved search (it may be in the past: due now); null when it
   * has no schedule or the scheduler is off. A want's searches run on the want's schedule.
   */
  nextRunAt: string | null;
  counts: { total: number; new: number; missing: number; gone: number };
}

/** When a scheduled thing is due, for showing: never run means due since it was created. */
export function shownDue(due: Date, createdAt: string): string {
  return due.getTime() === 0 ? createdAt : due.toISOString();
}

/**
 * A search with its latest run and counts. `scheduling`: whether the instance's scheduler is on;
 * off, nothing has a next run.
 */
export function summarizeSearch(
  db: Database,
  s: SearchRow,
  scheduling: boolean,
  now: string,
): SearchSummary {
  const runs = listRuns(db, s.id);
  const latest = latestRun(runs);
  const spans = searchSpans(db, s.id);
  const listings = getListings(
    db,
    spans.map((x) => x.listingId),
  );
  const gone = goneAmong(db, [...listings.keys()], now);
  const states = searchListingStates({
    runs,
    spans,
    sourceOf: (id) => listings.get(id)?.source ?? "",
    isGone: (id) => gone.has(id),
  });
  return {
    id: s.id,
    kind: s.kind,
    wantId: s.want_id,
    name: s.name,
    query: s.query,
    params: SearchParamsSchema.parse(JSON.parse(s.params_json)),
    scheduleMinutes: s.schedule_minutes,
    expiresAt: s.expires_at,
    createdBy: s.created_by,
    createdAt: s.created_at,
    archivedAt: s.archived_at,
    lastUsedAt: s.last_used_at,
    latestRun: latest
      ? { id: latest.id, seq: latest.seq, status: latest.status, finishedAt: latest.finishedAt }
      : null,
    nextRunAt:
      scheduling && s.kind === "saved" && !s.archived_at && s.schedule_minutes
        ? shownDue(searchDue(s.id, s.schedule_minutes, runs.at(-1) ?? null), s.created_at)
        : null,
    counts: {
      total: states.length,
      new: states.filter((x) => x.new).length,
      missing: states.filter((x) => x.missing).length,
      gone: states.filter((x) => x.gone).length,
    },
  };
}

export function searchSummaries(
  db: Database,
  userId: number,
  scheduling: boolean,
  now: string,
  opts: { kind?: SearchKind; includeArchived?: boolean } = {},
): SearchSummary[] {
  return listSearches(db, userId, opts).map((s) => summarizeSearch(db, s, scheduling, now));
}

export function requireSearch(db: Database, userId: number, searchId: number): SearchRow {
  const s = getSearch(db, userId, searchId);
  if (!s) throw new SearchError("No such search.");
  return s;
}

export interface SearchEdit {
  name?: string;
  query?: string;
  params?: SearchParams;
  scheduleMinutes?: number | null;
  /** True archives it; false brings it back. */
  archived?: boolean;
  /** Keep a scratch search: it becomes a saved search. */
  promote?: boolean;
}

/** Edit a saved or scratch search; returns it before and after. Want searches belong to the want. */
export function editSearch(
  db: Database,
  userId: number,
  searchId: number,
  e: SearchEdit,
  at: string,
): { before: SearchRow; after: SearchRow } {
  const before = requireSearch(db, userId, searchId);
  if (before.kind === "want") {
    throw new SearchError("This search belongs to a want; change the want's queries instead.");
  }
  if (e.query !== undefined) {
    try {
      parseQuery(e.query);
    } catch (err) {
      throw new SearchError((err as Error).message);
    }
  }
  if (e.promote && before.kind !== "scratch")
    throw new SearchError("Only scratch searches can be promoted.");
  const patch: SearchPatch = {};
  if (e.name !== undefined) patch.name = e.name.trim() || before.name;
  if (e.query !== undefined) patch.query = e.query.trim();
  if (e.params !== undefined) patch.paramsJson = JSON.stringify(SearchParamsSchema.parse(e.params));
  if (e.scheduleMinutes !== undefined) patch.scheduleMinutes = e.scheduleMinutes;
  if (e.archived !== undefined) patch.archivedAt = e.archived ? at : null;
  if (e.promote) {
    patch.kind = "saved";
    patch.expiresAt = null;
  }
  if (Object.keys(patch).length === 0) throw new SearchError("Nothing to change.");
  db.transaction(() => {
    updateSearch(db, userId, searchId, patch);
    // An archived search stops running and lets go of its listings (design §5.3).
    if (e.archived === true && !before.archived_at) dropSearchLinks(db, searchId);
    touchSearches(db, userId, [searchId], at);
  })();
  return { before, after: requireSearch(db, userId, searchId) };
}

/** Put a search's editable fields back as they were (undo). */
export function restoreSearch(db: Database, userId: number, before: SearchRow): void {
  updateSearch(db, userId, before.id, {
    kind: before.kind,
    name: before.name,
    query: before.query,
    paramsJson: before.params_json,
    scheduleMinutes: before.schedule_minutes,
    expiresAt: before.expires_at,
    archivedAt: before.archived_at,
  });
}

/**
 * Delete a search with its runs, links, hides and changes (design §5.1). The listings it found keep
 * their prices; the daily cleanup removes those nothing else needs (design §5.3). An assistant may
 * delete only its own scratch searches unless you asked it to (design §10.4). Want searches go
 * with their want.
 */
export function deleteSearch(
  db: Database,
  userId: number,
  searchId: number,
  who: { actor: Actor; userAsked?: boolean },
): SearchRow {
  const s = requireSearch(db, userId, searchId);
  if (s.kind === "want")
    throw new SearchError("This search belongs to a want; delete the want instead.");
  if (
    who.actor === "agent" &&
    !who.userAsked &&
    !(s.kind === "scratch" && s.created_by === "agent")
  ) {
    throw new SearchError(
      "You can delete only your own scratch searches. Archive it instead, or delete it if the user explicitly asked (userAsked: true).",
    );
  }
  deleteSearchRow(db, userId, searchId);
  return s;
}

export function searchRuns(db: Database, userId: number, searchId: number): RunRow[] {
  requireSearch(db, userId, searchId);
  return listRuns(db, searchId).reverse();
}

// ----------------------------------------------------------------------------------------- runs

/**
 * Run one of the user's searches now (run_search), through the queue (design §12): it waits its
 * turn, and joins the search's run if one is already queued or running.
 */
export async function runSearchNow(
  env: Env,
  userId: number,
  searchId: number,
  trigger: RunTrigger,
): Promise<RunResult> {
  requireSearch(env.db, userId, searchId);
  return env.queue.run({ userId, searchId, trigger });
}

/** Run several searches through the queue, which paces them; a failure doesn't stop the rest. */
export async function runSearchesNow(
  env: Env,
  userId: number,
  searchIds: readonly number[],
  trigger: RunTrigger,
): Promise<{ searchId: number; result: RunResult | null; error: string | null }[]> {
  return Promise.all(
    searchIds.map(async (searchId) => {
      try {
        return {
          searchId,
          result: await runSearchNow(env, userId, searchId, trigger),
          error: null,
        };
      } catch (err) {
        return { searchId, result: null, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}

/** run_all: every saved search, and the searches of every active want. */
export function runAllTargets(db: Database, userId: number): number[] {
  const saved = listSearches(db, userId, { kind: "saved" }).map((s) => s.id);
  const active = new Set(
    listWants(db, userId)
      .filter((w) => w.status === "active")
      .map((w) => w.id),
  );
  const wanted = listSearches(db, userId, { kind: "want" })
    .filter((s) => s.want_id !== null && active.has(s.want_id))
    .map((s) => s.id);
  return [...saved, ...wanted];
}

/** Bring an archived search back (undo of turning it into a want). */
export function unarchiveSearch(db: Database, userId: number, searchId: number): void {
  updateSearch(db, userId, searchId, { archivedAt: null });
}

/** Restore an archived saved or scratch search: it runs again, and counts as used now. */
export function restoreArchivedSearch(
  db: Database,
  userId: number,
  searchId: number,
  at: string,
): SearchRow {
  const s = requireSearch(db, userId, searchId);
  if (s.kind === "want")
    throw new SearchError("This search belongs to a want; restore the want instead.");
  if (!s.archived_at) throw new SearchError("This search isn't archived.");
  updateSearch(db, userId, searchId, { archivedAt: null });
  touchSearches(db, userId, [searchId], at);
  return requireSearch(db, userId, searchId);
}
