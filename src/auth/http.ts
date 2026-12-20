// SPDX-License-Identifier: AGPL-3.0-or-later
// Sign-in over HTTP (design §4.2): who each request is, and the routes that must stay with the
// person (design §9: sign-in, accepting an invite, changing a password, creating a token), plus
// OAuth for /mcp.
//   - The web UI: a session cookie (HttpOnly, SameSite=Strict, Secure over https).
//   - Claude Code, the desktop app, scripts: a personal access token as Authorization: Bearer.
//   - claude.ai: an OAuth access token on /mcp.
//   - On this computer with sign-in off and one user: the owner, with no credentials ("local").
//   - X-Forwarded-For and X-Forwarded-Proto count only from a configured proxy address.
import type { Database } from "bun:sqlite";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { findOwner, getUser } from "../db/repo/users.ts";
import { exposure, type InstanceConfig, isLoopbackHost } from "../domain/instance-config.ts";
import { ServiceError } from "../services/service-error.ts";
import {
  acceptInvite,
  changePassword,
  checkInvite,
  createToken,
  endOtherSessions,
  endSession,
  localModeAllowed,
  SESSION_DAYS,
  SignInError,
  sessionAccount,
  signInEnabled,
  startSession,
  tokenAccount,
  useResetLink,
  verifySignIn,
} from "./accounts.ts";
import {
  type AuthorizeRequest,
  accessAccount,
  approve,
  checkAuthorize,
  exchange,
  OAuthError,
  registerClient,
  resourceMetadata,
  revokeToken,
  serverMetadata,
} from "./oauth.ts";

export const SESSION_COOKIE = "ds_session";

/** Who is calling (the registry's Caller, described structurally: auth sits below ops). */
export interface AuthCaller {
  userId: number;
  role: "owner" | "member";
  actor: "user" | "agent";
  via: string | null;
}

export interface AuthHttpOptions {
  db: Database;
  config: () => InstanceConfig;
  now?: () => Date;
  /** The TCP peer's address. Defaults to Bun's server.requestIP; tests pass their own. */
  peer?: (c: Context) => string | null;
  log?: { warn(msg: string, fields?: Record<string, unknown>): void };
}

export interface BootMe {
  role: "owner" | "member";
  username: string;
  displayName: string;
  /** No credentials: this computer, before sign-in is set up. */
  local: boolean;
  signInEnabled: boolean;
}

export interface AuthHttp {
  /** For /api and /api/image: a session, a personal access token, or local mode. */
  restCaller(c: Context): AuthCaller | null;
  /** For /mcp: a personal access token, an OAuth access token, or local mode. */
  mcpCaller(c: Context): AuthCaller | null;
  /** The 401 that starts claude.ai's sign-in (it points at the resource metadata). */
  mcpChallenge(c: Context): Response;
  /** Who the page is for, or null: the sign-in page. */
  me(c: Context): BootMe | null;
  mount(app: Hono): void;
}

/** A sliding window of failures per key (sign-in by address and by username, registration). */
export function createLimiter(max: number, windowMs: number, now: () => number) {
  const hits = new Map<string, number[]>();
  const recent = (key: string) => {
    const t = now();
    const list = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
    if (list.length) hits.set(key, list);
    else hits.delete(key);
    return list;
  };
  return {
    blocked: (key: string) => recent(key).length >= max,
    hit(key: string) {
      const list = recent(key);
      list.push(now());
      hits.set(key, list);
    },
    clear: (key: string) => void hits.delete(key),
  };
}

function bunPeer(c: Context): string | null {
  const server = c.env as { requestIP?: (r: Request) => { address: string } | null } | undefined;
  try {
    return server?.requestIP?.(c.req.raw)?.address ?? null;
  } catch {
    return null;
  }
}

