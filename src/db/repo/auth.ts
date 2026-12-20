// SPDX-License-Identifier: AGPL-3.0-or-later
// Accounts (design §4.2, §4.5): passwords, sessions, personal access tokens, invites and password
// resets. Every secret is stored only as its SHA-256 hash; passwords as argon2id hashes.
import type { Database } from "bun:sqlite";
import type { Role, UserRow } from "./users.ts";

const USER_COLUMNS = "id, username, display_name, role, status, created_at, last_login_at";

/** SYSTEM QUERY (the owner's user list, and sign-in by name). */
export function listUsers(db: Database): UserRow[] {
  return db.query<UserRow, []>(`SELECT ${USER_COLUMNS} FROM users ORDER BY id`).all();
}

export function getUserByUsername(db: Database, username: string): UserRow | null {
  return db
    .query<UserRow, [string]>(`SELECT ${USER_COLUMNS} FROM users WHERE username = ?`)
    .get(username);
}

export function getPasswordHash(db: Database, userId: number): string | null {
  return (
    db
      .query<{ h: string | null }, [number]>("SELECT password_hash AS h FROM users WHERE id = ?")
      .get(userId)?.h ?? null
  );
}

/** Sign-in is set up once the owner has a password (design §4.1). */
export function ownerHasPassword(db: Database): boolean {
  return !!db
    .query<{ h: string | null }, []>(
      "SELECT password_hash AS h FROM users WHERE role = 'owner' AND password_hash IS NOT NULL",
    )
    .get();
}

export function setPasswordHash(db: Database, userId: number, hash: string): void {
  db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hash, userId]);
}

export function setUserNames(
  db: Database,
  userId: number,
  names: { username?: string; displayName?: string },
): void {
  if (names.username !== undefined)
    db.run("UPDATE users SET username = ? WHERE id = ?", [names.username, userId]);
  if (names.displayName !== undefined)
    db.run("UPDATE users SET display_name = ? WHERE id = ?", [names.displayName, userId]);
}

export function setLastLogin(db: Database, userId: number, at: string): void {
  db.run("UPDATE users SET last_login_at = ? WHERE id = ?", [at, userId]);
}

export function setUserStatus(db: Database, userId: number, status: "active" | "disabled"): void {
  db.run("UPDATE users SET status = ? WHERE id = ?", [status, userId]);
}

