// SPDX-License-Identifier: AGPL-3.0-or-later
// Instance configuration (design §4): config.toml in the home folder, overridden by DEALSCOPE_*
// environment variables. Secrets come only from the environment or the home folder's .env.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { stringify } from "smol-toml";
import template from "../config.example.toml" with { type: "text" };
import {
  allowedHosts,
  applyInstancePatch,
  DEFAULT_FACEBOOK_DOC_ID,
  DEFAULT_PORT,
  exposure,
  type InstanceConfig,
  InstanceConfigSchema,
  type InstancePatch,
  isLoopbackHost,
} from "./domain/instance-config.ts";
import type { Home } from "./home.ts";
import { ServiceError } from "./services/service-error.ts";

export class ConfigError extends Error {}

export { allowedHosts, DEFAULT_FACEBOOK_DOC_ID, DEFAULT_PORT, type InstanceConfig };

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
  const list = (v: string) =>
    v
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
  if (env.DEALSCOPE_TRUSTED_HOSTS) server.trusted_hosts = list(env.DEALSCOPE_TRUSTED_HOSTS);
  if (env.DEALSCOPE_TRUSTED_PROXIES) server.trusted_proxies = list(env.DEALSCOPE_TRUSTED_PROXIES);
  if (env.DEALSCOPE_PUBLIC_URL) server.public_url = env.DEALSCOPE_PUBLIC_URL;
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
      const message = (err as Error).message;
      throw new ConfigError(
        `config.toml is not valid TOML: ${message}` +
          (/redefine/i.test(message)
            ? ". Each section and setting appears once: edit the line that's already there (it may be commented out with #) instead of adding another."
            : ""),
      );
    }
  }
  const fileServer = (fileData.server ?? {}) as Record<string, unknown>;
  const merged = { ...fileData, server: { ...fileServer, ...envOverrides(env) } };
  const parsed = InstanceConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`invalid configuration:\n  ${issues.join("\n  ")}`);
  }
  const secrets: Secrets = {};
  if (env.DEALSCOPE_EBAY_CLIENT_ID) secrets.ebayClientId = env.DEALSCOPE_EBAY_CLIENT_ID;
  if (env.DEALSCOPE_EBAY_CLIENT_SECRET) secrets.ebayClientSecret = env.DEALSCOPE_EBAY_CLIENT_SECRET;
  return { instance: parsed.data, secrets };
}

/** Write the default config.toml on first run. */
export function ensureConfigFile(home: Home): void {
  if (!existsSync(home.configFile)) writeFileSync(home.configFile, CONFIG_TEMPLATE);
}

/**
 * Load config for a home folder, writing the default config.toml on first run.
 * The process environment beats the home folder's .env.
 */
export function loadConfig(
  home: Home,
  processEnv: Record<string, string | undefined>,
): LoadedConfig {
  ensureConfigFile(home);
  const toml = readFileSync(home.configFile, "utf8");
  const dotenv = existsSync(home.envFile) ? parseDotenv(readFileSync(home.envFile, "utf8")) : {};
  return buildConfig(toml, { ...dotenv, ...processEnv });
}

export { isLoopbackHost };

/**
 * Secure by default (design §2.12, §4.1, §4.2): an instance reachable from other machines requires
 * sign-in, which is set up once the owner has a password.
 */
export function assertSafeListenAddress(instance: InstanceConfig, signInConfigured: boolean): void {
  const why = exposure(instance.server);
  if (!why || signInConfigured) return;
  throw new ConfigError(
    `refusing to start: ${why}, which requires sign-in, and sign-in is not set up yet. ` +
      "Set the owner's password first with `dealscope set-password` (./dealscope set-password " +
      "in the Dealscope folder), then start Dealscope again.",
  );
}

/**
 * The owner's edit of config.toml (update_instance_settings): the patch is applied to the file,
 * the result is checked, and only then written. Comments in the file are not kept. Returns the
 * config now in force, environment overrides included.
 */
export function updateConfigFile(
  home: Home,
  patch: InstancePatch,
  processEnv: Record<string, string | undefined>,
): LoadedConfig {
  const text = existsSync(home.configFile)
    ? readFileSync(home.configFile, "utf8")
    : CONFIG_TEMPLATE;
  let file: Record<string, unknown>;
  try {
    file = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new ConfigError(`config.toml is not valid TOML: ${(err as Error).message}`);
  }
  const next = stringify(applyInstancePatch(file, patch) as Record<string, unknown>);
  const dotenv = existsSync(home.envFile) ? parseDotenv(readFileSync(home.envFile, "utf8")) : {};
  const loaded = buildConfig(next, { ...dotenv, ...processEnv });
  const part = `${home.configFile}.part`;
  writeFileSync(part, next);
  renameSync(part, home.configFile);
  return loaded;
}

/**
 * config.toml as the owner edits it at runtime (update_instance_settings): reads come from memory,
 * edits go to the file and apply at once. Secrets aren't part of it.
 */
export function fileInstanceStore(
  home: Home,
  processEnv: Record<string, string | undefined>,
  loaded: LoadedConfig,
): { get(): InstanceConfig; update(patch: InstancePatch): InstanceConfig } {
  let current = loaded.instance;
  return {
    get: () => current,
    update(patch) {
      try {
        current = updateConfigFile(home, patch, processEnv).instance;
      } catch (err) {
        // An edit the schema refuses is the caller's to fix (design §9.1).
        if (err instanceof ConfigError) throw new ServiceError(err.message);
        throw err;
      }
      return current;
    },
  };
}
