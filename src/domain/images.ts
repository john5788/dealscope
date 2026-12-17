// SPDX-License-Identifier: AGPL-3.0-or-later
// Which photo URLs the image proxy may fetch, and how they're keyed (design §4.2; reference
// notes §8). Pure: no I/O.
import { createHash } from "node:crypto";

/** Marketplace photo hosts: exact, or any subdomain when written with a leading dot. */
export const IMAGE_HOSTS: readonly string[] = [
  ".fbcdn.net",
  "images.craigslist.org",
  "images.offerup.com",
  "i.ebayimg.com",
];

/** Accepted image types and the file extension each is cached under. */
export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase();
  return IMAGE_HOSTS.some((allowed) =>
    allowed.startsWith(".") ? h.endsWith(allowed) : h === allowed,
  );
}

/** The URL, if the proxy may fetch it: https, an allowed host, the standard port, no credentials. */
export function imageUrlOk(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.port !== "" ||
    url.username ||
    url.password
  ) {
    return null;
  }
  return hostAllowed(url.hostname) ? url : null;
}

/**
 * The cache key: SHA-256 of host and path, ignoring the query string, because Facebook re-signs
 * the same photo on every search. Null for a URL that doesn't parse.
 */
export function imageCacheKey(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return createHash("sha256").update(`${url.hostname.toLowerCase()}${url.pathname}`).digest("hex");
}
