// SPDX-License-Identifier: AGPL-3.0-or-later
// Sign-in (design §4.1, §4.2, §4.5, §16 "Auth" and "Users"), through the real app: local
// convenience and when it's refused, setting up sign-in, sessions, personal access tokens,
// invites, disabling people, reset links, the image proxy and /mcp needing sign-in, and forwarded
// headers believed only from the configured proxy.
import { describe, expect, test } from "bun:test";
import { insertMember } from "../src/db/repo/auth.ts";
import { type AuthWorld, authWorld } from "./helpers/auth-world.ts";

const DAY = 24 * 3600_000;

async function json<T = Record<string, unknown>>(res: Response | Promise<Response>): Promise<T> {
  return (await (await res).json()) as T;
}

/** A signed-in world: the owner's password set, and a friend who accepted an invite. */
async function withFriend(w: AuthWorld) {
  const owner = await w.setUp();
  const inv = await json<{ link: string }>(
    w.req("/api/admin/invites", { method: "POST", cookie: owner }),
  );
  const token = inv.link.split("/").at(-1) as string;
  const res = await w.req("/auth/invite/accept", {
    json: { token, username: "Friend", password: "friend password 1" },
  });
  expect(res.status).toBe(200);
  return { owner, friend: w.cookieOf(res), inviteToken: token };
}

describe("local convenience (design §4.2)", () => {
  test("on this computer, before sign-in, every request is the owner's", async () => {
    const w = authWorld();
    expect((await w.req("/api/account")).status).toBe(200);
    const me = await json<{ role: string; hasPassword: boolean }>(w.req("/api/account"));
    expect(me).toMatchObject({ role: "owner", hasPassword: false });
    const html = await (await w.req("/")).text();
    expect(html).toContain('"local":true');
  });

  test("refused through a proxy, from another address, or under another host name", async () => {
    const w = authWorld({ server: { trusted_hosts: ["127.0.0.1", "deals.example.com"] } });
    // Answering to an outside host name counts as exposed: no local mode at all.
    expect((await w.req("/api/account")).status).toBe(401);
    const v = authWorld();
    expect(
      (await v.req("/api/account", { headers: { "x-forwarded-for": "1.2.3.4" } })).status,
    ).toBe(401);
    expect((await v.req("/api/account", { peer: "192.168.1.9" })).status).toBe(401);
    expect((await v.req("/api/account", { peer: null })).status).toBe(401);
  });

  test("refused once a second user exists", async () => {
    const w = authWorld();
    insertMember(w.db, {
      username: "x",
      displayName: "X",
      passwordHash: "h",
      role: "member",
      at: new Date().toISOString(),
    });
    expect((await w.req("/api/account")).status).toBe(401);
  });
});

describe("setting up sign-in and signing in", () => {
  test("the owner's first password turns sign-in on, here too", async () => {
    const w = authWorld();
    const res = await w.req("/auth/password", {
      json: { password: "owner password 1", username: "Pat" },
    });
    expect(await res.json()).toEqual({ ok: true, firstPassword: true });
    const cookie = w.cookieOf(res);
    expect((await w.req("/api/account")).status).toBe(401);
    const me = await json<{ username: string; hasPassword: boolean }>(
      w.req("/api/account", { cookie }),
    );
    expect(me).toMatchObject({ username: "pat", hasPassword: true });
    // Changing it later needs the current one.
    const wrong = await w.req("/auth/password", {
      cookie,
      json: { current: "nope", password: "another password 2" },
    });
    expect(wrong.status).toBe(403);
  });

  test("sign-in sets a strict, HttpOnly cookie; wrong passwords are rate-limited", async () => {
    const w = authWorld();
    await w.setUp("owner password 1");
    for (let i = 0; i < 5; i++) {
      const bad = await w.req("/auth/signin", {
        json: { username: "owner", password: "wrong" },
        peer: `10.0.0.${i}`,
      });
      expect(bad.status).toBe(401);
    }
    const limited = await w.req("/auth/signin", {
      json: { username: "owner", password: "owner password 1" },
      peer: "10.0.0.9",
    });
    expect(limited.status).toBe(429);
    w.advance(16 * 60_000);
    const ok = await w.req("/auth/signin", {
      json: { username: "owner", password: "owner password 1" },
    });
    expect(ok.status).toBe(200);
    const set = ok.headers.get("set-cookie") ?? "";
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Strict/i);
    expect(set).not.toMatch(/Secure/i);
    const signedOut = await w.req("/auth/signout", { method: "POST", cookie: w.cookieOf(ok) });
    expect(signedOut.status).toBe(200);
    expect((await w.req("/api/account", { cookie: w.cookieOf(ok) })).status).toBe(401);
  });

  test("an unknown name gets the same answer as a wrong password", async () => {
    const w = authWorld();
    await w.setUp();
    const a = await w.req("/auth/signin", { json: { username: "owner", password: "x" } });
    const b = await w.req("/auth/signin", { json: { username: "nobody", password: "x" } });
    expect([a.status, b.status]).toEqual([401, 401]);
    expect(await a.json()).toEqual(await b.json());
  });
});

