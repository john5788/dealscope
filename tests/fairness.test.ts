// SPDX-License-Identifier: AGPL-3.0-or-later
// Fairness and budget (design §12, §16): round-robin queueing across users; the shared request
// budget (counted per person, scheduled runs wait, runs you ask for skip the source and say so);
// quotas for members; daily backups kept to 7.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addRequest } from "../src/db/repo/usage.ts";
import { backupDatabase } from "../src/services/housekeeping.ts";
import { createRunQueue, type RunJob } from "../src/services/queue.ts";
import type { RunResult } from "../src/services/runs.ts";
import { createScheduler } from "../src/services/scheduler.ts";
import { actingFor, budgetState, meterRequest } from "../src/services/usage.ts";
import { SourceBudgetExhausted } from "../src/sources/types.ts";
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
