// SPDX-License-Identifier: AGPL-3.0-or-later
// The Hono app (design §4): host check, JSON-only writes, /health and the UI.
import { Hono } from "hono";
import placeholderImport from "./ui/index.html" with { type: "text" };

export interface AppOptions {
  version: string;
  commit: string;
  sourceUrl: string;
  trustedHosts: readonly string[];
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
  const trusted = new Set(opts.trustedHosts.map((h) => h.toLowerCase()));

  // Host check (design §4.2): also protects /mcp against DNS rebinding.
  app.use("*", async (c, next) => {
    const host = hostnameOf(c.req.header("host"));
    if (!host || !trusted.has(host)) return c.json({ error: "host not allowed" }, 421);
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
