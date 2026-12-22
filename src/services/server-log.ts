// SPDX-License-Identifier: AGPL-3.0-or-later
// The server log for the owner's Admin page: the end of logs/dealscope.log, one entry per line,
// optionally only warnings and worse, or lines holding some text. Read-only; nothing is kept.

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

export interface LogLine {
  at: string;
  level: LogLevel;
  /** The message and its fields, as written. */
  text: string;
}

/** Enough for a few thousand lines; the file itself is rotated at 5 MB. */
const TAIL_BYTES = 1024 * 1024;

/** One line as the logger writes it: `<time> <LEVEL> <message> <fields as JSON>`. */
export function parseLogLine(line: string): LogLine {
  const m = /^(\S+) (DEBUG|INFO|WARN|ERROR) (.*)$/.exec(line);
  if (!m) return { at: "", level: "info", text: line };
  return { at: m[1] ?? "", level: (m[2] ?? "INFO").toLowerCase() as LogLevel, text: m[3] ?? "" };
}

export async function readServerLog(
  file: string | undefined,
  opts: { limit?: number; level?: LogLevel; q?: string } = {},
): Promise<{ lines: LogLine[]; more: boolean }> {
  if (!file) return { lines: [], more: false };
  const f = Bun.file(file);
  if (!(await f.exists())) return { lines: [], more: false };
  const start = Math.max(0, f.size - TAIL_BYTES);
  let raw = (await f.slice(start).text()).split("\n");
  // Reading from the middle of the file: its first line is a partial one.
  if (start > 0) raw = raw.slice(1);
  const min = LEVELS.indexOf(opts.level ?? "debug");
  const q = opts.q?.trim().toLowerCase();
  const lines = raw
    .filter((l) => l.trim())
    .map(parseLogLine)
    .filter((l) => LEVELS.indexOf(l.level) >= min)
    .filter((l) => !q || l.text.toLowerCase().includes(q));
  const limit = opts.limit ?? 200;
  return { lines: lines.slice(-limit), more: lines.length > limit || start > 0 };
}
