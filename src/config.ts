// SPDX-License-Identifier: AGPL-3.0-or-later
// Instance configuration (design §4): config.toml in the home folder, overridden by DEALSCOPE_*
// environment variables. Secrets come only from the environment or the home folder's .env.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import template from "../config.example.toml" with { type: "text" };
import type { Home } from "./home.ts";

export class ConfigError extends Error {}

export const DEFAULT_PORT = 8780;

const ServerSchema = z
  .object({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(DEFAULT_PORT),
    trusted_hosts: z
      .array(z.string().min(1))
      .default(["localhost", "127.0.0.1", "[::1]"])
      .transform((hosts) => hosts.map((h) => h.toLowerCase())),
  })
  .strict();

/** The doc_id Facebook's Marketplace search used as of 2026-12-12; it changes now and then. */
export const DEFAULT_FACEBOOK_DOC_ID = "7111939778879383";

// Owner limits per source (design §6.3): whether it's on for this instance, and how many requests
// one run may make. For Craigslist a "page" is a region, so its limit is the region cap.
const enabled = z.boolean().default(true);
const maxPages = (def: number, max: number) => z.number().int().min(1).max(max).default(def);

const SourcesSchema = z
  .object({
    facebook: z
      .object({
        enabled,
        max_pages: maxPages(4, 10),
        doc_id: z.string().regex(/^\d+$/).default(DEFAULT_FACEBOOK_DOC_ID),
      })
      .strict()
      .prefault({}),
    craigslist: z
      .object({ enabled, max_regions: maxPages(5, 20) })
      .strict()
      .prefault({}),
    offerup: z
      .object({ enabled, max_pages: maxPages(1, 1) })
      .strict()
      .prefault({}),
    ebay: z
      .object({
        enabled,
        max_pages: maxPages(2, 10),
        marketplace_id: z
          .string()
          .regex(/^[A-Z_]+$/)
          .default("EBAY_US"),
      })
      .strict()
      .prefault({}),
  })
  .strict();

const ConfigFileSchema = z
  .object({
    server: ServerSchema.prefault({}),
    sources: SourcesSchema.prefault({}),
  })
  .strict();

export type InstanceConfig = z.infer<typeof ConfigFileSchema>;

/** Secrets: never written to config.toml, never readable through the API or MCP. */
export interface Secrets {
  ebayClientId?: string;
  ebayClientSecret?: string;
}

export interface LoadedConfig {
  instance: InstanceConfig;
  secrets: Secrets;
}

/** The default config.toml, embedded in the executable. */
export const CONFIG_TEMPLATE: string = template;

/** Parse a .env file: KEY=VALUE lines, # comments, optional quotes and "export ". */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1] as string;
    let value = (m[2] as string).trim();
    const quoted = /^(['"])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2] as string;
    else value = value.replace(/\s+#.*$/, "");
    out[key] = value;
  }
  return out;
}

function envOverrides(env: Record<string, string | undefined>): Record<string, unknown> {
  const server: Record<string, unknown> = {};
  if (env.DEALSCOPE_HOST) server.host = env.DEALSCOPE_HOST;
  if (env.DEALSCOPE_PORT) {
    const port = Number(env.DEALSCOPE_PORT);
    if (!Number.isInteger(port))
      throw new ConfigError(`DEALSCOPE_PORT is not a number: ${env.DEALSCOPE_PORT}`);
    server.port = port;
  }
  if (env.DEALSCOPE_TRUSTED_HOSTS) {
    server.trusted_hosts = env.DEALSCOPE_TRUSTED_HOSTS.split(",")
      .map((h) => h.trim())
      .filter(Boolean);
  }
  return server;
}

/** Build the config from file text and environment. Pure: no file access. */
export function buildConfig(
  tomlText: string | undefined,
  env: Record<string, string | undefined>,
): LoadedConfig {
  let fileData: Record<string, unknown> = {};
  if (tomlText !== undefined) {
    try {
      fileData = Bun.TOML.parse(tomlText) as Record<string, unknown>;
    } catch (err) {
      throw new ConfigError(`config.toml is not valid TOML: ${(err as Error).message}`);
    }
  }
  const fileServer = (fileData.server ?? {}) as Record<string, unknown>;
  const merged = { ...fileData, server: { ...fileServer, ...envOverrides(env) } };
  const parsed = ConfigFileSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`invalid configuration:\n  ${issues.join("\n  ")}`);
  }
  const secrets: Secrets = {};
  if (env.DEALSCOPE_EBAY_CLIENT_ID) secrets.ebayClientId = env.DEALSCOPE_EBAY_CLIENT_ID;
  if (env.DEALSCOPE_EBAY_CLIENT_SECRET) secrets.ebayClientSecret = env.DEALSCOPE_EBAY_CLIENT_SECRET;
  return { instance: parsed.data, secrets };
}

/**
 * Load config for a home folder. Writes the default config.toml on first run.
 * The process environment beats the home folder's .env.
 */
export function loadConfig(
  home: Home,
  processEnv: Record<string, string | undefined>,
): LoadedConfig {
  if (!existsSync(home.configFile)) writeFileSync(home.configFile, CONFIG_TEMPLATE);
  const toml = readFileSync(home.configFile, "utf8");
  const dotenv = existsSync(home.envFile) ? parseDotenv(readFileSync(home.envFile, "utf8")) : {};
  return buildConfig(toml, { ...dotenv, ...processEnv });
}

/** 127.0.0.0/8, ::1 and localhost. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * Secure by default (design §2.12, §4.2): listening on a non-loopback address requires sign-in.
 * Sign-in arrives in milestone 11, so until then any non-loopback address is refused.
 */
export function assertSafeListenAddress(instance: InstanceConfig, signInConfigured: boolean): void {
  if (isLoopbackHost(instance.server.host) || signInConfigured) return;
  throw new ConfigError(
    `refusing to listen on ${instance.server.host}: a non-loopback address requires sign-in, ` +
      'which is not set up. Use host = "127.0.0.1" or set up sign-in first.',
  );
}
