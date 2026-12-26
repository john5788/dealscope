// SPDX-License-Identifier: AGPL-3.0-or-later
// Your settings (design §4.5, §6.3): home location and radius, a default schedule, and each
// source's defaults. Plus what the Sources page needs: each source's state and settings schema,
// a test search, place autocomplete and Craigslist's regions nearest you.
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  clearUserSourceLayer,
  getDefaultSchedule,
  getUserSettings,
  getUserSourceLayers,
  setDefaultMaxPages,
  setDefaultSchedule,
  setHome,
  setUserSourceLayer,
} from "../db/repo/settings.ts";
import { getSourceHealth, recordSourceOk } from "../db/repo/source-health.ts";
import { getReference, putReference } from "../db/repo/source-reference.ts";
import { nearest } from "../domain/location.ts";
import { findPlaces, type Place, placeFromZip } from "../domain/places.ts";
import { sourceHold } from "../domain/schedule.ts";
import { type SourceLayer, SourceLayerSchema } from "../domain/source-settings.ts";
import { type CraigslistRegion, fetchRegions } from "../sources/craigslist.ts";
import { isSourceName } from "../sources/registry.ts";
import { failureFields, type Source, type SourceName } from "../sources/types.ts";
import type { Env } from "./env.ts";
import { effectiveFor, PAGE_SIZE } from "./runs.ts";
import { ServiceError } from "./service-error.ts";

export interface SettingsView {
  home: Place | null;
  radiusMiles: number | null;
  /** Pages per run for every source; null means the owner's limit. */
  maxPages: number | null;
  defaultScheduleMinutes: number | null;
  /** Whether this instance runs schedules at all; off, schedules are kept but nothing runs them. */
  schedulerEnabled: boolean;
  /** Your defaults per source; a source you never changed is on, with no overrides. */
  sources: Record<string, { enabled: boolean; settings: Omit<SourceLayer, "enabled"> }>;
}

export function getSettings(env: Env, userId: number): SettingsView {
  const s = getUserSettings(env.db, userId);
  const layers = getUserSourceLayers(env.db, userId);
  const sources: SettingsView["sources"] = {};
  for (const src of env.sources) {
    const { enabled, ...settings } = layers.get(src.name) ?? {};
    sources[src.name] = { enabled: enabled !== false, settings };
  }
  return {
    home: s.home,
    radiusMiles: s.radiusMiles,
    maxPages: s.maxPages,
    defaultScheduleMinutes: getDefaultSchedule(env.db, userId),
    schedulerEnabled: env.scheduling(),
    sources,
  };
}

/** A city or ZIP as typed, to a place from the embedded list (never raw coordinates). */
export function resolvePlace(text: string): Place {
  const t = text.trim();
  const p = /^\d{5}$/.test(t) ? placeFromZip(t) : (findPlaces(t, 1)[0] ?? null);
  if (!p) throw new ServiceError(`No US place matches "${text}"; try find_places, or a ZIP code.`);
  return p;
}

export interface SettingsEdit {
  /** A city or ZIP; null clears it. */
  home?: string | null;
  radiusMiles?: number | null;
  maxPages?: number | null;
  defaultScheduleMinutes?: number | null;
  /** Per source: a new layer (replacing yours), or null to go back to the defaults. */
  sources?: Record<string, SourceLayer | null>;
}

/** The stored settings, exactly, for undo. */
export interface SettingsSnapshot {
  home: Place | null;
  radiusMiles: number | null;
  maxPages: number | null;
  defaultScheduleMinutes: number | null;
  sources: Record<string, SourceLayer>;
}

function snapshot(db: Database, userId: number): SettingsSnapshot {
  const s = getUserSettings(db, userId);
  return {
    home: s.home,
    radiusMiles: s.radiusMiles,
    maxPages: s.maxPages,
    defaultScheduleMinutes: getDefaultSchedule(db, userId),
    sources: Object.fromEntries(getUserSourceLayers(db, userId)),
  };
}

/** A source's options that only make sense for one search (a category), never as your defaults. */
function perSearchOptions(settings: z.ZodType): string[] {
  const js = z.toJSONSchema(settings, { io: "input", unrepresentable: "any" }) as {
    properties?: Record<string, { perSearch?: boolean }>;
  };
  return Object.entries(js.properties ?? {})
    .filter(([, p]) => p.perSearch)
    .map(([k]) => k);
}

