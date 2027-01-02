// SPDX-License-Identifier: AGPL-3.0-or-later
// The scheduler and the run queue (design §12, §16): a fake clock; jitter bounds; no overlapping
// runs per search; wants queue all their searches; gentle catch-up after downtime; source health
// backoff; scratch cleanup; and catalog lookups in the background.
import { describe, expect, test } from "bun:test";
import { lastSampleAt } from "../src/db/repo/catalog.ts";
import { recordSourceFailure } from "../src/db/repo/source-health.ts";
import { getReference } from "../src/db/repo/source-reference.ts";
import { addRequest, requestsInLastHour } from "../src/db/repo/usage.ts";
import {
  BACKOFF_MAX_MS,
  JITTER,
  jitterFactor,
  nextDue,
  sourceHold,
} from "../src/domain/schedule.ts";
import { createLookupQueue, LOOKUP_COOLDOWN_MS, LOOKUP_RETRY_MS } from "../src/services/lookups.ts";
import { createRunQueue, type RunJob } from "../src/services/queue.ts";
import type { RunResult } from "../src/services/runs.ts";
import {
  createScheduler,
  MAX_WAITING_SCHEDULED,
  type Scheduler,
} from "../src/services/scheduler.ts";
import type { SourceInfo } from "../src/services/settings.ts";
import type { EbaySource } from "../src/sources/ebay.ts";
import { T0 } from "./helpers/db.ts";
import { fakeSource, item, page } from "./helpers/fake-source.ts";
import { type OpsWorld, opsWorld } from "./helpers/ops.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const tick = () => new Promise((r) => setTimeout(r, 0));

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { opened, open };
}

interface World {
  w: OpsWorld;
  scheduler: Scheduler;
  advance(ms: number): void;
  at(): string;
}

function world(opts: { enabled?: () => boolean } = {}): World {
  const w = opsWorld({ sources: [] });
  w.env.sources = [w.facebook];
  let t = Date.parse(T0);
  w.env.now = () => new Date(t);
  return {
    w,
    scheduler: createScheduler(w.env, opts.enabled ? { enabled: opts.enabled } : {}),
    advance: (ms) => {
      t += ms;
    },
    at: () => new Date(t).toISOString(),
  };
}

async function saved(w: OpsWorld, query: string, scheduleMinutes?: number): Promise<number> {
  const s = await w.call<{ id: number }>("create_search", w.owner, {
    query,
    ...(scheduleMinutes ? { scheduleMinutes } : {}),
  });
  return s.id;
}

async function runs(w: OpsWorld, searchId: number) {
  return (
    await w.call<{ items: { id: number; trigger: string; sourceResults: unknown[] }[] }>(
      "list_runs",
      w.owner,
      { searchId },
    )
  ).items;
}

describe("schedules", () => {
  test("jitter stays within ±10% and is fixed for each search and run", () => {
    const factors = Array.from({ length: 2000 }, (_, i) => jitterFactor(`search:${i}:7`));
    expect(Math.min(...factors)).toBeGreaterThanOrEqual(-JITTER);
    expect(Math.max(...factors)).toBeLessThanOrEqual(JITTER);
    // Spread over the whole range, not bunched.
    expect(Math.min(...factors)).toBeLessThan(-0.09);
    expect(Math.max(...factors)).toBeGreaterThan(0.09);
    expect(jitterFactor("search:3:7")).toBe(jitterFactor("search:3:7"));
    const due = nextDue(T0, 360, "search:3:7").getTime() - Date.parse(T0);
    expect(due).toBeGreaterThanOrEqual(360 * MIN * 0.9);
    expect(due).toBeLessThanOrEqual(360 * MIN * 1.1);
    expect(nextDue(null, 360, "x").getTime()).toBe(0);
  });

  test("a failing source is skipped by scheduled runs for a while, doubling; blocked until a test", () => {
    const now = new Date(T0);
    const at = (msAgo: number) => new Date(now.getTime() - msAgo).toISOString();
    expect(sourceHold(null, now)).toBeNull();
    expect(
      sourceHold({ status: "ok", last_error_at: null, consecutive_failures: 0 }, now),
    ).toBeNull();
    const one = sourceHold(
      { status: "degraded", last_error_at: at(10 * MIN), consecutive_failures: 1 },
      now,
    );
    expect(one?.until).toBe(new Date(now.getTime() + 50 * MIN).toISOString());
    const three = sourceHold(
      { status: "degraded", last_error_at: at(0), consecutive_failures: 3 },
      now,
    );
    expect(three?.until).toBe(new Date(now.getTime() + 4 * HOUR).toISOString());
    const many = sourceHold(
      { status: "degraded", last_error_at: at(0), consecutive_failures: 12 },
      now,
    );
    expect(many?.until).toBe(new Date(now.getTime() + BACKOFF_MAX_MS).toISOString());
    expect(
      sourceHold({ status: "degraded", last_error_at: at(2 * HOUR), consecutive_failures: 1 }, now),
    ).toBeNull();
    const blocked = sourceHold(
      { status: "blocked", last_error_at: at(30 * DAY), consecutive_failures: 3 },
      now,
    );
    expect(blocked).toMatchObject({ until: null });
  });
});

