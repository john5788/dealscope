// SPDX-License-Identifier: AGPL-3.0-or-later
// Context and changes, comparisons, preferences, and your settings (design §9.2).
import { z } from "zod";
import { ASKING_WAIT_MS, refreshAskingForWants, waitForAsking } from "../services/comparables.ts";
import {
  type ComparisonRow,
  comparisonsFor,
  createComparison,
  deleteComparison,
  editComparison,
  restoreComparison,
} from "../services/comparisons.ts";
import { type ContextView, getContext, whatsChanged } from "../services/context.ts";
import {
  feedbackSuggestions,
  type PreferenceNote,
  preferenceNote,
  putPreferencesBack,
  reopenSuggestionFor,
  resolveSuggestion,
  suggestionsFor,
  suggestPreference,
  updatePreferences,
  withdrawSuggestion,
} from "../services/preferences.ts";
import { checkSchedule } from "../services/quotas.ts";
import {
  craigslistRegions,
  getSettings,
  listSources,
  placesMatching,
  restoreSettings,
  type SettingsSnapshot,
  type SettingsView,
  type SourceInfo,
  testSource,
  updateSettings,
} from "../services/settings.ts";
import { markUsed } from "../services/wants.ts";
import { Id, ListOpts, listOf, op, page, typed } from "./op.ts";
import { PlaceOut, Schedule, SourceLayer } from "./schemas.ts";

// ------------------------------------------------------------------------- context and changes

export const getContextOp = op({
  name: "get_context",
  summary:
    "Your preferences, wants with their best matches, marked listings, searches, sources and suggestions",
  description:
    "Call once at the start of every conversation, before answering shopping questions. Follow the preferences note; skip passed and gone listings unless asked; prefer existing searches and wants over near-duplicates.",
  input: z.object({}).strict(),
  output: typed<ContextView>(),
  rest: { method: "GET", path: "/api/context" },
  mcp: { tool: "get_context" },
  permission: "member",
  writes: false,
  // Expired eBay asking prices for the wants' products are fetched first (design §8.2).
  async: true,
  async handler(ctx) {
    await waitForAsking(
      refreshAskingForWants(ctx.env, ctx.caller.userId),
      ctx.caller.actor === "agent" ? ASKING_WAIT_MS : null,
    );
    return getContext(ctx.env, ctx.caller.userId, ctx.at);
  },
});

export const whatsChangedOp = op({
  name: "whats_changed",
  summary:
    "Your change log since a cursor: new listings, price changes, targets met, want matches, gone and back",
  input: z
    .object({
      since: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(500).default(100),
    })
    .strict(),
  output: z.object({
    changes: z.array(
      z.object({
        id: z.number(),
        kind: z.string(),
        listingId: z.number(),
        title: z.string(),
        url: z.string(),
        searchId: z.number().nullable(),
        wantId: z.number().nullable(),
        oldValue: z.number().nullable(),
        newValue: z.number().nullable(),
        createdAt: z.string(),
      }),
    ),
    /** Pass this as since next time. */
    cursor: z.number(),
    more: z.boolean(),
  }),
  rest: { method: "GET", path: "/api/changes" },
  mcp: { tool: "whats_changed" },
  permission: "member",
  writes: false,
  handler(ctx, i) {
    const r = whatsChanged(ctx.env.db, ctx.caller.userId, i.since, i.limit);
    // Reading a search's or want's changes is a use of it (design §5.3).
    markUsed(
      ctx.env.db,
      ctx.caller.userId,
      {
        searchIds: r.changes.flatMap((c) => (c.searchId !== null ? [c.searchId] : [])),
        wantIds: r.changes.flatMap((c) => (c.wantId !== null ? [c.wantId] : [])),
      },
      ctx.at,
    );
    return r;
  },
});

// --------------------------------------------------------------------------------- comparisons

const ComparisonOut = z.object({
  id: z.number(),
  name: z.string(),
  createdAt: z.string(),
  listings: z.array(
    z.object({
      listingId: z.number(),
      title: z.string(),
      url: z.string(),
      price: z.number().nullable(),
      note: z.string().nullable(),
    }),
  ),
});
const toOut = (c: z.infer<typeof ComparisonOut> & { items?: unknown }) => {
  const { items: _items, ...rest } = c;
  return rest;
};

