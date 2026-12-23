// SPDX-License-Identifier: AGPL-3.0-or-later
// Live catalog mining (build plan milestones 4 and 13, opt-in): sample real eBay listings through
// the Browse API, mine them into a throwaway database, and print what was learned. Run only with
// `bun run test:live` and production eBay keys. Nothing is written to the repo: the database lives
// in a temp folder, and only plain facts (names, lines, part numbers, aliases) are ever stored.
//
// Query: DEALSCOPE_LIVE_CATALOG_QUERY, default "milwaukee m18 6.0 battery".
import { describe, expect, test } from "bun:test";
import { aliasesOf, codesOf, listModels } from "../../src/db/repo/catalog.ts";
import { lookupCatalog } from "../../src/services/catalog.ts";
import { ebay } from "../../src/sources/ebay.ts";
import { testDb } from "../helpers/db.ts";
import { ebayKeys, LIVE, liveCtx } from "../helpers/live-env.ts";

const QUERY = process.env.DEALSCOPE_LIVE_CATALOG_QUERY ?? "milwaukee m18 6.0 battery";

describe.skipIf(!LIVE || !ebayKeys)("live catalog mining", () => {
  test(`mining "${QUERY}" from eBay`, async () => {
    const { db } = testDb();
    const r = await lookupCatalog({ db, ebay: { source: ebay, ctx: liveCtx("ebay", 300) } }, QUERY);
    const products = listModels(db).map((m) => ({
      key: m.key,
      name: m.displayName,
      line: m.line?.name ?? "-",
      aliases: aliasesOf(db, m.id),
      codes: codesOf(db, m.id),
    }));
    console.log(
      `\n${QUERY}: ${r.sampled} items sampled, ${products.length} products\n${products
        .map(
          (p) =>
            `  ${p.name} [${p.key}]\n    line: ${p.line}  codes: ${p.codes.join(", ")}  names: ${p.aliases.join(" / ")}`,
        )
        .join("\n")}`,
    );
    expect(r.method).toBe("ebay");
    expect(r.sampled).toBeGreaterThan(50);
    expect(products.length).toBeGreaterThan(0);
    // Specific products: each has a part number or barcode.
    expect(products.every((p) => p.codes.length > 0)).toBe(true);
  }, 240_000);
});
