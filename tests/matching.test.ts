// SPDX-License-Identifier: AGPL-3.0-or-later
// Want match levels, the per-user listing view and query generation, for wants that name specific
// products or a whole line (design §7.1, §7.3, §16; docs/design/specific-products.md §3.4).
import { describe, expect, test } from "bun:test";
import type { ClaimFact } from "../src/domain/claims.ts";
import type { CatalogModel } from "../src/domain/classify.ts";
import {
  generateQueries,
  type ListingFacts,
  matchLevel,
  scopeLines,
  scopeModels,
  sellerName,
  viewFor,
  type WantSpec,
} from "../src/domain/matching.ts";

const FENIX8 = { key: "garmin|fenix 8", name: "Garmin Fenix 8" };
const FENIX7 = { key: "garmin|fenix 7", name: "Garmin Fenix 7" };
const M18 = { key: "milwaukee|m18", name: "Milwaukee M18" };
const product = (
  id: number,
  displayName: string,
  line: CatalogModel["line"],
  aliases: string[],
  extra: Partial<CatalogModel> = {},
): CatalogModel => ({
  id,
  key: `code:${id}`,
  brand: displayName.split(" ")[0]?.toLowerCase() ?? "",
  line,
  displayName,
  status: "established",
  aliases,
  ...extra,
});
const F8_47 = product(1, "Garmin Fenix 8 47mm AMOLED", FENIX8, ["47mm amoled"]);
const F8_51 = product(2, "Garmin Fenix 8 51mm AMOLED", FENIX8, ["51mm amoled"]);
const F8_47S = product(3, "Garmin Fenix 8 47mm Solar", FENIX8, ["47mm solar"]);
const F7 = product(4, "Garmin Fenix 7 47mm", FENIX7, []);
const HO = product(5, "Milwaukee M18 High Output XC6.0 Battery 48-11-1865", M18, [
  "high output xc6.0",
]);
const ZAP = product(6, "Acme Zap 4 Drill", null, ["zap 4"], { status: "provisional" });
const MODELS = [F8_47, F8_51, F8_47S, F7, HO, ZAP];
const statusOf = (id: number) => MODELS.find((m) => m.id === id)?.status ?? null;
const lineOf = (id: number) => MODELS.find((m) => m.id === id)?.line?.key ?? null;

const ME = 1;
const SAM = 2;
const facts = (
  c: Partial<NonNullable<ListingFacts["classification"]>> = {},
  over: Partial<ListingFacts> = {},
): ListingFacts => ({
  listingId: 10,
  title: "Garmin Fenix 8 51mm AMOLED",
  classification: { modelId: 2, candidates: [], line: FENIX8.key, flags: [], ...c },
  claims: [],
  signals: [],
  ...over,
});
const claim = (value: string, userId: number, source: ClaimFact["source"] = "user"): ClaimFact => ({
  id: Math.floor(Math.random() * 1e9),
  attr: "model",
  value,
  source,
  userId,
  evidence: null,
  confidence: 1,
  withdrawn: false,
});

const want = (over: Partial<WantSpec> = {}): WantSpec => ({
  productIds: [2],
  line: null,
  textFilter: null,
  ...over,
});
const view = (f: ListingFacts, userId = ME) => viewFor(f, userId, statusOf, (id) => id, lineOf);
const level = (w: WantSpec, f: ListingFacts, userId = ME) =>
  matchLevel(w, view(f, userId), scopeModels(w, MODELS), scopeLines(w, MODELS));

