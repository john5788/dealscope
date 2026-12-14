// SPDX-License-Identifier: AGPL-3.0-or-later
// Condition signals (design §7.6): for parts, damage, wear, shutter count, battery and bundled
// extras. They affect price, never which product a listing is. Generic wording rules only.

export type ConditionSignal =
  | "for_parts"
  | "damaged"
  | "bad_condition"
  | "shutter_count"
  | "battery"
  | "bundle"
  | "scam";

export interface ExtractedSignal {
  signal: ConditionSignal;
  value: string | null;
  confidence: number;
}

const FROM_TITLE = 0.8;
const FROM_DESCRIPTION = 0.6;

const PHRASES: { signal: ConditionSignal; pattern: RegExp }[] = [
  {
    signal: "for_parts",
    pattern:
      /\b(for parts|parts only|parts or repair|for repair|not working|doesn'?t work|does not work|won'?t (turn|power) on|broken|as[- ]is|no power|dead)\b/g,
  },
  {
    signal: "damaged",
    pattern: /\b(cracked|cracks?|shattered|damaged|water damage|dented|bent)\b/g,
  },
  {
    signal: "bad_condition",
    pattern:
      /\b(heavy wear|heavily (used|worn)|deep scratch(es)?|rough condition|poor condition)\b/g,
  },
  {
    signal: "bundle",
    pattern:
      /\b(bundle|extra batter(y|ies)|with (the )?(original )?box|box and (all )?(accessories|charger)|with charger)\b|\+\s*(extra|charger|box|case)/g,
  },
];

const NEGATION = /\b(no|not|never|without|zero|isn'?t|wasn'?t)\s+(\w+\s+)?$/;

/** True when one of the two words before the match negates it ("no cracks", "not broken"). */
function negated(text: string, index: number): boolean {
  return NEGATION.test(text.slice(Math.max(0, index - 24), index));
}

function phraseSignals(text: string): Set<ConditionSignal> {
  const found = new Set<ConditionSignal>();
  for (const { signal, pattern } of PHRASES) {
    for (const m of text.matchAll(pattern)) {
      if (!negated(text, m.index ?? 0)) {
        found.add(signal);
        break;
      }
    }
  }
  return found;
}

function count(numberText: string, k: string | undefined): number {
  const n = Number(numberText.replaceAll(",", ""));
  return k ? Math.round(n * 1000) : n;
}

function shutterCount(text: string): number | null {
  const after =
    /\bshutter(?:\s+count)?(?:\s+(?:of|is|at))?\s*:?\s*(\d[\d,]*(?:\.\d+)?)\s*(k)?\b/.exec(text);
  if (after?.[1]) return count(after[1], after[2]);
  const before =
    /\b(\d[\d,]*(?:\.\d+)?)\s*(k)?\s*(?:shutter(?:\s+(?:count|clicks|actuations))?|actuations|clicks)\b/.exec(
      text,
    );
  if (before?.[1]) return count(before[1], before[2]);
  return null;
}

function batteryPercent(text: string): number | null {
  const m =
    /\bbattery(?:\s+health)?(?:\s+(?:at|is))?\s*:?\s*(\d{2,3})\s*%/.exec(text) ??
    /\b(\d{2,3})\s*%\s*battery/.exec(text);
  const n = m?.[1] ? Number(m[1]) : null;
  return n !== null && n <= 100 ? n : null;
}

function fromText(text: string, confidence: number): ExtractedSignal[] {
  const t = text.toLowerCase();
  const out: ExtractedSignal[] = [...phraseSignals(t)].map((signal) => ({
    signal,
    value: null,
    confidence,
  }));
  const shutter = shutterCount(t);
  if (shutter !== null) out.push({ signal: "shutter_count", value: String(shutter), confidence });
  const battery = batteryPercent(t);
  if (battery !== null) out.push({ signal: "battery", value: String(battery), confidence });
  return out;
}

/** Signals from a listing's title, description and the site's own condition. One per kind. */
export function extractConditionSignals(listing: {
  title: string;
  description: string | null;
  condition: string | null;
}): ExtractedSignal[] {
  const all = [
    ...(listing.condition === "for_parts"
      ? [{ signal: "for_parts" as const, value: null, confidence: 0.9 }]
      : []),
    ...fromText(listing.title, FROM_TITLE),
    ...(listing.description ? fromText(listing.description, FROM_DESCRIPTION) : []),
  ];
  const best = new Map<ConditionSignal, ExtractedSignal>();
  for (const s of all) {
    const prev = best.get(s.signal);
    if (!prev || s.confidence > prev.confidence) best.set(s.signal, s);
  }
  return [...best.values()];
}
