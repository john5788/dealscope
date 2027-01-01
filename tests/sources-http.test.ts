// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from "bun:test";
import { createHttpClient, looksLikeChallenge } from "../src/sources/http.ts";
import { SourceBlocked, SourceBudgetExhausted, SourceError } from "../src/sources/types.ts";

function scripted(replies: (Response | Error)[]) {
  const calls: string[] = [];
  const sleeps: number[] = [];
  let t = 0;
  const http = createHttpClient({
    source: "t",
    minIntervalMs: 1500,
    retries: 2,
    backoffMs: 1000,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    fetch: async (url) => {
      calls.push(url);
      const next = replies.shift();
      if (!next) throw new Error("no more replies");
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { http, calls, sleeps };
}

describe("http client", () => {
  test("returns status, final URL and text", async () => {
    const { http } = scripted([new Response("hello", { status: 200 })]);
    const res = await http.request({ url: "https://x.example/a" });
    expect(res.status).toBe(200);
    expect(res.text).toBe("hello");
    expect(res.url).toBe("https://x.example/a");
  });

  test("keeps a minimum gap between requests", async () => {
    const { http, sleeps } = scripted([new Response("1"), new Response("2")]);
    await http.request({ url: "https://x.example/1" });
    await http.request({ url: "https://x.example/2" });
    expect(sleeps).toEqual([1500]);
  });

  test("runs one request at a time", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const http = createHttpClient({
      source: "t",
      minIntervalMs: 0,
      sleep: async () => {},
      fetch: async (url) => {
        order.push(`start ${url}`);
        if (url.endsWith("1")) await gate;
        order.push(`end ${url}`);
        return new Response("ok");
      },
    });
    const a = http.request({ url: "u1" });
    const b = http.request({ url: "u2" });
    await Bun.sleep(5);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["start u1", "end u1", "start u2", "end u2"]);
  });

  test("a site that allows more has that many going at once, their starts still apart", async () => {
    let t = 0;
    const starts: [string, number][] = [];
    const ends: (() => void)[] = [];
    const http = createHttpClient({
      source: "t",
      minIntervalMs: 250,
      concurrent: 2,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      fetch: async (url) => {
        starts.push([url, t]);
        await new Promise<void>((r) => ends.push(r));
        return new Response("ok");
      },
    });
    const all = ["u1", "u2", "u3"].map((url) => http.request({ url }));
    await Bun.sleep(5);
    expect(starts).toEqual([
      ["u1", 0],
      ["u2", 250],
    ]);
    // One ends, whichever it is: the next takes its place.
    ends[1]?.();
    await Bun.sleep(5);
    expect(starts[2]).toEqual(["u3", 500]);
    ends[0]?.();
    ends[2]?.();
    await Promise.all(all);
  });

  test("retries 5xx and network errors with backoff, then succeeds", async () => {
    const { http, calls, sleeps } = scripted([
      new Error("reset"),
      new Response("", { status: 502 }),
      new Response("ok"),
    ]);
    const res = await http.request({ url: "https://x.example/r" });
    expect(res.text).toBe("ok");
    expect(calls).toHaveLength(3);
    // Backoff 1 s, then the 1.5 s minimum gap adds 0.5 s; the second backoff (2 s) covers the gap.
    expect(sleeps).toEqual([1000, 500, 2000]);
  });

  test("gives up after the retries with a SourceError", async () => {
    const { http } = scripted([
      new Response("", { status: 503 }),
      new Response("", { status: 503 }),
      new Response("", { status: 503 }),
    ]);
    await expect(http.request({ url: "https://x.example/r" })).rejects.toBeInstanceOf(SourceError);
  });

  test("a refusal keeps what the site said, for the server log, without the search", async () => {
    const limited = () =>
      new Response("<title>garmin fenix - results</title>", {
        status: 429,
        headers: { "Retry-After": "120", "Content-Type": "text/html" },
      });
    const { http } = scripted([limited(), limited(), limited()]);
    const err = await http
      .request({ url: "https://x.example/search?query=garmin+fenix&lat=30.1#top" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as SourceError).detail).toEqual({
      status: 429,
      url: "https://x.example/search",
      retryAfter: "120",
      contentType: "text/html",
    });
    expect((err as SourceError).message).toBe("t: HTTP 429 at https://x.example/search");
    expect(JSON.stringify((err as SourceError).detail)).not.toContain("garmin");
  });

  test("a block names the page without the search", async () => {
    const { http } = scripted([new Response("", { status: 403 })]);
    const err = await http
      .request({ url: "https://x.example/search?query=garmin" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceBlocked);
    expect((err as SourceBlocked).message).not.toContain("garmin");
  });

  test("a 403 is a block and is not retried", async () => {
    const { http, calls } = scripted([new Response("", { status: 403 }), new Response("ok")]);
    await expect(http.request({ url: "https://x.example/b" })).rejects.toBeInstanceOf(
      SourceBlocked,
    );
    expect(calls).toHaveLength(1);
  });

  test("a challenge page is a block even with status 200", async () => {
    const { http } = scripted([
      new Response("<html><title>Just a moment...</title></html>", { status: 200 }),
    ]);
    await expect(http.request({ url: "https://x.example/c" })).rejects.toBeInstanceOf(
      SourceBlocked,
    );
  });

  test("ordinary 404s are returned for the source to judge", async () => {
    const { http } = scripted([new Response("gone", { status: 404 })]);
    expect((await http.request({ url: "https://x.example/404" })).status).toBe(404);
  });

  test("oversized responses are refused", async () => {
    const http = createHttpClient({
      source: "t",
      maxBytes: 10,
      minIntervalMs: 0,
      fetch: async () => new Response("x".repeat(11)),
    });
    await expect(http.request({ url: "u" })).rejects.toThrow(/over 10 bytes/);
  });
});

test("looksLikeChallenge", () => {
  const h = new Headers();
  expect(looksLikeChallenge(200, new Headers({ "cf-mitigated": "challenge" }), "")).toBe(true);
  expect(
    looksLikeChallenge(
      503,
      h,
      '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>',
    ),
  ).toBe(true);
  expect(looksLikeChallenge(200, h, "<title>Garmin watch</title>")).toBe(false);
  expect(looksLikeChallenge(404, h, "<title>Just a moment...</title>")).toBe(false);
});

test("every request, retries included, goes through the budget hook, which can stop it", async () => {
  let counted = 0;
  let fetched = 0;
  const http = createHttpClient({
    source: "t",
    minIntervalMs: 0,
    backoffMs: 0,
    retries: 1,
    sleep: async () => {},
    onRequest: () => {
      if (counted >= 3) throw new SourceBudgetExhausted("used up");
      counted++;
    },
    fetch: async () => {
      fetched++;
      return new Response("busy", { status: fetched === 1 ? 503 : 200 });
    },
  });
  await http.request({ url: "https://x.test/1" });
  expect(counted).toBe(2);
  await http.request({ url: "https://x.test/2" });
  await expect(http.request({ url: "https://x.test/3" })).rejects.toBeInstanceOf(
    SourceBudgetExhausted,
  );
  expect(fetched).toBe(3);
});