describe("match levels", () => {
  test("match: the listing is one of the want's products", () => {
    expect(level(want(), facts())).toEqual({ level: "match", reasons: [] });
    expect(level(want({ productIds: [1, 2] }), facts()).level).toBe("match");
  });

  test("mismatch: another product, even in the same line", () => {
    expect(level(want(), facts({ modelId: 1 }))).toEqual({
      level: "mismatch",
      reasons: ["a different product"],
    });
  });

  test("likely: one of the listing's candidates is wanted", () => {
    const f = facts({ modelId: null, candidates: [1, 3] });
    expect(level(want({ productIds: [1] }), f)).toEqual({
      level: "likely",
      reasons: ["could be one of 2 products"],
    });
    // None of them wanted: not this.
    expect(level(want(), f).level).toBe("mismatch");
  });

  test("a line want takes any product in the line, and candidates all in it", () => {
    const line = want({ productIds: [], line: FENIX8.key });
    expect(level(line, facts({ modelId: 1 })).level).toBe("match");
    expect(level(line, facts({ modelId: null, candidates: [1, 3] })).level).toBe("match");
    expect(level(line, facts({ modelId: 4, line: FENIX7.key })).level).toBe("mismatch");
  });

  test("likely: the product isn't known, still being learned, or for parts", () => {
    expect(level(want(), facts({ modelId: null }))).toEqual({
      level: "likely",
      reasons: ["the product isn't known"],
    });
    const line = want({ productIds: [], line: FENIX8.key });
    expect(level(line, facts({ modelId: null })).level).toBe("likely");
    const zap = facts({ modelId: 6, line: null }, { title: "Acme Zap 4" });
    expect(level(want({ productIds: [6] }), zap)).toEqual({
      level: "likely",
      reasons: ["the product is still being learned"],
    });
    expect(level(want(), facts({}, { signals: ["for_parts"] })).level).toBe("likely");
  });

  test("an unknown product whose title rules out every wanted product in its line is a mismatch", () => {
    // "Fenix 8 47mm" when only the 51mm is wanted: the size says it isn't.
    const said47 = facts({ modelId: null }, { title: "Garmin Fenix 8 47mm watch" });
    const rulesOut = (id: number) => id === 2;
    const judged = (w: WantSpec) =>
      matchLevel(w, view(said47), scopeModels(w, MODELS), scopeLines(w, MODELS), rulesOut, lineOf);
    expect(judged(want()).level).toBe("mismatch");
    expect(judged(want()).reasons[0]).toContain("rules out the wanted products");
    // Not when one of the wanted products in its line fits, nor for a whole-line want.
    expect(judged(want({ productIds: [1, 2] })).level).toBe("likely");
    expect(judged(want({ productIds: [], line: FENIX8.key })).level).toBe("likely");
  });

  test("an unknown product outside the want's lines is a mismatch: a search's stray results", () => {
    const line = want({ productIds: [], line: FENIX8.key });
    // A drone, a wrestling figure: the title names no line the catalog knows.
    const stray = facts({ modelId: null, line: null }, { title: "Rey Fenix wrestling figure" });
    expect(level(line, stray)).toEqual({
      level: "mismatch",
      reasons: ["doesn't name the product or its line"],
    });
    expect(level(want(), stray).level).toBe("mismatch");
    expect(level(line, facts({ modelId: null, line: FENIX7.key }))).toEqual({
      level: "mismatch",
      reasons: ["another product line"],
    });
    // Someone disputes which product it is: still worth a look.
    const disputed = facts(
      { modelId: null, line: null },
      { claims: [claim("1", SAM), claim("4", 3)] },
    );
    expect(level(line, disputed).level).toBe("likely");
  });

  test("mismatch: a wanted ad, by a text filter too, unless someone said what it is", () => {
    const ad = facts({ modelId: null, line: null, flags: ["wanted_ad"] });
    expect(level(want(), ad).level).toBe("mismatch");
    const text = want({ productIds: [], line: null, textFilter: "fenix 8" });
    expect(level(text, facts()).level).toBe("likely");
    expect(level(text, ad).level).toBe("mismatch");
    expect(viewFor({ ...ad, claims: [claim("2", ME)] }, ME, statusOf).flags).not.toContain(
      "wanted_ad",
    );
  });

  test("mismatch: an accessory", () => {
    expect(level(want(), facts({ flags: ["accessory"] })).level).toBe("mismatch");
  });

  test("your own claim decides in your view; others see a dispute", () => {
    const f = facts({}, { claims: [claim("1", ME), claim("2", SAM)] });
    expect(level(want(), f, ME).level).toBe("mismatch");
    expect(level(want(), f, SAM).level).toBe("match");
    expect(level(want(), f, 3)).toEqual({
      level: "likely",
      reasons: ["which product it is is disputed"],
    });
  });

  test("a claim settles a listing that could be one of several", () => {
    const f = facts({ modelId: null, candidates: [1, 2] }, { claims: [claim("2", SAM)] });
    expect(level(want(), f, ME).level).toBe("match");
    expect(view(f, ME).candidates).toEqual([]);
  });

  test('a wrong-product claim (model "none") is a mismatch, for whoever\'s view it decides', () => {
    const f = facts({}, { claims: [claim("none", ME)] });
    expect(level(want(), f, ME)).toEqual({
      level: "mismatch",
      reasons: ["said to be no catalog product"],
    });
    expect(view(f, ME).modelId).toBeNull();
  });

  test("a temporary want matches on its text filter, and only as likely", () => {
    const w = want({ productIds: [], textFilter: 'fenix 8 +"pro 2"' });
    expect(level(w, facts({}, { title: "Garmin Fenix 8 Pro 2 51mm" }))).toEqual({
      level: "likely",
      reasons: ["matched on text only"],
    });
    expect(level(w, facts({}, { title: "Garmin Fenix 8 Pro 51mm" })).level).toBe("mismatch");
  });

  test("a text filter on a product want narrows it", () => {
    const w = want({ textFilter: "-titanium" });
    expect(level(w, facts()).level).toBe("match");
    expect(level(w, facts({}, { title: "Garmin Fenix 8 51mm titanium" })).level).toBe("mismatch");
  });
});

