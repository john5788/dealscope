// SPDX-License-Identifier: AGPL-3.0-or-later
// The real app with real sign-in, in one process: a fresh database with only the owner (as on a
// first run), the operations, MCP, and the auth layer. Requests name their TCP peer with a test
// header, since app.request has no socket.
import { join } from "node:path";
import { createApp } from "../../src/app.ts";
import { createAuthHttp } from "../../src/auth/http.ts";
import { openDatabase } from "../../src/db/connection.ts";
import { migrate } from "../../src/db/migrate.ts";
import { allowedHosts } from "../../src/domain/instance-config.ts";
import { OPS } from "../../src/ops/registry.ts";
import { createEnv, memoryInstanceStore } from "../../src/services/env.ts";
import { ensureOwner } from "../../src/services/setup.ts";
import { T0 } from "./db.ts";
import { makeTempDir, onTempCleanup } from "./tmp.ts";

export const PEER = "x-test-peer";

export interface ReqOpts {
  method?: string;
  json?: unknown;
  form?: Record<string, string>;
  cookie?: string;
  bearer?: string;
  /** The TCP peer; default 127.0.0.1. null: none known. */
  peer?: string | null;
  host?: string;
  headers?: Record<string, string>;
}

export function authWorld(config: unknown = {}) {
  const dir = makeTempDir("auth");
  const db = openDatabase(join(dir, "dealscope.db"));
  onTempCleanup(() => db.close());
  migrate(db, { backupsDir: dir });
  let t = Date.parse(T0);
  const now = () => new Date(t);
  const { owner } = ensureOwner(db, now);
  const instance = memoryInstanceStore(config);
  const env = createEnv({ db, instance, secrets: {}, sources: [], now });
  const auth = createAuthHttp({
    db,
    config: () => instance.get(),
    now,
    peer: (c) => c.req.header(PEER) ?? null,
  });
  const app = createApp({
    version: "test",
    commit: "c",
    sourceUrl: "https://example.org/src",
    trustedHosts: () => allowedHosts(instance.get().server),
    images: {
      get: () => Promise.reject(Object.assign(new Error("no photos here"), { status: 502 })),
    },
    api: { ops: OPS, env, caller: auth.restCaller },
    mcp: { ops: OPS, env, version: "test", caller: auth.mcpCaller },
    auth,
  });

  const req = (path: string, o: ReqOpts = {}) => {
    const headers = new Headers(o.headers);
    headers.set("host", o.host ?? "127.0.0.1:8780");
    if (o.peer !== null) headers.set(PEER, o.peer ?? "127.0.0.1");
    if (o.cookie) headers.set("cookie", o.cookie);
    if (o.bearer) headers.set("authorization", `Bearer ${o.bearer}`);
    let body: string | undefined;
    if (o.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(o.json);
    } else if (o.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(o.form).toString();
    } else if (o.method && o.method !== "GET") {
      headers.set("content-type", "application/json");
      body = "{}";
    }
    return app.request(path, {
      method: o.method ?? (body !== undefined ? "POST" : "GET"),
      headers,
      ...(body !== undefined ? { body } : {}),
    });
  };

  /** The session cookie a response set, as a Cookie header value. */
  const cookieOf = (res: Response): string => {
    const set = res.headers.get("set-cookie") ?? "";
    const m = /ds_session=([^;]*)/.exec(set);
    if (!m?.[1]) throw new Error(`no session cookie in ${set}`);
    return `ds_session=${m[1]}`;
  };

  return {
    db,
    env,
    app,
    instance,
    ownerId: owner.id,
    req,
    cookieOf,
    advance: (ms: number) => {
      t += ms;
    },
    /** Turn sign-in on: the owner sets a password from this computer. */
    async setUp(password = "owner password 1"): Promise<string> {
      const res = await req("/auth/password", { json: { password } });
      if (res.status !== 200) throw new Error(`set-up failed: ${await res.text()}`);
      return cookieOf(res);
    },
  };
}

export type AuthWorld = ReturnType<typeof authWorld>;
