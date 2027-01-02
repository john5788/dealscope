// SPDX-License-Identifier: AGPL-3.0-or-later
// Fairness and budget (design §12, §16): round-robin queueing across users; the shared request
// budget (counted per person, scheduled runs wait, runs you ask for skip the source and say so);
// quotas for members; daily backups kept to 7.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addRequest } from "../src/db/repo/usage.ts";
import { createEnv, memoryInstanceStore } from "../src/services/env.ts";
import { backupDatabase } from "../src/services/housekeeping.ts";
import { createRunQueue, type RunJob } from "../src/services/queue.ts";
import type { RunResult } from "../src/services/runs.ts";
import { createScheduler, usableSources } from "../src/services/scheduler.ts";
import { actingFor, budgetState, meterRequest, siteUsedUpUntil } from "../src/services/usage.ts";
import { ebay, resetEbayTokenCache } from "../src/sources/ebay.ts";
import { type Source, SourceBudgetExhausted } from "../src/sources/types.ts";
import { T0 } from "./helpers/db.ts";
import { item, page } from "./helpers/fake-source.ts";
import { opsWorld, refusal } from "./helpers/ops.ts";
import { makeTempDir } from "./helpers/tmp.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the fair queue", () => {
  test("runs are taken round-robin by user, not first come first served", async () => {
    const started: RunJob[] = [];
    const finish: (() => void)[] = [];
    const q = createRunQueue(
      (job) =>
        new Promise<RunResult>((resolve) => {
          started.push(job);
          finish.push(() => resolve({ runId: job.searchId } as RunResult));
        }),
      { concurrency: 1 },
    );
    // User 1 queues five searches before user 2 and user 3 queue one each.
    for (const id of [1, 2, 3, 4, 5]) void q.run({ userId: 1, searchId: id, trigger: "schedule" });
    void q.run({ userId: 2, searchId: 20, trigger: "schedule" });
    void q.run({ userId: 3, searchId: 30, trigger: "schedule" });
    while (q.running() || q.waiting()) {
      finish.shift()?.();
      await tick();
    }
    expect(started.map((j) => j.searchId)).toEqual([1, 20, 30, 2, 3, 4, 5]);
  });
});

