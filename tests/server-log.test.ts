// SPDX-License-Identifier: AGPL-3.0-or-later
// The owner's log window: the end of logs/dealscope.log, filtered by level or text.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createLogger } from "../src/log.ts";
import { parseLogLine, readServerLog } from "../src/services/server-log.ts";
import { opsWorld, refusal } from "./helpers/ops.ts";
import { makeTempDir } from "./helpers/tmp.ts";

function logWith(lines: [level: "debug" | "info" | "warn" | "error", msg: string][]): string {
  const dir = makeTempDir("log");
  let t = Date.parse("2026-12-22T10:00:00Z");
  const now = () => {
    t += 1000;
    return new Date(t);
  };
  const log = createLogger({ logsDir: dir, stdout: false, now });
  for (const [level, msg] of lines) log[level](msg, level === "warn" ? { code: 1 } : {});
  return join(dir, "dealscope.log");
}

describe("reading the server log", () => {
  test("lines as the logger writes them, oldest first", async () => {
    const file = logWith([
      ["info", "starting"],
      ["warn", "facebook failed a test"],
      ["error", "operation run_search failed"],
    ]);
    const r = await readServerLog(file);
    expect(r).toEqual({
      lines: [
        { at: "2026-12-22T10:00:01.000Z", level: "info", text: "starting" },
        {
          at: "2026-12-22T10:00:02.000Z",
          level: "warn",
          text: 'facebook failed a test {"code":1}',
        },
        { at: "2026-12-22T10:00:03.000Z", level: "error", text: "operation run_search failed" },
      ],
      more: false,
    });
  });

  test("by level and worse, by text, and only the last few", async () => {
    const file = logWith([
      ["debug", "noise"],
      ["info", "starting"],
      ["warn", "facebook failed a test"],
      ["warn", "craigslist failed in a run"],
      ["error", "operation run_search failed"],
    ]);
    const levels = async (o: Parameters<typeof readServerLog>[1]) =>
      (await readServerLog(file, o)).lines.map((l) => l.text.split(" ")[0]);
    expect(await levels({ level: "warn" })).toEqual(["facebook", "craigslist", "operation"]);
    expect(await levels({ level: "error" })).toEqual(["operation"]);
    expect(await levels({ q: "FACEBOOK" })).toEqual(["facebook"]);
    const last = await readServerLog(file, { limit: 2 });
    expect(last.lines.map((l) => l.text.split(" ")[0])).toEqual(["craigslist", "operation"]);
    expect(last.more).toBe(true);
  });

  test("a message with line breaks stays one entry, with its time and level", async () => {
    const file = logWith([
      [
        "error",
        "the database's schema doesn't match:\n  - table wants differs\n  - table searches differs",
      ],
    ]);
    const r = await readServerLog(file, { level: "error" });
    expect(r.lines).toEqual([
      {
        at: "2026-12-22T10:00:01.000Z",
        level: "error",
        text: "the database's schema doesn't match: | - table wants differs | - table searches differs",
      },
    ]);
  });

  test("no file yet, or no log at all, is an empty log", async () => {
    expect(await readServerLog(join(makeTempDir("log"), "dealscope.log"))).toEqual({
      lines: [],
      more: false,
    });
    expect(await readServerLog(undefined)).toEqual({ lines: [], more: false });
  });

  test("a line not in the logger's shape is kept as it is", () => {
    expect(parseLogLine("panic: something")).toEqual({
      at: "",
      level: "info",
      text: "panic: something",
    });
  });

  test("read_server_log is the owner's", async () => {
    const w = opsWorld();
    w.env.logFile = logWith([["warn", "facebook failed a test"]]);
    const r = await w.call<{ lines: { level: string }[] }>("read_server_log", w.owner, {
      level: "warn",
    });
    expect(r.lines.map((l) => l.level)).toEqual(["warn"]);
    expect(await refusal(w.call("read_server_log", w.friend))).toMatchObject({ status: 403 });
  });
});
