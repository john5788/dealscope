// SPDX-License-Identifier: AGPL-3.0-or-later
// Search operators (reference notes §6): -word excludes, +word requires, "a phrase" is required.
// Sources get only the positive terms; titles are filtered after they answer.
import { normalizeText } from "./text.ts";

export class QuerySyntaxError extends Error {}

export interface ParsedQuery {
  raw: string;
  /** What sources are sent: plain and required terms, in order. */
  text: string;
  required: string[];
  excluded: string[];
  hasFilters: boolean;
}

const TOKEN = /([+-]?)"([^"]*)"?|(\S+)/g;

export function parseQuery(raw: string): ParsedQuery {
  const positive: string[] = [];
  const required: string[] = [];
  const excluded: string[] = [];
  for (const m of raw.matchAll(TOKEN)) {
    let sign: string;
    let term: string;
    let quoted: boolean;
    if (m[3] !== undefined) {
      const word = m[3];
      sign = word[0] === "+" || word[0] === "-" ? word[0] : "";
      term = word.slice(sign.length);
      quoted = false;
    } else {
      sign = m[1] ?? "";
      term = m[2] ?? "";
      quoted = true;
    }
    term = term.split(/\s+/).filter(Boolean).join(" ");
    if (!normalizeText(term)) continue; // a lone sign or punctuation
    if (sign === "-") {
      excluded.push(term);
      continue;
    }
    positive.push(term);
    if (sign === "+" || quoted) required.push(term);
  }
  if (positive.length === 0)
    throw new QuerySyntaxError("Add at least one search word; -words only exclude.");
  const req = [...new Set(required)];
  const exc = [...new Set(excluded)];
  return {
    raw,
    text: positive.join(" "),
    required: req,
    excluded: exc,
    hasFilters: req.length + exc.length > 0,
  };
}

/** Required terms must appear in the title and excluded ones must not (substring, normalized). */
export function matchesTitle(q: ParsedQuery, title: string): boolean {
  const t = normalizeText(title);
  return (
    q.required.every((term) => t.includes(normalizeText(term))) &&
    !q.excluded.some((term) => t.includes(normalizeText(term)))
  );
}

/** The query without operators, for scoring; the raw text if it doesn't parse. */
export function scoringText(raw: string): string {
  try {
    return parseQuery(raw).text;
  } catch {
    return raw;
  }
}
