// SPDX-License-Identifier: AGPL-3.0-or-later
// The assistant's own operations (design §9.2 "Agent", §10): find_deals and a listing's photos. Both are
// MCP-only: the UI has its own pages for what changed, and shows photos through /api/image.
import { z } from "zod";
import {
  FIND_DEALS_DEFAULTS,
  type FindDealsResult,
  findDeals,
  type ListingPhotos,
  listingPhotos,
  MAX_PHOTOS,
} from "../services/agent.ts";
import { Id, op, typed } from "./op.ts";

export const findDealsOp = op({
  name: "find_deals",
  summary: "Find what's worth a look now: the answer to “anything good for me?”",
  description: [
    'The one call for "did you find anything good for me?" (or "any deals?", "anything new?").',
    "It answers at once from the listings already found, as a ranked shortlist since you last asked: new and likely want matches, new and dropped listings, targets met, and the best listings you haven't reviewed yet.",
    "asOf is when the least recently run search last ran: say how old the listings are when it's more than a few hours. Searches not run in the last 2 hours are refreshed behind the answer (refreshing); their news comes with your next call, so offer to look again in a minute or two, or set wait: true when the user wants only the very latest (it can take a minute). Sites under `without` have had their share of requests for now; a later refresh searches them.",
    "Passed, gone, hidden, thumbs-downed and scam-flagged listings (by the user, by you, or by Dealscope's own scam warnings) are left out, and so are those marked the wrong product for the search. Listings whose price was judged against comparable prices, or that meet the user's target, come first; then those with no comparable price, whose why says 'price not judged': don't call these a good price. In each part the wants' matches come first, then saved searches.",
    "Each deal has why it's listed, the score's reasons, warnings, the want match level, the comparable range and which kind it is (sold or estimated from asking prices), a suggested offer and seller questions.",
    "Then look closer at the promising ones with get_listing (includePhotos for condition), and record your take with give_feedback.",
    "Example: {}, {wait: true} to refresh before answering, or {refresh: false} to skip refreshing.",
  ].join(" "),
  input: z
    .object({
      refresh: z
        .boolean()
        .optional()
        .describe(
          "Run stale searches, behind the answer (default true). False answers from the listings already found; expired eBay asking prices are still fetched.",
        ),
      wait: z
        .boolean()
        .optional()
        .describe(
          "Wait for the stale searches' runs and answer from what they find (default false): up to about a minute.",
        ),
      maxAgeHours: z
        .number()
        .min(0.25)
        .max(72)
        .optional()
        .describe("A search counts as stale after this many hours (default 2)."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Most deals to return (default 20)."),
    })
    .strict(),
  output: typed<FindDealsResult>(),
  rest: null,
  mcp: { tool: "find_deals" },
  permission: "member",
  // It runs searches and moves the assistant's change-log cursor on; neither can be undone.
  writes: true,
  async: true,
  undo: "never",
  async handler(ctx, i) {
    const r = await findDeals(ctx.env, ctx.caller.userId, {
      ...(i.refresh !== undefined ? { refresh: i.refresh } : {}),
      ...(i.wait !== undefined ? { wait: i.wait } : {}),
      maxAgeHours: i.maxAgeHours ?? FIND_DEALS_DEFAULTS.maxAgeHours,
      ...(i.limit !== undefined ? { limit: i.limit } : {}),
    });
    ctx.log({
      target: "agent:find_deals",
      after: {
        refreshed: r.refreshed.length + r.refreshing.length,
        deals: r.deals.length,
        cursor: r.cursor,
      },
    });
    return r;
  },
});

export const getListingPhotosOp = op({
  name: "get_listing_photos",
  summary: "A listing's photos, as images you can look at",
  description:
    "Returns up to maxPhotos of the listing's photos as images, so you can check condition, size, lens or model. Without fetched details there's only the thumbnail: fetch them with listings → details first, where the site allows it (the note says when it doesn't).",
  input: z
    .object({
      listingId: Id,
      maxPhotos: z
        .number()
        .int()
        .min(1)
        .max(MAX_PHOTOS)
        .optional()
        .describe(`How many photos (default 4, at most ${MAX_PHOTOS}).`),
      photoOffset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Skip this many photos first, to see the rest."),
    })
    .strict(),
  output: typed<ListingPhotos>(),
  rest: null,
  mcp: { tool: "get_listing", flag: "includePhotos" },
  permission: "member",
  writes: false,
  async: true,
  handler: (ctx, i) =>
    listingPhotos(ctx.env, i.listingId, { max: i.maxPhotos ?? 4, offset: i.photoOffset ?? 0 }),
});

export const AGENT_OPS = [findDealsOp, getListingPhotosOp] as const;
