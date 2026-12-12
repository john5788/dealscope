// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test";
import { createApp, hostnameOf } from "../src/app.ts";

const app = createApp({
  version: "1.2.3",
  commit: "abc123",
  sourceUrl: "https://example.org/dealscope",
  trustedHosts: ["localhost", "127.0.0.1", "[::1]"],
});
const req = (path: string, init: RequestInit & { host?: string } = {}) =>
  app.request(path, {
    ...init,
    headers: { host: init.host ?? "127.0.0.1:8780", ...(init.headers ?? {}) },
  });

describe("app", () => {
  test("GET /health", async () => {
    const res = await req("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: "1.2.3", commit: "abc123" });
  });

  test("GET / serves the placeholder page, uncached, with the AGPL source link", async () => {
    const res = await req("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const html = await res.text();
    expect(html).toContain('href="https://example.org/dealscope"');
    expect(html).toContain("Dealscope 1.2.3");
  });

  test("an untrusted Host header is refused (DNS rebinding)", async () => {
    expect((await req("/health", { host: "evil.example:8780" })).status).toBe(421);
    expect((await req("/health", { host: "" })).status).toBe(421);
    expect((await req("/health", { host: "localhost" })).status).toBe(200);
    expect((await req("/health", { host: "[::1]:8780" })).status).toBe(200);
  });

  test("writes must be JSON (design §4.2)", async () => {
    const form = await req("/anything", {
      method: "POST",
      body: "a=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(form.status).toBe(415);
    const none = await req("/anything", { method: "DELETE" });
    expect(none.status).toBe(415);
    const json = await req("/anything", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    expect(json.status).toBe(404);
  });

  test("unknown routes are JSON 404s", async () => {
    const res = await req("/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });
});

test("hostnameOf", () => {
  expect(hostnameOf("Example.COM:8080")).toBe("example.com");
  expect(hostnameOf("[::1]:8780")).toBe("[::1]");
  expect(hostnameOf(undefined)).toBeNull();
  expect(hostnameOf("bad host")).toBeNull();
});
