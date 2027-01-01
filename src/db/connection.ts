// SPDX-License-Identifier: AGPL-3.0-or-later
// The single write connection (design §4): WAL mode, foreign keys on. Its queries count as a
// measured call's database time (timing.ts).
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { part } from "./timing.ts";

const TIMED = ["all", "get", "run", "values"] as const;
type Run = (...args: unknown[]) => unknown;

class TimedDatabase extends Database {
  #timed = new WeakSet<object>();

  override query<R, P extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) {
    // The same statement each time the same query is asked for.
    const s = super.query<R, P>(sql);
    if (!this.#timed.has(s)) {
      this.#timed.add(s);
      const methods = s as unknown as Record<(typeof TIMED)[number], Run>;
      for (const m of TIMED) {
        const run = methods[m];
        methods[m] = (...args) => part("database", () => run.apply(s, args));
      }
    }
    return s;
  }

  override run<P extends SQLQueryBindings[]>(sql: string, ...bindings: P[]) {
    return part("database", () => super.run(sql, ...bindings));
  }
}

export function openDatabase(file: string): Database {
  const db = new TimedDatabase(file, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  // Nothing is written outside the home folder: temporary tables and sorts stay in memory.
  db.run("PRAGMA temp_store = MEMORY");
  return db;
}