test("requests in the last hour are the last 60 minutes', whatever the clock hour", () => {
  const { db } = opsWorld();
  const day = "2026-12-13T";
  const send = (time: string, n: number) => {
    for (let i = 0; i < n; i++) addRequest(db, "facebook", 1, `${day}${time}:00.000Z`);
  };
  const at = (time: string) =>
    requestsInLastHour(db, "facebook", new Date(`${day}${time}:00.000Z`));
  send("09:10", 2);
  send("09:53", 15);
  expect(at("09:53")).toBe(17);
  expect(at("10:09")).toBe(17);
  expect(at("10:28")).toBe(15);
  send("10:28", 5);
  expect(at("10:52")).toBe(20);
  expect(at("10:53")).toBe(5);
  expect(requestsInLastHour(db, "ebay", new Date(`${day}10:53:00.000Z`))).toBe(0);
  expect(at("11:28")).toBe(0);
});

test("with no times kept yet, each hour's requests count as sent as late as they can have been", () => {
  const { db } = opsWorld();
  const time = (t: string) => `2026-12-13T${t}:00.000Z`;
  const at = (t: string) => requestsInLastHour(db, "facebook", new Date(time(t)));
  for (let i = 0; i < 8; i++) addRequest(db, "facebook", 1, time("09:30"));
  addRequest(db, "facebook", 1, time("10:05"));
  db.run("DELETE FROM source_reference"); // as an older version left it
  expect(at("10:20")).toBe(9);
  // The next one counts once, beside them, and the times are kept from then on.
  addRequest(db, "facebook", 1, time("10:40"));
  expect(at("10:58")).toBe(10);
  expect(at("11:00")).toBe(2);
  expect(at("11:39")).toBe(2);
  expect(at("11:40")).toBe(0);
});

test("the times kept are one a minute, and none from before the clock was set back", () => {
  const { db } = opsWorld();
  const start = Date.parse("2026-12-13T09:00:00.000Z");
  for (let s = 0; s < 7200; s += 10)
    addRequest(db, "ebay", 1, new Date(start + s * 1000).toISOString());
  const kept = getReference(db, "ebay", "recent_requests")?.value as unknown[];
  expect(kept.length).toBeLessThanOrEqual(61);
  expect(requestsInLastHour(db, "ebay", new Date(start + 7190_000))).toBeGreaterThanOrEqual(360);
  expect(requestsInLastHour(db, "ebay", new Date(start + 7190_000))).toBeLessThanOrEqual(366);
  expect(requestsInLastHour(db, "ebay", new Date(start - 86_400_000))).toBe(0);
});

