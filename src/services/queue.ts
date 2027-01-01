// SPDX-License-Identifier: AGPL-3.0-or-later
// The run queue (design §12). Every run goes through it, whether the scheduler, the UI or an assistant
// asked for it:
//   - at most one run per search at a time: asking for a search that's already queued or running
//     joins that run instead of starting another
//   - at most 2 runs at once overall, to stay polite
//   - runs someone is waiting for (UI, assistant) start before scheduled ones and those find_deals
//     starts behind its answer; one of these that someone asks for while it waits moves up and takes
//     their trigger
//   - fair across users: within each of those two lanes, runs are taken round-robin by user (the
//     one served longest ago goes next), so one person's many searches can't starve the others
import type { RunTrigger } from "../db/repo/runs.ts";
import type { SourceName } from "../sources/types.ts";
import type { RunResult } from "./runs.ts";

export const MAX_CONCURRENT_RUNS = 2;

export interface RunJob {
  userId: number;
  searchId: number;
  trigger: RunTrigger;
  /** Nobody waits for it: it goes with the scheduled ones, whoever started it. */
  background?: boolean;
  /** Sites this run leaves out, because they've had their share of requests (pacing.ts). */
  skip?: readonly SourceName[];
}

export interface RunQueue {
  /** Queue a run and wait for its result. */
  run(job: RunJob): Promise<RunResult>;
  /** Whether this search has a run waiting or running. */
  busy(searchId: number): boolean;
  /** Runs not started yet; only those nobody waits for (scheduled, or behind an answer), or all. */
  waiting(which?: "schedule" | "all"): number;
  running(): number;
  /** Every run waiting or running. */
  jobs(): RunJob[];
  /** Whether it has stopped (close). */
  closed(): boolean;
  /** Resolves once nothing is waiting or running. */
  idle(): Promise<void>;
  /** Start nothing new; runs still waiting are refused. Running ones finish. */
  close(): void;
}

interface Entry {
  job: RunJob;
  promise: Promise<RunResult>;
  resolve(r: RunResult): void;
  reject(err: unknown): void;
}

export function createRunQueue(
  execute: (job: RunJob) => Promise<RunResult>,
  opts: { concurrency?: number } = {},
): RunQueue {
  const concurrency = opts.concurrency ?? MAX_CONCURRENT_RUNS;
  const manual: Entry[] = [];
  const scheduled: Entry[] = [];
  const active = new Map<number, Entry>();
  const lastServed = new Map<number, number>();
  let served = 0;
  let idleWaiters: (() => void)[] = [];

  /** The next run in a lane: the oldest one of the user served longest ago. */
  const takeFair = (lane: Entry[]): Entry | undefined => {
    let best = -1;
    let bestServed = Number.POSITIVE_INFINITY;
    for (let i = 0; i < lane.length; i++) {
      const s = lastServed.get((lane[i] as Entry).job.userId) ?? -1;
      if (s < bestServed) {
        best = i;
        bestServed = s;
      }
    }
    if (best < 0) return undefined;
    const [entry] = lane.splice(best, 1);
    if (entry) lastServed.set(entry.job.userId, ++served);
    return entry;
  };
  let closed = false;

  const waited = (job: RunJob) => job.trigger !== "schedule" && !job.background;
  const waitingFor = (searchId: number) =>
    manual.find((e) => e.job.searchId === searchId) ??
    scheduled.find((e) => e.job.searchId === searchId);

  const settle = () => {
    if (active.size || manual.length || scheduled.length) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  };

  const pump = () => {
    while (!closed && active.size < concurrency) {
      const next = takeFair(manual) ?? takeFair(scheduled);
      if (!next) break;
      active.set(next.job.searchId, next);
      execute(next.job)
        .then(next.resolve, next.reject)
        .finally(() => {
          active.delete(next.job.searchId);
          pump();
          settle();
        });
    }
  };

  const queue: RunQueue = {
    run(job) {
      if (closed)
        return Promise.reject(new Error("Dealscope is stopping; the run wasn't started."));
      const running = active.get(job.searchId);
      // Someone who asks gets every site, so a run without some isn't theirs to join.
      if (running?.job.skip?.length && waited(job))
        return running.promise.then(
          () => queue.run(job),
          () => queue.run(job),
        );
      if (running) return running.promise;
      const queued = waitingFor(job.searchId);
      if (queued) {
        // Someone is now waiting for a scheduled run: it moves up and becomes theirs.
        if (waited(job) && !waited(queued.job)) {
          scheduled.splice(scheduled.indexOf(queued), 1);
          queued.job = job;
          manual.push(queued);
          pump();
        }
        return queued.promise;
      }
      let resolve!: (r: RunResult) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<RunResult>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const entry: Entry = { job, promise, resolve, reject };
      (waited(job) ? manual : scheduled).push(entry);
      pump();
      return promise;
    },
    busy: (searchId) => active.has(searchId) || waitingFor(searchId) !== undefined,
    waiting: (which = "all") => scheduled.length + (which === "all" ? manual.length : 0),
    running: () => active.size,
    closed: () => closed,
    jobs: () => [...active.values(), ...manual, ...scheduled].map((e) => e.job),
    idle() {
      if (!active.size && !manual.length && !scheduled.length) return Promise.resolve();
      return new Promise((r) => idleWaiters.push(r));
    },
    close() {
      closed = true;
      const refused = [...manual.splice(0), ...scheduled.splice(0)];
      for (const e of refused)
        e.reject(new Error("Dealscope is stopping; the run wasn't started."));
      settle();
    },
  };
  return queue;
}
