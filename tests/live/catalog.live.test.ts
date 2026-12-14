// SPDX-License-Identifier: AGPL-3.0-or-later
// Live catalog mining (build plan milestone 4, opt-in): sample real eBay listings through the
// Browse API, mine them into a throwaway database, and print what was learned. Run only with
// `bun run test:live` and production eBay keys. Nothing is written to the repo: the database
// lives in a temp folder, and only plain facts (names, axes, aliases) are ever stored.
//
// Query: DEALSCOPE_LIVE_CATALOG_QUERY, default "garmin fenix".
import { describe, expect, test } from "bun:test";
import { aliasesOf, axesOf, listModels } from "../../src/db/repo/catalog.ts";
import { lookupCatalog } from "../../src/services/catalog.ts";
import { ebay } from "../../src/sources/ebay.ts";
import { testDb } from "../helpers/db.ts";
import { ebayKeys, LIVE, liveCtx } from "../helpers/live-env.ts";

const QUERY = process.env.DEALSCOPE_LIVE_CATALOG_QUERY ?? "garmin fenix";

describe.skipIf(!LIVE || !ebayKeys)("live catalog mining", () => {
  test(`mining "${QUERY}" from eBay`, async () => {
    const { db } = testDb();
    const r = await lookupCatalog({ db, ebay: { source: ebay, ctx: liveCtx("ebay", 300) } }, QUERY);
    const models = listModels(db).map((m) => ({
      key: m.key,
      name: m.displayName,
      status: m.status,
      aliases: aliasesOf(db, m.id),
      axes: Object.entries(
        axesOf(db, m.id).reduce<Record<string, string[]>>((acc, a) => {
          acc[a.axis] = [...(acc[a.axis] ?? []), a.value];
          return acc;
        }, {}),
      ).map(([axis, values]) => `${axis}: ${values.join(" / ")}`),
    }));
    console.log(
      `\n${QUERY}: ${r.sampled} items sampled, ${models.length} models\n${models
        .map(
          (m) =>
            `  ${m.name} [${m.key}] aliases=${m.aliases.join(", ")}\n    ${m.axes.join("\n    ")}`,
        )
        .join("\n")}`,
    );
    expect(r.method).toBe("ebay");
    expect(r.sampled).toBeGreaterThan(50);
    expect(models.length).toBeGreaterThan(0);
    // The words searched for should name at least one model's family.
    const words = QUERY.toLowerCase().split(/\s+/);
    expect(models.some((m) => words.some((w) => m.key.split("|").includes(w)))).toBe(true);
  }, 240_000);
});
