// SPDX-License-Identifier: AGPL-3.0-or-later
// The Hono app (design §4): host check, JSON-only writes, /health, the REST API, MCP at /mcp and
// the web UI.
import { Hono } from "hono";
import { mountRest, type RestOptions } from "./api/rest.ts";
import type { AuthHttp } from "./auth/http.ts";
import { type McpOptions, mountMcp } from "./mcp/adapter.ts";
import appCss from "./ui/app.css" with { type: "text" };
import touchIconPath from "./ui/apple-touch-icon.png" with { type: "file" };
import pageImport from "./ui/index.html" with { type: "text" };
import logoSvg from "./ui/logo.svg" with { type: "text" };
import logoDarkSvg from "./ui/logo-dark.svg" with { type: "text" };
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
  /** Explaining a refused host name to whoever set Dealscope up (design §4.2). */
  hostHelp?: HostHelp;
}

export interface HostHelp {
  /** Whether the owner has a password; until then, the steps start with set-password. */
  signInSetUp: () => boolean;
  /** Logged once per refused host name (a few at most), for whoever watches the log. */
  warn: (message: string) => void;
}

/** Refused host names logged at most this many times per run, so scanners can't flood the log. */
const MAX_LOGGED_HOSTS = 10;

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

/** What to change so a refused host name is answered: as one line of text, and as HTML steps. */
function hostSteps(host: string | null, proto: string | undefined, signInSetUp: boolean) {
  const scheme = proto?.split(",")[0]?.trim() === "http" ? "http" : "https";
  const url = host ? `${scheme}://${host}` : "https://your-domain.example";
  const config = `trusted_proxies = ["127.0.0.1"]\npublic_url = "${url}"`;
  const text =
    `If you set up a reverse proxy for this name: ${signInSetUp ? "" : "set the owner's password with `dealscope set-password`, then "}` +
    `in config.toml's [server] section set trusted_proxies = ["127.0.0.1"] and public_url = "${url}" ` +
    '(both lines are already there; public_url is commented out with "#"), and restart Dealscope. ' +
    'See "Running it on a server" in the README.';
  const items = [
    signInSetUp
      ? null
      : "<li>Set the owner's password. Dealscope only answers other machines once sign-in is on:<pre>./dealscope set-password</pre></li>",
    `<li>In <code>config.toml</code>, in Dealscope's folder, set these two lines in the <code>[server]</code> section. Both are already there (<code>public_url</code> is commented out with <code>#</code>): change them rather than adding new ones, or Dealscope won't start. The proxy line is for a reverse proxy on the same machine:<pre>${escapeHtml(config)}</pre></li>`,
    "<li>Restart Dealscope.</li>",
  ];
  return { text, html: `<ol>${items.filter(Boolean).join("")}</ol>` };
}

function refusedPage(host: string | null, steps: string): string {
  const name = host ? `<strong>${escapeHtml(host)}</strong>` : "an address with no host name";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dealscope isn't set up for this address</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fff}
pre{background:#f3f3f3;padding:.6rem .8rem;border-radius:4px;overflow-x:auto}
code{background:#f3f3f3;padding:0 .2rem;border-radius:3px}
li{margin-bottom:.8rem}
@media (prefers-color-scheme:dark){body{color:#ddd;background:#161616}pre,code{background:#262626}}
</style></head><body>
<h1>Dealscope isn't set up for this address yet</h1>
<p>Dealscope got a request for ${name}, but that name isn't in its settings, so it refused it. That keeps requests meant for somewhere else out.</p>
<p>If you run this Dealscope, do this in a terminal on its machine:</p>
${steps}
<p>The README's “Running it on a server” section has the whole setup.</p>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function createApp(opts: AppOptions): Hono {
  const app = new Hono();
  const hosts = opts.trustedHosts;
  const trusted = () =>
    new Set((typeof hosts === "function" ? hosts() : hosts).map((h) => h.toLowerCase()));

  // Host check (design §4.2): also protects /mcp against DNS rebinding. Whoever is setting up a
  // server meets this first, behind their reverse proxy, so the refusal says what to change: a
  // page for browsers, a hint in the JSON, and a warning in the log.
  const loggedHosts = new Set<string>();
  app.use("*", async (c, next) => {
    const host = hostnameOf(c.req.header("host"));
    if (host && trusted().has(host)) return next();
    const help = opts.hostHelp;
    const steps = hostSteps(host, c.req.header("x-forwarded-proto"), help?.signInSetUp() ?? true);
    if (help && host && !loggedHosts.has(host) && loggedHosts.size < MAX_LOGGED_HOSTS) {
      loggedHosts.add(host);
      help.warn(
        `refused a request for ${host}: that host name isn't in trusted_hosts or public_url. ` +
          steps.text +
          (loggedHosts.size === MAX_LOGGED_HOSTS
            ? " (Further refused host names aren't logged.)"
            : ""),
      );
    }
    if (/\btext\/html\b/.test(c.req.header("accept") ?? "")) {
      c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
      c.header("Cache-Control", NO_CACHE);
      return c.html(refusedPage(host, steps.html), 421);
    }
    return c.json({ error: "host not allowed", hint: steps.text }, 421);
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
  const asset = (body: string | Blob, type: string) => () =>
    new Response(body, {
      headers: {
        "Content-Type": type,
        "Cache-Control": NO_CACHE,
        "X-Content-Type-Options": "nosniff",
        // An SVG opened on its own is a document: it may run nothing.
        "Content-Security-Policy": "default-src 'none'",
      },
    });
  app.get("/app.js", asset(appJs, "text/javascript; charset=utf-8"));
  app.get("/app.css", asset(appCss, "text/css; charset=utf-8"));
  // The mark: the favicon, the top-left logo (light and dark) and the home-screen icon.
  app.get("/favicon.svg", asset(logoSvg, "image/svg+xml"));
  app.get("/logo-dark.svg", asset(logoDarkSvg, "image/svg+xml"));
  app.get("/apple-touch-icon.png", asset(Bun.file(touchIconPath), "image/png"));

  app.notFound((c) => c.json({ error: "not found" }, 404));
  return app;
}
