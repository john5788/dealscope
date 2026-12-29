// SPDX-License-Identifier: AGPL-3.0-or-later
// City and ZIP lookup from the embedded US places list (design §6.3). Offline: no geocoding
// service is called. Built from the Census Gazetteer and GeoNames' ZIP mailing names by
// scripts/build-places.ts.
import placesText from "./data/places.txt" with { type: "text" };
import zipNamesText from "./data/zipnames.txt" with { type: "text" };
import zipsText from "./data/zips.txt" with { type: "text" };
import { distanceMiles, type SearchLocation } from "./location.ts";
import { normalizeText } from "./text.ts";

export interface Place {
  label: string;
  city: string;
  state: string;
  zip: string | null;
  lat: number;
  lon: number;
}

interface PlaceRow extends Place {
  key: string;
  land: number;
}

let placeRows: PlaceRow[] | null = null;
let zipNameRows: PlaceRow[] | null = null;
let zipRows: Map<string, { lat: number; lon: number }> | null = null;

function dataLines(text: string): string[][] {
  return text
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split("|"));
}

const toRow = ([city = "", state = "", lat = "", lon = "", zip = "", land = ""]: string[]) => ({
  label: `${city}, ${state}`,
  city,
  state,
  zip: zip || null,
  lat: Number(lat),
  lon: Number(lon),
  key: normalizeText(city),
  land: Number(land) || 0,
});

function places(): PlaceRow[] {
  placeRows ??= dataLines(placesText).map(toRow);
  return placeRows;
}

/**
 * ZIP mailing names that aren't Census places in their state ("Tujunga, CA", inside Los Angeles):
 * one row per ZIP area. Only for placing listings; your home is chosen from Census places.
 */
function zipNames(): PlaceRow[] {
  zipNameRows ??= dataLines(zipNamesText).map(toRow);
  return zipNameRows;
}

function zips(): Map<string, { lat: number; lon: number }> {
  zipRows ??= new Map(
    dataLines(zipsText).map(([zip = "", lat = "", lon = ""]) => [
      zip,
      { lat: Number(lat), lon: Number(lon) },
    ]),
  );
  return zipRows;
}

const STATES = new Set(
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA PR RI SC SD TN TX UT VT VA WA WV WI WY".split(
    " ",
  ),
);

function strip(p: PlaceRow): Place {
  return { label: p.label, city: p.city, state: p.state, zip: p.zip, lat: p.lat, lon: p.lon };
}

/** The ZIP area's centre, named after the nearest place. */
export function placeFromZip(zip: string): Place | null {
  if (!/^\d{5}$/.test(zip)) return null;
  const z = zips().get(zip);
  if (!z) return null;
  let nearest: PlaceRow | undefined;
  let best = Number.POSITIVE_INFINITY;
  const cos = Math.cos((z.lat * Math.PI) / 180);
  for (const p of places()) {
    const d = (p.lat - z.lat) ** 2 + ((p.lon - z.lon) * cos) ** 2;
    if (d < best) {
      best = d;
      nearest = p;
    }
  }
  const city = nearest?.city ?? "";
  const state = nearest?.state ?? "";
  return { label: `${zip} (${city}, ${state})`, city, state, zip, lat: z.lat, lon: z.lon };
}

/** Autocomplete: "Austin", "austin tx", "Austin, TX" or a ZIP. Exact names first, then larger places. */
export function findPlaces(query: string, limit = 10): Place[] {
  const raw = query.trim();
  if (!raw) return [];
  if (/^\d{5}$/.test(raw)) {
    const p = placeFromZip(raw);
    return p ? [p] : [];
  }
  const words = normalizeText(raw).split(" ").filter(Boolean);
  if (words.length === 0) return [];
  const search = (key: string, state: string | null): PlaceRow[] => {
    const found = places().filter((p) => p.key.startsWith(key) && (!state || p.state === state));
    return found.sort(
      (a, b) =>
        Number(b.key === key) - Number(a.key === key) ||
        b.land - a.land ||
        a.label.localeCompare(b.label),
    );
  };
  // A trailing state code ("austin tx") narrows the search, but "liberty hi" may also be a name
  // prefix ("Liberty Hill"), so try both readings: the state reading first.
  const last = words.at(-1)?.toUpperCase();
  const withState =
    words.length > 1 && last && STATES.has(last) ? search(words.slice(0, -1).join(" "), last) : [];
  const out: PlaceRow[] = [];
  const seen = new Set<string>();
  for (const p of [...withState, ...search(words.join(" "), null)]) {
    if (seen.has(p.label)) continue;
    seen.add(p.label);
    out.push(p);
    if (out.length >= limit) break;
  }
  return out.map(strip);
}

