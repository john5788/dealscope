// SPDX-License-Identifier: AGPL-3.0-or-later
// Schemas shared by several operations. Inputs are strict, so a misspelled field is an error that
// says so rather than something silently ignored.
import { z } from "zod";
import { SearchParamsSchema, SourceLayerSchema } from "../domain/source-settings.ts";

export { SearchParamsSchema, SourceLayerSchema };

export const Money = z.number().min(0).finite();
export const Schedule = z
  .number()
  .int()
  .min(15)
  .max(7 * 24 * 60)
  .nullable();
export const Actor = z.enum(["user", "agent"]);

export const SearchKindSchema = z.enum(["saved", "scratch", "want"]);

export const RunSummary = z.object({
  id: z.number(),
  seq: z.number(),
  status: z.string(),
  finishedAt: z.string().nullable(),
});

export const SearchOut = z.object({
  id: z.number(),
  kind: SearchKindSchema,
  wantId: z.number().nullable(),
  name: z.string(),
  query: z.string(),
  params: SearchParamsSchema,
  scheduleMinutes: z.number().nullable(),
  expiresAt: z.string().nullable(),
  createdBy: Actor,
  createdAt: z.string(),
  /** Archived searches don't run. A saved search unused for 90 days is archived (restore_search). */
  archivedAt: z.string().nullable(),
  /** When you or your assistant last used it; scheduled runs don't count. */
  lastUsedAt: z.string(),
  latestRun: RunSummary.nullable(),
  /** When the scheduler next runs this saved search; in the past means due now. */
  nextRunAt: z.string().nullable(),
  counts: z.object({ total: z.number(), new: z.number(), missing: z.number(), gone: z.number() }),
});

export const SourceRunOut = z.object({
  source: z.string(),
  status: z.string(),
  complete: z.boolean(),
  pages: z.number(),
  fetched: z.number(),
  duplicates: z.number(),
  filteredByQuery: z.number(),
  outsidePriceRange: z.number(),
  outsideRadius: z.number(),
  kept: z.number(),
  error: z.string().optional(),
  settings: z.unknown().optional(),
  notes: z.array(z.string()),
});

export const RunOut = z.object({
  runId: z.number(),
  seq: z.number(),
  status: z.enum(["ok", "partial", "failed"]),
  error: z.string().optional(),
  sources: z.array(SourceRunOut),
  observed: z.number(),
  changes: z.number(),
  wantMatches: z.number(),
  /** When most results matched no model: a phrase worth a catalog lookup. */
  catalogLookup: z.string().nullable(),
  /** Whether it was queued; false when it was sampled in the last week or lookups are off. */
  catalogLookupQueued: z.boolean(),
  availability: z.object({
    checked: z.number(),
    live: z.number(),
    gone: z.number(),
    unknown: z.number(),
    /** Missing listings still to be checked after this answer, at most. */
    pending: z.number(),
  }),
});

export const WantOut = z.object({
  id: z.number(),
  name: z.string(),
  /** The specific products it wants, any of which will do. */
  products: z.array(z.object({ id: z.number(), displayName: z.string() })),
  /** A whole product line it wants ("any Fenix 8"). */
  line: z.object({ key: z.string(), name: z.string() }).nullable(),
  textFilter: z.string().nullable(),
  targetPrice: z.number().nullable(),
  maxPrice: z.number().nullable(),
  condition: z.string().nullable(),
  params: SearchParamsSchema,
  /** archived: unused for 90 days; its searches are gone until it's restored (restore_want). */
  status: z.enum(["active", "paused", "found", "archived"]),
  scheduleMinutes: z.number().nullable(),
  /** When the scheduler next runs the want's searches (active wants with a schedule). */
  nextRunAt: z.string().nullable(),
  createdBy: Actor,
  createdAt: z.string(),
  updatedAt: z.string(),
  /** When you or your assistant last used it; 90 days unused and it's archived. */
  lastUsedAt: z.string(),
  archivedAt: z.string().nullable(),
  /** An archived want: what it had found when archived (matches still up, best and middle price). */
  snapshot: z
    .object({
      matches: z.number(),
      likely: z.number(),
      bestPrice: z.number().nullable(),
      typicalPrice: z.number().nullable(),
    })
    .nullable(),
  queries: z.array(z.string()),
});