export const listComparisonsOp = op({
  name: "list_comparisons",
  summary: "Your comparisons",
  input: z.object({ ...ListOpts }).strict(),
  output: listOf(ComparisonOut),
  rest: { method: "GET", path: "/api/comparisons" },
  mcp: { tool: "comparisons", action: "list" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => page(comparisonsFor(ctx.env.db, ctx.caller.userId).map(toOut), i),
});

export const createComparisonOp = op({
  name: "create_comparison",
  summary: "Put listings side by side",
  input: z
    .object({ name: z.string().min(1).max(200), listingIds: z.array(Id).max(20).optional() })
    .strict(),
  output: ComparisonOut,
  rest: { method: "POST", path: "/api/comparisons" },
  mcp: { tool: "comparisons", action: "create" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => {
    deleteComparison(ctx.env.db, ctx.caller.userId, (e.after as { id: number }).id);
  },
  handler(ctx, i) {
    const c = createComparison(
      ctx.env.db,
      ctx.caller.userId,
      { name: i.name, ...(i.listingIds ? { listingIds: i.listingIds } : {}) },
      ctx.at,
    );
    ctx.log({ target: `comparison:${c.id}`, after: { id: c.id } });
    return toOut(c);
  },
});

export const updateComparisonOp = op({
  name: "update_comparison",
  summary: "Rename a comparison, add or remove listings, or set a note on one",
  input: z
    .object({
      comparisonId: Id,
      name: z.string().min(1).max(200).optional(),
      add: z.array(Id).optional(),
      remove: z.array(Id).optional(),
      /** listing id → note (null clears). */
      notes: z.record(z.string().regex(/^\d+$/), z.string().max(2000).nullable()).optional(),
    })
    .strict(),
  output: ComparisonOut,
  rest: { method: "PATCH", path: "/api/comparisons/:comparisonId" },
  mcp: { tool: "comparisons", action: "update" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => restoreComparison(ctx.env.db, ctx.caller.userId, e.before as ComparisonRow),
  handler(ctx, i) {
    const { comparisonId, ...rest } = i;
    const edit = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    const { before, after } = editComparison(ctx.env.db, ctx.caller.userId, comparisonId, edit);
    ctx.log({ target: `comparison:${comparisonId}`, before, after: edit });
    return toOut(after);
  },
});

export const deleteComparisonOp = op({
  name: "delete_comparison",
  summary: "Delete a comparison",
  input: z.object({ comparisonId: Id }).strict(),
  output: z.object({ deleted: z.number() }),
  rest: { method: "DELETE", path: "/api/comparisons/:comparisonId" },
  mcp: { tool: "comparisons", action: "delete" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => restoreComparison(ctx.env.db, ctx.caller.userId, e.before as ComparisonRow),
  handler(ctx, i) {
    const before = deleteComparison(ctx.env.db, ctx.caller.userId, i.comparisonId);
    ctx.log({ target: `comparison:${i.comparisonId}`, before });
    return { deleted: i.comparisonId };
  },
});

// --------------------------------------------------------------------------------- preferences

const RuleSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("signal"),
      signal: z.string().min(1),
      adjust: z.number().min(-100).max(100),
    })
    .strict(),
  z
    .object({
      kind: z.literal("flag"),
      flag: z.string().min(1),
      adjust: z.number().min(-100).max(100),
    })
    .strict(),
]);

const SuggestionOut = z.object({
  id: z.number(),
  body: z.string(),
  rationale: z.string().nullable(),
  rule: RuleSchema.nullable(),
  status: z.enum(["pending", "accepted", "dismissed"]),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});

export const getPreferencesOp = op({
  name: "get_preferences",
  summary: "Your preferences note",
  input: z.object({}).strict(),
  output: z.object({
    body: z.string(),
    updatedAt: z.string().nullable(),
    updatedBy: z.enum(["user", "agent"]).nullable(),
  }),
  rest: { method: "GET", path: "/api/preferences" },
  mcp: { tool: "preferences", action: "get" },
  permission: "member",
  writes: false,
  handler(ctx) {
    const p = preferenceNote(ctx.env.db, ctx.caller.userId);
    return {
      body: p?.body ?? "",
      updatedAt: p?.updatedAt ?? null,
      updatedBy: p?.updatedBy ?? null,
    };
  },
});

export const updatePreferencesOp = op({
  name: "update_preferences",
  summary: "Replace or append to your preferences note",
  description:
    "The free-text note you follow (wanted models, deal-breakers, price limits). Only change it when the user says so directly; otherwise propose with suggest_preference.",
  input: z
    .object({
      body: z.string().max(20_000),
      mode: z.enum(["replace", "append"]).default("replace"),
    })
    .strict(),
  output: z.object({ body: z.string() }),
  rest: { method: "PUT", path: "/api/preferences" },
  mcp: { tool: "preferences", action: "update" },
  permission: "member",
  writes: true,
  undo: (ctx, e) => putPreferencesBack(ctx.env.db, ctx.caller.userId, e.before as PreferenceNote),
  handler(ctx, i) {
    const before = preferenceNote(ctx.env.db, ctx.caller.userId);
    const body = updatePreferences(
      ctx.env.db,
      ctx.caller.userId,
      { body: i.body, mode: i.mode, by: ctx.caller.actor },
      ctx.at,
    );
    ctx.log({ target: "preferences", before, after: { mode: i.mode } });
    return { body };
  },
});

