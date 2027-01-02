// SPDX-License-Identifier: AGPL-3.0-or-later
// Everything an operation needs from the running instance: the database, the clock, the sources
// and their contexts, the owner's settings (live, so edits apply at once) and background hooks.
// The executable builds one; tests build their own with fake sources.
import type { Database } from "bun:sqlite";
import { requestsInLastHour } from "../db/repo/usage.ts";
import { unmeasured } from "../db/timing.ts";
import {
  applyInstancePatch,
  type InstanceConfig,
  InstanceConfigSchema,
  type InstancePatch,
  rankingWeights,
} from "../domain/instance-config.ts";
import type { RankingWeights } from "../domain/ranking.ts";
import type { EbaySource } from "../sources/ebay.ts";
import { SOURCES } from "../sources/registry.ts";
import type { Source, SourceContext, SourceName } from "../sources/types.ts";
import type { CheckDeps } from "./availability.ts";
import type { ImageCache } from "./images.ts";
import type { LookupQueue } from "./lookups.ts";
import { createRunQueue, MAX_CONCURRENT_RUNS, type RunQueue } from "./queue.ts";
import { executeRun, type RunDeps } from "./runs.ts";
import { ServiceError } from "./service-error.ts";
import { createSourceContexts, type OwnerLimits, ownerLimits, sourceEnv } from "./sources.ts";
import {
  type BudgetLimits,
  type BudgetState,
  budgetMessage,
  budgetState,
  meterRequest,
  siteUsedUpUntil,
} from "./usage.ts";

/** config.toml, as the owner sees and edits it. */
export interface InstanceStore {
  get(): InstanceConfig;
  /** Apply an edit and return the config now in force. An invalid edit throws a ServiceError. */
  update(patch: InstancePatch): InstanceConfig;
}

export interface Secrets {
  ebayClientId?: string;
  ebayClientSecret?: string;
}

export interface Env {
  db: Database;
  now(): Date;
  /** In display order. */
  sources: readonly Source<unknown>[];
  contextFor(name: SourceName): SourceContext;
  instance: InstanceStore;
  ownerLimits(): OwnerLimits;
  rankingWeights(): RankingWeights;
  /** Whether the scheduler is on for this instance (config.toml; needs a restart to change). */
  scheduling(): boolean;
  /** A source's shared request budget, used and left (design §12). */
  budget(name: SourceName): BudgetState;
  /** The eBay source, when it's on and has production keys; null otherwise. */
  ebay(): { source: EbaySource; ctx: SourceContext } | null;
  /** New listings' photos, fetched in the background after a run (design §12). */
  prewarmImages?: ((urls: string[]) => void) | undefined;
  /** The photo cache, for the assistant's look at a listing's photos (design §10.5). */
  images?: Pick<ImageCache, "get"> | undefined;
  /** Every run goes through this queue (design §12). */
  queue: RunQueue;
  /** Catalog lookups in the background; without it, runs' lookup requests are dropped. */
  lookups?: Pick<LookupQueue, "request"> | undefined;
  /** The server log, for source failures with the site's details; tests leave it out. */
  log?: ServerLog | undefined;
  /** Where the log is written, for the owner's log window; tests leave it out. */
  logFile?: string | undefined;
}

