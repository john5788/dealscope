// SPDX-License-Identifier: AGPL-3.0-or-later
// The image proxy and cache (design §4.2, §12; reference notes §8). Photos are fetched from an
// allowlist of marketplace hosts (https only, no redirects, at most 8 MB, 10 s), stored in the
// home folder's data/images/, and served from there. A served photo's modification time records
// when it was last shown, which pruning uses.
import type { Database } from "bun:sqlite";
import {
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { keptListingIds, listingPhotoUrls } from "../db/repo/images.ts";
import { IMAGE_TYPES, imageCacheKey, imageUrlOk } from "../domain/images.ts";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 10_000;
export const PRUNE_AFTER_DAYS = 30;
const PART_MAX_AGE_MS = 3600_000;
const CACHED = /^([0-9a-f]{64})\.(jpg|png|webp|gif)$/;

/** A refusal (400) or a failure at the image host (502), with a message for the caller. */
export class ImageError extends Error {
  constructor(
    readonly status: 400 | 502,
    message: string,
  ) {
    super(message);
  }
}

export interface ImageCacheOptions {
  /** The cache folder: the home's data/images/. */
  dir: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface CachedImage {
  path: string;
  contentType: string;
}

export interface ImageCache {
  /** The photo, from the cache or fetched into it. Throws ImageError. */
  get(url: string): Promise<CachedImage>;
  /** Fetch what isn't cached yet, one at a time, ignoring failures (design §12 pre-warm). */
  prewarm(
    urls: readonly (string | null | undefined)[],
  ): Promise<{ fetched: number; cached: number; failed: number }>;
  /** Remove stale photos and leftovers; returns how many files went. */
  prune(db: Database, opts?: { days?: number; now?: Date }): Promise<number>;
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new ImageError(502, `the image is larger than ${Math.round(max / 1024 / 1024)} MB`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export function createImageCache(opts: ImageCacheOptions): ImageCache {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? IMAGE_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES;
  const inFlight = new Map<string, Promise<CachedImage>>();

  const cachedFile = (key: string): CachedImage | null => {
    for (const [type, ext] of Object.entries(IMAGE_TYPES)) {
      const path = join(opts.dir, `${key}${ext}`);
      if (existsSync(path)) return { path, contentType: type };
    }
    return null;
  };

  const download = async (url: URL, key: string): Promise<CachedImage> => {
    let res: Response;
    try {
      res = await doFetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new ImageError(
        502,
        `the image host didn't answer: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new ImageError(502, `image host answered ${res.status}`);
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const ext = IMAGE_TYPES[type];
    if (!ext) {
      await res.body?.cancel().catch(() => {});
      throw new ImageError(
        502,
        `the image host sent something that's not an image (${type || "no type"})`,
      );
    }
    const bytes = await readCapped(res, maxBytes);
    const path = join(opts.dir, `${key}${ext}`);
    const part = `${path}.part`;
    try {
      writeFileSync(part, bytes);
      renameSync(part, path);
    } catch (err) {
      rmSync(part, { force: true });
      throw err;
    }
    return { path, contentType: type };
  };

  const get = async (raw: string): Promise<CachedImage> => {
    const url = imageUrlOk(raw);
    const key = url ? imageCacheKey(url.href) : null;
    if (!url || !key) throw new ImageError(400, "that image URL isn't allowed");
    const hit = cachedFile(key);
    if (hit) {
      const now = new Date();
      utimesSync(hit.path, now, now);
      return hit;
    }
    // Two requests for the same photo share one download.
    const pending = inFlight.get(key);
    if (pending) return pending;
    const p = download(url, key).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
    return p;
  };

  return {
    get,

    async prewarm(urls) {
      const counts = { fetched: 0, cached: 0, failed: 0 };
      for (const raw of urls) {
        if (!raw) continue;
        const key = imageUrlOk(raw) ? imageCacheKey(raw) : null;
        if (key && cachedFile(key)) {
          counts.cached++;
          continue;
        }
        try {
          await get(raw);
          counts.fetched++;
        } catch {
          counts.failed++;
        }
      }
      return counts;
    },

    async prune(db, p = {}) {
      const now = (p.now ?? new Date()).getTime();
      const maxAge = (p.days ?? PRUNE_AFTER_DAYS) * 86_400_000;
      const kept = keptListingIds(db);
      const owners = new Map<string, number[]>();
      for (const { listingId, urls } of listingPhotoUrls(db)) {
        for (const u of urls) {
          const k = imageCacheKey(u);
          if (k) owners.set(k, [...(owners.get(k) ?? []), listingId]);
        }
      }
      let removed = 0;
      for (const name of existsSync(opts.dir) ? readdirSync(opts.dir) : []) {
        const path = join(opts.dir, name);
        const age = now - statSync(path).mtimeMs;
        if (name.endsWith(".part")) {
          if (age > PART_MAX_AGE_MS) {
            rmSync(path, { force: true });
            removed++;
          }
          continue;
        }
        const m = CACHED.exec(name);
        if (!m) continue; // not ours
        const listings = owners.get(m[1] as string);
        const keep =
          listings !== undefined && (listings.some((id) => kept.has(id)) || age <= maxAge);
        if (!keep) {
          rmSync(path, { force: true });
          removed++;
        }
      }
      return removed;
    },
  };
}
