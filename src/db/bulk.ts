// SPDX-License-Identifier: AGPL-3.0-or-later
// Reading about many listings in one query. One query each costs several times as much, and ranking a
// search asks about hundreds of listings in a dozen tables.

/** Ids for a query that has `IN (SELECT value FROM json_each(?))`. */
export const idList = (ids: readonly number[]): string => JSON.stringify(ids);

/** Rows by the listing they're about, in the order of `ids`; a listing with none has an empty list. */
export function byListing<R, T>(
  ids: readonly number[],
  rows: readonly R[],
  listingOf: (row: R) => number,
  value: (row: R) => T,
): Map<number, T[]> {
  const out = new Map<number, T[]>(ids.map((id) => [id, []]));
  for (const r of rows) out.get(listingOf(r))?.push(value(r));
  return out;
}

/** One row per listing, in the order of `ids`; a listing without one is left out. */
export function oneEach<R, T>(
  ids: readonly number[],
  rows: readonly R[],
  listingOf: (row: R) => number,
  value: (row: R) => T,
): Map<number, T> {
  const found = new Map(rows.map((r) => [listingOf(r), r]));
  const out = new Map<number, T>();
  for (const id of ids) {
    const r = found.get(id);
    if (r !== undefined) out.set(id, value(r));
  }
  return out;
}
