// SPDX-License-Identifier: AGPL-3.0-or-later
// Feedback (design §7.5): 👍/👎 with reasons. Personal reasons shape only your own view; factual
// reasons are claims about the listing, so friends see them as warnings.

export const PERSONAL_REASONS = [
  "too_expensive",
  "not_my_spec",
  "too_far",
  "not_interested",
] as const;
// "Wrong product" isn't one of them: it's about a search, not the listing (mark_wrong_product).
export const FACTUAL_REASONS = ["damaged", "for_parts", "bad_condition", "scam", "sold"] as const;

export type PersonalReason = (typeof PERSONAL_REASONS)[number];
export type FactualReason = (typeof FACTUAL_REASONS)[number];
export type Reason = PersonalReason | FactualReason;

export const REASON_LABELS: Record<Reason, string> = {
  too_expensive: "too expensive",
  not_my_spec: "not my style or spec",
  too_far: "too far away",
  not_interested: "not interested",
  damaged: "damaged",
  for_parts: "for parts",
  bad_condition: "bad condition",
  scam: "scam",
  sold: "already sold",
};

export function isFactual(r: string): r is FactualReason {
  return (FACTUAL_REASONS as readonly string[]).includes(r);
}

/**
 * Other people's factual reasons on a listing, counted once per person. An assistant's feedback counts
 * as the person it acted for. Personal reasons never leave their owner.
 */
export function friendWarnings(
  rows: readonly { userId: number; reasons: readonly string[] }[],
  me: number,
): Partial<Record<FactualReason, number>> {
  const who = new Map<FactualReason, Set<number>>();
  for (const r of rows) {
    if (r.userId === me) continue;
    for (const reason of r.reasons) {
      if (!isFactual(reason)) continue;
      const s = who.get(reason) ?? new Set<number>();
      s.add(r.userId);
      who.set(reason, s);
    }
  }
  const out: Partial<Record<FactualReason, number>> = {};
  for (const reason of FACTUAL_REASONS) {
    const n = who.get(reason)?.size ?? 0;
    if (n) out[reason] = n;
  }
  return out;
}

export function warningTexts(w: Partial<Record<FactualReason, number>>): string[] {
  return Object.entries(w).map(
    ([reason, n]) =>
      `flagged ${REASON_LABELS[reason as FactualReason]} by ${n} ${n === 1 ? "person" : "people"}`,
  );
}

/** An explicit ranking rule from an accepted suggestion. */
export type PreferenceRule =
  | { kind: "signal"; signal: string; adjust: number }
  | { kind: "flag"; flag: string; adjust: number };

const sameRule = (a: PreferenceRule, b: PreferenceRule) =>
  a.kind === b.kind &&
  (a.kind === "signal"
    ? a.signal === (b as typeof a).signal
    : a.flag === (b as { flag: string }).flag);

const PATTERN_AT = 3;
const PATTERN_ADJUST = -25;
const SIGNAL_WORDS: Record<string, string> = {
  for_parts: "for parts",
  damaged: "damaged",
  bad_condition: "in bad condition",
};

/**
 * Patterns in your thumbs-down worth proposing as a rule (design §7.5): the assistant suggests them with
 * suggest_preference, and nothing changes until you accept. Rules already suggested (pending,
 * accepted or dismissed) aren't proposed again.
 */
export function feedbackPatterns(
  feedback: readonly {
    vote: 1 | -1 | null;
    reasons: readonly string[];
    signals: readonly string[];
    flags: readonly string[];
  }[],
  existing: readonly PreferenceRule[],
): { body: string; rationale: string; rule: PreferenceRule }[] {
  const down = feedback.filter((f) => f.vote === -1);
  const out: { body: string; rationale: string; rule: PreferenceRule }[] = [];
  for (const [signal, words] of Object.entries(SIGNAL_WORDS)) {
    const n = down.filter((f) => f.signals.includes(signal) || f.reasons.includes(signal)).length;
    const rule: PreferenceRule = { kind: "signal", signal, adjust: PATTERN_ADJUST };
    if (n >= PATTERN_AT && !existing.some((e) => sameRule(e, rule))) {
      out.push({
        body: `You usually skip listings ${words}`,
        rationale: `You gave 👎 to ${n} listings ${words}.`,
        rule,
      });
    }
  }
  const accessories = down.filter((f) => f.flags.includes("accessory")).length;
  const rule: PreferenceRule = { kind: "flag", flag: "accessory", adjust: PATTERN_ADJUST };
  if (accessories >= PATTERN_AT && !existing.some((e) => sameRule(e, rule))) {
    out.push({
      body: "You usually skip accessories",
      rationale: `You gave 👎 to ${accessories} accessories.`,
      rule,
    });
  }
  return out;
}
