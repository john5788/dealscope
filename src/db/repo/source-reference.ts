// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared reference data from sources, e.g. Craigslist's region list (design §6.3). Not personal.
import type { Database } from "bun:sqlite";

export function getReference(
  db: Database,
  source: string,
  key: string,
): { value: unknown; fetchedAt: string } | null {
  const r = db
    .query<{ value: string; fetchedAt: string }, [string, string]>(
      "SELECT value_json AS value, fetched_at AS fetchedAt FROM source_reference WHERE source = ? AND key = ?",
    )
    .get(source, key);
  return r ? { value: JSON.parse(r.value) as unknown, fetchedAt: r.fetchedAt } : null;
}

export function putReference(
  db: Database,
  source: string,
  key: string,
  value: unknown,
  at: string,
): void {
  db.run(
    `INSERT INTO source_reference (source, key, value_json, fetched_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (source, key) DO UPDATE SET value_json = excluded.value_json,
       fetched_at = excluded.fetched_at`,
    [source, key, JSON.stringify(value), at],
  );
}