describe("the listing view", () => {
  test("its line comes from its product", () => {
    expect(view(facts({ modelId: 5, line: null })).line).toBe(M18.key);
  });
  test("candidates follow merges", () => {
    const f = facts({ modelId: null, candidates: [7, 1] });
    const v = viewFor(f, ME, statusOf, (id) => (id === 7 ? 3 : id), lineOf);
    expect(v.candidates).toEqual([3, 1]);
  });
});

describe("query generation", () => {
  test("a product's line and what sets it apart, then the line written without spaces", () => {
    expect(generateQueries(want(), MODELS)).toEqual(["fenix 8 51mm amoled", "fenix8 51mm amoled"]);
  });
  test("several products, each its own search", () => {
    expect(generateQueries(want({ productIds: [2, 1] }), MODELS)).toEqual([
      "fenix 8 51mm amoled",
      "fenix 8 47mm amoled",
      "fenix8 51mm amoled",
    ]);
  });
  test("a line want searches the line", () => {
    expect(generateQueries(want({ productIds: [], line: FENIX8.key }), MODELS)).toEqual([
      "fenix 8",
      "fenix8",
    ]);
    expect(generateQueries(want({ productIds: [5] }), MODELS)).toEqual(["m18 high output xc6.0"]);
    // The part number as sellers write it, after the name.
    expect(
      generateQueries(want({ productIds: [5] }), MODELS, new Map([[5, "48-11-1865"]])),
    ).toEqual(["m18 high output xc6.0", "48-11-1865"]);
  });
  test("a one-word line keeps its brand, and isn't run together", () => {
    expect(generateQueries(want({ productIds: [], line: M18.key }), MODELS)).toEqual([
      "milwaukee m18",
    ]);
  });
  test("a product without a line searches its name without the brand", () => {
    expect(sellerName(ZAP)).toBe("zap 4 drill");
    expect(generateQueries(want({ productIds: [6] }), MODELS)).toEqual([
      "zap 4 drill",
      "zap4 drill",
    ]);
  });
  test("a line that ends in a code isn't run together: nobody writes eosr6", () => {
    const r6: CatalogModel = {
      ...ZAP,
      brand: "canon",
      line: { key: "canon|eos r6", name: "Canon EOS R6" },
      displayName: "Canon EOS R6 Body",
      aliases: ["eos r6 body"],
    };
    expect(generateQueries(want({ productIds: [r6.id] }), [r6])).toEqual(["eos r6 body"]);
  });
  test("a temporary want searches its text", () => {
    expect(
      generateQueries(want({ productIds: [], textFilter: 'fenix 8 +"pro 2"' }), MODELS),
    ).toEqual(['fenix 8 +"pro 2"']);
  });
  test("never more than five", () => {
    expect(generateQueries(want({ productIds: [1, 2, 3, 4, 5, 6] }), MODELS)).toHaveLength(5);
  });
});
