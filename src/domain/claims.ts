// SPDX-License-Identifier: AGPL-3.0-or-later
// Claims and disputes (design §7.4). A listing's attribute (its model, or an axis) has the rules'
// value plus claims from people and agents. Your own claim always wins in your view; for everyone
// else: an owner resolution, then people, then evidence-backed agent claims, then the rules.
// Disagreement at the deciding level is a dispute, read as unknown.

export type ClaimSource = "rules" | "agent" | "user" | "owner";

export interface ClaimFact {
  id: number;
  /** "model" or an axis name. */
  attr: string;
  value: string;
  source: ClaimSource;
  userId: number | null;
  evidence: string | null;
  confidence: number;
  withdrawn: boolean;
}

export interface AttributeValue {
  /** The value in this user's view; null when unknown or disputed. */
  value: string | null;
  disputed: boolean;
  from: "you" | "owner" | "people" | "agent" | "rules" | null;
  /** The active claims, for showing who said what. */
  claims: ClaimFact[];
}

function decide(
  claims: readonly ClaimFact[],
  from: "owner" | "people" | "agent",
): { value: string | null; disputed: boolean } | null {
  if (claims.length === 0) return null;
  if (from === "owner") {
    // The newest resolution stands.
    const newest = claims.reduce((a, b) => (b.id > a.id ? b : a));
    return { value: newest.value, disputed: false };
  }
  const values = new Set(claims.map((c) => c.value));
  return values.size === 1
    ? { value: [...values][0] as string, disputed: false }
    : { value: null, disputed: true };
}

export function resolveAttribute(input: {
  claims: readonly ClaimFact[];
  /** What the rules (classification) say, or null. */
  rules: string | null;
  userId: number;
}): AttributeValue {
  const active = input.claims.filter((c) => !c.withdrawn);
  const yours = active
    .filter((c) => c.source === "user" && c.userId === input.userId)
    .reduce<ClaimFact | null>((a, b) => (a === null || b.id > a.id ? b : a), null);
  if (yours) return { value: yours.value, disputed: false, from: "you", claims: active };

  const levels: ["owner" | "people" | "agent", (c: ClaimFact) => boolean][] = [
    ["owner", (c) => c.source === "owner"],
    ["people", (c) => c.source === "user"],
    ["agent", (c) => c.source === "agent" && !!c.evidence],
  ];
  for (const [from, pick] of levels) {
    const d = decide(active.filter(pick), from);
    if (d) return { ...d, from, claims: active };
  }
  return {
    value: input.rules,
    disputed: false,
    from: input.rules === null ? null : "rules",
    claims: active,
  };
}
