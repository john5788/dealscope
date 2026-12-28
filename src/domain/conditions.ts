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

/** What makes a noun a statement about the item: "has a dent", "some cosmetic damage". */
const SOME =
  "(?:an?|one|two|few|some|several|multiple|small|tiny|little|minor|slight(?:ly)?|light|large|big|major|heavy|severe|significant|extensive|visible|cosmetic|physical|has|have|with)";
/** After a noun, not the harm itself: "crack-free", "dent puller". But "small crack, free shipping". */
const NOT_HARM = String.raw`(?![- ](?:free(?! ship)|proof|resist\w*|protect\w*|repair|remov\w*|pull\w*|fill\w*|seal\w*)\b)`;
/** Damage, as an adjective or as a noun said of the item. */
const DAMAGED = new RegExp(
  [
    String.raw`\b(?:cracked|shattered|damaged|dented|dead pixels?)\b`,
    String.raw`\bcracks?\b(?! the\b|-ups?\b)${NOT_HARM}`,
    String.raw`(?<!\bhell[- ])\bbent\b(?![- ](?:needle[- ])?nose\b)`,
    String.raw`\b(?:water|${SOME}) (?:damage|dents?)\b${NOT_HARM}`,
    String.raw`\bdents? (?:on|in|at|to)\b`,
    String.raw`\bscratch(?:es)? (?:and|&|n|'n'?) dents?\b${NOT_HARM}`,
  ].join("|"),
  "g",
);
/** On a new item these name a shape or a use ("bent tip", "crack filler") unless said of it. */
const OFTEN_A_FEATURE = /^(?:cracks?|bent|dents? \w+)$/;
const SAID_OF_IT = new RegExp(String.raw`\b(?:${SOME}|is|are|was|got|badly) $`);