export function updateSettings(
  env: Env,
  userId: number,
  e: SettingsEdit,
  at: string,
): { before: SettingsSnapshot; after: SettingsView } {
  const { db } = env;
  const before = snapshot(db, userId);
  const checked: [SourceName, SourceLayer | null][] = [];
  for (const [name, layer] of Object.entries(e.sources ?? {})) {
    const src = env.sources.find((s) => s.name === name);
    if (!isSourceName(name) || !src) {
      throw new ServiceError(
        `Unknown source "${name}". Sources: ${env.sources.map((s) => s.name).join(", ")}.`,
      );
    }
    if (layer) {
      const parsed = SourceLayerSchema.parse(layer);
      try {
        src.settings.parse(parsed.options ?? {});
      } catch (err) {
        const msg =
          err instanceof z.ZodError
            ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
            : String(err);
        throw new ServiceError(`${src.displayName} options: ${msg}`);
      }
      const perSearch = perSearchOptions(src.settings).filter((k) => k in (parsed.options ?? {}));
      if (perSearch.length) {
        throw new ServiceError(
          `${src.displayName} options: ${perSearch.join(", ")} can't be a default for every search; set it in one search's options.`,
        );
      }
      checked.push([name, parsed]);
    } else checked.push([name, null]);
  }
  const home = e.home === undefined ? before.home : e.home === null ? null : resolvePlace(e.home);
  db.transaction(() => {
    if (e.home !== undefined || e.radiusMiles !== undefined) {
      setHome(
        db,
        userId,
        home,
        e.radiusMiles !== undefined ? e.radiusMiles : before.radiusMiles,
        at,
      );
    }
    if (e.maxPages !== undefined) setDefaultMaxPages(db, userId, e.maxPages, at);
    if (e.defaultScheduleMinutes !== undefined)
      setDefaultSchedule(db, userId, e.defaultScheduleMinutes, at);
    for (const [name, layer] of checked) {
      if (layer) setUserSourceLayer(db, userId, name, layer, at);
      else clearUserSourceLayer(db, userId, name);
    }
  })();
  return { before, after: getSettings(env, userId) };
}

export function restoreSettings(
  db: Database,
  userId: number,
  s: SettingsSnapshot,
  at: string,
): void {
  db.transaction(() => {
    setHome(db, userId, s.home, s.radiusMiles, at);
    setDefaultMaxPages(db, userId, s.maxPages, at);
    setDefaultSchedule(db, userId, s.defaultScheduleMinutes, at);
    for (const [name] of getUserSourceLayers(db, userId)) clearUserSourceLayer(db, userId, name);
    for (const [name, layer] of Object.entries(s.sources))
      setUserSourceLayer(db, userId, name, layer, at);
  })();
}

// -------------------------------------------------------------------------------------- sources

export interface SourceInfo {
  name: string;
  displayName: string;
  capabilities: string[];
  /** The owner has it on for this instance. */
  ownerEnabled: boolean;
  /** Set up to search for you: the instance's keys, then your settings (a location, a region). */
  configured: { ok: boolean; reason: string | null };
  health: {
    status: string;
    lastOkAt: string | null;
    lastErrorAt: string | null;
    lastError: string | null;
    consecutiveFailures: number;
    /** Scheduled runs are leaving it out (design §6.1); until null: until a test succeeds. */
    /** Failing or blocked: every run skips it until then, or until a test succeeds (until null). */
    paused: { until: string | null; reason: string } | null;
  } | null;
  /** The source's own options as JSON Schema, with labels, for the settings form (design §6.3). */
  settingsSchema: unknown;
  yours: { enabled: boolean; settings: Omit<SourceLayer, "enabled"> };
}

/**
 * Whether a source can search for you: the instance's part (keys, doc_id), then yours (a location,
 * a region), as a run would find it.
 */
export function sourceReadiness(
  env: Env,
  userId: number,
  s: Source<unknown>,
): { ok: boolean; reason: string | null } {
  const keys = s.configured(env.contextFor(s.name).env);
  if (!keys.ok) return { ok: false, reason: keys.reason ?? "not set up" };
  if (!s.ready) return { ok: true, reason: null };
  try {
    const eff = effectiveFor(
      s,
      { owner: env.ownerLimits() },
      getUserSettings(env.db, userId),
      getUserSourceLayers(env.db, userId).get(s.name),
      {},
    );
    const r = s.ready({ location: eff.location, settings: eff.options });
    return { ok: r.ok, reason: r.ok ? null : (r.reason ?? "not set up") };
  } catch (err) {
    return { ok: false, reason: `invalid settings: ${String(err)}` };
  }
}

