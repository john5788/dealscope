// SPDX-License-Identifier: AGPL-3.0-or-later
// The Hono app (design §4): host check, JSON-only writes, /health, the REST API, MCP at /mcp and
// the web UI.
import { Hono } from "hono";
import { mountRest, type RestOptions } from "./api/rest.ts";
import type { AuthHttp } from "./auth/http.ts";
import { type McpOptions, mountMcp } from "./mcp/adapter.ts";
import appCss from "./ui/app.css" with { type: "text" };
import pageImport from "./ui/index.html" with { type: "text" };
import { bundleUi } from "./ui-bundle.ts" with { type: "macro" };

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
  /** The operations as MCP tools at /mcp (design §9.1). */
  mcp?: McpOptions;
  /** Sign-in, invites, tokens and OAuth (design §4.2); without it, callers come from api/mcp. */
  auth?: AuthHttp;
}

/** OAuth's token and revocation endpoints take forms (RFC 6749); every other write is JSON. */
const FORM_ENDPOINTS = new Set(["/oauth/token", "/oauth/revoke"]);

// With { type: "text" } the import is the file's text; @types/bun still types *.html as an HTMLBundle.
const pageHtml = pageImport as unknown as string;
// Inlined at build time by the macro (src/ui-bundle.ts).
const appJs: string = bundleUi();

const NO_CACHE = "no-store, no-cache, must-revalidate";

// The UI is same-origin only: its script and stylesheet, photos through /api/image, calls to /api.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** JSON that's safe inside a <script> element: nothing in it can close the tag. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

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
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !FORM_ENDPOINTS.has(c.req.path)) {
      const type = c.req.header("content-type") ?? "";
      if (!/^application\/json(\s*;|$)/i.test(type)) {
        return c.json({ error: "writes must send Content-Type: application/json" }, 415);
      }
    }
    await next();
  });

  app.get("/health", (c) => c.json({ status: "ok", version: opts.version, commit: opts.commit }));

  if (opts.auth) opts.auth.mount(app);

  // The image proxy: allowlisted marketplace photos only, from the cache in data/images/. It needs
  // sign-in like everything else, so it can't become an open proxy (design §4.2).
  const images = opts.images;
  if (images) {
    app.get("/api/image", async (c) => {
      if (opts.api && !opts.api.caller(c)) return c.json({ error: "sign in first" }, 401);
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
  if (opts.mcp) {
    // A browser page elsewhere can't drive /mcp: a request that names its origin must name ours.
    app.use("/mcp", async (c, next) => {
      const origin = c.req.header("origin");
      if (origin) {
        let host: string | null = null;
        try {
          host = new URL(origin).hostname.toLowerCase();
        } catch {}
        if (!host || !trusted().has(host)) return c.json({ error: "origin not allowed" }, 403);
      }
      // No credentials: the 401 that tells claude.ai where to sign in (design §4.2).
      if (opts.auth && c.req.method !== "OPTIONS" && !opts.mcp?.caller(c))
        return opts.auth.mcpChallenge(c);
      await next();
    });
    mountMcp(app, opts.mcp);
  }

  // The page names each operation's route, so the UI's client needs no copy of them, and who is
  // calling (null: the sign-in page).
  const routes = Object.fromEntries(
    (opts.api?.ops ?? []).flatMap((o) => (o.rest ? [[o.name, [o.rest.method, o.rest.path]]] : [])),
  );
  const page = pageHtml
    .replaceAll("{{VERSION}}", escapeHtml(opts.version))
    .replaceAll("{{SOURCE_URL}}", escapeHtml(opts.sourceUrl));
  app.get("/", (c) => {
    const caller = opts.auth ? null : (opts.api?.caller(c) ?? null);
    const boot = {
      version: opts.version,
      sourceUrl: opts.sourceUrl,
      me: opts.auth
        ? opts.auth.me(c)
        : caller
          ? {
              role: caller.role,
              username: "owner",
              displayName: "Owner",
              local: true,
              signInEnabled: false,
            }
          : null,
      ops: routes,
    };
    c.header("Cache-Control", NO_CACHE);
    c.header("Content-Security-Policy", PAGE_CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    return c.html(page.replace('"__BOOT__"', () => scriptJson(boot)));
  });
  const asset = (body: string, type: string) => () =>
    new Response(body, {
      headers: {
        "Content-Type": type,
        "Cache-Control": NO_CACHE,
        "X-Content-Type-Options": "nosniff",
      },
    });
  app.get("/app.js", asset(appJs, "text/javascript; charset=utf-8"));
  app.get("/app.css", asset(appCss, "text/css; charset=utf-8"));

  app.notFound((c) => c.json({ error: "not found" }, 404));
  return app;
}