describe("the shared request budget", () => {
  test("requests count for whoever they're for, and stop when it's used up", () => {
    const w = opsWorld();
    const limits = { hourly: 3, daily: 100 };
    const now = new Date(T0);
    actingFor(7, () => {
      meterRequest(w.db, "facebook", limits, now);
      meterRequest(w.db, "facebook", limits, now);
    });
    meterRequest(w.db, "facebook", limits, now);
    expect(() => meterRequest(w.db, "facebook", limits, now)).toThrow(SourceBudgetExhausted);
    const b = budgetState(w.db, "facebook", limits, now);
    expect(b).toMatchObject({ exhausted: "hourly", hourly: { used: 3, limit: 3 } });
    expect(b.resetsAt).toBe("2026-12-13T11:00:00.000Z");
    const rows = w.db
      .query("SELECT user_id AS u, requests AS n FROM source_requests ORDER BY user_id")
      .all();
    expect(rows).toEqual([
      { u: 0, n: 1 },
      { u: 7, n: 2 },
    ]);
    // The next hour has room again; 0 means no limit.
    expect(
      budgetState(w.db, "facebook", limits, new Date("2026-12-13T11:00:00Z")).exhausted,
    ).toBeNull();
    expect(budgetState(w.db, "facebook", { hourly: 0, daily: 0 }, now).exhausted).toBeNull();
  });

  test("the hourly budget is the last 60 minutes, and says when it has room again", () => {
    const w = opsWorld();
    const limits = { hourly: 4, daily: 0 };
    const at = (t: string) => new Date(`2026-12-13T${t}:00.000Z`);
    for (const t of ["09:40", "09:50", "09:55", "10:02"])
      meterRequest(w.db, "facebook", limits, at(t));
    // The clock hour changed, the last 60 minutes didn't.
    expect(budgetState(w.db, "facebook", limits, at("10:03"))).toMatchObject({
      hourly: { used: 4, limit: 4 },
      exhausted: "hourly",
      resetsAt: "2026-12-13T10:40:00.000Z",
    });
    expect(() => meterRequest(w.db, "facebook", limits, at("10:39"))).toThrow("has room again at");
    meterRequest(w.db, "facebook", limits, at("10:40"));
    const lowered = budgetState(w.db, "facebook", { hourly: 2, daily: 0 }, at("10:41"));
    expect(lowered.resetsAt).toBe("2026-12-13T11:02:00.000Z");
  });

  test("the day is the site's own where it has one: eBay's starts at midnight Pacific", () => {
    const w = opsWorld();
    const limits = { hourly: 0, daily: 3, dayZone: "America/Los_Angeles" };
    addRequest(w.db, "ebay", 1, "2026-12-28T07:30:00Z");
    addRequest(w.db, "ebay", 1, "2026-12-28T09:00:00Z");
    addRequest(w.db, "ebay", 1, "2026-12-28T23:00:00Z");
    const at = (iso: string) => budgetState(w.db, "ebay", limits, new Date(iso));
    // Midnight UTC doesn't start a new one; 08:00 UTC does (07:00 in summer).
    expect(at("2026-12-29T06:18:00Z").daily.used).toBe(2);
    expect(at("2026-12-29T08:00:00Z").daily.used).toBe(0);
    addRequest(w.db, "ebay", 1, "2026-12-29T01:00:00Z");
    expect(at("2026-12-29T06:18:00Z")).toMatchObject({
      exhausted: "daily",
      siteLimit: false,
      resetsAt: "2026-12-29T08:00:00.000Z",
    });
    // Other sites' days are UTC's.
    const utc = budgetState(
      w.db,
      "ebay",
      { hourly: 0, daily: 3 },
      new Date("2026-12-29T06:18:00Z"),
    );
    expect(utc.daily.used).toBe(1);
    addRequest(w.db, "ebay", 1, "2027-07-01T06:30:00Z");
    expect(at("2027-07-01T06:59:00Z").daily.used).toBe(1);
    expect(at("2027-07-01T07:00:00Z").daily.used).toBe(0);
  });

  test("a site's own used-up limit stops it like the budget, until it resets", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    const s = await w.call<{ id: number }>("create_search", w.owner, { query: "garmin fenix" });
    const until = new Date(Date.parse(T0) + 3 * 3600_000).toISOString();
    siteUsedUpUntil(w.db, "facebook", until, new Date(T0));
    const limits = { hourly: 100, daily: 100 };
    expect(() => meterRequest(w.db, "facebook", limits, new Date(T0))).toThrow(
      SourceBudgetExhausted,
    );
    const r = await w.call<{ sources: { status: string; error?: string }[] }>(
      "run_search",
      w.owner,
      { searchId: s.id },
    );
    expect(w.facebook.queries).toHaveLength(0);
    expect(r.sources[0]?.status).toBe("skipped");
    expect(r.sources[0]?.error).toMatch(/its own daily request limit is used up; it resets at/);
    const u = await w.call<{ budgets: { exhausted: string; siteLimit: boolean }[] }>(
      "get_usage",
      w.owner,
    );
    expect(u.budgets[0]).toMatchObject({ exhausted: "daily", siteLimit: true, resetsAt: until });
    expect(budgetState(w.db, "facebook", limits, new Date(until)).exhausted).toBeNull();
  });

  test("once eBay says its limit is used up, nothing asks it again until the reset", async () => {
    const { db } = opsWorld();
    const until = new Date(Date.now() + 2 * 3600_000).toISOString();
    const asked: string[] = [];
    const logged: string[] = [];
    const start = () =>
      createEnv({
        db,
        instance: memoryInstanceStore({}),
        secrets: { ebayClientId: "App-PRD-1", ebayClientSecret: "s" },
        sources: [ebay as Source<unknown>],
        log: { warn: (msg) => logged.push(msg) },
      });
    const search = (env: ReturnType<typeof start>) =>
      ebay.search(
        {
          text: "lamp",
          condition: "any",
          location: null,
          limit: 50,
          settings: ebay.settings.parse({}),
        },
        env.contextFor("ebay"),
      );
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      asked.push(new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "");
      if (url.includes("/oauth2/token"))
        return Response.json({ access_token: "t", expires_in: 7200 });
      if (url.includes("/rate_limit/")) {
        const rates = [{ limit: 5000, remaining: 0, reset: until }];
        return Response.json({ rateLimits: [{ resources: [{ name: "buy.browse", rates }] }] });
      }
      return new Response("{}", { status: 429 });
    }) as unknown as typeof fetch;
    resetEbayTokenCache();
    try {
      const env = start();
      expect(usableSources(env)).toEqual(["ebay"]);
      expect(await search(env).catch((err) => err)).toBeInstanceOf(SourceBudgetExhausted);
      expect(asked).toEqual(["token", "search", "rate_limit"]);
      expect(env.budget("ebay")).toMatchObject({ siteLimit: true, resetsAt: until });
      expect(usableSources(env)).toEqual([]);
      expect(logged).toEqual(["ebay says its daily limit is used up"]);
      // Nor after a restart.
      for (const e of [env, start()])
        expect(await search(e).catch((err) => err)).toBeInstanceOf(SourceBudgetExhausted);
      expect(asked).toHaveLength(3);
    } finally {
      globalThis.fetch = real;
      resetEbayTokenCache();
    }
  });

  test("scheduled runs wait; a run you ask for skips the source and says so", async () => {
    const w = opsWorld({ sources: [] });
    w.env.sources = [w.facebook];
    w.instance.update({ sources: { facebook: { hourly_requests: 5 } } });
    const s = await w.call<{ id: number }>("create_search", w.owner, {
      query: "garmin fenix",
      scheduleMinutes: 60,
    });
    for (let i = 0; i < 5; i++) addRequest(w.db, "facebook", 0, T0);
    const scheduler = createScheduler(w.env);
    const tickResult = scheduler.tick();
    expect(tickResult.queued).toEqual([]);
    expect(tickResult.skipped).toMatch(/no source/);

    w.facebook.script = [page(item("a", 100))];
    const r = await w.call<{
      status: string;
      sources: { source: string; status: string; error?: string }[];
    }>("run_search", w.owner, { searchId: s.id });
    expect(w.facebook.queries).toHaveLength(0);
    expect(r.sources[0]).toMatchObject({ source: "facebook", status: "skipped" });
    expect(r.sources[0]?.error).toMatch(/request budget .* used up/);
  });

  test("the owner sees usage per person and the budgets", async () => {
    const w = opsWorld();
    addRequest(w.db, "ebay", w.friend.userId, T0);
    const u = await w.call<{
      people: { username: string; requests24h: Record<string, number> }[];
      budgets: { source: string }[];
    }>("get_usage", w.owner);
    expect(u.people.find((p) => p.username === "friend")?.requests24h).toEqual({ ebay: 1 });
    expect(u.budgets.map((b) => b.source).sort()).toEqual(["craigslist", "facebook"]);
    expect(await refusal(w.call("get_usage", w.friend))).toMatchObject({ status: 403 });
  });
});