describe("every route needs sign-in when exposed (design §16)", () => {
  test("the API, the image proxy and /mcp", async () => {
    const w = authWorld({ server: { public_url: "https://deals.example.com" } });
    await w.setUp().catch(() => undefined);
    for (const path of ["/api/searches", "/api/image?url=https://i.ebayimg.com/x.jpg"])
      expect((await w.req(path)).status).toBe(401);
    const mcp = await w.req("/mcp", {
      json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      headers: { accept: "application/json, text/event-stream" },
    });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://deals.example.com/.well-known/oauth-protected-resource/mcp", scope="mcp"',
    );
  });
});

describe("personal access tokens", () => {
  test("made in the UI, used by assistants and scripts, revoked at once", async () => {
    const w = authWorld();
    const owner = await w.setUp();
    const made = await json<{ token: string; id: number }>(
      w.req("/auth/tokens", { cookie: owner, json: { name: "laptop" } }),
    );
    expect(made.token).toStartWith("dsp_");
    // A token can't make another token: that stays with the person at the UI.
    expect((await w.req("/auth/tokens", { bearer: made.token, json: { name: "x" } })).status).toBe(
      401,
    );
    expect((await w.req("/api/account", { bearer: made.token })).status).toBe(200);
    const tools = await w.req("/mcp", {
      bearer: made.token,
      json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      headers: { accept: "application/json, text/event-stream" },
    });
    expect(tools.status).toBe(200);
    // Writes record which token they came through.
    await w.req("/api/searches", { bearer: made.token, json: { query: "garmin fenix" } });
    const activity = await json<{ items: { via: string; op: string }[] }>(
      w.req("/api/activity", { cookie: owner }),
    );
    expect(activity.items[0]).toMatchObject({ op: "create_search", via: "laptop" });
    // Revoked: gone immediately.
    await w.req(`/api/account/tokens/${made.id}`, { method: "DELETE", cookie: owner });
    expect((await w.req("/api/account", { bearer: made.token })).status).toBe(401);
  });
});

