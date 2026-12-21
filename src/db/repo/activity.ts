// SPDX-License-Identifier: AGPL-3.0-or-later
// The activity log (design §5, §9): every write, by you or by your assistant for you, with what undo needs.
// Personal: every call takes the user. Undo marks a row undone and adds a row of its own; history
// is never deleted.
import type { Database } from "bun:sqlite";
import type { Actor } from "./searches.ts";

export interface ActivityRow {
  id: number;
  userId: number;
  actor: Actor;
  via: string | null;
  op: string;
  target: string | null;
  before: unknown;
  after: unknown;
  undoneAt: string | null;
  createdAt: string;
}

type Raw = Omit<ActivityRow, "before" | "after"> & { before: string | null; after: string | null };

const COLUMNS = `id, user_id AS userId, actor, via, op, target, before_json AS before,
  after_json AS after, undone_at AS undoneAt, created_at AS createdAt`;

const parse = (r: Raw): ActivityRow => ({
  ...r,
  before: r.before === null ? null : (JSON.parse(r.before) as unknown),
  after: r.after === null ? null : (JSON.parse(r.after) as unknown),
});

const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

export function insertActivity(
  db: Database,
  a: Omit<ActivityRow, "id" | "undoneAt" | "createdAt">,
  at: string,
): number {
  const row = db
    .query<{ id: number }, (string | number | null)[]>(
      `INSERT INTO activity (user_id, actor, via, op, target, before_json, after_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(a.userId, a.actor, a.via, a.op, a.target, json(a.before), json(a.after), at);
  if (!row) throw new Error("insert into activity returned no id");
  return row.id;
}

export function getActivity(db: Database, userId: number, id: number): ActivityRow | null {
  const r = db
    .query<Raw, [number, number]>(`SELECT ${COLUMNS} FROM activity WHERE id = ? AND user_id = ?`)
    .get(id, userId);
  return r ? parse(r) : null;
}

/** Newest first. */
export function listActivity(
  db: Database,
  userId: number,
  opts: { actor?: Actor; op?: string } = {},
): ActivityRow[] {
  const where = ["user_id = ?"];
  const params: (string | number)[] = [userId];
  if (opts.actor) {
    where.push("actor = ?");
    params.push(opts.actor);
  }
  if (opts.op) {
    where.push("op = ?");
    params.push(opts.op);
  }
  return db
    .query<Raw, (string | number)[]>(
      `SELECT ${COLUMNS} FROM activity WHERE ${where.join(" AND ")} ORDER BY id DESC`,
    )
    .all(...params)
    .map(parse);
}

/** Later writes by this user to the same target that still stand: they'd be clobbered by undo. */
export function laterOnTarget(
  db: Database,
  userId: number,
  id: number,
  target: string,
): ActivityRow[] {
  return db
    .query<Raw, [number, number, string]>(
      `SELECT ${COLUMNS} FROM activity
       WHERE user_id = ? AND id > ? AND target = ? AND undone_at IS NULL AND op <> 'undo'
       ORDER BY id`,
    )
    .all(userId, id, target)
    .map(parse);
}

export function markUndone(db: Database, userId: number, id: number, at: string): boolean {
  return (
    db.run("UPDATE activity SET undone_at = ? WHERE id = ? AND user_id = ? AND undone_at IS NULL", [
      at,
      id,
      userId,
    ]).changes > 0
  );
}
