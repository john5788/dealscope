// SPDX-License-Identifier: AGPL-3.0-or-later
// How each MCP tool introduces itself to the model (design §9.1): a title, when to use it, and one
// example. The actions, their fields and their descriptions come from the registry.

export interface ToolInfo {
  title: string;
  /** When to use the tool, and what it returns. */
  intro: string;
  /** One example call's arguments. */
  example: Record<string, unknown>;
}

/** In the order tools are listed: the workflow tools first, then one tool per area. */
export const TOOL_INFO: Record<string, ToolInfo> = {
  get_context: {
    title: "Get shopping context",
    intro:
      "Call once at the start of every conversation about shopping, before answering. Returns the user's preferences note, wants with their best matches, saved and passed listings with notes and targets, recent searches with counts, source health, pending preference suggestions, and the change-log cursor.",
    example: {},
  },
  find_deals: {
    title: "Find deals",
    intro: "",
    example: {},
  },
  whats_changed: {
    title: "What's changed",
    intro:
      'The user\'s change log after a cursor, oldest first: new listings, price drops and rises, targets met, new want matches, listings gone and back. Returns the cursor to use next time. For "anything good?" use find_deals instead, which also refreshes and ranks.',
    example: { since: 120, limit: 50 },
  },
  get_results: {
    title: "Get results",
    intro:
      "Ranked listings for one saved search (searchId) or one want (wantId), or with neither the listings the user marked. Each row has the score and its reasons, badges (new, dropped, gone), the user's mark and target; what's empty or false is left out. Filters and sorts as below; hidden and gone listings are left out unless asked for.",
    example: {
      searchId: 3,
      newOnly: true,
      limit: 10,
      fields: ["title", "price", "score", "reasons"],
    },
  },
  get_listing: {
    title: "Get listing",
    intro:
      "Everything about one listing as the user sees it. Set includePhotos to also get its photos as images, to check condition, size, lens or model.",
    example: { listingId: 812, includePhotos: true, maxPhotos: 3 },
  },
  give_feedback: {
    title: "Give feedback",
    intro:
      "Record your judgment of a listing as 👍 or 👎 with reasons; this is your main way to say what you think. Factual reasons (damaged, for_parts, bad_condition, scam, sold) are facts everyone's ranking can use; personal ones (too_expensive, not_my_spec, too_far, not_interested) shape only this user's view. For a listing that isn't what a search looks for, use listings → wrong_product on that search instead; to say what a listing really is, use claims → add. Always give reasons, not just a vote, and a short note saying what you saw.",
    example: {
      listingId: 812,
      vote: -1,
      reasons: ["for_parts"],
      note: "Photo 3 shows a cracked bezel.",
    },
  },
  searches: {
    title: "Searches",
    intro:
      "The user's saved searches and your scratch searches: list, create, edit, run, and see past runs. Prefer an existing search over a near-duplicate; use a scratch search (kind: scratch) to explore. For a specific product, make a want instead (wants → create). A saved search nobody used for 90 days is archived (it stops running and lets go of its listings); restore brings it back and runs it.",
    example: { action: "create", query: "garmin fenix 8 -band", kind: "scratch" },
  },
  wants: {
    title: "Wants",
    intro:
      'What the user wants to buy: specific catalog products, any of which will do ("Fenix 8 51mm AMOLED under $600"), or a whole product line ("any Fenix 8", lineId). Dealscope makes the queries, runs them, and matches every listing in the shared pool. Find products with catalog → search (or lookup) first; never invent products. A want nobody used for 90 days is archived with a snapshot of what it found; restore rebuilds its queries and runs it.',
    example: {
      action: "create",
      productIds: [14],
      maxPrice: 600,
    },
  },
  listings: {
    title: "Listings",
    intro:
      "Act on one listing: fetch its description and photos (details), set the user's verdict or target (mark), hide it in a search, add or delete a personal note, or clear feedback.",
    example: { action: "mark", listingId: 812, tooMuch: true, targetPrice: 450 },
  },
  claims: {
    title: "Claims",
    intro:
      'Which product a listing is (attr "model", a product id, or "none" for no catalog product), with the evidence you saw. Claims shape matching and comparables for everyone, so only claim what the listing shows.',
    example: {
      action: "add",
      listingId: 812,
      attr: "model",
      value: "15",
      evidence: "The title says 51mm, but the description and the back of the case say 47mm.",
    },
  },
  catalog: {
    title: "Catalog",
    intro:
      "The product catalog mined from eBay: specific products, each with its part numbers and barcodes, grouped into product lines. Find products (search by name or part number, or find exactly), see one with get_product, ask for a lookup when a product is missing, add one by hand when a lookup learned nothing, and list newly found products.",
    example: { action: "search", q: "fenix 8" },
  },
  market: {
    title: "Market knowledge",
    intro:
      "What's known about a product's market: observations (sold prices, offers, retail sales, how fast things sell) and product notes (how to identify it, known issues, scam patterns). Set scope to line for something about the product's whole line. When the user shares a screenshot or a statement, show what you understood and save only after they confirm. Never invent figures.",
    example: {
      action: "add_observations",
      items: [
        {
          kind: "sold",
          modelId: 14,
          price: 520,
          sourceLabel: "eBay sold listings",
          evidence: "the user's screenshot",
        },
      ],
    },
  },
  comparables: {
    title: "Comparables",
    intro:
      "The comparable prices for a listing, a want for one product, or a product, falling back to the product's whole line when it has too little: the sources used (local sold, reported sold, the estimate from asking prices), the estimated sale price, bounds and the suggested offer.",
    example: { action: "get", listingId: 812 },
  },
  comparisons: {
    title: "Comparisons",
    intro: "The user's side-by-side comparisons of listings, with notes.",
    example: { action: "create", name: "Fenix options", listingIds: [812, 815] },
  },
  preferences: {
    title: "Preferences",
    intro:
      "The user's free-text preferences note, and your suggested preferences. Propose lasting taste changes with suggest rather than editing the note, unless the user says it directly.",
    example: {
      action: "suggest",
      body: "Skip listings for parts.",
      rationale: "You 👎'd 4 for-parts listings.",
    },
  },
  activity: {
    title: "Activity",
    intro: "Every change the user or you made, and undo for one of them.",
    example: { action: "list", actor: "agent", limit: 20 },
  },
  settings: {
    title: "Settings",
    intro:
      "The marketplaces (sources) with their settings and a quick test, and the user's settings: home location, radius, per-source settings, default schedule.",
    example: { action: "test_source", source: "craigslist" },
  },
  admin: {
    title: "Admin (owner)",
    intro:
      "Owner only: the instance settings, and the catalog's moderation: reject, merge or split models and the catalog report. Ask the user before every change.",
    example: { action: "catalog_report" },
  },
};
