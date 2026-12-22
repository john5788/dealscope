// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test";
import { buildConfig } from "../src/config.ts";
import { sourceEnv } from "../src/services/sources.ts";

test("source env from config: doc_id and eBay sites from config.toml, keys from secrets", () => {
  const cfg = buildConfig('[sources.facebook]\ndoc_id = "42"\n', {
    DEALSCOPE_EBAY_CLIENT_ID: "App-PRD-1",
    DEALSCOPE_EBAY_CLIENT_SECRET: "s",
  });
  expect(sourceEnv(cfg)).toEqual({
    facebook: { docId: "42" },
    ebay: {
      clientId: "App-PRD-1",
      clientSecret: "s",
      marketplaceIds: ["EBAY_US", "EBAY_MOTORS_US"],
    },
  });
  expect(sourceEnv(buildConfig(undefined, {})).ebay).toBeUndefined();
});

test("the eBay sites come from config.toml, and an unknown or empty list is refused", () => {
  const sites = (t: string) =>
    sourceEnv(buildConfig(t, { DEALSCOPE_EBAY_CLIENT_ID: "a", DEALSCOPE_EBAY_CLIENT_SECRET: "b" }))
      .ebay?.marketplaceIds;
  expect(sites('[sources.ebay]\nmarketplace_ids = ["EBAY_MOTORS_US"]\n')).toEqual([
    "EBAY_MOTORS_US",
  ]);
  expect(() => buildConfig('[sources.ebay]\nmarketplace_ids = ["EBAY_DE"]\n', {})).toThrow();
  expect(() => buildConfig("[sources.ebay]\nmarketplace_ids = []\n", {})).toThrow();
});

test("a bad doc_id is a config error", () => {
  expect(() => buildConfig('[sources.facebook]\ndoc_id = "abc"\n', {})).toThrow();
});