function bearer(c: Context): string | null {
  const h = c.req.header("authorization");
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h) : null;
  return m?.[1] ?? null;
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const b = (await c.req.json()) as unknown;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function formBody(c: Context): Promise<Record<string, string>> {
  const text = await c.req.text();
  return Object.fromEntries(new URLSearchParams(text));
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export function createAuthHttp(o: AuthHttpOptions): AuthHttp {
  const { db } = o;
  const now = o.now ?? (() => new Date());
  const peerOf = o.peer ?? bunPeer;
  const clock = () => now().getTime();
  const signInByAddress = createLimiter(10, 15 * 60_000, clock);
  const signInByName = createLimiter(5, 15 * 60_000, clock);
  const registrations = createLimiter(20, 3600_000, clock);
  const linkTries = createLimiter(20, 3600_000, clock);

  const fromProxy = (c: Context) => {
    const peer = peerOf(c);
    return !!peer && o.config().server.trusted_proxies.includes(peer.replace(/^::ffff:/, ""));
  };

  /** The client's address: the peer, or what a trusted proxy says it forwarded. */
  const clientIp = (c: Context): string => {
    const peer = peerOf(c) ?? "unknown";
    if (!fromProxy(c)) return peer;
    const proxies = new Set(o.config().server.trusted_proxies);
    const chain = (c.req.header("x-forwarded-for") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (let i = chain.length - 1; i >= 0; i--) {
      const hop = chain[i] as string;
      if (!proxies.has(hop)) return hop;
    }
    return peer;
  };

  const https = (c: Context): boolean => {
    if (fromProxy(c)) {
      const p = c.req.header("x-forwarded-proto");
      if (p) return p.split(",")[0]?.trim().toLowerCase() === "https";
    }
    return new URL(c.req.url).protocol === "https:";
  };

  /** This server's address as clients see it: public_url, or what the request says. */
  const issuer = (c: Context): string => {
    const configured = o.config().server.public_url;
    if (configured) return configured;
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    return `${https(c) ? "https" : "http"}://${host}`;
  };
  const resource = (c: Context) => `${issuer(c)}/mcp`;

  /** Local convenience (design §4.2): only on this computer, never through a proxy. */
  const local = (c: Context): boolean => {
    if (!localModeAllowed(db) || exposure(o.config().server)) return false;
    const peer = peerOf(c);
    if (!peer || !isLoopbackHost(peer)) return false;
    if (c.req.header("x-forwarded-for") || c.req.header("forwarded")) return false;
    const host = (c.req.header("host") ?? "").replace(/:\d+$/, "");
    return isLoopbackHost(host);
  };
  const localOwner = (): { userId: number; role: "owner" } | null => {
    const owner = findOwner(db);
    return owner ? { userId: owner.id, role: "owner" } : null;
  };

  const session = (c: Context) => {
    const token = getCookie(c, SESSION_COOKIE);
    return token ? sessionAccount(db, token, now()) : null;
  };

  const setSession = (c: Context, token: string) =>
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: https(c),
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_DAYS * 24 * 3600,
    });

  const restCaller = (c: Context): AuthCaller | null => {
    const s = session(c);
    if (s) return { userId: s.userId, role: s.role, actor: "user", via: "session" };
    const t = bearer(c);
    if (t) {
      const a = tokenAccount(db, t, now());
      return a ? { userId: a.userId, role: a.role, actor: "user", via: a.tokenName } : null;
    }
    if (local(c)) {
      const owner = localOwner();
      return owner ? { ...owner, actor: "user", via: "local" } : null;
    }
    return null;
  };

  /** Only a person at the web UI (a session, or this computer before sign-in) may do these. */
  const personAtUi = (c: Context) => {
    const s = session(c);
    if (s) return { userId: s.userId, sessionId: s.sessionId as number | null };
    if (!bearer(c) && local(c)) {
      const owner = localOwner();
      return owner ? { userId: owner.userId, sessionId: null } : null;
    }
    return null;
  };

  const mcpCaller = (c: Context): AuthCaller | null => {
    const t = bearer(c);
    if (t) {
      const pat = tokenAccount(db, t, now());
      if (pat) return { userId: pat.userId, role: pat.role, actor: "agent", via: pat.tokenName };
      const oauth = accessAccount(db, t, { resource: resource(c), now: now() });
      if (oauth)
        return { userId: oauth.userId, role: oauth.role, actor: "agent", via: oauth.clientName };
      return null;
    }
    if (local(c)) {
      const owner = localOwner();
      return owner ? { ...owner, actor: "agent", via: "local" } : null;
    }
    return null;
  };

  const mcpChallenge = (c: Context): Response => {
    const meta = `${issuer(c)}/.well-known/oauth-protected-resource/mcp`;
    const error = bearer(c) ? ', error="invalid_token"' : "";
    return new Response(
      JSON.stringify({
        error:
          "sign in first: connect with OAuth, or a personal access token from your Account page",
      }),
      {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${meta}", scope="mcp"${error}`,
        },
      },
    );
  };

  const me = (c: Context): BootMe | null => {
    const s = session(c);
    const enabled = signInEnabled(db);
    const row = (userId: number) => getUser(db, userId);
    if (s) {
      return {
        role: s.role,
        username: s.username,
        displayName: s.displayName,
        local: false,
        signInEnabled: enabled,
      };
    }
    if (local(c)) {
      const owner = localOwner();
      const r = owner ? row(owner.userId) : null;
      if (owner && r)
        return {
          role: "owner",
          username: r.username,
          displayName: r.display_name,
          local: true,
          signInEnabled: enabled,
        };
    }
    return null;
  };

  const fail = (c: Context, err: unknown) => {
    if (err instanceof ServiceError) {
      const status = { invalid: 400, not_found: 404, conflict: 409, forbidden: 403 } as const;
      return c.json({ error: err.message }, status[err.kind]);
    }
    throw err;
  };
  const oauthFail = (c: Context, err: unknown) => {
    if (err instanceof OAuthError) {
      c.header("Cache-Control", "no-store");
      return c.json({ error: err.code, error_description: err.message }, err.status as 400 | 401);
    }
    throw err;
  };

  const mount = (app: Hono) => {
    // ------------------------------------------------------------------------------- sign-in
    app.post("/auth/signin", async (c) => {
      const b = await jsonBody(c);
      const username = (str(b.username) ?? "").trim().toLowerCase();
      const ip = clientIp(c);
      if (signInByAddress.blocked(ip) || signInByName.blocked(username)) {
        c.header("Retry-After", "900");
        return c.json({ error: "Too many tries. Wait 15 minutes and try again." }, 429);
      }
      try {
        const a = await verifySignIn(db, username, str(b.password) ?? "");
        signInByName.clear(username);
        setSession(c, startSession(db, a.userId, now()));
        return c.json({ ok: true });
      } catch (err) {
        if (!(err instanceof SignInError)) throw err;
        signInByAddress.hit(ip);
        signInByName.hit(username);
        return c.json({ error: err.message }, 401);
      }
    });

    app.post("/auth/signout", (c) => {
      const token = getCookie(c, SESSION_COOKIE);
      if (token) endSession(db, token);
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.json({ ok: true });
    });

    app.post("/auth/signout-others", (c) => {
      const s = session(c);
      if (!s) return c.json({ error: "sign in first" }, 401);
      return c.json({ signedOut: endOtherSessions(db, s.userId, s.sessionId) });
    });

    // Change your password; the owner's first one turns sign-in on (and keeps them signed in).
    app.post("/auth/password", async (c) => {
      const who = personAtUi(c);
      if (!who) return c.json({ error: "sign in first" }, 401);
      const b = await jsonBody(c);
      try {
        const r = await changePassword(
          db,
          who.userId,
          {
            next: str(b.password) ?? "",
            ...(str(b.current) !== undefined ? { current: str(b.current) as string } : {}),
            ...(str(b.username) !== undefined ? { username: str(b.username) as string } : {}),
            ...(str(b.displayName) !== undefined
              ? { displayName: str(b.displayName) as string }
              : {}),
          },
          who.sessionId,
        );
        if (who.sessionId === null) setSession(c, startSession(db, who.userId, now()));
        return c.json({ ok: true, firstPassword: r.firstPassword });
      } catch (err) {
        return fail(c, err);
      }
    });

    // A personal access token, shown once (design §4.2: created only in the UI).
    app.post("/auth/tokens", async (c) => {
      const who = personAtUi(c);
      if (!who) return c.json({ error: "sign in first" }, 401);
      const b = await jsonBody(c);
      try {
        const t = createToken(db, who.userId, str(b.name) ?? "", now().toISOString());
        c.header("Cache-Control", "no-store");
        return c.json({ token: t.token, ...t.view });
      } catch (err) {
        return fail(c, err);
      }
    });

    app.post("/auth/invite/check", async (c) => {
      const ip = clientIp(c);
      if (linkTries.blocked(ip)) return c.json({ ok: false, reason: "Too many tries." }, 429);
      const r = checkInvite(db, str((await jsonBody(c)).token) ?? "", now().toISOString());
      if (!r.ok) linkTries.hit(ip);
      return c.json(r);
    });

    app.post("/auth/invite/accept", async (c) => {
      const ip = clientIp(c);
      if (linkTries.blocked(ip)) return c.json({ error: "Too many tries." }, 429);
      const b = await jsonBody(c);
      try {
        const r = await acceptInvite(
          db,
          {
            token: str(b.token) ?? "",
            username: str(b.username) ?? "",
            password: str(b.password) ?? "",
            ...(str(b.displayName) ? { displayName: str(b.displayName) as string } : {}),
          },
          now(),
        );
        setSession(c, r.session);
        return c.json({ ok: true });
      } catch (err) {
        linkTries.hit(ip);
        return fail(c, err);
      }
    });

    app.post("/auth/reset", async (c) => {
      const ip = clientIp(c);
      if (linkTries.blocked(ip)) return c.json({ error: "Too many tries." }, 429);
      const b = await jsonBody(c);
      try {
        const r = await useResetLink(db, str(b.token) ?? "", str(b.password) ?? "", now());
        setSession(c, r.session);
        return c.json({ ok: true });
      } catch (err) {
        linkTries.hit(ip);
        return fail(c, err);
      }
    });

    // ------------------------------------------------------------------------------- OAuth
    const prm = (c: Context) => {
      c.header("Cache-Control", "public, max-age=3600");
      return c.json(resourceMetadata(issuer(c)));
    };
    app.get("/.well-known/oauth-protected-resource", prm);
    app.get("/.well-known/oauth-protected-resource/mcp", prm);
    app.get("/.well-known/oauth-authorization-server", (c) => {
      c.header("Cache-Control", "public, max-age=3600");
      return c.json(serverMetadata(issuer(c)));
    });

    app.post("/oauth/register", async (c) => {
      const ip = clientIp(c);
      if (registrations.blocked(ip))
        return c.json(
          { error: "invalid_request", error_description: "too many registrations" },
          429,
        );
      registrations.hit(ip);
      try {
        return c.json(registerClient(db, await jsonBody(c), now()), 201);
      } catch (err) {
        return oauthFail(c, err);
      }
    });

    // The browser arrives here from claude.ai: the web UI signs the person in and asks them.
    app.get("/oauth/authorize", (c) => {
      const q = c.req.query();
      try {
        checkAuthorize(db, q, resource(c));
      } catch (err) {
        if (!(err instanceof OAuthError)) throw err;
        const trusted =
          err.code !== "invalid_client" && err.code !== "invalid_redirect_uri" && q.redirect_uri;
        if (trusted) {
          const u = new URL(q.redirect_uri as string);
          u.searchParams.set("error", err.code);
          u.searchParams.set("error_description", err.message);
          if (q.state) u.searchParams.set("state", q.state);
          return c.redirect(u.toString(), 302);
        }
        return c.text(`Dealscope can't connect this app: ${err.message}`, 400);
      }
      return c.redirect(`/#/authorize?${new URLSearchParams(q).toString()}`, 302);
    });

    app.post("/oauth/authorize/info", async (c) => {
      const who = personAtUi(c);
      if (!who) return c.json({ error: "sign in first" }, 401);
      try {
        return c.json(
          checkAuthorize(db, (await jsonBody(c)) as Partial<AuthorizeRequest>, resource(c)),
        );
      } catch (err) {
        if (err instanceof OAuthError) return c.json({ error: err.message }, 400);
        throw err;
      }
    });

    app.post("/oauth/authorize", async (c) => {
      const who = personAtUi(c);
      if (!who) return c.json({ error: "sign in first" }, 401);
      const b = await jsonBody(c);
      const params = (b.params ?? {}) as AuthorizeRequest;
      try {
        const redirect = approve(db, who.userId, params, b.approve === true, {
          resource: resource(c),
          issuer: issuer(c),
          now: now(),
        });
        return c.json({ redirect });
      } catch (err) {
        if (err instanceof OAuthError) return c.json({ error: err.message }, 400);
        throw err;
      }
    });

    // Form-encoded, as RFC 6749 says (the app's JSON-only rule doesn't apply to these two).
    app.post("/oauth/token", async (c) => {
      c.header("Cache-Control", "no-store");
      try {
        return c.json(exchange(db, await formBody(c), { resource: resource(c), now: now() }));
      } catch (err) {
        return oauthFail(c, err);
      }
    });

    app.post("/oauth/revoke", async (c) => {
      const form = await formBody(c);
      if (form.token) revokeToken(db, form.token, now().toISOString());
      return c.body(null, 200);
    });
  };

  return { restCaller, mcpCaller, mcpChallenge, me, mount };
}
