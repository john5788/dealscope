// SPDX-License-Identifier: AGPL-3.0-or-later
// Dealscope as its own small OAuth 2.1 authorization server for /mcp (design §4.2), as the MCP
// authorization spec and claude.ai's connector client expect (checked against
// https://claude.com/docs/connectors/building/authentication, December 2026):
//   - clients register themselves (RFC 7591) as public clients; redirect URIs are https, or
//     loopback http for command-line clients such as Claude Code, whose port changes per session and is matched without it
//   - authorization code with S256 PKCE only; the code works once, for 10 minutes
//   - access tokens last an hour; refresh tokens 30 days, rotated on every refresh, and a stale one
//     gets invalid_grant
//   - tokens are bound to the resource (this server's /mcp URL) and to the user who approved
import type { Database } from "bun:sqlite";
import {
  deleteExpiredCodes,
  deleteUnusedClients,
  getClient,
  grantByAccess,
  grantByRefresh,
  insertClient,
  insertCode,
  insertGrant,
  listGrants,
  revokeGrant,
  rotateGrant,
  takeCode,
  touchGrant,
} from "../db/repo/oauth.ts";
import { getUser } from "../db/repo/users.ts";
import { isLoopbackHost } from "../domain/instance-config.ts";
import { ServiceError } from "../services/service-error.ts";
import { hashSecret, newSecret } from "./accounts.ts";

export const ACCESS_SECONDS = 3600;
export const REFRESH_DAYS = 30;
export const CODE_MINUTES = 10;
export const SCOPE = "mcp";
export const MAX_REDIRECT_URIS = 5;

/** An OAuth error with its RFC 6749 code, answered as {error, error_description}. */
export class OAuthError extends Error {
  constructor(
    readonly code:
      | "invalid_request"
      | "invalid_client"
      | "invalid_grant"
      | "unauthorized_client"
      | "unsupported_grant_type"
      | "invalid_scope"
      | "invalid_redirect_uri"
      | "invalid_client_metadata"
      | "access_denied",
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** The authorization server's metadata (RFC 8414), at /.well-known/oauth-authorization-server. */
export function serverMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE, "offline_access"],
  };
}

/** The protected resource's metadata (RFC 9728) for /mcp. */
export function resourceMetadata(issuer: string) {
  return {
    resource: `${issuer}/mcp`,
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Dealscope",
  };
}

function loopback(u: URL): boolean {
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

function parseRedirect(uri: string): URL {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw new OAuthError("invalid_redirect_uri", `not a URL: ${uri}`);
  }
  if (u.hash) throw new OAuthError("invalid_redirect_uri", "redirect URIs can't have a fragment");
  if (u.protocol !== "https:" && !loopback(u))
    throw new OAuthError(
      "invalid_redirect_uri",
      "redirect URIs must be https, or http on this computer (localhost or 127.0.0.1)",
    );
  return u;
}

/** Whether a redirect URI is one the client registered; loopback ones match on any port. */
export function redirectAllowed(registered: readonly string[], uri: string): boolean {
  let u: URL;
  try {
    u = parseRedirect(uri);
  } catch {
    return false;
  }
  return registered.some((r) => {
    if (r === uri) return true;
    const reg = new URL(r);
    if (!loopback(reg) || !loopback(u)) return false;
    // RFC 8252 §7.3; claude.ai's docs ask for the same with "localhost".
    return reg.hostname === u.hostname && reg.pathname === u.pathname && reg.search === u.search;
  });
}

export interface RegisteredClient {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
}