describe("the run queue", () => {
  function queue() {
    const started: RunJob[] = [];
    const finish = new Map<number, () => void>();
    const q = createRunQueue(
      (job) =>
        new Promise<RunResult>((resolve) => {
          started.push(job);
          finish.set(job.searchId, () => resolve({ runId: job.searchId * 100 } as RunResult));
        }),
    );
    const done = async (searchId: number) => {
      finish.get(searchId)?.();
      await tick();
    };
    return { q, started, done };
  }

  test("at most 2 at once; people waiting go before the schedule; one run per search", async () => {
    const { q, started, done } = queue();
    const s1 = q.run({ userId: 1, searchId: 1, trigger: "schedule" });
    void q.run({ userId: 1, searchId: 2, trigger: "schedule" });
    void q.run({ userId: 1, searchId: 3, trigger: "schedule" });
    void q.run({ userId: 2, searchId: 4, trigger: "ui" });
    expect(started.map((j) => j.searchId)).toEqual([1, 2]);
    expect(q.waiting()).toBe(2);
    expect(q.waiting("schedule")).toBe(1);
    expect(q.busy(3)).toBe(true);
    expect(q.busy(9)).toBe(false);

    // Asking for a search that's running joins that run.
    const joined = q.run({ userId: 1, searchId: 1, trigger: "agent" });
    expect(joined).toBe(s1);

    await done(1);
    expect(started.map((j) => j.searchId)).toEqual([1, 2, 4]);
    expect((await joined).runId).toBe(100);
    await done(2);
    expect(started.map((j) => j.searchId)).toEqual([1, 2, 4, 3]);
    await done(3);
    await done(4);
    await q.idle();
    expect(q.running()).toBe(0);
  });

  test("a waiting scheduled run someone asks for moves up and takes their trigger", async () => {
    const { q, started, done } = queue();
    void q.run({ userId: 1, searchId: 1, trigger: "ui" });
    void q.run({ userId: 1, searchId: 2, trigger: "ui" });
    const scheduled = q.run({ userId: 1, searchId: 3, trigger: "schedule" });
    void q.run({ userId: 1, searchId: 4, trigger: "ui" });
    const mine = q.run({ userId: 1, searchId: 3, trigger: "agent" });
    expect(mine).toBe(scheduled);
    await done(1);
    expect(started.at(-1)).toEqual({ userId: 1, searchId: 4, trigger: "ui" });
    await done(2);
    expect(started.at(-1)).toEqual({ userId: 1, searchId: 3, trigger: "agent" });
  });

  test("closing refuses what's waiting and lets running runs finish", async () => {
    const { q, done } = queue();
    const running = q.run({ userId: 1, searchId: 1, trigger: "ui" });
    void q.run({ userId: 1, searchId: 2, trigger: "ui" });
    const waiting = q.run({ userId: 1, searchId: 3, trigger: "schedule" });
    q.close();
    expect(waiting).rejects.toThrow(/stopping/);
    expect(q.run({ userId: 1, searchId: 4, trigger: "ui" })).rejects.toThrow(/stopping/);
    await done(1);
    expect((await running).runId).toBe(100);
  });
});

