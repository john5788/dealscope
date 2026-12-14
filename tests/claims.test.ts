// SPDX-License-Identifier: AGPL-3.0-or-later
// Your value, the shared value and disputes (design §5.2, §7.4).
import { describe, expect, test } from "bun:test";
import { type ClaimFact, resolveAttribute } from "../src/domain/claims.ts";

const ME = 1;
const SAM = 2;
const ALEX = 3;
let nextId = 1;
const claim = (
  source: ClaimFact["source"],
  value: string,
  userId: number | null,
  extra: Partial<ClaimFact> = {},
): ClaimFact => ({
  id: nextId++,
  attr: "case size",
  value,
  source,
  userId,
  evidence: source === "agent" ? "case back photo" : null,
  confidence: 0.9,
  withdrawn: false,
  ...extra,
});
const resolve = (claims: ClaimFact[], rules: string | null = "47mm", userId = ME) =>
  resolveAttribute({ claims, rules, userId });

describe("shared value", () => {
  test("with no claims, the rules decide", () => {
    expect(resolve([])).toMatchObject({ value: "47mm", from: "rules", disputed: false });
    expect(resolve([], null)).toMatchObject({ value: null, from: null });
  });

  test("an evidence-backed agent claim beats the rules", () => {
    expect(resolve([claim("agent", "51mm", SAM)])).toMatchObject({ value: "51mm", from: "agent" });
  });

  test("an agent claim without evidence doesn't count", () => {
    expect(resolve([claim("agent", "51mm", SAM, { evidence: null })])).toMatchObject({
      value: "47mm",
      from: "rules",
    });
  });

  test("people beat agents", () => {
    const r = resolve([claim("agent", "51mm", SAM), claim("user", "43mm", ALEX)]);
    expect(r).toMatchObject({ value: "43mm", from: "people" });
  });

  test("people who agree are not a dispute", () => {
    const r = resolve([claim("user", "51mm", SAM), claim("user", "51mm", ALEX)]);
    expect(r).toMatchObject({ value: "51mm", disputed: false });
  });

  test("people who disagree make it disputed, which reads as unknown", () => {
    const r = resolve([claim("user", "51mm", SAM), claim("user", "47mm", ALEX)]);
    expect(r).toMatchObject({ value: null, disputed: true, from: "people" });
    expect(r.claims).toHaveLength(2);
  });

  test("agents who disagree, with no people: disputed", () => {
    expect(resolve([claim("agent", "51mm", SAM), claim("agent", "43mm", ALEX)]).disputed).toBe(
      true,
    );
  });

  test("withdrawing a claim ends the dispute", () => {
    const r = resolve([
      claim("user", "51mm", SAM),
      claim("user", "47mm", ALEX, { withdrawn: true }),
    ]);
    expect(r).toMatchObject({ value: "51mm", disputed: false });
  });

  test("an owner resolution settles it for everyone without their own claim", () => {
    const r = resolve([
      claim("user", "51mm", SAM),
      claim("user", "47mm", ALEX),
      claim("owner", "51mm", 9),
    ]);
    expect(r).toMatchObject({ value: "51mm", disputed: false, from: "owner" });
  });
});

describe("your value", () => {
  test("your own claim always wins in your view", () => {
    const claims = [claim("user", "51mm", SAM), claim("user", "43mm", ME)];
    expect(resolve(claims)).toMatchObject({ value: "43mm", from: "you", disputed: false });
    // Sam's view is the shared one, which is now disputed.
    expect(resolve(claims, "47mm", SAM)).toMatchObject({ value: "51mm", from: "you" });
    expect(resolve(claims, "47mm", ALEX)).toMatchObject({ value: null, disputed: true });
  });

  test("your claim wins even over an owner resolution", () => {
    const r = resolve([claim("owner", "51mm", 9), claim("user", "47mm", ME)]);
    expect(r).toMatchObject({ value: "47mm", from: "you" });
  });

  test("your withdrawn claim no longer counts", () => {
    const r = resolve([claim("user", "43mm", ME, { withdrawn: true })]);
    expect(r).toMatchObject({ value: "47mm", from: "rules" });
  });
});
