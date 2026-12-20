// SPDX-License-Identifier: AGPL-3.0-or-later
// The instance settings in config.toml (design §4, §4.5): their schema, and the owner's edits.
// Pure: reading and writing the file is config.ts's job. Secrets never appear here.
import { z } from "zod";
import { RANKING_WEIGHTS, type RankingWeights } from "./ranking.ts";

export const DEFAULT_PORT = 8780;

/** The doc_id Facebook's Marketplace search used as of 2026-12-12; it changes now and then. */
export const DEFAULT_FACEBOOK_DOC_ID = "7111939778879383";

const hostList = z.array(z.string().min(1)).transform((hosts) => hosts.map((h) => h.toLowerCase()));

const ServerSchema = z
  .object({
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(DEFAULT_PORT),
    trusted_hosts: hostList.default(["localhost", "127.0.0.1", "[::1]"]),
  })
  .strict();

// Owner limits per source (design §6.3): whether it's on for this instance, and how many requests
// one run may make. For Craigslist a "page" is a region, so its limit is the region cap.
const enabled = z.boolean().default(true);
const maxPages = (def: number, max: number) => z.number().int().min(1).max(max).default(def);
const docId = z.string().regex(/^\d+$/);
const marketplaceId = z.string().regex(/^[A-Z_]+$/);

const SourcesSchema = z
  .object({
    facebook: z
      .object({
        enabled,
        max_pages: maxPages(4, 10),
        doc_id: docId.default(DEFAULT_FACEBOOK_DOC_ID),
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
        marketplace_id: marketplaceId.default("EBAY_US"),
      })
      .strict()
      .prefault({}),
  })
  .strict();

type WeightName = Exclude<keyof RankingWeights, "version">;
const WEIGHT_NAMES = Object.keys(RANKING_WEIGHTS).filter((k) => k !== "version") as WeightName[];

/** Owner overrides of the ranking weights (design §11); anything left out keeps its default. */
export const RankingOverridesSchema = z
  .object(Object.fromEntries(WEIGHT_NAMES.map((k) => [k, z.number().finite().optional()])))
  .strict() as unknown as z.ZodType<Partial<Record<WeightName, number>>>;

/**
 * The scheduler (design §12). Off by default: searches run only when someone asks, and nothing
 * reaches the marketplaces or eBay in the background. Needs a restart.
 */
const SchedulerSchema = z.object({ enabled: z.boolean().default(false) }).strict();

export const InstanceConfigSchema = z
  .object({
    server: ServerSchema.prefault({}),
    scheduler: SchedulerSchema.prefault({}),
    sources: SourcesSchema.prefault({}),
    ranking: RankingOverridesSchema.default({}),
  })
  .strict();

export type InstanceConfig = z.infer<typeof InstanceConfigSchema>;

/** The weights in force: the defaults with the owner's overrides. */
export function rankingWeights(config: Pick<InstanceConfig, "ranking">): RankingWeights {
  return { ...RANKING_WEIGHTS, ...config.ranking };
}

/**
 * What the owner may change at runtime (update_instance_settings). The listen address and port
 * need a restart and stay file-only; secrets are never settings.
 */
export const InstancePatchSchema = z
  .object({
    trustedHosts: hostList.optional(),
    sources: z
      .object({
        facebook: z
          .object({ enabled: z.boolean(), max_pages: z.number().int(), doc_id: docId })
          .partial()
          .strict(),
        craigslist: z
          .object({ enabled: z.boolean(), max_regions: z.number().int() })
          .partial()
          .strict(),
        offerup: z.object({ enabled: z.boolean(), max_pages: z.number().int() }).partial().strict(),
        ebay: z
          .object({
            enabled: z.boolean(),
            max_pages: z.number().int(),
            marketplace_id: marketplaceId,
          })
          .partial()
          .strict(),
      })
      .partial()
      .strict()
      .optional(),
    /** Weight overrides; a weight set to null goes back to its default. */
    ranking: z.record(z.string(), z.number().finite().nullable()).optional(),
  })
  .strict();
export type InstancePatch = z.infer<typeof InstancePatchSchema>;

/** The file's content after an edit: the patch applied, then checked against the schema. */
export function applyInstancePatch(file: Record<string, unknown>, patch: InstancePatch): unknown {
  const next = structuredClone(file) as Record<string, Record<string, unknown>>;
  const section = (name: string) => {
    next[name] ??= {};
    return next[name] as Record<string, unknown>;
  };
  if (patch.trustedHosts) section("server").trusted_hosts = patch.trustedHosts;
  for (const [source, values] of Object.entries(patch.sources ?? {})) {
    const sources = section("sources");
    sources[source] = { ...((sources[source] as object | undefined) ?? {}), ...values };
  }
  if (patch.ranking) {
    const ranking = section("ranking");
    for (const [k, v] of Object.entries(patch.ranking)) {
      if (v === null) delete ranking[k];
      else ranking[k] = v;
    }
  }
  return next;
}

/** The patch that takes the editable settings back to `before` (undo). */
export function restorePatch(before: InstanceConfig, now: InstanceConfig): InstancePatch {
  const ranking: Record<string, number | null> = {};
  for (const k of Object.keys(now.ranking)) ranking[k] = null;
  for (const [k, v] of Object.entries(before.ranking)) if (v !== undefined) ranking[k] = v;
  return { trustedHosts: before.server.trusted_hosts, sources: before.sources, ranking };
}
