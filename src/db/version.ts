// SPDX-License-Identifier: AGPL-3.0-or-later
// A number that changes whenever something ranked results are worked out from is written, so a kept
// answer is never older than the data (design §11). The database counts the writes itself, with
// temporary triggers on this connection, so no code that writes has to remember to say so.
import type { Database } from "bun:sqlite";

/** What results don't depend on. A table that isn't here counts, a new one too. */
export const NOT_IN_RESULTS: ReadonlySet<string> = new Set([
  "activity",
  "agent_state",
  "api_tokens",
  "catalog_samples",
  "changes",
  "comparison_items",
  "comparisons",
  "invites",
  "oauth_clients",
  "oauth_codes",
  "oauth_grants",
  "password_resets",
  "schema_version",
  "sessions",
  "source_health",
  "source_reference",
  "source_requests",
]);
/** Columns that are only about use: reading results writes them. */
const USE_ONLY: ReadonlySet<string> = new Set(["last_used_at", "last_login_at"]);

const counting = new WeakSet<Database>();

function startCounting(db: Database): void {
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .filter((t) => !NOT_IN_RESULTS.has(t.name));
  db.transaction(() => {
    db.run("CREATE TEMP TABLE results_version (n INTEGER NOT NULL)");
    db.run("INSERT INTO results_version VALUES (0)");
    for (const { name } of tables) {
      const columns = db
        .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
        .all(name)
        .filter((c) => !USE_ONLY.has(c.name));
      const events = ["INSERT", "DELETE", `UPDATE OF ${columns.map((c) => c.name).join(", ")}`];
      for (const [i, event] of events.entries())
        db.run(
          `CREATE TEMP TRIGGER results_${name}_${i} AFTER ${event} ON main.${name}
           BEGIN UPDATE results_version SET n = n + 1; END`,
        );
    }
  })();
}

/**
 * The version of what results are worked out from, or null inside a transaction: undone, its writes
 * would leave a number that's used again for other data. Another program's writes count too.
 */
export function resultsVersion(db: Database): string | null {
  if (db.inTransaction) return null;
  if (!counting.has(db)) {
    startCounting(db);
    counting.add(db);
  }
  const mine = db.query<{ n: number }, []>("SELECT n FROM results_version").get()?.n;
  const others = db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
  return `${mine}.${others}`;
}
