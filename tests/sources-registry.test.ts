// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from "bun:test";
import { isSourceName, SOURCE_NAMES, SOURCES } from "../src/sources/registry.ts";

test("every source is registered under its own name", () => {
  expect([...SOURCE_NAMES].sort()).toEqual(["craigslist", "ebay", "facebook", "offerup"]);
  for (const name of SOURCE_NAMES) expect(SOURCES[name].name).toBe(name);
  expect(isSourceName("craigslist")).toBe(true);
  expect(isSourceName("amazon")).toBe(false);
  expect(isSourceName("toString")).toBe(false);
});

test("every source's settings have defaults and reject unknown options (design §6.3)", () => {
  for (const name of SOURCE_NAMES) {
    const schema = SOURCES[name].settings;
    expect(() => schema.parse({})).not.toThrow();
    expect(schema.safeParse({ notAnOption: true }).success).toBe(false);
  }
});

test("every source can search; capabilities match the methods it has", () => {
  for (const name of SOURCE_NAMES) {
    const s = SOURCES[name];
    expect(s.capabilities.has("search")).toBe(true);
    expect(s.capabilities.has("availability")).toBe(typeof s.check === "function");
    expect(s.capabilities.has("details")).toBe(typeof s.details === "function");
  }
});
