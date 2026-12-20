// SPDX-License-Identifier: AGPL-3.0-or-later
// OAuth on /mcp (design §4.2, §16 "Auth": PKCE, client registration, refresh, revocation), the
// way claude.ai's connector client does it (https://claude.com/docs/connectors/building/
// authentication): a 401 pointing at the resource metadata, the authorization server's metadata,
// dynamic registration, the consent screen, the code exchange as a form, rotated refresh tokens,
// and invalid_grant for stale ones. Then real MCP calls with the access token.
import { describe, expect, test } from "bun:test";
import { setPasswordHash } from "../src/db/repo/auth.ts";
import { type AuthWorld, authWorld } from "./helpers/auth-world.ts";

const ISSUER = "https://deals.example.com";
const HOST = "deals.example.com";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function pkce() {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function world() {
  const w = authWorld({
    server: { trusted_hosts: ["127.0.0.1", HOST], public_url: ISSUER },
  });
  setPasswordHash(w.db, w.ownerId, await Bun.password.hash("owner password 1"));
  const r = (path: string, o: Parameters<AuthWorld["req"]>[1] = {}) =>
    w.req(path, { host: HOST, peer: "203.0.113.5", ...o });
  const signIn = await r("/auth/signin", {
    json: { username: "owner", password: "owner password 1" },
  });
  return { w, r, cookie: w.cookieOf(signIn) };
}

async function connect(redirect = CALLBACK) {
  const { w, r, cookie } = await world();
  const reg = await r("/oauth/register", {
    json: {
      client_name: "claude.ai",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
    },
  });
  expect(reg.status).toBe(201);
  const client = (await reg.json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const params = {
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "mcp offline_access",
    resource: `${ISSUER}/mcp`,
  };
  return { w, r, cookie, client, verifier, params };
}

async function approve(c: Awaited<ReturnType<typeof connect>>) {
  const res = await c.r("/oauth/authorize", {
    cookie: c.cookie,
    json: { params: c.params, approve: true },
  });
  const { redirect } = (await res.json()) as { redirect: string };
  return new URL(redirect);
}

async function exchange(c: Awaited<ReturnType<typeof connect>>, code: string) {
  return c.r("/oauth/token", {
    form: {
      grant_type: "authorization_code",
      code,
      redirect_uri: c.params.redirect_uri,
      client_id: c.client.client_id,
      code_verifier: c.verifier,
      resource: `${ISSUER}/mcp`,
    },
  });
}

const listTools = (r: AuthWorld["req"], token: string) =>
  r("/mcp", {
    host: HOST,
    peer: "203.0.113.5",
    bearer: token,
    json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    headers: { accept: "application/json, text/event-stream" },
  });

describe("discovery", () => {
  test("the 401, the resource metadata and the server metadata agree", async () => {
    const { r } = await world();
    const unauth = await r("/mcp", {
      json: { jsonrpc: "2.0", id: 1, method: "initialize" },
      headers: { accept: "application/json, text/event-stream" },
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`,
    );
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      expect(await (await r(path)).json()).toMatchObject({
        resource: `${ISSUER}/mcp`,
        authorization_servers: [ISSUER],
      });
    }
    expect(await (await r("/.well-known/oauth-authorization-server")).json()).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      registration_endpoint: `${ISSUER}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: expect.arrayContaining(["offline_access"]),
    });
  });
});

describe("registration", () => {
  test("public clients with https or loopback redirects only", async () => {
    const { r } = await world();
    const bad = async (body: unknown) => (await r("/oauth/register", { json: body })).status;
    expect(await bad({ redirect_uris: ["http://evil.example.com/cb"] })).toBe(400);
    expect(await bad({ redirect_uris: [] })).toBe(400);
    expect(
      await bad({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_basic" }),
    ).toBe(400);
    expect(await bad({ redirect_uris: ["http://localhost/callback"] })).toBe(201);
  });
});

describe("the authorization code flow", () => {
  test("browser to consent to code to tokens to MCP calls", async () => {
    const c = await connect();
    // The browser lands on the web UI's consent screen, with the request intact.
    const start = await c.r(`/oauth/authorize?${new URLSearchParams(c.params)}`);
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toStartWith("/#/authorize?");
    // The screen shows who's asking and where it returns to; it needs the person signed in.
    expect((await c.r("/oauth/authorize/info", { json: c.params })).status).toBe(401);
    const info = await c.r("/oauth/authorize/info", { cookie: c.cookie, json: c.params });
    expect(await info.json()).toEqual({
      clientName: "claude.ai",
      redirectHost: "claude.ai",
      loopbackOnly: false,
    });
    const back = await approve(c);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("xyz");
    const code = back.searchParams.get("code") as string;

    const tokenRes = await exchange(c, code);
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get("cache-control")).toBe("no-store");
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    expect(tokens.expires_in).toBe(3600);
    // The code works once.
    expect(await (await exchange(c, code)).json()).toMatchObject({ error: "invalid_grant" });

    const tools = await listTools(c.w.req, tokens.access_token);
    expect(tools.status).toBe(200);
    const names = (
      (await tools.json()) as { result: { tools: { name: string }[] } }
    ).result.tools.map((t) => t.name);
    expect(names).toContain("find_deals");
    expect(names).toContain("admin");

    // Writes say which app they came through.
    await c.r("/mcp", {
      bearer: tokens.access_token,
      json: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "searches", arguments: { action: "create", query: "garmin fenix" } },
      },
      headers: { accept: "application/json, text/event-stream" },
    });
    const activity = (await (await c.r("/api/activity", { cookie: c.cookie })).json()) as {
      items: { via: string; actor: string }[];
    };
    expect(activity.items[0]).toMatchObject({ actor: "agent", via: "claude.ai" });
    // It shows as a connected app.
    const apps = (await (await c.r("/api/account/apps", { cookie: c.cookie })).json()) as {
      items: { id: number; name: string; redirectHost: string }[];
    };
    expect(apps.items).toEqual([
      expect.objectContaining({ name: "claude.ai", redirectHost: "claude.ai" }),
    ]);
  });

  test("refresh rotates both tokens; the old refresh token gets invalid_grant", async () => {
    const c = await connect();
    const code = (await approve(c)).searchParams.get("code") as string;
    const first = (await (await exchange(c, code)).json()) as {
      access_token: string;
      refresh_token: string;
    };
    const refresh = (token: string) =>
      c.r("/oauth/token", {
        form: { grant_type: "refresh_token", refresh_token: token, client_id: c.client.client_id },
      });
    const second = (await (await refresh(first.refresh_token)).json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await listTools(c.w.req, second.access_token)).status).toBe(200);
    expect((await listTools(c.w.req, first.access_token)).status).toBe(401);
    const stale = await refresh(first.refresh_token);
    expect(stale.status).toBe(400);
    expect(await stale.json()).toMatchObject({ error: "invalid_grant" });
    // An expired access token stops working; the refresh token still gets a new one.
    c.w.advance(3601_000);
    expect((await listTools(c.w.req, second.access_token)).status).toBe(401);
    expect((await refresh(second.refresh_token)).status).toBe(200);
  });

  test("PKCE, redirect and resource are checked", async () => {
    const c = await connect();
    const code = (await approve(c)).searchParams.get("code") as string;
    const wrong = await c.r("/oauth/token", {
      form: {
        grant_type: "authorization_code",
        code,
        redirect_uri: CALLBACK,
        client_id: c.client.client_id,
        code_verifier: "x".repeat(43),
      },
    });
    expect(await wrong.json()).toMatchObject({ error: "invalid_grant" });
    // An unregistered return address is never redirected to.
    const evil = await c.r(
      `/oauth/authorize?${new URLSearchParams({ ...c.params, redirect_uri: "https://evil.example.com/cb" })}`,
    );
    expect(evil.status).toBe(400);
    // Missing PKCE goes back to the (registered) client as an error.
    const { code_challenge: _, ...noPkce } = c.params;
    const nopkce = await c.r(`/oauth/authorize?${new URLSearchParams(noPkce)}`);
    expect(nopkce.status).toBe(302);
    expect(nopkce.headers.get("location")).toContain("error=invalid_request");
    // A token for another server's resource isn't accepted.
    const other = await c.r("/oauth/authorize", {
      cookie: c.cookie,
      json: { params: { ...c.params, resource: "https://other.example.com/mcp" }, approve: true },
    });
    expect(other.status).toBe(400);
  });

  test("Claude Code's loopback redirect matches on any port", async () => {
    const c = await connect("http://localhost/callback");
    const params = { ...c.params, redirect_uri: "http://localhost:51234/callback" };
    const info = await c.r("/oauth/authorize/info", { cookie: c.cookie, json: params });
    expect(await info.json()).toMatchObject({
      loopbackOnly: true,
      redirectHost: "localhost:51234",
    });
    const elsewhere = { ...c.params, redirect_uri: "http://localhost:51234/other" };
    expect((await c.r("/oauth/authorize/info", { cookie: c.cookie, json: elsewhere })).status).toBe(
      400,
    );
  });

  test("denying, revoking and disconnecting", async () => {
    const c = await connect();
    const denied = await c.r("/oauth/authorize", {
      cookie: c.cookie,
      json: { params: c.params, approve: false },
    });
    const url = new URL(((await denied.json()) as { redirect: string }).redirect);
    expect(url.searchParams.get("error")).toBe("access_denied");

    const code = (await approve(c)).searchParams.get("code") as string;
    const t = (await (await exchange(c, code)).json()) as { access_token: string };
    const revoked = await c.r("/oauth/revoke", { form: { token: t.access_token } });
    expect(revoked.status).toBe(200);
    expect((await listTools(c.w.req, t.access_token)).status).toBe(401);

    // Disconnecting from the Account page works at once too.
    c.params.state = "again";
    const code2 = (await approve(c)).searchParams.get("code") as string;
    const t2 = (await (await exchange(c, code2)).json()) as { access_token: string };
    const apps = (await (await c.r("/api/account/apps", { cookie: c.cookie })).json()) as {
      items: { id: number }[];
    };
    const app = apps.items[0]?.id;
    await c.r(`/api/account/apps/${app}`, { method: "DELETE", cookie: c.cookie });
    expect((await listTools(c.w.req, t2.access_token)).status).toBe(401);
  });
});
