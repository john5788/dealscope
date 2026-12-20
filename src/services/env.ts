// SPDX-License-Identifier: AGPL-3.0-or-later
// Everything an operation needs from the running instance: the database, the clock, the sources
// and their contexts, the owner's settings (live, so edits apply at once) and background hooks.
// The executable builds one; tests build their own with fake sources.
import type { Database } from "bun:sqlite";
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
  /** The eBay source, when it's on and has production keys; null otherwise. */
  ebay(): { source: EbaySource; ctx: SourceContext } | null;
  /** New listings' photos, fetched in the background after a run (design §12). */
  prewarmImages?: ((urls: string[]) => void) | undefined;
  /** The photo cache, for Claude's look at a listing's photos (design §10.5). */
  images?: Pick<ImageCache, "get"> | undefined;
  /** Every run goes through this queue (design §12). */
  queue: RunQueue;
  /** Catalog lookups in the background; without it, runs' lookup requests are dropped. */
  lookups?: Pick<LookupQueue, "request"> | undefined;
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
}

export function createEnv(o: EnvOptions): Env {
  const config = () => ({ instance: o.instance.get(), secrets: o.secrets });
  const contextFor = o.contextFor ?? createSourceContexts(() => sourceEnv(config()));
  const sources = o.sources ?? Object.values(SOURCES);
  const env: Env = {
    db: o.db,
    now: o.now ?? (() => new Date()),
    sources,
    contextFor,
    instance: o.instance,
    ownerLimits: () => ownerLimits(config()),
    rankingWeights: () => rankingWeights(o.instance.get()),
    scheduling: () => o.instance.get().scheduler.enabled,
    ebay() {
      const source = sources.find((s) => s.name === "ebay") as EbaySource | undefined;
      if (!source || !o.instance.get().sources.ebay.enabled) return null;
      const ctx = contextFor("ebay");
      return source.configured(ctx.env).ok ? { source, ctx } : null;
    },
    prewarmImages: o.prewarmImages,
    images: o.images,
    // Reads the environment when each run starts, so later changes (sources, lookups) apply.
    queue: createRunQueue((job) => executeRun(runDeps(env), job), {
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
    ...(env.prewarmImages ? { prewarmImages: env.prewarmImages } : {}),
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
