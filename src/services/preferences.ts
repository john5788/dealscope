// SPDX-License-Identifier: AGPL-3.0-or-later
// Preferences (design §7.5, §10): the free-text note (no automatic effect on ranking; the agent
// applies it) and suggestions your assistant proposes from your feedback, which become explicit ranking
// rules only when you accept them.
import type { Database } from "bun:sqlite";
import { allUserFeedback } from "../db/repo/feedback.ts";
import {
  deleteSuggestion,
  getPreferences,
  insertSuggestion,
  listSuggestions,
  reopenSuggestion,
  resolveSuggestionRow,
  restorePreferences,
  setPreferences,
} from "../db/repo/preferences.ts";
import type { Actor } from "../db/repo/searches.ts";
import { feedbackPatterns, type PreferenceRule } from "../domain/feedback.ts";
import { loadFacts } from "./listing-facts.ts";

export class PreferenceError extends Error {}

export function updatePreferences(
  db: Database,
  userId: number,
  input: { body: string; mode?: "replace" | "append"; by: Actor },
  at: string,
): string {
  const current = getPreferences(db, userId)?.body ?? "";
  const body =
    input.mode === "append" && current ? `${current.trimEnd()}\n${input.body.trim()}` : input.body;
  setPreferences(db, userId, body, input.by, at);
  return body;
}

/** Propose a preference (and optionally a rule). Nothing changes until the user accepts it. */
export function suggestPreference(
  db: Database,
  userId: number,
  s: { body: string; rationale?: string | null; rule?: PreferenceRule | null },
  at: string,
): number {
  if (!s.body.trim()) throw new PreferenceError("Say what the preference is.");
  return insertSuggestion(
    db,
    { userId, body: s.body.trim(), rationale: s.rationale ?? null, rule: s.rule ?? null },
    at,
  );
}

/**
 * Accept or dismiss a suggestion. An accepted one is added to the preferences note, and its rule
 * (if any) starts applying to ranking, visibly, with its own reason text.
 */
export function resolveSuggestion(
  db: Database,
  userId: number,
  id: number,
  decision: "accept" | "dismiss",
  at: string,
): void {
  const s = listSuggestions(db, userId).find((x) => x.id === id);
  db.transaction(() => {
    if (
      !s ||
      !resolveSuggestionRow(db, userId, id, decision === "accept" ? "accepted" : "dismissed", at)
    ) {
      throw new PreferenceError("No such pending suggestion.");
    }
    if (decision === "accept")
      updatePreferences(db, userId, { body: s.body, mode: "append", by: "user" }, at);
  })();
}

/**
 * Patterns in your feedback worth suggesting (for the assistant to propose with suggest_preference).
 * Suggestions already made, accepted or dismissed are never proposed again.
 */
export function feedbackSuggestions(db: Database, userId: number) {
  const mine = allUserFeedback(db, userId).filter((f) => f.author === "user");
  const facts = loadFacts(
    db,
    mine.map((f) => f.listingId),
  );
  const existing = listSuggestions(db, userId)
    .map((s) => s.rule)
    .filter((r): r is PreferenceRule => r !== null);
  return feedbackPatterns(
    mine.map((f) => ({
      vote: f.vote,
      reasons: f.reasons,
      signals: facts.get(f.listingId)?.signals ?? [],
      flags: facts.get(f.listingId)?.classification?.flags ?? [],
    })),
    existing,
  );
}

export type PreferenceNote = ReturnType<typeof getPreferences>;

export function preferenceNote(db: Database, userId: number): PreferenceNote {
  return getPreferences(db, userId);
}

export function suggestionsFor(
  db: Database,
  userId: number,
  status?: "pending" | "accepted" | "dismissed",
) {
  return listSuggestions(db, userId, status);
}

/** Undo helpers: the note as it was; a suggestion removed, or pending again. */
export function putPreferencesBack(db: Database, userId: number, before: PreferenceNote): void {
  restorePreferences(db, userId, before);
}

export function withdrawSuggestion(db: Database, userId: number, id: number): void {
  if (!deleteSuggestion(db, userId, id)) throw new PreferenceError("No such suggestion.");
}

export function reopenSuggestionFor(db: Database, userId: number, id: number): void {
  if (!reopenSuggestion(db, userId, id)) throw new PreferenceError("No such suggestion.");
}