export function insertMember(
  db: Database,
  u: { username: string; displayName: string; passwordHash: string; role: Role; at: string },
): number {
  const row = db
    .query<{ id: number }, [string, string, string, string, string]>(
      `INSERT INTO users (username, display_name, password_hash, role, created_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(u.username, u.displayName, u.passwordHash, u.role, u.at);
  if (!row) throw new Error("insert into users returned no id");
  db.run("INSERT INTO user_settings (user_id, updated_at) VALUES (?, ?)", [row.id, u.at]);
  return row.id;
}

// -------------------------------------------------------------------------------------- sessions

export interface SessionRow {
  id: number;
  user_id: number;
  expires_at: string;
  last_seen_at: string | null;
}

export function insertSession(
  db: Database,
  s: { userId: number; tokenHash: string; at: string; expiresAt: string },
): number {
  const row = db
    .query<{ id: number }, [number, string, string, string, string]>(
      `INSERT INTO sessions (user_id, token_hash, created_at, expires_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(s.userId, s.tokenHash, s.at, s.expiresAt, s.at);
  if (!row) throw new Error("insert into sessions returned no id");
  return row.id;
}

export function sessionByHash(db: Database, tokenHash: string): SessionRow | null {
  return db
    .query<SessionRow, [string]>(
      "SELECT id, user_id, expires_at, last_seen_at FROM sessions WHERE token_hash = ?",
    )
    .get(tokenHash);
}

export function touchSession(db: Database, id: number, at: string, expiresAt: string): void {
  db.run("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?", [at, expiresAt, id]);
}

export function deleteSession(db: Database, id: number): void {
  db.run("DELETE FROM sessions WHERE id = ?", [id]);
}

/** Sign a user out everywhere, or everywhere but one session. */
export function deleteSessionsOf(db: Database, userId: number, exceptId?: number): number {
  return db.run("DELETE FROM sessions WHERE user_id = ? AND id <> ?", [userId, exceptId ?? -1])
    .changes;
}

export function countSessions(db: Database, userId: number, now: string): number {
  return (
    db
      .query<{ n: number }, [number, string]>(
        "SELECT count(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?",
      )
      .get(userId, now)?.n ?? 0
  );
}

/** SYSTEM QUERY: expired sessions of everyone. */
export function deleteExpiredSessions(db: Database, now: string): number {
  return db.run("DELETE FROM sessions WHERE expires_at <= ?", [now]).changes;
}

// ----------------------------------------------------------------------- personal access tokens

export interface ApiTokenRow {
  id: number;
  user_id: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const TOKEN_COLUMNS = "id, user_id, name, created_at, last_used_at, revoked_at";

export function insertApiToken(
  db: Database,
  t: { userId: number; name: string; tokenHash: string; at: string },
): number {
  const row = db
    .query<{ id: number }, [number, string, string, string]>(
      "INSERT INTO api_tokens (user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?) RETURNING id",
    )
    .get(t.userId, t.name, t.tokenHash, t.at);
  if (!row) throw new Error("insert into api_tokens returned no id");
  return row.id;
}

export function apiTokenByHash(db: Database, tokenHash: string): ApiTokenRow | null {
  return db
    .query<ApiTokenRow, [string]>(`SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE token_hash = ?`)
    .get(tokenHash);
}

export function touchApiToken(db: Database, id: number, at: string): void {
  db.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", [at, id]);
}

export function listApiTokens(db: Database, userId: number): ApiTokenRow[] {
  return db
    .query<ApiTokenRow, [number]>(
      `SELECT ${TOKEN_COLUMNS} FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY id`,
    )
    .all(userId);
}

export function revokeApiToken(db: Database, userId: number, id: number, at: string): boolean {
  return (
    db.run(
      "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      [at, id, userId],
    ).changes > 0
  );
}

export function revokeApiTokensOf(db: Database, userId: number, at: string): number {
  return db.run("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", [
    at,
    userId,
  ]).changes;
}

// --------------------------------------------------------------------------------------- invites

export interface InviteRow {
  id: number;
  role: Role;
  created_by: number;
  expires_at: string;
  used_by: number | null;
  used_at: string | null;
  revoked_at: string | null;
}

const INVITE_COLUMNS = "id, role, created_by, expires_at, used_by, used_at, revoked_at";

export function insertInvite(
  db: Database,
  i: { tokenHash: string; createdBy: number; expiresAt: string },
): number {
  const row = db
    .query<{ id: number }, [string, number, string]>(
      "INSERT INTO invites (token_hash, role, created_by, expires_at) VALUES (?, 'member', ?, ?) RETURNING id",
    )
    .get(i.tokenHash, i.createdBy, i.expiresAt);
  if (!row) throw new Error("insert into invites returned no id");
  return row.id;
}

export function inviteByHash(db: Database, tokenHash: string): InviteRow | null {
  return db
    .query<InviteRow, [string]>(`SELECT ${INVITE_COLUMNS} FROM invites WHERE token_hash = ?`)
    .get(tokenHash);
}

/** SYSTEM QUERY (owner only): every invite, newest first. */
export function listInvites(db: Database): InviteRow[] {
  return db.query<InviteRow, []>(`SELECT ${INVITE_COLUMNS} FROM invites ORDER BY id DESC`).all();
}

export function useInvite(db: Database, id: number, userId: number, at: string): boolean {
  return (
    db.run(
      "UPDATE invites SET used_by = ?, used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
      [userId, at, id],
    ).changes > 0
  );
}

export function revokeInvite(db: Database, id: number, at: string): boolean {
  return (
    db.run(
      "UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
      [at, id],
    ).changes > 0
  );
}

// ------------------------------------------------------------------------------- password resets

export interface ResetRow {
  id: number;
  user_id: number;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

export function insertReset(
  db: Database,
  r: { tokenHash: string; userId: number; createdBy: number; at: string; expiresAt: string },
): number {
  // A new link replaces any earlier one.
  db.run(
    "UPDATE password_resets SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
    [r.at, r.userId],
  );
  const row = db
    .query<{ id: number }, [string, number, number, string, string]>(
      `INSERT INTO password_resets (token_hash, user_id, created_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(r.tokenHash, r.userId, r.createdBy, r.at, r.expiresAt);
  if (!row) throw new Error("insert into password_resets returned no id");
  return row.id;
}

export function resetByHash(db: Database, tokenHash: string): ResetRow | null {
  return db
    .query<ResetRow, [string]>(
      "SELECT id, user_id, expires_at, used_at, revoked_at FROM password_resets WHERE token_hash = ?",
    )
    .get(tokenHash);
}

export function useReset(db: Database, id: number, at: string): boolean {
  return (
    db.run(
      "UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL",
      [at, id],
    ).changes > 0
  );
}

export function revokeResetsOf(db: Database, userId: number, at: string): void {
  db.run(
    "UPDATE password_resets SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
    [at, userId],
  );
}