export const suggestPreferenceOp = op({
  name: "suggest_preference",
  summary:
    "Propose a lasting preference (and optionally a ranking rule) for you to accept or dismiss",
  input: z
    .object({
      body: z.string().min(1).max(2000),
      rationale: z.string().max(2000).nullable().optional(),
      /** A ranking rule applied once accepted, e.g. {"kind":"signal","signal":"for_parts","adjust":-25}. */
      rule: RuleSchema.nullable().optional(),
    })
    .strict(),
  output: z.object({ id: z.number() }),
  rest: { method: "POST", path: "/api/preferences/suggestions" },
  mcp: { tool: "preferences", action: "suggest" },
  permission: "member",
  writes: true,
  undo: (ctx, e) =>
    withdrawSuggestion(ctx.env.db, ctx.caller.userId, (e.after as { id: number }).id),
  handler(ctx, i) {
    const id = suggestPreference(
      ctx.env.db,
      ctx.caller.userId,
      {
        body: i.body,
        ...(i.rationale !== undefined ? { rationale: i.rationale } : {}),
        ...(i.rule !== undefined ? { rule: i.rule } : {}),
      },
      ctx.at,
    );
    ctx.log({ target: `suggestion:${id}`, after: { id } });
    return { id };
  },
});

export const listSuggestionsOp = op({
  name: "list_suggestions",
  summary: "Preference suggestions, plus patterns in your feedback worth proposing",
  input: z
    .object({ status: z.enum(["pending", "accepted", "dismissed"]).optional(), ...ListOpts })
    .strict(),
  output: listOf(SuggestionOut).extend({
    /** Patterns in your feedback that haven't been suggested yet (for suggest_preference). */
    fromFeedback: z.array(z.unknown()),
  }),
  rest: { method: "GET", path: "/api/preferences/suggestions" },
  mcp: { tool: "preferences", action: "list_suggestions" },
  permission: "member",
  writes: false,
  handler: (ctx, i) => ({
    ...page(
      suggestionsFor(ctx.env.db, ctx.caller.userId, i.status).map(({ userId: _u, ...s }) => s),
      i,
    ),
    fromFeedback: feedbackSuggestions(ctx.env.db, ctx.caller.userId),
  }),
});

export const resolveSuggestionOp = op({
  name: "resolve_suggestion",
  summary: "Accept or dismiss a preference suggestion",
  input: z.object({ suggestionId: Id, decision: z.enum(["accept", "dismiss"]) }).strict(),
  output: z.object({ id: z.number(), status: z.enum(["accepted", "dismissed"]) }),
  rest: { method: "POST", path: "/api/preferences/suggestions/:suggestionId" },
  mcp: { tool: "preferences", action: "resolve_suggestion" },
  permission: "member",
  writes: true,
  undo(ctx, e) {
    const b = e.before as { id: number; preferences: PreferenceNote };
    reopenSuggestionFor(ctx.env.db, ctx.caller.userId, b.id);
    putPreferencesBack(ctx.env.db, ctx.caller.userId, b.preferences);
  },
  handler(ctx, i) {
    const preferences = preferenceNote(ctx.env.db, ctx.caller.userId);
    resolveSuggestion(ctx.env.db, ctx.caller.userId, i.suggestionId, i.decision, ctx.at);
    ctx.log({
      target: `suggestion:${i.suggestionId}`,
      before: { id: i.suggestionId, preferences },
    });
    return {
      id: i.suggestionId,
      status: i.decision === "accept" ? ("accepted" as const) : ("dismissed" as const),
    };
  },
});

// ------------------------------------------------------------------------ sources and settings

export const listSourcesOp = op({
  name: "list_sources",
  summary:
    "The marketplaces: whether each is on and set up, its health, its settings schema and yours",
  input: z.object({}).strict(),
  output: z.object({ sources: z.array(typed<SourceInfo>()) }),
  rest: { method: "GET", path: "/api/sources" },
  mcp: { tool: "settings", action: "list_sources" },
  permission: "member",
  writes: false,
  handler: (ctx) => ({ sources: listSources(ctx.env, ctx.caller.userId) }),
});

