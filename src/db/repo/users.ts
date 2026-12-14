// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Database } from "bun:sqlite";

export type Role = "owner" | "member";

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  status: "active" | "disabled";
  created_at: string;
  last_login_at: string | null;
}

export function countUsers(db: Database): number {
  return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM users").get()?.n ?? 0;
}

export function findOwner(db: Database): UserRow | null {
  return db
    .query<UserRow, []>(
      "SELECT id, username, display_name, role, status, created_at, last_login_at FROM users WHERE role = 'owner'",
    )
    .get();
}

export function insertUser(
  db: Database,
  user: { username: string; displayName: string; role: Role; createdAt: string },
): number {
  const row = db
    .query<{ id: number }, [string, string, string, string]>(
      "INSERT INTO users (username, display_name, role, created_at) VALUES (?, ?, ?, ?) RETURNING id",
    )
    .get(user.username, user.displayName, user.role, user.createdAt);
  if (!row) throw new Error("insert into users returned no id");
  return row.id;
}

export function insertUserSettings(db: Database, userId: number, updatedAt: string): void {
  db.run("INSERT INTO user_settings (user_id, updated_at) VALUES (?, ?)", [userId, updatedAt]);
}

export function getUser(db: Database, id: number): UserRow | null {
  return db
    .query<UserRow, [number]>(
      "SELECT id, username, display_name, role, status, created_at, last_login_at FROM users WHERE id = ?",
    )
    .get(id);
}