describe("the scheduler", () => {
  test("a due search runs as scheduled, never twice at once, and again about an interval later", async () => {
    const { w, scheduler, advance } = world();
    const id = await saved(w, "garmin fenix", 60);
    await saved(w, "not scheduled");
    const g = gate();
    w.facebook.script = [() => g.opened.then(() => page(item("a", 100)))];

    expect(scheduler.tick().queued.map((q) => q.id)).toEqual([id]);
    // Still running: not queued again.
    expect(scheduler.tick().queued).toEqual([]);
    g.open();
    await w.env.queue.idle();
    expect((await runs(w, id)).map((r) => r.trigger)).toEqual(["schedule"]);

    advance(54 * MIN);
    expect(scheduler.tick().queued).toEqual([]);
    advance(13 * MIN);
    expect(scheduler.tick().queued.map((q) => q.id)).toEqual([id]);
    await w.env.queue.idle();
    expect((await runs(w, id)).length).toBe(2);
  });

  test("off by default: nothing has a next run, and settings say so", async () => {
    const { w } = world();
    expect(w.env.scheduling()).toBe(false);
    await saved(w, "garmin fenix", 360);
    const list = await w.call<{ items: { nextRunAt: string | null }[] }>("list_searches", w.owner);
    expect(list.items[0]?.nextRunAt).toBeNull();
    const want = await w.call<{ want: { nextRunAt: string | null } }>("create_want", w.owner, {
      spec: "acme zap",
      scheduleMinutes: 120,
    });
    expect(want.want.nextRunAt).toBeNull();
    const settings = await w.call<{ schedulerEnabled: boolean }>("get_settings", w.owner);
    expect(settings.schedulerEnabled).toBe(false);
  });

  test("the next run is shown on the search and the want", async () => {
    const { w, scheduler } = world();
    w.env.scheduling = () => true;
    const id = await saved(w, "garmin fenix", 360);
    const list = async () =>
      (
        await w.call<{ items: { id: number; nextRunAt: string | null }[] }>(
          "list_searches",
          w.owner,
        )
      ).items;
    // Never run: due since it was created.
    expect((await list()).find((s) => s.id === id)?.nextRunAt).toBe(T0);
    scheduler.tick();
    await w.env.queue.idle();
    const next = Date.parse((await list()).find((s) => s.id === id)?.nextRunAt ?? "");
    expect(next - Date.parse(T0)).toBeGreaterThanOrEqual(324 * MIN);
    expect(next - Date.parse(T0)).toBeLessThanOrEqual(396 * MIN);
    await saved(w, "manual only");
    expect((await list()).find((s) => s.id !== id)?.nextRunAt).toBeNull();

    const want = await w.call<{ want: { id: number; nextRunAt: string | null } }>(
      "create_want",
      w.owner,
      { spec: "acme zap", scheduleMinutes: 120 },
    );
    expect(want.want.nextRunAt).toBe(T0);
  });

  test("a want queues all its searches; paused wants, archived and scratch searches don't run", async () => {
    const { w, scheduler } = world();
    const c = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      spec: "acme zap",
      scheduleMinutes: 120,
    });
    await w.call("update_want", w.owner, { wantId: c.want.id, queries: ["acme zap", "zap 4"] });
    const paused = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      spec: "other thing",
      scheduleMinutes: 120,
    });
    await w.call("update_want", w.owner, { wantId: paused.want.id, status: "paused" });
    await w.call("create_search", w.owner, {
      query: "scratchy",
      kind: "scratch",
      scheduleMinutes: 60,
    });
    const archived = await saved(w, "old", 60);
    await w.call("update_search", w.owner, { searchId: archived, archived: true });

    const r = scheduler.tick();
    expect(r.queued).toHaveLength(1);
    expect(r.queued[0]).toMatchObject({ kind: "want", id: c.want.id });
    expect(r.queued[0]?.searchIds).toHaveLength(2);
    await w.env.queue.idle();
    for (const searchId of r.queued[0]?.searchIds ?? []) {
      expect((await runs(w, searchId)).map((x) => x.trigger)).toEqual(["schedule"]);
    }
    expect(scheduler.tick().queued).toEqual([]);
  });

  test("runs are spread out for a site that refuses requests when they come too fast", async () => {
    const { w, scheduler, advance, at } = world();
    w.facebook.pace = { perHour: 16, perRun: () => 4 };
    const c = await w.call<{ want: { id: number } }>("create_want", w.owner, {
      spec: "acme zap",
      scheduleMinutes: 120,
    });
    const queries = ["zap a", "zap b", "zap c", "zap d", "zap e", "zap f"];
    await w.call("update_want", w.owner, { wantId: c.want.id, queries });
    // What each run sends the site is counted as its requests are.
    const ran: string[] = [];
    const pass = async () => {
      const r = scheduler.tick();
      await w.env.queue.idle();
      const ids = r.queued.flatMap((q) => q.searchIds);
      for (const _ of ids) for (let i = 0; i < 4; i++) addRequest(w.db, "facebook", 1, at());
      ran.push(...ids.map(String));
      return ids.length;
    };
    // Four of the want's six searches, then no more until the hour has moved on.
    expect(await pass()).toBe(4);
    advance(10 * MIN);
    expect(await pass()).toBe(0);
    for (let i = 0; i < 9; i++) {
      advance(10 * MIN);
      await pass();
    }
    // The other two ran then, and none ran twice before it was due.
    expect(ran).toHaveLength(6);
    expect(new Set(ran).size).toBe(6);
  });

  test("catching up after downtime never bursts: a few at a time, most overdue first", async () => {
    const { w, scheduler } = world();
    const ids: number[] = [];
    for (const q of ["a", "b", "c", "d", "e", "f"]) ids.push(await saved(w, `thing ${q}`, 60));
    const g = gate();
    w.facebook.script = ids.map(() => () => g.opened.then(() => page()));

    // 2 start at once and 2 wait; the rest stay due for later ticks.
    const first = scheduler.tick();
    expect(first.queued.map((q) => q.id)).toEqual(ids.slice(0, 4));
    expect(first.deferred).toBe(2);
    expect(w.env.queue.running()).toBe(2);
    expect(w.env.queue.waiting("schedule")).toBe(MAX_WAITING_SCHEDULED);
    expect(scheduler.tick().queued).toEqual([]);

    g.open();
    await w.env.queue.idle();
    expect(scheduler.tick().queued.map((q) => q.id)).toEqual(ids.slice(4));
  });

  test("asking for a search while its scheduled run is going returns that run", async () => {
    const { w, scheduler } = world();
    const id = await saved(w, "garmin fenix", 60);
    const g = gate();
    w.facebook.script = [() => g.opened.then(() => page(item("a", 100)))];
    scheduler.tick();
    const manual = w.call<{ runId: number }>("run_search", w.owner, { searchId: id });
    g.open();
    const r = await manual;
    const all = await runs(w, id);
    expect(all).toHaveLength(1);
    expect(r.runId).toBe(all[0]?.id ?? -1);
  });

  test("runs leave out a failing source until its pause ends, asked for or not", async () => {
    const { w, scheduler, at, advance } = world();
    const offerup = fakeSource("offerup");
    w.env.sources = [w.facebook, offerup];
    const id = await saved(w, "garmin fenix", 60);
    recordSourceFailure(w.db, "offerup", { blocked: false, message: "HTTP 500" }, at());

    const sources = await w.call<{ sources: SourceInfo[] }>("list_sources", w.owner);
    expect(sources.sources.find((s) => s.name === "offerup")?.health?.paused?.until).toBe(
      new Date(Date.parse(T0) + HOUR).toISOString(),
    );

    scheduler.tick();
    await w.env.queue.idle();
    expect(offerup.queries).toHaveLength(0);
    expect(w.facebook.queries).toHaveLength(1);
    const [run] = await runs(w, id);
    expect(run?.sourceResults).toContainEqual(
      expect.objectContaining({ source: "offerup", status: "skipped", complete: false }),
    );
    // Asking by hand skips it too, while it's paused.
    await w.call<{ status: string }>("run_search", w.owner, { searchId: id });
    expect(offerup.queries).toHaveLength(0);
    advance(HOUR + 1000);
    const manual = await w.call<{ status: string }>("run_search", w.owner, { searchId: id });
    expect(manual.status).toBe("ok");
    expect(offerup.queries).toHaveLength(1);
  });

  test("nothing is queued while no source can be used", async () => {
    const { w, scheduler, at } = world();
    await saved(w, "garmin fenix", 60);
    for (let i = 0; i < 3; i++) {
      recordSourceFailure(w.db, "facebook", { blocked: true, message: "HTTP 403" }, at());
    }
    const r = scheduler.tick();
    expect(r.queued).toEqual([]);
    expect(r.skipped).toMatch(/no source/);
    expect(w.facebook.queries).toHaveLength(0);
  });

  test("turned off, it queues nothing", async () => {
    const { w, scheduler } = world({ enabled: () => false });
    await saved(w, "garmin fenix", 60);
    expect(scheduler.tick()).toMatchObject({ queued: [], skipped: expect.stringMatching(/off/) });
  });

  test("expired scratch searches are deleted; promoted ones stay", async () => {
    const { w, scheduler, advance } = world();
    const scratch = await w.call<{ id: number }>("create_search", w.ownerAgent, {
      query: "zap 4 explore",
      kind: "scratch",
    });
    const kept = await w.call<{ id: number }>("create_search", w.ownerAgent, {
      query: "zap 5 explore",
      kind: "scratch",
    });
    w.facebook.script = [page(item("z1", 50, "Acme Zap 4"))];
    await w.call("run_search", w.ownerAgent, { searchId: scratch.id });
    await w.call("update_search", w.owner, { searchId: kept.id, promote: true });

    expect(scheduler.maintenance().scratchDeleted).toBe(0);
    advance(8 * DAY);
    expect(scheduler.maintenance().scratchDeleted).toBe(1);
    const left = await w.call<{ items: { id: number }[] }>("list_searches", w.owner);
    expect(left.items.map((s) => s.id)).toEqual([kept.id]);
    const orphans = w.db.query("SELECT count(*) AS n FROM listings").get() as { n: number };
    expect(orphans.n).toBe(0);
  });
});