describe("invites, disabling and resets (design §4.5)", () => {
  test("an invite needs sign-in set up, works once and expires", async () => {
    const w = authWorld();
    const early = await w.req("/api/admin/invites", { method: "POST" });
    expect(early.status).toBe(409);
    const { owner, friend, inviteToken } = await withFriend(w);
    const me = await json<{ username: string; role: string }>(
      w.req("/api/account", { cookie: friend }),
    );
    expect(me).toMatchObject({ username: "friend", role: "member" });
    // Used: no second account from it.
    const again = await w.req("/auth/invite/accept", {
      json: { token: inviteToken, username: "other", password: "other password 1" },
    });
    expect(again.status).toBe(403);
    // A new one expires after 7 days.
    const inv = await json<{ link: string }>(
      w.req("/api/admin/invites", { method: "POST", cookie: owner }),
    );
    w.advance(8 * DAY);
    const late = await w.req("/auth/invite/check", { json: { token: inv.link.split("/").at(-1) } });
    expect(await late.json()).toMatchObject({ ok: false });
    // Members can't invite.
    expect((await w.req("/api/admin/invites", { method: "POST", cookie: friend })).status).toBe(
      403,
    );
  });

  test("disabling someone ends their sessions, tokens and connected apps at once", async () => {
    const w = authWorld();
    const { owner, friend } = await withFriend(w);
    const token = await json<{ token: string }>(
      w.req("/auth/tokens", { cookie: friend, json: { name: "phone" } }),
    );
    const users = await json<{ items: { id: number; username: string }[] }>(
      w.req("/api/admin/users", { cookie: owner }),
    );
    const id = users.items.find((u) => u.username === "friend")?.id;
    const r = await w.req(`/api/admin/users/${id}/status`, {
      method: "PUT",
      cookie: owner,
      json: { status: "disabled" },
    });
    expect(r.status).toBe(200);
    expect((await w.req("/api/account", { cookie: friend })).status).toBe(401);
    expect((await w.req("/api/account", { bearer: token.token })).status).toBe(401);
    const signIn = await w.req("/auth/signin", {
      json: { username: "friend", password: "friend password 1" },
    });
    expect(signIn.status).toBe(401);
    // The owner can't be disabled.
    const self = await w.req(`/api/admin/users/${w.ownerId}/status`, {
      method: "PUT",
      cookie: owner,
      json: { status: "disabled" },
    });
    expect(self.status).toBe(403);
  });

  test("a reset link sets a new password once and signs out everywhere else", async () => {
    const w = authWorld();
    const { owner, friend } = await withFriend(w);
    const users = await json<{ items: { id: number; username: string }[] }>(
      w.req("/api/admin/users", { cookie: owner }),
    );
    const id = users.items.find((u) => u.username === "friend")?.id;
    const link = await json<{ link: string }>(
      w.req(`/api/admin/users/${id}/reset`, { method: "POST", cookie: owner }),
    );
    const token = link.link.split("/").at(-1) as string;
    const used = await w.req("/auth/reset", { json: { token, password: "new friend pass 1" } });
    expect(used.status).toBe(200);
    expect((await w.req("/api/account", { cookie: friend })).status).toBe(401);
    expect((await w.req("/api/account", { cookie: w.cookieOf(used) })).status).toBe(200);
    expect(
      (await w.req("/auth/reset", { json: { token, password: "again pass 12" } })).status,
    ).toBe(403);
  });

  test("a member sees only their own account and the owner's operations refuse them", async () => {
    const w = authWorld();
    const { friend } = await withFriend(w);
    expect((await w.req("/api/admin/users", { cookie: friend })).status).toBe(403);
    expect((await w.req("/api/admin/usage", { cookie: friend })).status).toBe(403);
    const html = await (await w.req("/", { cookie: friend })).text();
    expect(html).toContain('"role":"member"');
  });
});

/**
 * Each sign-in attempt checks a password with argon2id, which is slow on purpose. This test makes
 * 24 of them: about 1.5 s on a fast machine, but near the default 5 s on CI's shared runners.
 */
const MANY_SIGN_INS = 30_000;

describe("forwarded headers (design §4.2)", () => {
  test(
    "believed only from the configured proxy",
    async () => {
      const w = authWorld({
        server: {
          trusted_proxies: ["10.1.1.1"],
          trusted_hosts: ["127.0.0.1", "deals.example.com"],
        },
      });
      // Exposed, so set up sign-in directly: there's no local mode to do it with.
      const { setPasswordHash } = await import("../src/db/repo/auth.ts");
      setPasswordHash(w.db, w.ownerId, await Bun.password.hash("owner password 1"));
      const via = (ip: string, peer: string, username: string) =>
        w.req("/auth/signin", {
          json: { username, password: "wrong" },
          peer,
          host: "deals.example.com",
          headers: { "x-forwarded-for": ip, "x-forwarded-proto": "https" },
        });
      // Through the proxy, each client address has its own count (and the name its own).
      for (let i = 0; i < 12; i++) await via(`203.0.113.${i}`, "10.1.1.1", `name${i}`);
      // From somewhere else, X-Forwarded-For is ignored: every try counts against that peer.
      for (let i = 0; i < 10; i++) await via(`198.51.100.${i}`, "192.0.2.50", `other${i}`);
      const blocked = await w.req("/auth/signin", {
        json: { username: "someone", password: "x" },
        peer: "192.0.2.50",
        headers: { "x-forwarded-for": "198.51.100.200" },
      });
      expect(blocked.status).toBe(429);
      // Secure cookies when the proxy says the client used https.
      const ok = await w.req("/auth/signin", {
        json: { username: "owner", password: "owner password 1" },
        peer: "10.1.1.1",
        host: "deals.example.com",
        headers: { "x-forwarded-for": "203.0.113.77", "x-forwarded-proto": "https" },
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("set-cookie")).toMatch(/Secure/);
    },
    MANY_SIGN_INS,
  );
});
