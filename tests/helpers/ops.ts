// SPDX-License-Identifier: AGPL-3.0-or-later
// Calling operations in tests: a migrated database with the owner and a friend, fake sources, a
// config held in memory, and a frozen clock.
import type { Database } from "bun:sqlite";
import { type Caller, callOp } from "../../src/ops/op.ts";
import { getOp } from "../../src/ops/registry.ts";
import {
  createEnv,
  type Env,
  type InstanceStore,
  memoryInstanceStore,
} from "../../src/services/env.ts";
import type { Source } from "../../src/sources/types.ts";
import { T0, testDb } from "./db.ts";
import { type FakeSource, fakeDeps, fakeSource } from "./fake-source.ts";

export interface OpsWorld {
  db: Database;
  env: Env;
  /** The config in memory: update it to change owner settings, quotas and budgets. */
  instance: InstanceStore;
  owner: Caller;
  friend: Caller;
  /** The owner's own assistant. */
  ownerAgent: Caller;
  friendAgent: Caller;
  craigslist: FakeSource;
  facebook: FakeSource;
  /** Call an operation by name; resolves to its output or rejects with an OpError. */
  call<T = unknown>(name: string, caller: Caller, input?: unknown): Promise<T>;
}

export function opsWorld(opts: { sources?: Source<unknown>[]; now?: string } = {}): OpsWorld {
  const { db, owner, friend } = testDb();
  const craigslist = fakeSource("craigslist");
  const facebook = fakeSource("facebook");
  const sources = opts.sources ?? [facebook, craigslist];
  const deps = fakeDeps(db, [craigslist]);
  const instance = memoryInstanceStore({});
  const env = createEnv({
    db,
    instance,
    secrets: {},
    sources,
    contextFor: deps.contextFor,
    now: () => new Date(opts.now ?? T0),
  });
  const as = (userId: number, role: "owner" | "member", actor: "user" | "agent"): Caller => ({
    userId,
    role,
    actor,
    via: actor === "agent" ? "test-token" : "session",
  });
  return {
    db,
    env,
    instance,
    owner: as(owner, "owner", "user"),
    friend: as(friend, "member", "user"),
    ownerAgent: as(owner, "owner", "agent"),
    friendAgent: as(friend, "member", "agent"),
    craigslist,
    facebook,
    call<T>(name: string, caller: Caller, input: unknown = {}) {
      const def = getOp(name);
      if (!def) throw new Error(`no operation ${name}`);
      return callOp(def, caller, input, env) as Promise<T>;
    },
  };
}

/** The error a call rejects with (status and message), or null if it succeeded. */
export async function refusal(
  p: Promise<unknown>,
): Promise<{ status: number; message: string } | null> {
  try {
    await p;
    return null;
  } catch (err) {
    const e = err as { status?: number; message: string };
    return { status: e.status ?? 0, message: e.message };
  }
}