export const ResultItemOut = z.object({
  listingId: z.number(),
  source: z.string(),
  title: z.string(),
  url: z.string(),
  imageUrl: z.string().nullable(),
  location: z.string().nullable(),
  /** Local sites: miles to its place, from the search or your home. Null when unknown or shipped. */
  distanceMiles: z.number().nullable(),
  /** A local site's listing whose place Dealscope can't find: kept, but check it before driving. */
  distanceUnknown: z.boolean(),
  price: z.number().nullable(),
  shipping: z
    .number()
    .nullable()
    .describe("Shipping cost when the site gave one: 0 is free, null unknown or local pickup."),
  firstPrice: z.number().nullable(),
  previousPrice: z.number().nullable(),
  firstSeenAt: z.string(),
  new: z.boolean(),
  missing: z.boolean(),
  stillUp: z.boolean(),
  gone: z.boolean(),
  droppedThisRun: z.boolean(),
  priceDropOverall: z.boolean(),
  targetPrice: z.number().nullable(),
  targetMet: z.boolean(),
  verdict: z.string().nullable(),
  tooMuch: z.boolean(),
  hidden: z.boolean(),
  wrongProduct: z.boolean(),
  /** eBay only: auction, Buy It Now, Best Offer, with an auction's bids and end. */
  buying: z
    .object({
      formats: z.array(z.enum(["auction", "buy_it_now", "best_offer"])),
      currentBid: z.number().nullable(),
      bids: z.number().nullable(),
      endsAt: z.string().nullable(),
    })
    .nullable(),
  typical: z.object({ price: z.number(), label: z.string() }).nullable(),
  scoreParts: z.array(
    z.object({ label: z.string(), points: z.number(), kind: z.enum(["base", "adjustment"]) }),
  ),
  level: z.string().nullable(),
  modelId: z.number().nullable(),
  model: z.string().nullable(),
  score: z.number(),
  baseScore: z.number(),
  reasons: z.array(z.string()),
  warnings: z.array(z.string()),
  vote: z.union([z.literal(1), z.literal(-1)]).nullable(),
  noteCount: z.number(),
  sameItem: z
    .array(z.object({ listingId: z.number(), source: z.string() }))
    .describe(
      "Other listings in these results that are likely this same item: the same title, price and place on another local site, or taken down and posted again. Estimates count it once.",
    ),
});

export const MarkOut = z
  .object({
    verdict: z.enum(["saved", "passed", "bought"]).nullable(),
    targetPrice: z.number().nullable(),
    priceAtTooMuch: z.number().nullable(),
    tooMuchAt: z.string().nullable(),
  })
  .nullable();

export const Ok = z.object({ ok: z.literal(true) });
export const ok = { ok: true as const };

export const PlaceOut = z.object({
  label: z.string(),
  city: z.string(),
  state: z.string(),
  zip: z.string().nullable(),
  lat: z.number(),
  lon: z.number(),
});

export const ObservationKindSchema = z.enum([
  "sold",
  "offer_accepted",
  "retail",
  "asking_elsewhere",
  "trade_in",
  "bound",
  "velocity",
  "supply",
  "event",
  "regional",
]);
export const NoteKindSchema = z.enum(["identify", "issue", "value_factor", "scam_pattern"]);
export const Visibility = z.enum(["shared", "private"]);
/** What a price or a note is about: the product itself, or its whole line. */
export const Scope = z.enum(["product", "line"]);

export const ObservationOut = z.object({
  id: z.number(),
  mine: z.boolean(),
  kind: ObservationKindSchema,
  modelId: z.number().nullable(),
  scope: z.string().nullable(),
  listingId: z.number().nullable(),
  price: z.number().nullable(),
  priceLow: z.number().nullable(),
  priceHigh: z.number().nullable(),
  count: z.number().nullable(),
  condition: z.string().nullable(),
  periodStart: z.string().nullable(),
  periodEnd: z.string().nullable(),
  expiresAt: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  evidence: z.string().nullable(),
  confidence: z.number(),
  visibility: Visibility,
  createdAt: z.string(),
  retiredAt: z.string().nullable(),
});

export const ModelNoteOut = z.object({
  id: z.number(),
  mine: z.boolean(),
  modelId: z.number(),
  scope: z.string().nullable(),
  kind: NoteKindSchema,
  body: z.string(),
  structured: z.unknown(),
  sourceLabel: z.string().nullable(),
  evidence: z.string().nullable(),
  confidence: z.number(),
  visibility: Visibility,
  createdAt: z.string(),
  retiredAt: z.string().nullable(),
});

export { SourceLayerSchema as SourceLayer };