export function listSources(env: Env, userId: number): SourceInfo[] {
  const owner = env.ownerLimits();
  const mine = getSettings(env, userId).sources;
  return env.sources.map((s) => {
    const ready = sourceReadiness(env, userId, s);
    const h = getSourceHealth(env.db, s.name);
    return {
      name: s.name,
      displayName: s.displayName,
      capabilities: [...s.capabilities].sort(),
      ownerEnabled: owner[s.name].enabled,
      configured: ready,
      health: h
        ? {
            status: h.status,
            lastOkAt: h.last_ok_at,
            lastErrorAt: h.last_error_at,
            lastError: h.last_error,
            consecutiveFailures: h.consecutive_failures,
            paused: sourceHold(h, env.now()),
          }
        : null,
      settingsSchema: z.toJSONSchema(s.settings, { io: "input", unrepresentable: "any" }),
      yours: mine[s.name] ?? { enabled: true, settings: {} },
    };
  });
}

export interface SourceTest {
  source: string;
  status: "ok" | "error" | "blocked" | "not_configured" | "disabled";
  count: number;
  sample: string[];
  error: string | null;
  location: string | null;
  notes: string[];
}

/**
 * Try a source with your settings: one page of a small search, no listings saved (test_source).
 * A success clears a blocked or degraded source (design §6.1: blocked until a manual test
 * succeeds); a failure isn't counted, so tests can't mark a source blocked.
 */
export async function testSource(
  env: Env,
  userId: number,
  sourceName: string,
  query: string,
): Promise<SourceTest> {
  const src = env.sources.find((s) => s.name === sourceName);
  if (!src) throw new ServiceError(`Unknown source "${sourceName}".`, "not_found");
  const out: SourceTest = {
    source: src.name,
    status: "ok",
    count: 0,
    sample: [],
    error: null,
    location: null,
    notes: [],
  };
  let eff: ReturnType<typeof effectiveFor>;
  try {
    eff = effectiveFor(
      src,
      { owner: env.ownerLimits() },
      getUserSettings(env.db, userId),
      getUserSourceLayers(env.db, userId).get(src.name),
      {},
    );
  } catch (err) {
    return { ...out, status: "not_configured", error: `invalid settings: ${String(err)}` };
  }
  out.location = eff.location?.label ?? null;
  out.notes = eff.notes;
  if (!eff.enabled) return { ...out, status: "disabled" };
  const ctx = env.contextFor(src.name);
  const ready = src.configured(ctx.env);
  if (!ready.ok) return { ...out, status: "not_configured", error: ready.reason ?? "not set up" };
  const yours = src.ready?.({ location: eff.location, settings: eff.options });
  if (yours && !yours.ok)
    return { ...out, status: "not_configured", error: yours.reason ?? "not set up" };
  try {
    const page = await src.search(
      {
        text: query,
        priceMin: eff.priceMin,
        priceMax: eff.priceMax,
        condition: eff.condition,
        location: eff.location,
        settings: eff.options,
        limit: Math.min(PAGE_SIZE, 10),
      },
      ctx,
    );
    recordSourceOk(env.db, src.name, env.now().toISOString());
    return {
      ...out,
      count: page.listings.length,
      sample: page.listings.slice(0, 3).map((l) => l.title),
    };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name !== "SourceNotConfigured") {
      env.log?.warn(`${src.name} failed a test`, failureFields(src.name, err));
    }
    return {
      ...out,
      status:
        name === "SourceBlocked"
          ? "blocked"
          : name === "SourceNotConfigured"
            ? "not_configured"
            : "error",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ------------------------------------------------------------------------- places and regions

export function placesMatching(query: string, limit = 10): Place[] {
  return findPlaces(query, limit);
}

/** Craigslist's region list is shared reference data, refreshed monthly. */
export const REGIONS_MAX_AGE_DAYS = 30;

export async function craigslistRegions(
  env: Env,
  userId: number,
  opts: { near?: string; limit?: number } = {},
): Promise<{
  near: string | null;
  regions: (CraigslistRegion & { distanceMiles: number | null })[];
}> {
  const { db } = env;
  const cached = getReference(db, "craigslist", "regions");
  const now = env.now();
  let regions = cached?.value as CraigslistRegion[] | undefined;
  if (
    !regions ||
    now.getTime() - Date.parse(cached?.fetchedAt ?? "") > REGIONS_MAX_AGE_DAYS * 86_400_000
  ) {
    try {
      regions = await fetchRegions(env.contextFor("craigslist"));
      putReference(db, "craigslist", "regions", regions, now.toISOString());
    } catch (err) {
      if (!regions) throw err;
    }
  }
  const place = opts.near ? resolvePlace(opts.near) : getUserSettings(db, userId).home;
  const limit = opts.limit ?? 20;
  if (!place) {
    return {
      near: null,
      regions: regions.slice(0, limit).map((r) => ({ ...r, distanceMiles: null })),
    };
  }
  return {
    near: place.label,
    regions: nearest(place, regions, limit).map((r) => ({
      ...r,
      distanceMiles: Math.round(r.distanceMiles),
    })),
  };
}
