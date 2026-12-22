// SPDX-License-Identifier: AGPL-3.0-or-later
// Each user's settings (design §4.5, §6.3): home location, radius and per-source defaults.
import type { Database } from "bun:sqlite";
import type { Place } from "../../domain/places.ts";
import {
  PlaceSchema,
  type SourceLayer,
  UserSourceLayerSchema,
} from "../../domain/source-settings.ts";

export interface UserSettings {
  home: Place | null;
  radiusMiles: number | null;
  /** Pages per run for every source; null means the owner's limit. */
  maxPages: number | null;
}

export function getUserSettings(db: Database, userId: number): UserSettings {
  const row = db
    .query<
      { home_json: string | null; radius_miles: number | null; default_max_pages: number | null },
      [number]
    >("SELECT home_json, radius_miles, default_max_pages FROM user_settings WHERE user_id = ?")
    .get(userId);
  return {
    home: row?.home_json ? PlaceSchema.parse(JSON.parse(row.home_json)) : null,
    radiusMiles: row?.radius_miles ?? null,
    maxPages: row?.default_max_pages ?? null,
  };
}

export function setDefaultMaxPages(
  db: Database,
  userId: number,
  pages: number | null,
  at: string,
): void {
  db.run(
    `INSERT INTO user_settings (user_id, default_max_pages, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET default_max_pages = excluded.default_max_pages,
       updated_at = excluded.updated_at`,
    [userId, pages, at],
  );
}

export function setHome(
  db: Database,
  userId: number,
  home: Place | null,
  radiusMiles: number | null,
  at: string,
): void {
  db.run(
    `INSERT INTO user_settings (user_id, home_json, radius_miles, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET home_json = excluded.home_json,
       radius_miles = excluded.radius_miles, updated_at = excluded.updated_at`,
    [userId, home ? JSON.stringify(PlaceSchema.parse(home)) : null, radiusMiles, at],
  );
}

/** The user's per-source layer (design §6.3); a source with no row is on, with no overrides. */
export function getUserSourceLayers(db: Database, userId: number): Map<string, SourceLayer> {
  const rows = db
    .query<{ source: string; enabled: number; settings_json: string }, [number]>(
      "SELECT source, enabled, settings_json FROM user_source_settings WHERE user_id = ?",
    )
    .all(userId);
  const out = new Map<string, SourceLayer>();
  for (const r of rows) {
    const layer = UserSourceLayerSchema.parse(JSON.parse(r.settings_json));
    out.set(r.source, { ...layer, enabled: r.enabled === 1 });
  }
  return out;
}

export function setUserSourceLayer(
  db: Database,
  userId: number,
  source: string,
  layer: SourceLayer,
  at: string,
): void {
  const { enabled, ...rest } = layer;
  const settings = UserSourceLayerSchema.parse(rest);
  db.run(
    `INSERT INTO user_source_settings (user_id, source, enabled, settings_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, source) DO UPDATE SET enabled = excluded.enabled,
       settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
    [userId, source, enabled === false ? 0 : 1, JSON.stringify(settings), at],
  );
}

export function getDefaultSchedule(db: Database, userId: number): number | null {
  return (
    db
      .query<{ m: number | null }, [number]>(
        "SELECT default_schedule_minutes AS m FROM user_settings WHERE user_id = ?",
      )
      .get(userId)?.m ?? null
  );
}

export function setDefaultSchedule(
  db: Database,
  userId: number,
  minutes: number | null,
  at: string,
): void {
  db.run(
    `INSERT INTO user_settings (user_id, default_schedule_minutes, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET default_schedule_minutes = excluded.default_schedule_minutes,
       updated_at = excluded.updated_at`,
    [userId, minutes, at],
  );
}

/** Back to the defaults for one source: on (if the owner allows it), no overrides. */
export function clearUserSourceLayer(db: Database, userId: number, source: string): void {
  db.run("DELETE FROM user_source_settings WHERE user_id = ? AND source = ?", [userId, source]);
}
