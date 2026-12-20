// SPDX-License-Identifier: AGPL-3.0-or-later
// The run queue (design §12). Every run goes through it, whether the scheduler, the UI or Claude
// asked for it:
//   - at most one run per search at a time: asking for a search that's already queued or running
//     joins that run instead of starting another
//   - at most 2 runs at once overall, to stay polite
//   - runs someone is waiting for (UI, Claude) start before scheduled ones; a scheduled run that
//     someone asks for while it waits moves up and takes their trigger
// Fairness between users and the shared request budget come with remote access (milestone 11).
import type { RunTrigger } from "../db/repo/runs.ts";
import type { RunResult } from "./runs.ts";

export const MAX_CONCURRENT_RUNS = 2;

export interface RunJob {
  userId: number;
  searchId: number;
  trigger: RunTrigger;
}

export interface RunQueue {
  /** Queue a run and wait for its result. */
  run(job: RunJob): Promise<RunResult>;
  /** Whether this search has a run waiting or running. */
  busy(searchId: number): boolean;
  /** Runs not started yet; scheduled ones only, or all. */
  waiting(which?: "schedule" | "all"): number;
  running(): number;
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
  let idleWaiters: (() => void)[] = [];
  let closed = false;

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
      const next = manual.shift() ?? scheduled.shift();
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

  return {
    run(job) {
      if (closed)
        return Promise.reject(new Error("Dealscope is stopping; the run wasn't started."));
      const running = active.get(job.searchId);
      if (running) return running.promise;
      const queued = waitingFor(job.searchId);
      if (queued) {
        // Someone is now waiting for a scheduled run: it moves up and becomes theirs.
        if (job.trigger !== "schedule" && queued.job.trigger === "schedule") {
          scheduled.splice(scheduled.indexOf(queued), 1);
          queued.job = { ...queued.job, trigger: job.trigger };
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
      (job.trigger === "schedule" ? scheduled : manual).push(entry);
      pump();
      return promise;
    },
    busy: (searchId) => active.has(searchId) || waitingFor(searchId) !== undefined,
    waiting: (which = "all") => scheduled.length + (which === "all" ? manual.length : 0),
    running: () => active.size,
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
}
