// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal logger: one line per event to stdout and to logs/dealscope.log, rotated by size at start.
import { appendFileSync, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 5;

/** dealscope.log -> dealscope.1.log -> … -> dealscope.<KEEP>.log, when the current file is too big. */
export function rotateLogs(logsDir: string, maxBytes = MAX_BYTES, keep = KEEP): void {
  const current = join(logsDir, "dealscope.log");
  if (!existsSync(current) || statSync(current).size < maxBytes) return;
  const oldest = join(logsDir, `dealscope.${keep}.log`);
  if (existsSync(oldest)) rmSync(oldest);
  for (let i = keep - 1; i >= 1; i--) {
    const from = join(logsDir, `dealscope.${i}.log`);
    if (existsSync(from)) renameSync(from, join(logsDir, `dealscope.${i + 1}.log`));
  }
  renameSync(current, join(logsDir, "dealscope.1.log"));
}

export function createLogger(
  opts: { logsDir?: string; stdout?: boolean; now?: () => Date } = {},
): Logger {
  const file = opts.logsDir ? join(opts.logsDir, "dealscope.log") : undefined;
  const now = opts.now ?? (() => new Date());
  const write = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    const extra = fields && Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : "";
    // One entry, one line: a message with line breaks (a schema mismatch lists what differs) would
    // leave lines with no time or level, which the Admin page's log reader can't place or filter.
    const text = msg.replace(/\s*\r?\n\s*/g, " | ");
    const line = `${now().toISOString()} ${level.toUpperCase()} ${text}${extra}`;
    if (opts.stdout !== false)
      (level === "error" || level === "warn" ? console.error : console.log)(line);
    if (file) appendFileSync(file, `${line}\n`);
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