/** The part of the server's logger the services use. */
export interface ServerLog {
  info?(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
}

export interface EnvOptions {
  db: Database;
  instance: InstanceStore;
  secrets: Secrets;
  now?: () => Date;
  sources?: readonly Source<unknown>[];
  contextFor?: (name: SourceName) => SourceContext;
  prewarmImages?: (urls: string[]) => void;
  images?: Pick<ImageCache, "get">;
  /** Runs at once; default 2 (design §12). */
  runConcurrency?: number;
  log?: ServerLog;
  logFile?: string;
}

export function createEnv(o: EnvOptions): Env {
  const config = () => ({ instance: o.instance.get(), secrets: o.secrets });
  const limits = (name: SourceName): BudgetLimits => {
    const s = o.instance.get().sources[name];
    return { hourly: s.hourly_requests, daily: s.daily_requests, dayZone: SOURCES[name].dayZone };
  };
  const now = o.now ?? (() => new Date());
  // Every request to a site counts against the instance's budget for it (design §12).
  const contextFor =
    o.contextFor ??
    createSourceContexts(() => sourceEnv(config()), {
      onRequest: (name) => meterRequest(o.db, name, limits(name), now()),
      usedUpUntil: (name, until) => {
        siteUsedUpUntil(o.db, name, until, now());
        o.log?.warn(`${name} says its daily limit is used up`, { source: name, until });
      },
    });
  const sources = o.sources ?? Object.values(SOURCES);
  // One after another, each when no run is waiting or going.
  let after: Promise<unknown> = Promise.resolve();
  const later = (work: () => Promise<unknown>) => {
    // A call that asked for the run isn't charged for this time in the log.
    after = unmeasured(() =>
      after
        .then(() => env.queue.idle())
        .then(() => (env.queue.closed() ? undefined : work()))
        .catch((err: unknown) =>
          o.log?.warn("the checks after a run failed", { error: String(err) }),
        ),
    );
  };
  const env: Env = {
    db: o.db,
    now,
    sources,
    contextFor,
    instance: o.instance,
    ownerLimits: () => ownerLimits(config()),
    rankingWeights: () => rankingWeights(o.instance.get()),
    scheduling: () => o.instance.get().scheduler.enabled,
    budget: (name) => budgetState(o.db, name, limits(name), now()),
    ebay() {
      const source = sources.find((s) => s.name === "ebay") as EbaySource | undefined;
      if (!source || !o.instance.get().sources.ebay.enabled) return null;
      const ctx = contextFor("ebay");
      return source.configured(ctx.env).ok ? { source, ctx } : null;
    },
    prewarmImages: o.prewarmImages,
    images: o.images,
    log: o.log,
    logFile: o.logFile,
    // Reads the environment when each run starts, so later changes (sources, lookups) apply.
    queue: createRunQueue((job) => executeRun({ ...runDeps(env), later }, job), {
      concurrency: o.runConcurrency ?? MAX_CONCURRENT_RUNS,
    }),
  };
  return env;
}

/** A config held in memory (tests, and anywhere config.toml isn't the store). */
export function memoryInstanceStore(initial: unknown = {}): InstanceStore {
  let file = structuredClone(initial) as Record<string, unknown>;
  let current = InstanceConfigSchema.parse(file);
  return {
    get: () => current,
    update(patch) {
      const next = applyInstancePatch(file, patch) as Record<string, unknown>;
      const parsed = InstanceConfigSchema.safeParse(next);
      if (!parsed.success) {
        throw new ServiceError(
          `invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
      }
      current = parsed.data;
      file = next;
      return current;
    },
  };
}

/** What a run needs, from the environment. */
export function runDeps(env: Env): RunDeps {
  return {
    db: env.db,
    sources: env.sources,
    contextFor: env.contextFor,
    owner: env.ownerLimits(),
    now: env.now,
    runsLeft: () => env.queue.jobs().length > 0,
    room: (s) =>
      s.pace
        ? s.pace.perHour - requestsInLastHour(env.db, s.name, env.now())
        : Number.POSITIVE_INFINITY,
    budget: (name) => {
      const b = env.budget(name);
      const display = env.sources.find((s) => s.name === name)?.displayName ?? name;
      return budgetMessage(b, display);
    },
    ...(env.prewarmImages ? { prewarmImages: env.prewarmImages } : {}),
    ...(env.log ? { log: env.log } : {}),
    ...(env.lookups
      ? { requestCatalogLookup: (phrase: string) => env.lookups?.request(phrase) ?? false }
      : {}),
  };
}

/** What an availability check needs, from the environment. */
export function checkDeps(env: Env): CheckDeps {
  const owner = env.ownerLimits();
  return {
    db: env.db,
    sources: env.sources,
    contextFor: env.contextFor,
    enabled: (name) => owner[name].enabled,
    now: env.now,
  };
}
