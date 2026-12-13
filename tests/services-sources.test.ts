// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test";
import { buildConfig } from "../src/config.ts";
import { sourceEnv } from "../src/services/sources.ts";

test("source env from config: doc_id and marketplace from config.toml, keys from secrets", () => {
  const cfg = buildConfig('[sources.facebook]\ndoc_id = "42"\n', {
    DEALSCOPE_EBAY_CLIENT_ID: "App-PRD-1",
    DEALSCOPE_EBAY_CLIENT_SECRET: "s",
  });
  expect(sourceEnv(cfg)).toEqual({
    facebook: { docId: "42" },
    ebay: { clientId: "App-PRD-1", clientSecret: "s", marketplaceId: "EBAY_US" },
  });
  expect(sourceEnv(buildConfig(undefined, {})).ebay).toBeUndefined();
});

test("a bad doc_id is a config error", () => {
  expect(() => buildConfig('[sources.facebook]\ndoc_id = "abc"\n', {})).toThrow();
});
