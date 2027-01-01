// SPDX-License-Identifier: AGPL-3.0-or-later
// Where a call's time goes (design §9.1): each part's own time, and a log line with no inputs in it.
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import { type Measured, measure, part, unmeasured } from "../src/db/timing.ts";
import { OPS } from "../src/ops/registry.ts";
import { opsWorld } from "./helpers/ops.ts";

const spin = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function measured(work: () => Promise<unknown>): Promise<Measured> {
  let m: Measured | undefined;
  await measure(work, (x) => {
    m = x;
  }).catch(() => {});
  if (!m) throw new Error("nothing reported");
  return m;
}

describe("measure", () => {
  test("a part's time leaves out the parts inside it, and the rest is other", async () => {
    const m = await measured(async () => {
      part("scoring", () => {
        spin(20);
        part("database", () => spin(30));
      });
      spin(10);
    });
    expect(m.parts.scoring).toBeGreaterThanOrEqual(19);
    expect(m.parts.scoring).toBeLessThan(30);
    expect(m.parts.database).toBeGreaterThanOrEqual(29);
    expect(m.parts.other).toBeGreaterThanOrEqual(9);
    const sum = Object.values(m.parts).reduce((a, b) => a + b, 0);
    expect(Math.abs(sum - m.ms)).toBeLessThanOrEqual(3);
  });

  test("waiting is until the promise settles, without the work done meanwhile", async () => {
    const m = await measured(() =>
      part("waiting", async () => {
        await sleep(30);
        part("database", () => spin(20));
      }),
    );
    expect(m.parts.waiting).toBeGreaterThanOrEqual(25);
    expect(m.parts.database).toBeGreaterThanOrEqual(19);
    expect(m.parts.waiting).toBeLessThan(m.ms - 15);
  });

  test("a failed call is reported, and what it starts without waiting isn't its time", async () => {
    const m = await measured(async () => {
      unmeasured(() => part("database", () => spin(15)));
      throw new Error("no");
    });
    expect(m.parts.database).toBe(0);
    expect(m.parts.other).toBeGreaterThanOrEqual(14);
  });
});

test("each MCP call is reported with its times and size, never its words", async () => {
  const w = opsWorld();
  const calls: [string, object][] = [];
  const app = createApp({
    version: "test",
    commit: "c",
    sourceUrl: "https://example.org/src",
    trustedHosts: ["127.0.0.1"],
    api: { ops: OPS, env: w.env, caller: () => w.owner },
    mcp: {
      ops: OPS,
      env: w.env,
      version: "test",
      caller: () => w.owner,
      onCall: (tool, m) => calls.push([tool, m]),
    },
  });
  const call = (name: string, args: object) =>
    app.request("http://127.0.0.1:8780/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1:8780",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
  await call("searches", { action: "create", query: "secret words" });
  await call("get_results", { searchId: 1 });
  await call("get_results", { searchId: 999 });
  await call("searches", { action: "secret words" });
  await call("secret words", {});
  expect(calls.map((c) => c[0])).toEqual([
    "searches create",
    "get_results",
    "get_results",
    "searches",
  ]);
  expect(calls[1]?.[1]).toMatchObject({ failed: false });
  expect(calls[1]?.[1]).toHaveProperty("parts.database");
  expect(calls[2]?.[1]).toMatchObject({ failed: true });
  expect(JSON.stringify(calls)).not.toContain("secret");
});
