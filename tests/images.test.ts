// SPDX-License-Identifier: AGPL-3.0-or-later
// The image proxy and cache (design §4.2, §12; reference notes §8).
import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { upsertListing } from "../src/db/repo/listings.ts";
import { setMark } from "../src/db/repo/marks.ts";
import { imageCacheKey, imageUrlOk } from "../src/domain/images.ts";
import { createImageCache, ImageError } from "../src/services/images.ts";
import { T0, testDb } from "./helpers/db.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

describe("which URLs the proxy will fetch", () => {
  test("allowed hosts, https only, the standard port", () => {
    for (const ok of [
      "https://scontent-dfw5-1.xx.fbcdn.net/v/t45/abc.jpg?oh=1&oe=2",
      "https://images.craigslist.org/00a0a_x_600x450.jpg",
      "https://IMAGES.OFFERUP.COM/photo.jpg",
      "https://i.ebayimg.com/images/g/x/s-l1600.jpg",
      "https://images.craigslist.org:443/a.jpg",
    ]) {
      expect(imageUrlOk(ok)).not.toBeNull();
    }
    for (const bad of [
      "http://images.craigslist.org/a.jpg",
      "https://127.0.0.1/a.jpg",
      "https://images.craigslist.org:8443/a.jpg",
      "file:///etc/passwd",
      "https://example.com/a.jpg",
      "https://evilfbcdn.net/a.jpg",
      "https://images.craigslist.org.evil.com/a.jpg",
      "https://user:pw@images.craigslist.org/a.jpg",
      "not a url",
      "",
    ]) {
      expect(imageUrlOk(bad)).toBeNull();
    }
  });

  test("the cache key ignores the query string (Facebook re-signs the same photo)", () => {
    const a = imageCacheKey("https://scontent.xx.fbcdn.net/v/abc.jpg?oh=1&oe=2");
    const b = imageCacheKey("https://scontent.xx.fbcdn.net/v/abc.jpg?oh=9&oe=9");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(imageCacheKey("https://scontent.xx.fbcdn.net/v/other.jpg")).not.toBe(a);
  });
});

describe("the cache", () => {
  let dir: string;
  let calls: string[];
  let reply: () => Response;
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    expect(init?.redirect).toBe("manual");
    return reply();
  }) as unknown as typeof fetch;

  beforeEach(() => {
    dir = makeTempDir("images");
    calls = [];
    reply = () => new Response(JPEG, { headers: { "Content-Type": "image/jpeg; charset=binary" } });
  });
  const cache = (over = {}) => createImageCache({ dir, fetch: fakeFetch, ...over });

  test("fetches once, then serves from disk, even with a new signature", async () => {
    const c = cache();
    const first = await c.get("https://scontent.xx.fbcdn.net/v/abc.jpg?oh=1");
    expect(first.contentType).toBe("image/jpeg");
    expect(readFileSync(first.path)).toEqual(Buffer.from(JPEG));
    expect(first.path.endsWith(".jpg")).toBe(true);
    const again = await c.get("https://scontent.xx.fbcdn.net/v/abc.jpg?oh=2");
    expect(again.path).toBe(first.path);
    expect(calls).toHaveLength(1);
  });

  test("serving a cached photo updates its modification time", async () => {
    const c = cache();
    const { path } = await c.get("https://images.craigslist.org/a.jpg");
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(path, old, old);
    await c.get("https://images.craigslist.org/a.jpg");
    expect(statSync(path).mtimeMs).toBeGreaterThan(old.getTime());
  });

  test("refusals and failures leave nothing in the cache folder", async () => {
    const c = cache();
    const fails: [() => Response, 400 | 502, string][] = [
      [() => new Response("no", { status: 404 }), 502, "image host answered 404"],
      [
        () => new Response(null, { status: 302, headers: { Location: "https://example.com/" } }),
        502,
        "image host answered 302",
      ],
      [
        () => new Response("<html>", { headers: { "Content-Type": "text/html" } }),
        502,
        "not an image",
      ],
      [
        () =>
          new Response(new Uint8Array(9 * 1024 * 1024), {
            headers: { "Content-Type": "image/png" },
          }),
        502,
        "larger than 8 MB",
      ],
    ];
    for (const [r, status, message] of fails) {
      reply = r;
      const err = await c.get("https://images.craigslist.org/x.jpg").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ImageError);
      expect((err as ImageError).status).toBe(status);
      expect((err as ImageError).message).toContain(message);
    }
    const refused = await c.get("https://example.com/x.jpg").catch((e: unknown) => e);
    expect((refused as ImageError).status).toBe(400);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a network error is a 502 too", async () => {
    const c = createImageCache({
      dir,
      fetch: (async () => {
        throw new Error("connection reset");
      }) as unknown as typeof fetch,
    });
    const err = await c.get("https://images.craigslist.org/x.jpg").catch((e: unknown) => e);
    expect((err as ImageError).status).toBe(502);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("pre-warming fetches what's missing, one at a time, and ignores failures", async () => {
    const c = cache();
    await c.get("https://images.craigslist.org/have.jpg");
    calls = [];
    const r = await c.prewarm([
      "https://images.craigslist.org/have.jpg",
      "https://images.craigslist.org/new.jpg",
      "https://example.com/refused.jpg",
      null,
    ]);
    expect(r).toEqual({ fetched: 1, cached: 1, failed: 1 });
    expect(calls).toEqual(["https://images.craigslist.org/new.jpg"]);
  });
});

