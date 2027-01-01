// SPDX-License-Identifier: AGPL-3.0-or-later
// The source plugin interface (design §6.1). Sources fetch and parse one page at a time; the run
// executor handles paging, limits and error isolation.
import type { z } from "zod";
import type { SearchLocation } from "../domain/location.ts";
import type { ConditionFilter } from "../domain/source-settings.ts";
import type { HttpClient } from "./http.ts";

export type SourceName = "facebook" | "craigslist" | "offerup" | "ebay";

export type Capability =
  | "search"
  | "paging"
  | "availability"
  | "details"
  | "comps_asking"
  | "catalog";

export type ListingCondition =
  | "new"
  | "open_box"
  | "refurbished"
  | "used"
  | "for_parts"
  | "unknown";

/** A coarse condition filter every source understands; richer options live in each source's settings. */
export type { ConditionFilter } from "../domain/source-settings.ts";

export interface RawListing {
  sourceListingId: string;
  url: string;
  title: string;
  price: number | null;
  /** The seller's earlier price, when the site shows one (Facebook's strikethrough price). */
  originalPrice?: number | null;
  /** Shipping cost when known; null when unknown or local only. */
  shipping: number | null;
  currency: string;
  imageUrl: string | null;
  /** City-level text only, never an exact address. */
  location: string | null;
  condition: ListingCondition;
  /** Seller display name where the site shows one. Never set for eBay (design §7.7). */
  seller: string | null;
  mpn?: string | null;
  category?: string | null;
  delivery?: ("local" | "shipping")[];
  /** What the site itself says about the listing's state, when it says anything. */
  siteStatus?: "live" | "pending" | "sold";
  raw: unknown;
}

export interface SourceQuery<S> {
  /** Positive terms only: operators are already removed. */
  text: string;
  priceMin?: number | undefined;
  priceMax?: number | undefined;
  condition: ConditionFilter;
  location: SearchLocation | null;
  /** The catalog's brands, to read a title's "New Garmin …" where the site gives no condition. */
  brands?: readonly string[] | undefined;
  settings: S;
  cursor?: string | undefined;
  limit: number;
}

export interface SourcePage {
  listings: RawListing[];
  nextCursor?: string | undefined;
}

export interface ListingRef {
  sourceListingId: string;
  url: string;
  title: string;
}

export interface Availability {
  result: "live" | "gone" | "unknown";
  detail: string;
}

export interface ListingDetails {
  description: string | null;
  photos: string[];
  /** Site-provided attributes, e.g. Craigslist's condition, make, model, size. */
  attributes: Record<string, string>;
  postedAt: string | null;
  location: string | null;
  condition?: ListingCondition;
  category?: string | null;
  mpn?: string | null;
}

/** Instance-level source configuration, passed in by services (sources can't read config.ts). */
export interface SourceEnv {
  facebook: { docId: string };
  ebay?: { clientId: string; clientSecret: string; marketplaceIds: string[] } | undefined;
}

export interface SourceContext {
  http: HttpClient;
  env: SourceEnv;
  /** The site says its own daily limit is used up: nothing is asked of it again until then. */
  usedUpUntil?: ((until: string) => void) | undefined;
}

export {
  failureFields,
  SourceBlocked,
  SourceBudgetExhausted,
  SourceError,
  SourceNotConfigured,
} from "./errors.ts";

export interface Source<S = unknown> {
  name: SourceName;
  displayName: string;
  /** Where the site's own daily limit resets at midnight; UTC when it has none. */
  dayZone?: string;
  capabilities: ReadonlySet<Capability>;
  /** This source's own options, with defaults and labels (design §6.3). */
  settings: z.ZodType<S>;
  configured(env: SourceEnv): { ok: boolean; reason?: string };
  /**
   * Whether your settings let it search: a location, a region. Checked before a run and shown on
   * the Sources page and in the assistant's context, so a source that can't run doesn't say "ok".
   */
  ready?(q: Pick<SourceQuery<S>, "location" | "settings">): { ok: boolean; reason?: string };
  search(q: SourceQuery<S>, ctx: SourceContext): Promise<SourcePage>;
  check?(listing: ListingRef, ctx: SourceContext): Promise<Availability>;
  details?(listing: ListingRef, ctx: SourceContext): Promise<ListingDetails | null>;
  /**
   * It searches around a location, and its listings say where they are: listings beyond the
   * search's radius are dropped, since some sites pad results with farther ones.
   */
  local?: boolean;
  /**
   * Whether these settings keep every listing, however far: Craigslist with "within my radius"
   * off ("any") shows whole regions. Its radius isn't applied then; distances still are.
   */
  keepsBeyondRadius?(settings: S): boolean;
  /**
   * For a site that refuses requests when they come too fast: how many an hour the runs nobody
   * waits for may bring it to, and how many a run of so many pages makes (design §12).
   */
  pace?: { perHour: number; perRun(pages: number): number };
  /** What its details never include, said wherever they're shown ("no description logged out"). */
  detailsLimit?: string;
}
