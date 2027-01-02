// SPDX-License-Identifier: AGPL-3.0-or-later
// The dealscope executable: parse --home / --version, then start the daemon (design §4), or run
// a command (set-password, upgrade).
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createApp } from "./app.ts";
import { signInEnabled } from "./auth/accounts.ts";
import { createAuthHttp } from "./auth/http.ts";
import { processTerminal, setPasswordCommand } from "./cli/set-password.ts";
import { removeReplacedExecutable, type UpgradeOptions, upgradeCommand } from "./cli/upgrade.ts";
import {
  allowedHosts,
  assertSafeListenAddress,
  ConfigError,
  ensureConfigFile,
  fileInstanceStore,
  loadConfig,
} from "./config.ts";
import { openDatabase } from "./db/connection.ts";
import { MigrationError, migrate } from "./db/migrate.ts";
import { catalogVersion } from "./db/repo/catalog.ts";
import { staleListings } from "./db/repo/classifications.ts";
import { dropOtherShapes, purgeExpiredAsking } from "./db/repo/comps.ts";
import { Home, resolveHomeLocation } from "./home.ts";
import { createLogger, rotateLogs } from "./log.ts";
import { OPS } from "./ops/registry.ts";
import { reclassifyStale } from "./services/classification.ts";
import { recalibrate } from "./services/comps.ts";
import { createEnv } from "./services/env.ts";
import { housekeeping } from "./services/housekeeping.ts";
import { createImageCache } from "./services/images.ts";
import { createLookupQueue } from "./services/lookups.ts";
import { createScheduler } from "./services/scheduler.ts";
import { ensureOwner, recoverInterruptedRuns } from "./services/setup.ts";
import { COMMIT, COMPILED, REPOSITORY, SOURCE_URL, TARGET, VERSION } from "./version.ts";

const USAGE = `Usage: dealscope [--home <folder>]
       dealscope set-password [--username <name>] [--home <folder>]
       dealscope upgrade [--beta] [--check] [--home <folder>]

Starts Dealscope. Everything it writes stays in its home folder: the folder the
executable is in, unless --home or DEALSCOPE_HOME says otherwise.

Commands:
  set-password       Set the owner's password, which turns sign-in on. Do this
                     before opening Dealscope to the network, or to get back in
                     after forgetting it. Dealscope may be running or not.
                     Piped input: the first line is the password.
  upgrade            Replace this executable with the latest release from
                     GitHub, checked against its SHA256SUMS. Your settings and
                     data aren't touched; restart Dealscope afterwards.
                     Nothing checks for updates unless you run this.
                     With --beta: the newest release or beta, whichever
                     is newer. Betas are test builds, tagged x.y.z-beta.n.

Options:
  --home <folder>    Use this folder as the Dealscope home
  --username <name>  With set-password: also change the owner's username
  --check            With upgrade: only say whether there's a newer version
  --beta             With upgrade: consider betas too
  --version          Print the version and git commit
  --help             Show this help`;

const COMMANDS = new Set(["set-password", "upgrade"]);