describe("pruning", () => {
  let db: Database;
  let me: number;
  let dir: string;
  const NOW = new Date("2026-12-17T12:00:00Z");
  const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

  beforeEach(() => {
    ({ db, owner: me } = testDb());
    dir = makeTempDir("prune");
  });

  function listing(image: string): number {
    return upsertListing(
      db,
      {
        source: "craigslist",
        sourceListingId: image,
        url: `https://example.test/${image}`,
        title: image,
        imageUrl: `https://images.craigslist.org/${image}.jpg`,
        location: null,
        condition: "used",
        seller: null,
        mpn: null,
        category: null,
        rawJson: null,
      },
      T0,
    );
  }
  function file(name: string, ageDays: number): string {
    const p = join(dir, name);
    writeFileSync(p, "x");
    utimesSync(p, daysAgo(ageDays), daysAgo(ageDays));
    return p;
  }
  const keyFile = (image: string, ageDays: number) =>
    file(`${imageCacheKey(`https://images.craigslist.org/${image}.jpg`)}.jpg`, ageDays);

  test("the reference scenario: three removed", async () => {
    const kept = listing("kept");
    setMark(db, me, kept, { verdict: "saved", by: "user", at: T0 });
    listing("recent");
    listing("old");
    const a = keyFile("kept", 400);
    const b = keyFile("recent", 2);
    const c = keyFile("old", 45);
    const d = keyFile("deleted-listing", 1);
    const e = file(`${"f".repeat(64)}.jpg.part`, 1);
    const f = file("notes.txt", 500);
    const removed = await createImageCache({ dir }).prune(db, { days: 30, now: NOW });
    expect(removed).toBe(3);
    expect([a, b, c, d, e, f].map(existsSync)).toEqual([true, true, false, false, false, true]);
  });

  test("feedback, notes, comparisons and want matches keep a photo too", async () => {
    const ids = ["fb", "note", "cmp", "want"].map(listing);
    const [fb, note, cmp, want] = ids as [number, number, number, number];
    db.run(
      "INSERT INTO feedback (user_id, listing_id, author, vote, created_at, updated_at) VALUES (?, ?, 'user', 1, ?, ?)",
      [me, fb, T0, T0],
    );
    db.run(
      "INSERT INTO notes (user_id, listing_id, author, body, created_at) VALUES (?, ?, 'user', 'x', ?)",
      [me, note, T0],
    );
    db.run("INSERT INTO comparisons (id, user_id, name, created_at) VALUES (1, ?, 'c', ?)", [
      me,
      T0,
    ]);
    db.run("INSERT INTO comparison_items (comparison_id, listing_id) VALUES (1, ?)", [cmp]);
    db.run(
      "INSERT INTO changes (user_id, listing_id, kind, created_at) VALUES (?, ?, 'want_match', ?)",
      [me, want, T0],
    );
    const files = ["fb", "note", "cmp", "want"].map((i) => keyFile(i, 90));
    expect(await createImageCache({ dir }).prune(db, { days: 30, now: NOW })).toBe(0);
    expect(files.every(existsSync)).toBe(true);
  });

  test("a listing's other photos count as its own", async () => {
    const id = listing("main");
    db.run("INSERT INTO listing_details (listing_id, photos_json, fetched_at) VALUES (?, ?, ?)", [
      id,
      JSON.stringify(["https://images.craigslist.org/second.jpg"]),
      T0,
    ]);
    const second = keyFile("second", 1);
    expect(await createImageCache({ dir }).prune(db, { days: 30, now: NOW })).toBe(0);
    expect(existsSync(second)).toBe(true);
  });
});
