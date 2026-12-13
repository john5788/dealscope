// SPDX-License-Identifier: AGPL-3.0-or-later
// The dealscope executable: parse --home / --version, then start the daemon (design §4).
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createApp } from "./app.ts";
import { assertSafeListenAddress, ConfigError, loadConfig } from "./config.ts";
import { openDatabase } from "./db/connection.ts";
import { MigrationError, migrate } from "./db/migrate.ts";
import { Home, resolveHomeLocation } from "./home.ts";
import { createLogger, rotateLogs } from "./log.ts";
import { ensureOwner, recoverInterruptedRuns } from "./services/setup.ts";
import { COMMIT, COMPILED, SOURCE_URL, VERSION } from "./version.ts";

const USAGE = `Usage: dealscope [--home <folder>]

Starts Dealscope. Everything it writes stays in its home folder: the folder the
executable is in, unless --home or DEALSCOPE_HOME says otherwise.

Options:
  --home <folder>  Use this folder as the Dealscope home
  --version        Print the version and git commit
  --help           Show this help`;

function main(argv: string[]): number | undefined {
  let args: ReturnType<typeof parse>;
  try {
    args = parse(argv);
  } catch (err) {
    console.error(`dealscope: ${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.version) {
    console.log(`dealscope ${VERSION} (${COMMIT})`);
    return 0;
  }

  const location = resolveHomeLocation({
    flag: args.home,
    env: process.env,
    compiled: COMPILED,
    execPath: process.execPath,
    repoRoot: join(import.meta.dir, ".."),
  });
  const home = new Home(location.root);
  home.ensureLayout();
  rotateLogs(home.logsDir);
  const log = createLogger({ logsDir: home.logsDir });

  try {
    const { instance } = loadConfig(home, process.env);
    // Sign-in arrives in milestone 11; until then only loopback addresses are allowed.
    assertSafeListenAddress(instance, false);

    log.info(`dealscope ${VERSION} (${COMMIT}) starting`, {
      home: home.root,
      home_from: location.origin,
    });
    const db = openDatabase(home.dbFile);
    const migrated = migrate(db, { backupsDir: home.backupsDir });
    if (migrated.applied.length) {
      log.info("database migrated", { ...migrated });
    }
    const { created } = ensureOwner(db);
    if (created) log.info("created the owner account");
    const interrupted = recoverInterruptedRuns(db);
    if (interrupted) log.warn("marked interrupted runs as failed", { runs: interrupted });

    const app = createApp({
      version: VERSION,
      commit: COMMIT,
      sourceUrl: SOURCE_URL,
      trustedHosts: instance.server.trusted_hosts,
    });
    const server = Bun.serve({
      hostname: instance.server.host,
      port: instance.server.port,
      fetch: app.fetch,
    });
    const shown = server.hostname?.includes(":") ? `[${server.hostname}]` : server.hostname;
    log.info(`listening on http://${shown}:${server.port}`);

    let stopping = false;
    const shutdown = (signal: string) => {
      if (stopping) return;
      stopping = true;
      log.info(`stopping (${signal})`);
      void server.stop(true).finally(() => {
        db.close();
        process.exit(0);
      });
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    return undefined;
  } catch (err) {
    if (err instanceof ConfigError || err instanceof MigrationError) {
      log.error(err.message);
      return 1;
    }
    throw err;
  }
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    options: {
      home: { type: "string" },
      version: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: false,
  }).values;
}

const code = main(process.argv.slice(2));
if (code !== undefined) process.exit(code);