/** Doesn't work. On a new item it means a replica or a display piece. */
const NON_FUNCTIONAL =
  /\b(non[- ]?functional|not functional|not functioning|(does not|doesn't) function|inoperable)\b(?! (replicas?|props?)\b)/g;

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
    signal: "for_parts",
    pattern: NON_FUNCTIONAL,
  },
  {
    signal: "damaged",
    pattern: DAMAGED,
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
/** Before and after a word inside such a list: "no scratches, cracks, or dents", "no dents, broken parts, or rust". */
const NEGATED_LIST = new RegExp(`${NO}(?:[\\w-]+(?:\\s+[\\w-]+)?,\\s*){0,6}(?:\\w+\\s+)?$`);
const LIST_GOES_ON = /^(?:\s+[\w-]+(?=,))?(?:,\s*[\w-]+(?:\s+[\w-]+)?){0,6},?\s+n?or\b/;

/** True when a "no" covers the match ("no cracks", "not broken", "no dents or cracks"). */
function negated(before: string, after: string): boolean {
  return (
    NEGATED.test(before.slice(-24)) ||
    NEGATED_LIST_END.test(before) ||
    (NEGATED_LIST.test(before) && LIST_GOES_ON.test(after))
  );
}

/** How far around a match its sentence is read, in characters. */
const POLICY_BEFORE = 110;
const POLICY_AFTER = 50;
/**
 * "If it arrives damaged", "except AS-IS items", "any broken part", "your cracked screen", "protects
 * it from being damaged", "see whether it's for parts", "parts may have cracks".
 */
const SUPPOSING =
  /\b(if|should|unless|in case|in the (\w+ ){0,2}event|except(ing|ions?)?|excluding|any|arrives?|arriving|replac(es|ing)|protect(s|ing)?|prevent(s|ing)?|whether|there may (also )?be|(can|may|might) (also )?(have|show|contain|include))\b|\byour (\w+ )?$/;
/** Returns, refunds and warranties, or the buyer as a third person. */
const STORE_TERMS =
  /\b(returns?|returned|refund(s|ed)?|warrant(y|ies)|claims?|polic(y|ies)|restocking|not cover|covering|responsible|liable|the (buyer|customer)s?)\b/;
/** How a seller says this one sale is final: "sold as is, no returns". Not a policy on others. */
const FINAL_SALE =
  /\b(no|not|without|non)[- ](\w+ )?(returns?|returned|refunds?|warrant(y|ies)|claims?)\b( (or|and|nor) (\w+ )?(returns?|refunds?|warrant(y|ies)|claims?)\b)*/g;
/** Everything the store sells: "all parts are sold as is", "AS-IS items", "damaged packages". */
const EVERYTHING =
  /\b(all|every|each|most|our) ([\w-]+ ){0,2}(items?|products?|parts|units|sales|goods|merchandise|orders|purchases|listings?)\b/;
/** Some of what the store sells: "items listed as for parts", "these items are clearly marked". */
const SOLD_AS =
  /\b(items|products|listings|units|goods|merchandise|electronics|equipment) (are |were )?(\w+ly )?(listed|sold|marked|described|label+ed|designated)\b/;
const PLURAL_NEXT =
  /^\W{0,3}((and|or|repair|not working)\W{1,3}){0,3}(items|products|goods|merchandise|inventory|packages?|parcels?|shipments?)\b/;
/** What a buyer got: "keep the damaged item", "for defective or damaged product". */
const ONE_BEFORE = /\b(the|for|or|defective|wrong) $/;
const ONE_NEXT = /^ (item|product|order|goods|merchandise)\b/;

/** "i.e." and "e.g." don't end a sentence. */
const unabbreviated = (text: string) => text.replace(/\b(i\.e|e\.g)\.(?=[\s,])/g, "$1");

/**
 * True when the words around a match are a store's terms or advice for buyers, not about the item
 * for sale. Only its own sentence is read, and only near it: many descriptions have no full stops.
 */
function inPolicy(before: string, after: string): boolean {
  const lead = (
    unabbreviated(before)
      .slice(-POLICY_BEFORE)
      .split(/[.!?;•]\s/)
      .at(-1) ?? ""
  ).replace(FINAL_SALE, " ");
  const rest = (
    unabbreviated(after)
      .slice(0, POLICY_AFTER)
      .split(/[.!?;•](?:\s|$)/)[0] ?? ""
  ).replace(FINAL_SALE, " ");
  return (
    SUPPOSING.test(lead) ||
    EVERYTHING.test(lead) ||
    SOLD_AS.test(lead) ||
    (ONE_BEFORE.test(before) && ONE_NEXT.test(after)) ||
    PLURAL_NEXT.test(rest) ||
    STORE_TERMS.test(lead) ||
    STORE_TERMS.test(rest)
  );
}

/**
 * Not a box an item comes in: a box that is the item ("tool box", "music box", "wooden box", "box
 * spring"), or one that says how the item comes ("in box", "open box", "no box").
 */
const NOT_ITS_BOX = String.raw`(?<!\b(?:tool|tools|gear|lunch|music|jewel\w*|fuse|breaker|junction|mail|letter|puzzle|cash|money|bread|recipe|trinket|keepsake|cigar|snuff|pill|tackle|ammo|hat|toy|glove|battery|speaker|storage|wood|wooden|metal|steel|tin|brass|silver|glass|in|in the|in its|in original|open|no|without)[ -])`;
/** What an item comes in. */
const BOX = String.raw`(?:(?:outer|outside|original|retail|shipping|factory|product|cardboard|manufacturer'?s?) )*(?:${NOT_ITS_BOX}box(?:es)?(?! (?:springs?|fans?|trucks?|trailers?|cutters?|blades?|frames?|cameras?|seats?)\b)|packag(?:e|es|ing)|cartons?)`;
/** "Damaged box", "dented outer packaging", "small dent on the corner of the box". */
const THEN_BOX = new RegExp(
  String.raw`^ (?:(?:on|to|of|at) )?(?:the |its )?(?:(?:corners?|edges?|sides?|top|front|back|bottom) (?:(?:of|on) )?(?:the )?)?${BOX}\b`,
);
/** "The box is damaged", "box may be slightly dented", "packaging has water damage". */
const BOX_IS = new RegExp(
  String.raw`(?:^|\W)${BOX} (?:corners? )?(?:(?:is|was|are|were|may be|has|have|has been|got) (?:(?:a|bit|little|some|small|minor|slight|torn|crushed|worn|ripped|and|or|\w+ly) )*)$`,
);
/** "Box damaged", "box corner dented", but not "phone with original box damaged screen". */
const BOX_THEN = new RegExp(String.raw`(?:^|\W)${BOX} (?:corners? )?(?:\w+ly )?$`);
/** A listing that opens with it: "BOX DAMAGED Tower bridge set". */
const BOX_FIRST = new RegExp(String.raw`^\W*${BOX} $`);
const ENDS = /^\s*(?:$|[^\w\s]|(?:but|and|only|see|in|on|at|from|during|new|never|item)\b)/;

/** What happens to cardboard. A crack is the item's: "phone cracked original box". */
const BOXES_GET = /^(?!crack|shatter|dead)/;

/** True when it's the box that's damaged, not the item: a buyer can judge that from the listing. */
function onlyTheBox(before: string, word: string, rest: string): boolean {
  // "Small dent in box" is the box's. "Damaged in box" is the item's.
  const after = /\bdents?$/.test(word) ? rest.replace(/^ in /, " on ") : rest;
  return (
    THEN_BOX.test(after) ||
    BOX_IS.test(before) ||
    BOX_FIRST.test(before) ||
    (BOX_THEN.test(before) && ENDS.test(after))
  );
}

/**
 * The signals a text's wording gives. "As is" says how it's sold, so for a new item it means no
 * returns, not that it's broken; "non-functional" on a new item means a replica. In a description, a store's policies don't count.
 */
function phraseSignals(
  text: string,
  from: { description: boolean; isNew: boolean },
): Set<ConditionSignal> {
  const found = new Set<ConditionSignal>();
  for (const { signal, pattern } of PHRASES) {
    if (found.has(signal)) continue;
    if (from.isNew && (pattern === AS_IS || pattern === NON_FUNCTIONAL)) continue;
    for (const m of text.matchAll(pattern)) {
      const at = m.index ?? 0;
      const before = text.slice(Math.max(0, at - 160), at);
      const after = text.slice(at + m[0].length, at + m[0].length + 80);
      if (negated(before, after)) continue;
      if (signal === "damaged") {
        if (from.isNew && OFTEN_A_FEATURE.test(m[0]) && !SAID_OF_IT.test(before)) continue;
        if (BOXES_GET.test(m[0]) && onlyTheBox(before, m[0], after)) continue;
      }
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