describe("catalog lookups in the background", () => {
  test("one at a time, never twice, and not again within a week", async () => {
    const { w, advance } = world();
    const done: string[] = [];
    const q = createLookupQueue({
      deps: () => ({ db: w.db, ebay: null, now: w.env.now }),
      now: w.env.now,
      gapMs: 0,
      onDone: (r) => done.push(r.query),
    });
    expect(q.request("Acme Zap")).toBe(true);
    expect(q.request("acme  ZAP")).toBe(false);
    expect(q.request("Garmin Fenix 9")).toBe(true);
    expect(q.request("  ")).toBe(false);
    await q.idle();
    expect(done).toEqual(["acme zap", "garmin fenix 9"]);
    expect(lastSampleAt(w.db, "acme zap")).not.toBeNull();
    expect(q.request("acme zap")).toBe(false);
    advance(LOOKUP_COOLDOWN_MS + MIN);
    expect(q.request("acme zap")).toBe(true);
    await q.idle();
  });

  test("a failed lookup waits an hour before another try", async () => {
    const { w, advance } = world();
    const errors: string[] = [];
    const ebay = {
      source: { catalogSample: () => Promise.reject(new Error("eBay is down")) },
      ctx: {},
    } as unknown as { source: EbaySource; ctx: never };
    const q = createLookupQueue({
      deps: () => ({ db: w.db, ebay, now: w.env.now }),
      now: w.env.now,
      gapMs: 0,
      onError: (p) => errors.push(p),
    });
    q.request("acme zap");
    await q.idle();
    expect(errors).toEqual(["acme zap"]);
    expect(q.request("acme zap")).toBe(false);
    advance(LOOKUP_RETRY_MS + MIN);
    expect(q.request("acme zap")).toBe(true);
    await q.idle();
  });

  test("daily maintenance samples eBay again for provisional products active wants name", async () => {
    const { w, scheduler } = world();
    const asked: string[] = [];
    w.env.lookups = {
      request: (p: string) => asked.push(p) > 0,
    } as unknown as typeof w.env.lookups;
    const p = await w.call<{ modelId: number }>("add_product", w.owner, {
      brand: "Acme",
      name: "Zap 4 drill",
      partNumber: "ZP-4000",
    });
    await w.call("create_want", w.owner, { productIds: [p.modelId] });
    // Creating the want asked once; maintenance asks again, daily, while it's provisional.
    expect(asked).toEqual(["Acme Zap 4 drill"]);
    asked.length = 0;
    expect(scheduler.maintenance().lookupsRequested).toBe(1);
    expect(asked).toEqual(["Acme Zap 4 drill"]);
  });

  test("a run that mostly matched no product queues a lookup for its words", async () => {
    const { w } = world();
    const q = createLookupQueue({
      deps: () => ({ db: w.db, ebay: null, now: w.env.now }),
      now: w.env.now,
      gapMs: 0,
    });
    w.env.lookups = q;
    const id = await saved(w, "acme zap");
    w.facebook.script = [
      page(...Array.from({ length: 10 }, (_, i) => item(`z${i}`, 100, `Acme Zap 4 #${i}`))),
    ];
    const r = await w.call<{ catalogLookup: string | null; catalogLookupQueued: boolean }>(
      "run_search",
      w.owner,
      { searchId: id },
    );
    expect(r).toMatchObject({ catalogLookup: "acme zap", catalogLookupQueued: true });
    await q.idle();
    expect(lastSampleAt(w.db, "acme zap")).not.toBeNull();
  });
});
