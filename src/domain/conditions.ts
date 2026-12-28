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

/** Sold as is. Not "as is typical". */
const AS_IS = /\bas[- ]is\b(?! (typical|common|usual|normal|customary|often|expected|the case)\b)/g;

/**
 * What says each signal. Words that often mean something else count only in the sense meant: "dead"
 * as a fault ("is dead", "dead battery"), not a name or a term ("Red Dead Redemption", "dead blow
 * hammer", "dead stock", "dead on arrival"); not boots "broken in", nor "no power cord".
 */
const PHRASES: { signal: ConditionSignal; pattern: RegExp }[] = [
  {
    signal: "for_parts",
    pattern:
      /\b(for parts|parts only|parts or repair|for repair(?! (work|jobs?|shops?|kits?)\b)|not working|doesn'?t work|does not work|won'?t (turn|power) on|broken(?![- ]in\b(?! (two|half|pieces|places)\b))|no power(?! (\w+ )?(cords?|cables?|supply|supplies|adapters?|adaptors?|bricks?|leads?|plugs?|packs?|banks?|tools?)\b)|((is|are|was|it'?s|its|completely|totally|battery|batteries) dead\b(?![- ](on|stock|blow|center|centre)\b)|dead (battery|batteries|unit|motor|screen|board)))\b/g,
  },
  {
    signal: "for_parts",
    pattern: AS_IS,
  },
  {
    signal: "damaged",
    pattern: /\b(cracked|cracks?|shattered|damaged|water damage|dented|bent|dead pixels?)\b/g,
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

/** The signals a store's policies talk about too: what happens "if an item arrives damaged". */
const IN_POLICIES: ReadonlySet<ConditionSignal> = new Set(["for_parts", "damaged"]);

const NO = String.raw`\b(?:no|not|never|without|zero|isn'?t|wasn'?t)\s+`;
/** Right before a word: "no cracks", "not badly cracked". */
const NEGATED = new RegExp(`${NO}(?:\\w+\\s+)?$`);
/** Before a word that ends a list one "no" covers: "no dents or cracks", "never altered or damaged". */
const NEGATED_LIST_END = new RegExp(
  `${NO}(?:[\\w-]+(?:,\\s*|\\s+)){1,8}(?:or|nor)\\s+(?:\\w+\\s+)?$`,
);
/** Before and after a word inside such a list: "no scratches, cracks, or dents". */
const NEGATED_LIST = new RegExp(`${NO}(?:[\\w-]+(?:\\s+[\\w-]+)?,\\s*){0,6}(?:\\w+\\s+)?$`);
const LIST_GOES_ON = /^(?:,\s*[\w-]+(?:\s+[\w-]+)?){0,6},?\s+n?or\b/;

/** True when a "no" covers the match ("no cracks", "not broken", "no dents or cracks"). */
function negated(before: string, after: string): boolean {
  return (
    NEGATED.test(before.slice(-24)) ||
    NEGATED_LIST_END.test(before) ||
    (NEGATED_LIST.test(before) && LIST_GOES_ON.test(after))
  );
}

/** How far around a match its sentence is read, in characters. */
const POLICY_BEFORE = 90;
const POLICY_AFTER = 50;
/** "If it arrives damaged", "except AS-IS items", "any broken part", "your cracked screen". */
const SUPPOSING =
  /\b(if|should|unless|in case|in the (\w+ ){0,2}event|except(ing|ions?)?|excluding|any|arrives?|arriving|replac(es|ing))\b|\byour (\w+ )?$/;
/** Returns, refunds and warranties, or the buyer as a third person. */
const STORE_TERMS =
  /\b(returns?|returned|refund(s|ed)?|warrant(y|ies)|claims?|polic(y|ies)|restocking|the (buyer|customer)s?)\b/;
/** How a seller says this one sale is final: "sold as is, no returns". Not a policy on others. */
const FINAL_SALE =
  /\b(no|not|without|non)[- ](\w+ )?(returns?|returned|refunds?|warrant(y|ies)|claims?)\b( (or|and|nor) (\w+ )?(returns?|refunds?|warrant(y|ies)|claims?)\b)*/g;
/** Everything the store sells: "all parts are sold as is", "AS-IS items", "damaged packages". */
const EVERYTHING =
  /\b(all|every|each|most|our) ([\w-]+ ){0,2}(items?|products?|parts|units|sales|goods|merchandise|orders|purchases|listings?)\b/;
const PLURAL_NEXT =
  /^\W{0,2}(items|products|goods|merchandise|inventory|packages?|parcels?|shipments?)\b/;

/**
 * True when the words around a match are a store's terms or advice for buyers, not about the item
 * for sale. Only its own sentence is read, and only near it: many descriptions have no full stops.
 */
function inPolicy(before: string, after: string): boolean {
  const lead = (
    before
      .slice(-POLICY_BEFORE)
      .split(/[.!?;•]\s/)
      .at(-1) ?? ""
  ).replace(FINAL_SALE, " ");
  const rest = (after.slice(0, POLICY_AFTER).split(/[.!?;•](?:\s|$)/)[0] ?? "").replace(
    FINAL_SALE,
    " ",
  );
  return (
    SUPPOSING.test(lead) ||
    EVERYTHING.test(lead) ||
    PLURAL_NEXT.test(rest) ||
    STORE_TERMS.test(lead) ||
    STORE_TERMS.test(rest)
  );
}

/**
 * The signals a text's wording gives. "As is" says how it's sold, so for a new item it means no
 * returns, not that it's broken. In a description, a store's policies don't count.
 */
function phraseSignals(
  text: string,
  from: { description: boolean; isNew: boolean },
): Set<ConditionSignal> {
  const found = new Set<ConditionSignal>();
  for (const { signal, pattern } of PHRASES) {
    if (found.has(signal) || (from.isNew && pattern === AS_IS)) continue;
    for (const m of text.matchAll(pattern)) {
      const at = m.index ?? 0;
      const before = text.slice(Math.max(0, at - 160), at);
      const after = text.slice(at + m[0].length, at + m[0].length + 80);
      if (negated(before, after)) continue;
      if (from.description && IN_POLICIES.has(signal) && inPolicy(before, after)) continue;
      found.add(signal);
      break;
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

function fromText(
  text: string,
  confidence: number,
  from: { description: boolean; isNew: boolean },
): ExtractedSignal[] {
  const t = text.toLowerCase().replaceAll("’", "'");
  const out: ExtractedSignal[] = [...phraseSignals(t, from)].map((signal) => ({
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
  const isNew = listing.condition === "new";
  const all = [
    ...(listing.condition === "for_parts"
      ? [{ signal: "for_parts" as const, value: null, confidence: 0.9 }]
      : []),
    ...fromText(listing.title, FROM_TITLE, { description: false, isNew }),
    ...(listing.description
      ? fromText(listing.description, FROM_DESCRIPTION, { description: true, isNew })
      : []),
  ];
  const best = new Map<ConditionSignal, ExtractedSignal>();
  for (const s of all) {
    const prev = best.get(s.signal);
    if (!prev || s.confidence > prev.confidence) best.set(s.signal, s);
  }
  return [...best.values()];
}
