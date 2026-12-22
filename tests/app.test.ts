// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test";
import type { RestOptions } from "../src/api/rest.ts";
import { createApp, hostnameOf } from "../src/app.ts";
import { createImageCache } from "../src/services/images.ts";
import { makeTempDir } from "./helpers/tmp.ts";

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

  test("GET / serves the web UI page, uncached, with the AGPL source link", async () => {
    const res = await req("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const html = await res.text();
    expect(html).toContain('href="https://example.org/dealscope"');
    expect(html).toContain("Dealscope 1.2.3");
    expect(html).toContain('<script type="module" src="/app.js">');
    expect(html).toContain('<link rel="stylesheet" href="/app.css"');
  });

  test("the page is locked down: same-origin scripts, styles, images and calls only", async () => {
    const csp = (await req("/")).headers.get("content-security-policy") ?? "";
    for (const d of [
      "default-src 'self'",
      "script-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "form-action 'none'",
    ])
      expect(csp).toContain(d);
    expect(csp).not.toContain("unsafe-inline");
  });

  test("the UI's script and stylesheet are bundled, embedded, and never cached", async () => {
    const js = await req("/app.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(js.headers.get("cache-control")).toContain("no-store");
    const code = await js.text();
    expect(code.length).toBeGreaterThan(1000);
    // Bundled: no imports left for the browser to resolve, and no server code inside.
    expect(code).not.toMatch(/^import /m);
    expect(code).not.toContain("bun:sqlite");
    const css = await req("/app.css");
    expect(css.headers.get("content-type")).toContain("text/css");
    expect(css.headers.get("cache-control")).toContain("no-store");
  });

  test("the mark: favicon, dark logo and home-screen icon, linked from the page", async () => {
    const html = await (await req("/")).text();
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml"');
    expect(html).toContain('<link rel="apple-touch-icon" href="/apple-touch-icon.png"');
    for (const path of ["/favicon.svg", "/logo-dark.svg"]) {
      const res = await req(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/svg+xml");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
      expect(await res.text()).toStartWith("<svg");
    }
    const png = await req("/apple-touch-icon.png");
    expect(png.headers.get("content-type")).toBe("image/png");
    const bytes = new Uint8Array(await png.arrayBuffer());
    expect([...bytes.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]); // "PNG"
    // Served again: the same file, not a body used up by the first response.
    expect((await (await req("/apple-touch-icon.png")).arrayBuffer()).byteLength).toBe(
      bytes.length,
    );
  });

  test("an untrusted Host header is refused (DNS rebinding)", async () => {
    expect((await req("/health", { host: "evil.example:8780" })).status).toBe(421);
    expect((await req("/health", { host: "" })).status).toBe(421);
    expect((await req("/health", { host: "localhost" })).status).toBe(200);
    expect((await req("/health", { host: "[::1]:8780" })).status).toBe(200);
  });

  test("a refused host name says what to change: a page, a hint, a capped log warning", async () => {
    let signedIn = false;
    const warnings: string[] = [];
    const helpful = createApp({
      version: "1.2.3",
      commit: "abc123",
      sourceUrl: "https://example.org/dealscope",
      trustedHosts: ["127.0.0.1"],
      hostHelp: { signInSetUp: () => signedIn, warn: (m) => warnings.push(m) },
    });
    const get = (host: string, accept = "text/html,application/xhtml+xml") =>
      helpful.request("/", {
        headers: { host, accept, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" },
      });

    const page = await get("deals.example.com");
    expect(page.status).toBe(421);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = (await page.text()).replaceAll("&#34;", '"');
    expect(html).toContain("<strong>deals.example.com</strong>");
    expect(html).toContain("./dealscope set-password");
    expect(html).toContain('public_url = "https://deals.example.com"');
    expect(html).toContain('trusted_proxies = ["127.0.0.1"]');

    const api = await get("deals.example.com", "application/json");
    expect(api.status).toBe(421);
    const body = (await api.json()) as { error: string; hint: string };
    expect(body.error).toBe("host not allowed");
    expect(body.hint).toContain('public_url = "https://deals.example.com"');

    // Once sign-in is on, the password step goes away.
    signedIn = true;
    expect(await (await get("deals.example.com")).text()).not.toContain("set-password");

    // Logged once per host name, ten at most; the name is escaped in the page.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("refused a request for deals.example.com");
    expect(warnings[0]).toContain("dealscope set-password");
    for (let i = 0; i < 20; i++) await get(`h${i}.example`);
    expect(warnings).toHaveLength(10);
    expect(warnings[9]).toContain("Further refused host names aren't logged");
    expect(await (await get("<x>.example")).text()).not.toContain("<x>");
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

describe("the page's boot data", () => {
  const boot = async (a: ReturnType<typeof createApp>) => {
    const html = await (await a.request("/", { headers: { host: "127.0.0.1:8780" } })).text();
    const m = /<script type="application\/json" id="boot">([^<]*)<\/script>/.exec(html);
    if (!m?.[1]) throw new Error("no boot data");
    return JSON.parse(m[1]) as {
      version: string;
      me: { role: string } | null;
      ops: Record<string, [string, string]>;
    };
  };
  const opsWith = (summary: string) =>
    [
      {
        name: "get_results",
        summary,
        rest: { method: "GET", path: "/api/results" },
      },
    ] as unknown as RestOptions["ops"];

  test("names each operation's route and who is calling", async () => {
    const a = createApp({
      version: "1",
      commit: "c",
      sourceUrl: "https://x",
      trustedHosts: ["127.0.0.1"],
      api: {
        ops: opsWith("x"),
        env: {} as RestOptions["env"],
        caller: () => ({ userId: 1, role: "owner", actor: "user", via: "local" }),
      },
    });
    const b = await boot(a);
    expect(b.ops).toEqual({ get_results: ["GET", "/api/results"] });
    expect(b.me).toMatchObject({ role: "owner", local: true });
    expect(b.version).toBe("1");
  });

  test("without a caller, me is null (the UI says to sign in)", async () => {
    const a = createApp({
      version: "1",
      commit: "c",
      sourceUrl: "https://x",
      trustedHosts: ["127.0.0.1"],
      api: { ops: [], env: {} as RestOptions["env"], caller: () => null },
    });
    expect((await boot(a)).me).toBeNull();
  });

  test("can't break out of its script tag", async () => {
    const a = createApp({
      version: "</script><script>alert(1)</script>",
      commit: "c",
      sourceUrl: "https://x",
      trustedHosts: ["127.0.0.1"],
    });
    const html = await (await a.request("/", { headers: { host: "127.0.0.1:8780" } })).text();
    expect(html).not.toContain("<script>alert(1)");
    expect((await boot(a)).version).toBe("</script><script>alert(1)</script>");
  });
});

describe("the image proxy", () => {
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
  const withImages = () => {
    const dir = makeTempDir("app-images");
    const images = createImageCache({
      dir,
      fetch: (async (url: string | URL | Request) =>
        String(url).includes("missing")
          ? new Response("gone", { status: 404 })
          : new Response(JPEG, {
              headers: { "Content-Type": "image/jpeg" },
            })) as unknown as typeof fetch,
    });
    const a = createApp({
      version: "1",
      commit: "c",
      sourceUrl: "https://x",
      trustedHosts: ["127.0.0.1"],
      images,
    });
    return (path: string) => a.request(path, { headers: { host: "127.0.0.1:8780" } });
  };

  test("serves an allowed photo, cached, with safe headers", async () => {
    const get = withImages();
    const res = await get(
      `/api/image?url=${encodeURIComponent("https://images.craigslist.org/a.jpg")}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
  });

  test("refuses other hosts (400) and reports image-host failures (502)", async () => {
    const get = withImages();
    expect(
      (await get(`/api/image?url=${encodeURIComponent("https://example.com/a.jpg")}`)).status,
    ).toBe(400);
    expect((await get("/api/image")).status).toBe(400);
    const res = await get(
      `/api/image?url=${encodeURIComponent("https://images.craigslist.org/missing.jpg")}`,
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "image host answered 404" });
  });

  test("without an image cache there's no proxy at all", async () => {
    expect((await req("/api/image?url=x")).status).toBe(404);
  });
});
