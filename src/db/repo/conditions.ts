// SPDX-License-Identifier: AGPL-3.0-or-later
// Condition signals (design §7.6): shared facts about a listing's state, from rules, people and
// agents. The rules' signals are recomputed with each classification.
import type { Database } from "bun:sqlite";
import type { ConditionSignal, ExtractedSignal } from "../../domain/conditions.ts";
import { byListing, idList } from "../bulk.ts";

export interface SignalRow {
  listingId: number;
  signal: ConditionSignal;
  value: string | null;
  source: string;
  userId: number | null;
  confidence: number;
  createdAt: string;
}

export function replaceRuleSignals(
  db: Database,
  listingId: number,
  signals: readonly ExtractedSignal[],
  at: string,
): void {
  db.run("DELETE FROM condition_signals WHERE listing_id = ? AND source = 'rules'", [listingId]);
  for (const s of signals) {
    db.run(
      `INSERT INTO condition_signals (listing_id, signal, value, source, user_id, confidence, created_at)
       VALUES (?, ?, ?, 'rules', NULL, ?, ?)`,
      [listingId, s.signal, s.value, s.confidence, at],
    );
  }
}

export function addSignal(db: Database, s: Omit<SignalRow, "createdAt">, at: string): void {
  db.run(
    `INSERT INTO condition_signals (listing_id, signal, value, source, user_id, confidence, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [s.listingId, s.signal, s.value, s.source, s.userId, s.confidence, at],
  );
}

export function signalsFor(db: Database, listingIds: readonly number[]): Map<number, SignalRow[]> {
  const rows = db
    .query<SignalRow, [string]>(
      `SELECT listing_id AS listingId, signal, value, source, user_id AS userId, confidence,
         created_at AS createdAt
       FROM condition_signals WHERE listing_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(idList(listingIds));
  return byListing(
    listingIds,
    rows,
    (r) => r.listingId,
    (r) => r,
  );
}