export const testSourceOp = op({
  name: "test_source",
  summary: "Try a marketplace with your settings: one small search, nothing saved",
  input: z
    .object({ source: z.string().min(1), query: z.string().min(1).max(100).default("bike") })
    .strict(),
  output: z.object({
    source: z.string(),
    status: z.enum(["ok", "error", "blocked", "not_configured", "disabled"]),
    count: z.number(),
    sample: z.array(z.string()),
    error: z.string().nullable(),
    location: z.string().nullable(),
    notes: z.array(z.string()),
  }),
  rest: { method: "POST", path: "/api/sources/:source/test" },
  mcp: { tool: "settings", action: "test_source" },
  permission: "member",
  writes: false,
  async: true,
  handler: (ctx, i) => testSource(ctx.env, ctx.caller.userId, i.source, i.query),
});

export const getSettingsOp = op({
  name: "get_settings",
  summary: "Your home location and radius, default schedule, and per-source settings",
  input: z.object({}).strict(),
  output: typed<SettingsView>(),
  rest: { method: "GET", path: "/api/settings" },
  mcp: { tool: "settings", action: "get" },
  permission: "member",
  writes: false,
  handler: (ctx) => getSettings(ctx.env, ctx.caller.userId),
});

export const updateSettingsOp = op({
  name: "update_settings",
  summary:
    "Change your home location (a city or ZIP), radius, pages per run, default schedule, or a source's settings",
  input: z
    .object({
      home: z.string().min(1).nullable().optional(),
      radiusMiles: z.number().positive().max(500).nullable().optional(),
      /** Pages per run for every source; the owner's limit still applies. */
      maxPages: z.number().int().min(1).max(100).nullable().optional(),
      defaultScheduleMinutes: Schedule.optional(),
      /** Per source: your settings for it (replacing the old ones), or null for the defaults. */
      sources: z.record(z.string(), SourceLayer.nullable()).optional(),
    })
    .strict(),
  output: typed<SettingsView>(),
  rest: { method: "PATCH", path: "/api/settings" },
  mcp: { tool: "settings", action: "update" },
  permission: "member",
  writes: true,
  undo: (ctx, e) =>
    restoreSettings(ctx.env.db, ctx.caller.userId, e.before as SettingsSnapshot, ctx.at),
  handler(ctx, i) {
    checkSchedule(ctx.env, ctx.caller, i.defaultScheduleMinutes);
    const edit = Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined));
    const { before, after } = updateSettings(ctx.env, ctx.caller.userId, edit, ctx.at);
    // The home's coordinates are personal: the activity row keeps the place, as undo needs it.
    ctx.log({ target: "settings", before, after: Object.keys(edit) });
    return after;
  },
});

export const findPlacesOp = op({
  name: "find_places",
  summary: "City or ZIP autocomplete from the built-in US places list",
  input: z
    .object({ q: z.string().min(1).max(100), limit: z.number().int().min(1).max(20).optional() })
    .strict(),
  output: z.object({ places: z.array(PlaceOut) }),
  rest: { method: "GET", path: "/api/places" },
  mcp: { tool: "settings", action: "find_places" },
  permission: "member",
  writes: false,
  handler: (_ctx, i) => ({ places: placesMatching(i.q, i.limit ?? 10) }),
});

export const listRegionsOp = op({
  name: "list_craigslist_regions",
  summary: "Craigslist regions nearest your home (or a place you name)",
  input: z
    .object({
      near: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  output: z.object({
    near: z.string().nullable(),
    regions: z.array(
      z.object({
        hostname: z.string(),
        name: z.string(),
        state: z.string(),
        lat: z.number(),
        lon: z.number(),
        distanceMiles: z.number().nullable(),
      }),
    ),
  }),
  rest: { method: "GET", path: "/api/sources/craigslist/regions" },
  mcp: { tool: "settings", action: "list_craigslist_regions" },
  permission: "member",
  writes: false,
  async: true,
  handler: (ctx, i) =>
    craigslistRegions(ctx.env, ctx.caller.userId, {
      ...(i.near ? { near: i.near } : {}),
      ...(i.limit ? { limit: i.limit } : {}),
    }),
});

export const PERSONAL_OPS = [
  getContextOp,
  whatsChangedOp,
  listComparisonsOp,
  createComparisonOp,
  updateComparisonOp,
  deleteComparisonOp,
  getPreferencesOp,
  updatePreferencesOp,
  suggestPreferenceOp,
  listSuggestionsOp,
  resolveSuggestionOp,
  listSourcesOp,
  testSourceOp,
  getSettingsOp,
  updateSettingsOp,
  findPlacesOp,
  listRegionsOp,
];
