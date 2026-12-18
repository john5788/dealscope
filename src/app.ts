// SPDX-License-Identifier: AGPL-3.0-or-later
// The Hono app (design §4): host check, JSON-only writes, /health and the UI.
import { Hono } from "hono";
import { mountRest, type RestOptions } from "./api/rest.ts";
import placeholderImport from "./ui/index.html" with { type: "text" };

/** The image cache (services/images.ts), described structurally so the app stays an adapter. */
export interface ImageProxy {
  get(url: string): Promise<{ path: string; contentType: string }>;
}

export interface AppOptions {
  version: string;
  commit: string;
  sourceUrl: string;
  /** A function picks up the owner's edits (update_instance_settings) as they happen. */
  trustedHosts: readonly string[] | (() => readonly string[]);
  /** Serves GET /api/image (design §4.2): REST-only, never an open proxy. */
  images?: ImageProxy;
  /** The operations as REST routes under /api (design §9). */
  api?: RestOptions;
}

// With { type: "text" } the import is the file's text; @types/bun still types *.html as an HTMLBundle.
const placeholderHtml = placeholderImport as unknown as string;

const NO_CACHE = "no-store, no-cache, must-revalidate";

/** The hostname part of a Host header, lowercased; IPv6 keeps its brackets. null if malformed. */
export function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function createApp(opts: AppOptions): Hono {
  const app = new Hono();
  const hosts = opts.trustedHosts;
  const trusted = () =>
    new Set((typeof hosts === "function" ? hosts() : hosts).map((h) => h.toLowerCase()));

  // Host check (design §4.2): also protects /mcp against DNS rebinding.
  app.use("*", async (c, next) => {
    const host = hostnameOf(c.req.header("host"));
    if (!host || !trusted().has(host)) return c.json({ error: "host not allowed" }, 421);
    await next();
  });

  // Every write takes a JSON body, so a plain form post can't trigger it (design §4.2).
  app.use("*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const type = c.req.header("content-type") ?? "";
      if (!/^application\/json(\s*;|$)/i.test(type)) {
        return c.json({ error: "writes must send Content-Type: application/json" }, 415);
      }
    }
    await next();
  });

  app.get("/health", (c) => c.json({ status: "ok", version: opts.version, commit: opts.commit }));

  // The image proxy: allowlisted marketplace photos only, from the cache in data/images/. Until
  // sign-in (milestone 11) the app listens on loopback only, so this can't serve outsiders.
  const images = opts.images;
  if (images) {
    app.get("/api/image", async (c) => {
      const url = c.req.query("url");
      if (!url) return c.json({ error: "give the photo's address as ?url=" }, 400);
      try {
        const img = await images.get(url);
        return new Response(Bun.file(img.path), {
          headers: {
            "Content-Type": img.contentType,
            "Cache-Control": "private, max-age=86400",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'",
          },
        });
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        if (status === 400 || status === 502)
          return c.json({ error: (err as Error).message }, status);
        throw err;
      }
    });
  }

  if (opts.api) mountRest(app, opts.api);

  const page = placeholderHtml
    .replaceAll("{{VERSION}}", escapeHtml(opts.version))
    .replaceAll("{{SOURCE_URL}}", escapeHtml(opts.sourceUrl));
  app.get("/", (c) => {
    c.header("Cache-Control", NO_CACHE);
    return c.html(page);
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));
  return app;
}
