// SPDX-License-Identifier: AGPL-3.0-or-later
// Where a tool call's time goes (design §9.1), for the log: each part's own time, without the parts
// inside it. Code marks its parts with `part`; outside a measured call that costs nothing.
import { AsyncLocalStorage } from "node:async_hooks";

/** `waiting`: for a marketplace, or for a run's turn. */
export type Part = "database" | "comparables" | "scoring" | "serializing" | "waiting";

export type Parts = Partial<Record<Part, number>>;

interface Call {
  parts: Parts;
  /** Every part's time so far. */
  counted: number;
}

const calls = new AsyncLocalStorage<Call | null>();

/** Run `work`, counting its time as `name`'s: a promise's until it settles. */
export function part<T>(name: Part, work: () => T): T {
  const call = calls.getStore();
  if (!call) return work();
  const start = performance.now();
  const before = call.counted;
  const done = () => {
    const own = Math.max(0, performance.now() - start - (call.counted - before));
    call.parts[name] = (call.parts[name] ?? 0) + own;
    call.counted += own;
  };
  let out: T;
  try {
    out = work();
  } catch (err) {
    done();
    throw err;
  }
  if (out instanceof Promise) return out.finally(done) as T;
  done();
  return out;
}

/** The same function, counted as `name`'s time. */
export const timed =
  <A extends unknown[], R>(name: Part, fn: (...args: A) => R) =>
  (...args: A): R =>
    part(name, () => fn(...args));

export interface Measured {
  /** Whole milliseconds, like the parts. */
  ms: number;
  parts: Record<Part | "other", number>;
}

/** Run `work` as one measured call; `report` gets its times when it's done, failed or not. */
export async function measure<T>(
  work: () => Promise<T>,
  report: (m: Measured) => void,
): Promise<T> {
  const call: Call = { parts: {}, counted: 0 };
  const start = performance.now();
  try {
    return await calls.run(call, work);
  } finally {
    const ms = performance.now() - start;
    const of = (p: Part) => Math.round(call.parts[p] ?? 0);
    report({
      ms: Math.round(ms),
      parts: {
        database: of("database"),
        comparables: of("comparables"),
        scoring: of("scoring"),
        serializing: of("serializing"),
        waiting: of("waiting"),
        other: Math.max(0, Math.round(ms - call.counted)),
      },
    });
  }
}

/** Start something the call doesn't wait for: its time isn't the call's. */
export const unmeasured = <T>(work: () => T): T => calls.run(null, work);