const STATE_NAMES: Record<string, string> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  "district of columbia": "DC",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "puerto rico": "PR",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
};

/**
 * The places a listing's "City, ST" or "City, State" names: exact names only, every place of
 * that name in the state (a few states have two), or every ZIP area carrying it as its mailing
 * name (a neighbourhood: "Tujunga, CA"). Anything else ("Irvine area") names none.
 */
function placesNamed(label: string): PlaceRow[] {
  const m = /^\s*([^,]+),\s*([A-Za-z .]+?)\s*$/.exec(label);
  if (!m) return [];
  const rawState = (m[2] as string).trim();
  const state = STATES.has(rawState.toUpperCase())
    ? rawState.toUpperCase()
    : STATE_NAMES[rawState.toLowerCase()];
  if (!state) return [];
  const key = normalizeText(m[1] as string);
  const census = places().filter((p) => p.key === key && p.state === state);
  return census.length ? census : zipNames().filter((p) => p.key === key && p.state === state);
}

/** Farther than this from a region's other postings, a town of that name is another town. */
const SAME_AREA_MILES = 150;

/**
 * The place a town named without its state is, among the places around a point: "IRVINE" near Los
 * Angeles is "Irvine, CA". The nearest one of exactly that name, a Census place before a ZIP area's
 * mailing name; null when none is near ("SFV", "westside", a Stamford in another state). A state
 * code after it counts ("Lancaster Ca").
 */
export function placeNear(town: string, point: { lat: number; lon: number }): Place | null {
  const words = normalizeText(town).split(" ").filter(Boolean);
  const last = words.at(-1)?.toUpperCase() ?? "";
  const state = words.length > 1 && STATES.has(last) ? last : null;
  const key = (state ? words.slice(0, -1) : words).join(" ");
  if (!key) return null;
  for (const rows of [places(), zipNames()]) {
    let best: { row: PlaceRow; miles: number } | null = null;
    for (const row of rows) {
      if (row.key !== key || (state && row.state !== state)) continue;
      const miles = distanceMiles(point, row);
      if (miles <= SAME_AREA_MILES && (!best || miles < best.miles)) best = { row, miles };
    }
    if (best) return strip(best.row);
  }
  return null;
}

/**
 * How far a listing's place is from the search's location, for the nearest place of that name:
 * `miles` to its centre, and `edgeMiles` to its nearest edge (the place as a circle of its land
 * area, never below 0). Null when the place can't be found.
 */
export function placeDistance(
  label: string,
  from: { lat: number; lon: number },
): { miles: number; edgeMiles: number } | null {
  let best: { miles: number; edgeMiles: number } | null = null;
  for (const p of placesNamed(label)) {
    const miles = distanceMiles(from, p);
    const edgeMiles = Math.max(0, miles - Math.sqrt(p.land / Math.PI));
    if (!best || edgeMiles < best.edgeMiles) best = { miles, edgeMiles };
  }
  return best;
}

/**
 * Whether a listing's place is beyond the search's radius: even its nearest edge is farther than
 * the radius. False when the place can't be found: an unknown place is kept, never dropped.
 */
export function beyondRadius(label: string, search: SearchLocation): boolean {
  const d = placeDistance(label, search);
  return d !== null && d.edgeMiles > search.radiusMiles;
}

export function toSearchLocation(place: Place, radiusMiles: number): SearchLocation {
  return { ...place, radiusMiles };
}
