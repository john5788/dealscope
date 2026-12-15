// SPDX-License-Identifier: AGPL-3.0-or-later
// Want match levels, the per-user listing view and query generation (design §7.1, §7.3, §16).
import { describe, expect, test } from "bun:test";
import type { ClaimFact } from "../src/domain/claims.ts";
import type { CatalogModel } from "../src/domain/classify.ts";
import {
  generateQueries,
  type ListingFacts,
  matchLevel,
  scopeModels,
  viewFor,
  type WantSpec,
} from "../src/domain/matching.ts";

const model = (id: number, key: string, display: string, extra: Partial<CatalogModel> = {}) => {
  const [brand, family, m] = key.split("|") as [string, string, string];
  return {
    id,
    key,
    brand,
    family,
    model: m,
    series: m.split(" ")[0] || null,
    displayName: display,
    status: "established" as const,
    aliases: [`${family} ${m}`.trim()],
    axes: [
      { axis: "case size", value: "47mm" },
      { axis: "case size", value: "51mm" },
      { axis: "lens", value: "glass" },
      { axis: "lens", value: "sapphire" },
    ],
    ...extra,
  } satisfies CatalogModel;
};
const F7 = model(1, "garmin|fenix|7", "Garmin Fenix 7");
const F8 = model(2, "garmin|fenix|8", "Garmin Fenix 8");
const F8PRO = model(3, "garmin|fenix|8 pro", "Garmin Fenix 8 Pro");
const F9PRO = model(4, "garmin|fenix|9 pro", "Garmin Fenix 9 Pro", { status: "provisional" });
const A72 = model(5, "sony|a7|2", "Sony a7 II", {
  aliases: ["a7 2", "ilce 7 2"],
  axes: [
    { axis: "configuration", value: "body" },
    { axis: "configuration", value: "kit" },
  ],
});
const MODELS = [F7, F8, F8PRO, F9PRO, A72];
const statusOf = (id: number) => MODELS.find((m) => m.id === id)?.status ?? null;

const ME = 1;
const SAM = 2;
const facts = (over: Partial<ListingFacts> & { modelId?: number | null } = {}): ListingFacts => {
  const { modelId = 2, ...rest } = over;
  return {
    listingId: 10,
    title: "Garmin Fenix 8 51mm sapphire",
    classification: {
      modelId,
      family: "garmin|fenix",
      axes: { "case size": "51mm", lens: "sapphire" },
      flags: [],
    },
    claims: [],
    signals: [],
    ...rest,
  };
};
const claim = (
  attr: string,
  value: string,
  userId: number,
  source: ClaimFact["source"] = "user",
): ClaimFact => ({
  id: Math.floor(Math.random() * 1e9),
  attr,
  value,
  source,
  userId,
  evidence: null,
  confidence: 1,
  withdrawn: false,
});

const F8_51_SAPPHIRE = {
  modelId: 2,
  family: "garmin|fenix",
  axes: { "case size": "51mm", lens: "sapphire" },
  flags: [],
};

const want = (over: Partial<WantSpec> = {}): WantSpec => ({
  modelId: 2,
  scope: "model",
  constraints: { "case size": "51mm", lens: "sapphire" },
  textFilter: null,
  ...over,
});
const level = (w: WantSpec, f: ListingFacts, userId = ME) => {
  const scope = scopeModels(w, MODELS);
  return matchLevel(w, viewFor(f, userId, statusOf), scope);
};