/** Dynamic client registration (RFC 7591): public clients only. */
export function registerClient(db: Database, body: unknown, now: Date): RegisteredClient {
  if (!body || typeof body !== "object")
    throw new OAuthError("invalid_client_metadata", "send a JSON object");
  const b = body as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.some((u) => typeof u !== "string"))
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a list of URLs");
  if (uris.length > MAX_REDIRECT_URIS)
    throw new OAuthError("invalid_redirect_uri", `at most ${MAX_REDIRECT_URIS} redirect URIs`);
  for (const u of uris as string[]) parseRedirect(u);
  const method = b.token_endpoint_auth_method;
  if (method !== undefined && method !== "none")
    throw new OAuthError(
      "invalid_client_metadata",
      'Dealscope registers public clients only: token_endpoint_auth_method "none", with PKCE',
    );
  const name =
    typeof b.client_name === "string" && b.client_name.trim()
      ? b.client_name.trim().slice(0, 80)
      : "An unnamed app";
  const id = newSecret("dsc_").slice(0, 36);
  insertClient(db, { id, name, redirectUris: uris as string[], at: now.toISOString() });
  return {
    client_id: id,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    client_name: name,
    redirect_uris: uris as string[],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export interface AuthorizeRequest {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  code_challenge: string;
  code_challenge_method: string;
  state?: string;
  scope?: string;
  resource?: string;
}

export interface AuthorizeInfo {
  clientName: string;
  /** Shown clearly on the consent screen (MCP authorization spec). */
  redirectHost: string;
  /** Every registered redirect is on this computer: any local program could claim to be it. */
  loopbackOnly: boolean;
}

/**
 * Check an authorization request before showing the consent screen. Errors about the client or
 * redirect URI are shown, never redirected (the URI can't be trusted); the rest go to the client.
 */
export function checkAuthorize(
  db: Database,
  req: Partial<AuthorizeRequest>,
  resource: string,
): AuthorizeInfo {
  const client = req.client_id ? getClient(db, req.client_id) : null;
  if (!client) throw new OAuthError("invalid_client", "This app isn't registered with Dealscope.");
  const registered = JSON.parse(client.redirect_uris_json) as string[];
  if (!req.redirect_uri || !redirectAllowed(registered, req.redirect_uri))
    throw new OAuthError(
      "invalid_redirect_uri",
      "This app asked to return to an address it didn't register.",
    );
  if (req.response_type !== "code")
    throw new OAuthError("invalid_request", "response_type must be code");
  if (req.code_challenge_method !== "S256" || !req.code_challenge || req.code_challenge.length < 43)
    throw new OAuthError("invalid_request", "PKCE with code_challenge_method S256 is required");
  if (req.resource && req.resource.replace(/\/+$/, "") !== resource)
    throw new OAuthError("invalid_request", `resource must be ${resource}`);
  return {
    clientName: client.name,
    redirectHost: new URL(req.redirect_uri).host,
    loopbackOnly: registered.every((r) => loopback(new URL(r))),
  };
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/**
 * The signed-in user approves (or declines) on the consent screen: the address to send the browser
 * back to, with a one-use code or an access_denied error.
 */
export function approve(
  db: Database,
  userId: number,
  req: AuthorizeRequest,
  approved: boolean,
  ctx: { resource: string; issuer: string; now: Date },
): string {
  checkAuthorize(db, req, ctx.resource);
  if (!approved) {
    return withParams(req.redirect_uri, {
      error: "access_denied",
      state: req.state,
      iss: ctx.issuer,
    });
  }
  const code = newSecret();
  insertCode(db, {
    code_hash: hashSecret(code),
    client_id: req.client_id,
    user_id: userId,
    redirect_uri: req.redirect_uri,
    code_challenge: req.code_challenge,
    scope: SCOPE,
    resource: ctx.resource,
    expires_at: new Date(ctx.now.getTime() + CODE_MINUTES * 60_000).toISOString(),
  });
  return withParams(req.redirect_uri, { code, state: req.state, iss: ctx.issuer });
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function issue(now: Date) {
  const access = newSecret("dsa_");
  const refresh = newSecret("dsr_");
  return {
    access,
    refresh,
    hashes: {
      accessHash: hashSecret(access),
      accessExpiresAt: new Date(now.getTime() + ACCESS_SECONDS * 1000).toISOString(),
      refreshHash: hashSecret(refresh),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_DAYS * 24 * 3600_000).toISOString(),
    },
  };
}

function s256(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

function activeOwnerOf(db: Database, userId: number): boolean {
  return getUser(db, userId)?.status === "active";
}

/** The token endpoint: an authorization code or a refresh token for a new pair. */
export function exchange(
  db: Database,
  form: Record<string, string>,
  ctx: { resource: string; now: Date },
): TokenResponse {
  const at = ctx.now.toISOString();
  const clientId = form.client_id;
  if (!clientId || !getClient(db, clientId))
    throw new OAuthError("invalid_client", "unknown client_id", 401);
  if (form.resource && form.resource.replace(/\/+$/, "") !== ctx.resource)
    throw new OAuthError("invalid_grant", `resource must be ${ctx.resource}`);

  if (form.grant_type === "authorization_code") {
    if (!form.code || !form.code_verifier || !form.redirect_uri)
      throw new OAuthError("invalid_request", "code, code_verifier and redirect_uri are required");
    const code = takeCode(db, hashSecret(form.code), at);
    if (
      !code ||
      code.used_at ||
      code.expires_at <= at ||
      code.client_id !== clientId ||
      code.redirect_uri !== form.redirect_uri ||
      s256(form.code_verifier) !== code.code_challenge ||
      !activeOwnerOf(db, code.user_id)
    )
      throw new OAuthError("invalid_grant", "the code is invalid, expired or already used");
    const t = issue(ctx.now);
    insertGrant(db, {
      userId: code.user_id,
      clientId,
      scope: code.scope,
      resource: code.resource,
      ...t.hashes,
      at,
    });
    return {
      access_token: t.access,
      token_type: "Bearer",
      expires_in: ACCESS_SECONDS,
      refresh_token: t.refresh,
      scope: code.scope,
    };
  }

  if (form.grant_type === "refresh_token") {
    if (!form.refresh_token) throw new OAuthError("invalid_request", "refresh_token is required");
    const g = grantByRefresh(db, hashSecret(form.refresh_token));
    if (
      !g ||
      g.revoked_at ||
      g.refresh_expires_at <= at ||
      g.client_id !== clientId ||
      !activeOwnerOf(db, g.user_id)
    )
      throw new OAuthError("invalid_grant", "the refresh token is invalid, expired or revoked");
    const t = issue(ctx.now);
    rotateGrant(db, g.id, { ...t.hashes, at });
    return {
      access_token: t.access,
      token_type: "Bearer",
      expires_in: ACCESS_SECONDS,
      refresh_token: t.refresh,
      scope: g.scope,
    };
  }
  throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
}

/** RFC 7009: revoke the grant an access or refresh token belongs to. Unknown tokens are fine. */
export function revokeToken(db: Database, token: string, at: string): void {
  const h = hashSecret(token);
  const g = grantByAccess(db, h) ?? grantByRefresh(db, h);
  if (g) revokeGrant(db, g.user_id, g.id, at);
}

/** Who an access token speaks for on /mcp, and through which app; null if it doesn't work. */
export function accessAccount(
  db: Database,
  token: string,
  ctx: { resource: string; now: Date },
): { userId: number; role: "owner" | "member"; clientName: string } | null {
  if (!token.startsWith("dsa_")) return null;
  const g = grantByAccess(db, hashSecret(token));
  const at = ctx.now.toISOString();
  if (!g || g.revoked_at || g.access_expires_at <= at || g.resource !== ctx.resource) return null;
  const u = getUser(db, g.user_id);
  if (u?.status !== "active") return null;
  if (!g.last_used_at || ctx.now.getTime() - Date.parse(g.last_used_at) > 60_000)
    touchGrant(db, g.id, at);
  const client = getClient(db, g.client_id);
  return { userId: u.id, role: u.role, clientName: client?.name ?? "an app" };
}

export interface ConnectedApp {
  id: number;
  name: string;
  /** Where it sends people back to, e.g. claude.ai. */
  redirectHost: string;
  connectedAt: string;
  lastUsedAt: string | null;
}

export function connectedApps(db: Database, userId: number): ConnectedApp[] {
  return listGrants(db, userId).map((g) => {
    const uris = JSON.parse(g.redirect_uris_json) as string[];
    return {
      id: g.id,
      name: g.client_name,
      redirectHost: uris[0] ? new URL(uris[0]).host : "",
      connectedAt: g.created_at,
      lastUsedAt: g.last_used_at,
    };
  });
}

export function disconnectApp(db: Database, userId: number, id: number, at: string): ConnectedApp {
  const app = connectedApps(db, userId).find((a) => a.id === id);
  if (!app || !revokeGrant(db, userId, id, at))
    throw new ServiceError("No such connected app.", "not_found");
  return app;
}

/** Daily: drop expired codes, and registered clients that never connected within a day. */
export function pruneOAuth(db: Database, now: Date): { codes: number; clients: number } {
  return {
    codes: deleteExpiredCodes(db, now.toISOString()),
    clients: deleteUnusedClients(db, new Date(now.getTime() - 24 * 3600_000).toISOString()),
  };
}