async function main(argv: string[]): Promise<number | undefined> {
  let args: ReturnType<typeof parse>["values"];
  let command: string | undefined;
  try {
    const parsed = parse(argv);
    args = parsed.values;
    command = parsed.positionals[0];
    if (parsed.positionals.length > 1) throw new Error(`unexpected ${parsed.positionals[1]}`);
    if (command !== undefined && !COMMANDS.has(command))
      throw new Error(`unknown command ${command}`);
    if (args.username !== undefined && command !== "set-password")
      throw new Error("--username goes with set-password");
    if (args.check && command !== "upgrade") throw new Error("--check goes with upgrade");
    if (args.beta && command !== "upgrade") throw new Error("--beta goes with upgrade");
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
  if (command === "set-password") return setPassword(home, args.username);
  if (command === "upgrade") return upgrade(home, { check: !!args.check, beta: !!args.beta });
  rotateLogs(home.logsDir);
  if (COMPILED) removeReplacedExecutable(process.execPath);
  const log = createLogger({ logsDir: home.logsDir });

  try {
    const config = loadConfig(home, process.env);
    const { instance } = config;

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
    // Reachable from other machines only with sign-in set up (design §4.1).
    assertSafeListenAddress(instance, signInEnabled(db));
    if (!signInEnabled(db)) {
      log.info(
        "sign-in isn't set up: on this computer, Dealscope acts as the owner without a password. Set one on the Account page, or with `dealscope set-password`, before inviting anyone or opening it to the network.",
      );
    }
    const interrupted = recoverInterruptedRuns(db);
    if (interrupted) log.warn("marked interrupted runs as failed", { runs: interrupted });
    // Cached asking prices were sorted and grouped by the release that fetched them; they're
    // fetched again when next shown, and used until then.
    dropOtherShapes(db);
    // Listings classified under older matching rules are sorted again with this release's.
    try {
      const stale = staleListings(db, catalogVersion(db)).length;
      if (stale) {
        const changed = db.transaction(() => reclassifyStale(db, new Date().toISOString()))();
        log.info("re-sorted listings under the current rules", {
          listings: stale,
          changed: changed.length,
        });
      }
    } catch (err) {
      log.warn("re-sorting listings failed", { error: String(err) });
    }
    // What counts as a sale can change between releases: re-learn the price factor from what
    // counts now (design §8.2).
    try {
      recalibrate(db, new Date().toISOString());
    } catch (err) {
      log.warn("re-learning the calibration factor failed", { error: String(err) });
    }

    // Images: pruned at startup and daily (design §12).
    const images = createImageCache({ dir: home.imagesDir });
    const prune = () =>
      images
        .prune(db)
        .then((removed) => removed && log.info("pruned cached images", { removed }))
        .catch((err: unknown) => log.warn("image pruning failed", { error: String(err) }));
    void prune();
    setInterval(prune, 24 * 3600 * 1000).unref();
    // eBay asking-price summaries may not be kept past 6 hours (design §7.7).
    const purgeAsking = () => {
      try {
        purgeExpiredAsking(db, new Date().toISOString());
      } catch (err) {
        log.warn("purging expired eBay summaries failed", { error: String(err) });
      }
    };
    purgeAsking();
    setInterval(purgeAsking, 3600 * 1000).unref();

    // The operations run against the live config: the owner's edits apply at once.
    const store = fileInstanceStore(home, process.env, config);
    const env = createEnv({
      db,
      images,
      instance: store,
      secrets: config.secrets,
      log,
      logFile: join(home.logsDir, "dealscope.log"),
      // New listings' thumbnails, fetched in the background after each run (design §12).
      prewarmImages: (urls) => {
        void images
          .prewarm(urls)
          .catch((err: unknown) => log.warn("image pre-warm failed", { error: String(err) }));
      },
    });

    // The scheduler and the background catalog lookups (design §7.2, §12).
    const scheduling = instance.scheduler.enabled;
    const lookups = createLookupQueue({
      deps: () => ({ db, ebay: env.ebay(), now: env.now }),
      now: env.now,
      onDone: (r) =>
        log.info("catalog lookup done", {
          query: r.query,
          method: r.method,
          created: r.created.length,
          established: r.established.length,
        }),
      onError: (phrase, err) => log.warn("catalog lookup failed", { phrase, error: String(err) }),
    });
    if (scheduling) env.lookups = lookups;
    // Started either way: its daily cleanup of expired scratch searches is local. Runs on a
    // schedule happen only when it's turned on.
    const scheduler = createScheduler(env, { log, enabled: () => scheduling });
    scheduler.start();
    if (!scheduling) {
      log.info(
        "the scheduler is off ([scheduler] enabled in config.toml): searches run only when asked",
      );
    }

    // Backups and pruning: local, at startup and daily (design §4.3).
    const tidy = () => {
      try {
        const r = housekeeping(db, home.backupsDir, new Date());
        if (r.backup) log.info("backed up the database", { file: r.backup });
      } catch (err) {
        log.warn("daily housekeeping failed", { error: String(err) });
      }
    };
    tidy();
    setInterval(tidy, 24 * 3600 * 1000).unref();

    const auth = createAuthHttp({ db, config: () => store.get(), log });
    const app = createApp({
      version: VERSION,
      commit: COMMIT,
      sourceUrl: SOURCE_URL,
      trustedHosts: () => allowedHosts(store.get().server),
      images,
      api: {
        ops: OPS,
        env,
        // A session, a personal access token, or (this computer, before sign-in) the owner.
        caller: auth.restCaller,
        onError: (err, op) =>
          log.error(`operation ${op} failed`, {
            error: err instanceof Error ? (err.stack ?? err.message) : String(err),
          }),
      },
      // AI assistants connect here (design §4): command-line ones with a personal access token, apps
      // such as claude.ai with OAuth; before sign-in, on this computer, every call is the owner's own.
      mcp: {
        ops: OPS,
        env,
        version: VERSION,
        caller: auth.mcpCaller,
        onError: (err, op) =>
          log.error(`MCP call ${op} failed`, {
            error: err instanceof Error ? (err.stack ?? err.message) : String(err),
          }),
        // Where each call's time went, in milliseconds.
        onCall: (tool, { ms, parts, characters, failed }) =>
          log.info(`MCP ${tool}`, { ms, ...parts, characters, ...(failed ? { failed } : {}) }),
      },
      auth,
      hostHelp: { signInSetUp: () => signInEnabled(db), warn: (message) => log.warn(message) },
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
      scheduler.stop();
      lookups.close();
      // Runs still going are marked failed at the next start (design §12).
      env.queue.close();
      void server.stop(true).finally(() => {
        db.close();
        process.exit(0);
      });
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    return undefined;
  } catch (err) {
    if (err instanceof MigrationError) {
      log.error(err.message, { database: home.dbFile });
      return 1;
    }
    if (err instanceof ConfigError) {
      log.error(err.message);
      return 1;
    }
    throw err;
  }
}

/** `dealscope set-password`: the database is opened (and created or migrated) as at startup. */
async function setPassword(home: Home, username: string | undefined): Promise<number> {
  const log = createLogger({ logsDir: home.logsDir, stdout: false });
  let db: ReturnType<typeof openDatabase> | undefined;
  try {
    db = openDatabase(home.dbFile);
    const migrated = migrate(db, { backupsDir: home.backupsDir });
    if (migrated.applied.length) log.info("database migrated", { ...migrated });
    ensureOwner(db);
    // A new home gets its config.toml now, ready to edit before the first start.
    ensureConfigFile(home);
    const term = await processTerminal();
    const code = await setPasswordCommand(db, term, username !== undefined ? { username } : {});
    if (code === 0) log.info("the owner's password was set from the command line");
    return code;
  } catch (err) {
    if (err instanceof MigrationError) {
      console.error(`dealscope: ${err.message}`);
      return 1;
    }
    throw err;
  } finally {
    db?.close();
  }
}

/** `dealscope upgrade`: the latest GitHub release (or beta), for this build's own platform. */
async function upgrade(home: Home, opts: UpgradeOptions): Promise<number> {
  const log = createLogger({ logsDir: home.logsDir, stdout: false });
  const code = await upgradeCommand(
    {
      version: VERSION,
      target: COMPILED ? TARGET : null,
      repository: REPOSITORY,
      execPath: process.execPath,
      fetch: (url, init) => fetch(url, init),
      probe: (exe) => {
        try {
          const p = Bun.spawnSync([exe, "--version"], {
            stdout: "pipe",
            stderr: "pipe",
            timeout: 30_000,
          });
          return p.exitCode === 0 ? p.stdout.toString() : null;
        } catch {
          return null;
        }
      },
      say: (line) => {
        console.log(line);
        if (line.startsWith("Upgraded to")) log.info(`upgrade: ${line}`, { from: VERSION });
      },
      error: (line) => console.error(line),
    },
    opts,
  );
  return code;
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    options: {
      home: { type: "string" },
      username: { type: "string" },
      check: { type: "boolean" },
      beta: { type: "boolean" },
      version: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: true,
  });
}

const code = await main(process.argv.slice(2));
if (code !== undefined) process.exit(code);
