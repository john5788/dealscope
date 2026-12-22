// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertSafeListenAddress,
  buildConfig,
  CONFIG_TEMPLATE,
  ConfigError,
  isLoopbackHost,
  loadConfig,
  parseDotenv,
} from "../src/config.ts";
import { Home } from "../src/home.ts";
import { makeTempDir, REPO_ROOT } from "./helpers/tmp.ts";

describe("buildConfig", () => {
  test("defaults: loopback on 8780", () => {
    const { instance, secrets } = buildConfig(undefined, {});
    const budget = (h: number, d: number) => ({ hourly_requests: h, daily_requests: d });
    expect(instance.sources).toEqual({
      facebook: { enabled: true, max_pages: 4, doc_id: "7111939778879383", ...budget(120, 600) },
      craigslist: { enabled: true, max_regions: 5, ...budget(300, 2000) },
      offerup: { enabled: true, max_pages: 1, ...budget(120, 600) },
      ebay: {
        enabled: true,
        max_pages: 2,
        marketplace_ids: ["EBAY_US", "EBAY_MOTORS_US"],
        ...budget(500, 4000),
      },
    });
    expect(instance.server).toEqual({
      host: "127.0.0.1",
      port: 8780,
      trusted_hosts: ["localhost", "127.0.0.1", "[::1]"],
      trusted_proxies: [],
    });
    expect(instance.quotas).toEqual({
      saved_searches: 20,
      wants: 10,
      scratch_searches: 10,
      min_schedule_hours: 2,
    });
    expect(secrets).toEqual({});
  });
  test("owner source limits are validated", () => {
    const { instance } = buildConfig("[sources.offerup]\nenabled = false\n", {});
    expect(instance.sources.offerup.enabled).toBe(false);
    expect(() => buildConfig("[sources.facebook]\nmax_pages = 0\n", {})).toThrow(ConfigError);
    expect(() => buildConfig("[sources.craigslist]\nregions = 3\n", {})).toThrow(ConfigError);
  });
  test("the embedded template parses to the defaults", () => {
    expect(buildConfig(CONFIG_TEMPLATE, {})).toEqual(buildConfig(undefined, {}));
  });
  test("the embedded template is config.example.toml", () => {
    expect(CONFIG_TEMPLATE).toBe(readFileSync(join(REPO_ROOT, "config.example.toml"), "utf8"));
  });
  test("file values are read", () => {
    const { instance } = buildConfig(
      '[server]\nport = 9000\ntrusted_hosts = ["Deals.Example.com"]\n',
      {},
    );
    expect(instance.server.port).toBe(9000);
    expect(instance.server.trusted_hosts).toEqual(["deals.example.com"]);
  });
  test("DEALSCOPE_* environment variables override the file", () => {
    const { instance } = buildConfig("[server]\nport = 9000\n", {
      DEALSCOPE_PORT: "9100",
      DEALSCOPE_HOST: "127.0.0.2",
      DEALSCOPE_TRUSTED_HOSTS: "a.example, b.example",
      DEALSCOPE_TRUSTED_PROXIES: "127.0.0.1",
      DEALSCOPE_PUBLIC_URL: "https://a.example/",
    });
    expect(instance.server).toEqual({
      host: "127.0.0.2",
      port: 9100,
      trusted_hosts: ["a.example", "b.example"],
      trusted_proxies: ["127.0.0.1"],
      public_url: "https://a.example",
    });
  });
  test("invalid values are reported", () => {
    expect(() => buildConfig("[server]\nport = 70000\n", {})).toThrow(ConfigError);
    expect(() => buildConfig("[server]\nprot = 1\n", {})).toThrow(/prot/);
    expect(() => buildConfig("not toml ===", {})).toThrow(ConfigError);
    expect(() => buildConfig(undefined, { DEALSCOPE_PORT: "abc" })).toThrow(ConfigError);
  });
  test("a second [server] or a repeated setting says to edit the line that's there", () => {
    for (const toml of [
      `${CONFIG_TEMPLATE}\n[server]\ntrusted_proxies = ["127.0.0.1"]\n`,
      CONFIG_TEMPLATE.replace(
        "trusted_proxies = []",
        'trusted_proxies = []\ntrusted_proxies = ["127.0.0.1"]',
      ),
    ]) {
      expect(() => buildConfig(toml, {})).toThrow(/edit the line that's already there/);
    }
  });

  test("secrets come from the environment and stay out of the instance config", () => {
    const loaded = buildConfig(undefined, {
      DEALSCOPE_EBAY_CLIENT_ID: "id",
      DEALSCOPE_EBAY_CLIENT_SECRET: "s3cret",
    });
    expect(loaded.secrets).toEqual({ ebayClientId: "id", ebayClientSecret: "s3cret" });
    expect(JSON.stringify(loaded.instance)).not.toContain("s3cret");
  });
});

describe("parseDotenv", () => {
  test("comments, quotes and export", () => {
    const env = parseDotenv(
      "# c\nA=1\nexport B=\"two words\"\nC='x' \nD=val # trailing\n\nbad line\n",
    );
    expect(env).toEqual({ A: "1", B: "two words", C: "x", D: "val" });
  });
});

describe("loadConfig", () => {
  test("writes the default config.toml on first run, and reads .env from the home", () => {
    const home = new Home(makeTempDir("cfg"));
    home.ensureLayout();
    writeFileSync(home.envFile, "DEALSCOPE_EBAY_CLIENT_ID=from-dotenv\nDEALSCOPE_PORT=9200\n");
    const loaded = loadConfig(home, {});
    expect(readFileSync(home.configFile, "utf8")).toBe(CONFIG_TEMPLATE);
    expect(loaded.secrets.ebayClientId).toBe("from-dotenv");
    expect(loaded.instance.server.port).toBe(9200);
  });
  test("the process environment beats .env", () => {
    const home = new Home(makeTempDir("cfg"));
    home.ensureLayout();
    writeFileSync(home.envFile, "DEALSCOPE_PORT=9200\n");
    expect(loadConfig(home, { DEALSCOPE_PORT: "9300" }).instance.server.port).toBe(9300);
  });
});

describe("listen address safety (design §4.2)", () => {
  test("loopback detection", () => {
    for (const h of ["127.0.0.1", "127.1.2.3", "localhost", "::1", "[::1]", "LOCALHOST"])
      expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "192.168.1.5", "::", "example.com", "127.0.0.1.example.com"])
      expect(isLoopbackHost(h)).toBe(false);
  });
  test("refuses a non-loopback address without sign-in", () => {
    const { instance } = buildConfig(undefined, { DEALSCOPE_HOST: "0.0.0.0" });
    expect(() => assertSafeListenAddress(instance, false)).toThrow(/sign-in/);
    expect(() => assertSafeListenAddress(instance, true)).not.toThrow();
    expect(() => assertSafeListenAddress(buildConfig(undefined, {}).instance, false)).not.toThrow();
  });
  test("a proxy, an outside host name or a public URL also count as exposed", () => {
    for (const env of [
      { DEALSCOPE_TRUSTED_PROXIES: "127.0.0.1" },
      { DEALSCOPE_TRUSTED_HOSTS: "localhost,deals.example.com" },
      { DEALSCOPE_PUBLIC_URL: "https://deals.example.com" },
    ]) {
      const { instance } = buildConfig(undefined, env);
      expect(() => assertSafeListenAddress(instance, false)).toThrow(/dealscope set-password/);
      expect(() => assertSafeListenAddress(instance, true)).not.toThrow();
    }
  });
});
