// SPDX-License-Identifier: AGPL-3.0-or-later
// A resolved search location (design §6.3). Users type a city or ZIP; coordinates come from the
// embedded places list. Radius is always in miles; each source converts to its site's unit.

export interface SearchLocation {
  /** What the user picked, e.g. "Austin, TX". */
  label: string;
  city: string;
  state: string;
  zip: string | null;
  lat: number;
  lon: number;
  radiusMiles: number;
}

export const KM_PER_MILE = 1.609344;

export function milesToKm(miles: number): number {
  return miles * KM_PER_MILE;
}

/** Great-circle distance in miles. */
export function distanceMiles(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 3958.7613 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * For sites with fixed radius choices: the smallest step at or above the requested radius, so
 * the search covers at least what was asked; the largest step if none is big enough.
 */
export function snapUpToStep(value: number, steps: readonly number[]): number {
  const sorted = [...steps].sort((a, b) => a - b);
  return sorted.find((s) => s >= value) ?? sorted.at(-1) ?? value;
}

/** The n items nearest the point, closest first, with their distance in miles. */
export function nearest<T extends { lat: number; lon: number }>(
  point: { lat: number; lon: number },
  items: readonly T[],
  n: number,
): (T & { distanceMiles: number })[] {
  return items
    .map((item) => ({ ...item, distanceMiles: distanceMiles(point, item) }))
    .sort((a, b) => a.distanceMiles - b.distanceMiles)
    .slice(0, n);
}
