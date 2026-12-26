// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs of a search (design §5, §12). seq counts 1, 2, 3… per search; derived states use it, never time.
import type { Database } from "bun:sqlite";
import type { DerivedRun, RunStatus } from "../../domain/derive.ts";

export type RunTrigger = "schedule" | "ui" | "agent";

export class RunInProgressError extends Error {}

export interface RunRow extends DerivedRun {
  searchId: number;
  trigger: RunTrigger;
  startedAt: string;
  finishedAt: string | null;
  sourceResults: unknown[];
}

interface RawRunRow {
  id: number;
  search_id: number;
  seq: number;
  trigger: RunTrigger;
  started_at: string;
  finished_at: string | null;
  status: RunStatus;
  source_results_json: string | null;
}

function completeSourcesOf(results: unknown[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    if (r && typeof r === "object" && "complete" in r && r.complete === true && "source" in r) {
      out.push(String(r.source));
    }
  }
  return out;
}

function toRun(r: RawRunRow): RunRow {
  const parsed: unknown = r.source_results_json ? JSON.parse(r.source_results_json) : [];
  const sourceResults = Array.isArray(parsed) ? parsed : [];
  return {
    id: r.id,
    seq: r.seq,
    status: r.status,
    completeSources: completeSourcesOf(sourceResults),
    searchId: r.search_id,
    trigger: r.trigger,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    sourceResults,
  };
}

/** Create a run with the next seq. Refuses a second run of the same search at once. */
export function startRun(
  db: Database,
  searchId: number,
  trigger: RunTrigger,
  at: string,
): { id: number; seq: number } {
  return db.transaction(() => {
    const running = db
      .query<{ id: number }, [number]>(
        "SELECT id FROM runs WHERE search_id = ? AND status = 'running' LIMIT 1",
      )
      .get(searchId);
    if (running) throw new RunInProgressError(`search ${searchId} is already running`);
    const next =
      db
        .query<{ seq: number }, [number]>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM runs WHERE search_id = ?",
        )
        .get(searchId)?.seq ?? 1;
    const row = db
      .query<{ id: number }, [number, number, string, string]>(
        `INSERT INTO runs (search_id, seq, trigger, started_at, status)
         VALUES (?, ?, ?, ?, 'running') RETURNING id`,
      )
      .get(searchId, next, trigger, at);
    if (!row) throw new Error("insert into runs returned no id");
    return { id: row.id, seq: next };
  })();
}

export function finishRun(
  db: Database,
  runId: number,
  status: Exclude<RunStatus, "running">,
  sourceResults: unknown[],
  at: string,
): void {
  db.run("UPDATE runs SET status = ?, finished_at = ?, source_results_json = ? WHERE id = ?", [
    status,
    at,
    JSON.stringify(sourceResults),
    runId,
  ]);
}

/** A search's runs, by seq. The caller has already checked the search belongs to the user. */
export function listRuns(db: Database, searchId: number): RunRow[] {
  return db
    .query<RawRunRow, [number]>("SELECT * FROM runs WHERE search_id = ? ORDER BY seq")
    .all(searchId)
    .map(toRun);
}

export function getRun(db: Database, runId: number): RunRow | null {
  const r = db.query<RawRunRow, [number]>("SELECT * FROM runs WHERE id = ?").get(runId);
  return r ? toRun(r) : null;
}

/**
 * The newest run id ever handed out: availability checks record it to order themselves (design
 * §5.2). SQLite's AUTOINCREMENT counter, so deleting runs (a search going) never moves it back.
 */
export function newestRunId(db: Database): number | null {
  return (
    db
      .query<{ id: number | null }, []>("SELECT seq AS id FROM sqlite_sequence WHERE name = 'runs'")
      .get()?.id ?? null
  );
}

/**
 * SYSTEM QUERY: delete runs that finished before the cutoff, keeping each search's newest finished
 * one (its results are judged against it). Returns how many went.
 */
export function pruneRuns(db: Database, cutoff: string): number {
  return db.run(
    `DELETE FROM runs WHERE status <> 'running' AND COALESCE(finished_at, started_at) < ?
       AND id <> (SELECT MAX(r.id) FROM runs r
                  WHERE r.search_id = runs.search_id AND r.status IN ('ok', 'partial'))`,
    [cutoff],
  ).changes;
}

/** At startup: runs left 'running' by a crash or kill can never finish, so they failed. */
export function failInterruptedRuns(db: Database, at: string): number {
  return db.run(
    `UPDATE runs SET status = 'failed', finished_at = ?,
       source_results_json = COALESCE(source_results_json, '[]')
     WHERE status = 'running'`,
    [at],
  ).changes;
}