describe("quotas (design §4.5)", () => {
  test("members are held to them when creating and rescheduling; the owner isn't", async () => {
    const w = opsWorld();
    w.instance.update({
      quotas: { saved_searches: 1, wants: 1, scratch_searches: 1, min_schedule_hours: 2 },
    });
    await w.call("create_search", w.friend, { query: "one" });
    expect(await refusal(w.call("create_search", w.friend, { query: "two" }))).toMatchObject({
      status: 409,
      message: expect.stringContaining("at most 1 saved searches"),
    });
    const scratch = await w.call<{ id: number }>("create_search", w.friendAgent, {
      query: "explore",
      kind: "scratch",
    });
    expect(
      await refusal(w.call("update_search", w.friend, { searchId: scratch.id, promote: true })),
    ).toMatchObject({ status: 409 });
    expect(
      await refusal(w.call("create_search", w.friendAgent, { query: "more", kind: "scratch" })),
    ).toMatchObject({ status: 409 });
    await w.call("create_want", w.friend, { spec: "acme zap" });
    expect(await refusal(w.call("create_want", w.friend, { spec: "acme zip" }))).toMatchObject({
      status: 409,
    });
    expect(
      await refusal(w.call("create_search", w.owner, { query: "x", scheduleMinutes: 15 })),
    ).toBeNull();
    const fast = await refusal(w.call("update_settings", w.friend, { defaultScheduleMinutes: 60 }));
    expect(fast).toMatchObject({ status: 400, message: expect.stringContaining("every 2 h") });
    for (let i = 0; i < 3; i++) await w.call("create_search", w.owner, { query: `owner ${i}` });
  });
});

describe("backups (design §4.3)", () => {
  test("one a day, the last 7 kept, migration backups left alone", () => {
    const w = opsWorld();
    const dir = makeTempDir("backups");
    for (let d = 1; d <= 8; d++) {
      writeFileSync(join(dir, `dealscope-2026-12-0${d}.db`), "old");
    }
    writeFileSync(join(dir, "pre-migrate-v1-x.db"), "keep");
    const r = backupDatabase(w.db, dir, new Date("2026-12-20T03:00:00Z"));
    expect(r.file).toBe(join(dir, "dealscope-2026-12-20.db"));
    expect(existsSync(join(dir, "dealscope-2026-12-20.db"))).toBe(true);
    const files = readdirSync(dir).sort();
    expect(files.filter((f) => f.startsWith("dealscope-"))).toHaveLength(7);
    expect(files).toContain("pre-migrate-v1-x.db");
    expect(files).not.toContain("dealscope-2026-12-01.db");
    // Once a day: a second call the same day makes nothing.
    expect(backupDatabase(w.db, dir, new Date("2026-12-20T09:00:00Z")).file).toBeNull();
  });
});
