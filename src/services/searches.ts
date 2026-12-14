// SPDX-License-Identifier: AGPL-3.0-or-later
// Saved and scratch searches (design §7.1). Scratch searches let the agent explore wording
// without cluttering the sidebar; they expire unless promoted.
import type { Database } from "bun:sqlite";
import {
  type Actor,
  getSearch,
  insertSearch,
  type SearchRow,
  updateSearch,
} from "../db/repo/searches.ts";
import { parseQuery } from "../domain/query-syntax.ts";
import { type SearchParams, SearchParamsSchema } from "../domain/source-settings.ts";
import { createWant, type WantCreated } from "./wants.ts";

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
export function scratchToWant(
  db: Database,
  userId: number,
  searchId: number,
  createdBy: Actor,
  at: string,
): WantCreated {
  const s = scratch(db, userId, searchId);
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
    updateSearch(db, userId, searchId, { archivedAt: at });
    return created;
  })();
}