describe("match levels", () => {
  test("match: in scope, every constraint known and equal, nothing in doubt", () => {
    expect(level(want(), facts())).toEqual({ level: "match", reasons: [] });
  });

  test("a narrower listing matches a broader want", () => {
    expect(level(want({ constraints: { "case size": "51mm" } }), facts()).level).toBe("match");
  });

  test("likely: a constrained axis is unknown", () => {
    const f = facts({
      classification: {
        modelId: 2,
        family: "garmin|fenix",
        axes: { "case size": "51mm" },
        flags: [],
      },
    });
    expect(level(want(), f)).toEqual({ level: "likely", reasons: ["lens unknown"] });
  });

  test("likely: uncertain, provisional or for parts", () => {
    const uncertain = facts({
      classification: { ...F8_51_SAPPHIRE, flags: ["uncertain"] },
    });
    expect(level(want(), uncertain).level).toBe("likely");
    const provisional = facts({ modelId: 4 });
    expect(level(want({ modelId: 4, constraints: {} }), provisional)).toEqual({
      level: "likely",
      reasons: ["the model is provisional"],
    });
    expect(level(want(), facts({ signals: ["for_parts"] })).level).toBe("likely");
  });

  test("likely: a disputed attribute is never a match", () => {
    const f = facts({ claims: [claim("lens", "sapphire", SAM), claim("lens", "glass", 3)] });
    expect(level(want(), f)).toEqual({ level: "likely", reasons: ["lens disputed"] });
  });

  test("mismatch: another model, a conflicting axis, or an accessory", () => {
    expect(level(want(), facts({ modelId: 3 })).level).toBe("mismatch");
    const small = facts({
      classification: {
        modelId: 2,
        family: "garmin|fenix",
        axes: { "case size": "47mm" },
        flags: [],
      },
    });
    expect(level(want(), small)).toEqual({
      level: "mismatch",
      reasons: ["case size is 47mm, not 51mm"],
    });
    const band = facts({
      classification: { ...F8_51_SAPPHIRE, flags: ["accessory"] },
    });
    expect(level(want(), band).level).toBe("mismatch");
  });

  test("your own claim decides in your view, and only yours", () => {
    const f = facts({ claims: [claim("case size", "47mm", ME), claim("case size", "51mm", SAM)] });
    expect(level(want(), f, ME).level).toBe("mismatch");
    expect(level(want(), f, SAM).level).toBe("match");
    // Anyone else sees two people disagreeing.
    expect(level(want(), f, 3)).toEqual({ level: "likely", reasons: ["case size disputed"] });
  });

  test("someone else's claim is the shared value for everyone without their own", () => {
    const f = facts({ claims: [claim("case size", "47mm", ME)] });
    expect(level(want(), f, SAM).level).toBe("mismatch");
  });

  test("a model claim moves the listing in or out of scope", () => {
    const f = facts({ modelId: 1, claims: [claim("model", "2", SAM)] });
    expect(level(want(), f, ME).level).toBe("match");
  });

  test('a wrong-product claim (model "none") is a mismatch, for whoever\'s view it decides', () => {
    const f = facts({ claims: [claim("model", "none", ME)] });
    expect(level(want(), f, ME)).toEqual({
      level: "mismatch",
      reasons: ["said to be the wrong product"],
    });
    expect(viewFor(f, ME, statusOf).modelId).toBeNull();
  });

  test("a listing with no model: likely at best", () => {
    expect(level(want(), facts({ modelId: null })).level).toBe("likely");
  });

  test("series and family scopes", () => {
    const series = want({ scope: "series", constraints: {} });
    expect(level(series, facts({ modelId: 3 })).level).toBe("match");
    expect(level(series, facts({ modelId: 1 })).level).toBe("mismatch");
    const family = want({ scope: "family", constraints: {} });
    expect(level(family, facts({ modelId: 1 })).level).toBe("match");
    expect(level(family, facts({ modelId: 5 })).level).toBe("mismatch");
  });

  test("a temporary want matches on its text filter, and only as likely", () => {
    const w = want({ modelId: null, constraints: {}, textFilter: 'fenix 8 +"pro 2"' });
    const yes = facts({ title: "Garmin Fenix 8 Pro 2 51mm", modelId: 3 });
    const no = facts({ title: "Garmin Fenix 8 Pro 51mm", modelId: 3 });
    expect(level(w, yes)).toEqual({ level: "likely", reasons: ["matched on text only"] });
    expect(level(w, no).level).toBe("mismatch");
  });

  test("a text filter on a model want narrows it", () => {
    const w = want({ constraints: {}, textFilter: "-titanium" });
    expect(level(w, facts()).level).toBe("match");
    expect(level(w, facts({ title: "Garmin Fenix 8 51mm titanium" })).level).toBe("mismatch");
  });
});

describe("query generation", () => {
  test("the model's name, each constraint on its own, and the spacing variant", () => {
    expect(generateQueries(want(), MODELS)).toEqual([
      "fenix 8",
      "fenix 8 51mm",
      "fenix 8 sapphire",
      "fenix8",
    ]);
  });
  test("the name as sellers write it, not the normalized alias", () => {
    expect(
      generateQueries(want({ modelId: 5, constraints: { configuration: "body" } }), MODELS),
    ).toEqual(["a7 ii", "a7 ii body", "a7ii"]);
  });
  test("series and family scopes search the wider name", () => {
    expect(generateQueries(want({ modelId: 3, scope: "series", constraints: {} }), MODELS)).toEqual(
      ["fenix 8", "fenix8"],
    );
    expect(generateQueries(want({ scope: "family", constraints: {} }), MODELS)).toEqual(["fenix"]);
  });
  test("a temporary want searches its text", () => {
    expect(
      generateQueries(
        want({ modelId: null, constraints: {}, textFilter: 'fenix 8 +"pro 2"' }),
        MODELS,
      ),
    ).toEqual(['fenix 8 +"pro 2"']);
  });
  test("never more than five", () => {
    const many = want({
      modelId: 2,
      constraints: { "case size": "51mm", lens: "sapphire", display: "amoled", color: "black" },
    });
    expect(generateQueries(many, MODELS)).toHaveLength(5);
  });
});
