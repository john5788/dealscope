// SPDX-License-Identifier: AGPL-3.0-or-later
// OAuth for /mcp (design §4.2): registered clients, one-use authorization codes, and grants (one
// per connected app) holding the current access and refresh token hashes.
import type { Database } from "bun:sqlite";

export interface OAuthClientRow {
  id: string;
  name: string;
  redirect_uris_json: string;
  created_at: string;
  last_used_at: string | null;
}

export function insertClient(
  db: Database,
  c: { id: string; name: string; redirectUris: string[]; at: string },
): void {
  db.run(
    "INSERT INTO oauth_clients (id, name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)",
    [c.id, c.name, JSON.stringify(c.redirectUris), c.at],
  );
}

export function getClient(db: Database, id: string): OAuthClientRow | null {
  return db.query<OAuthClientRow, [string]>("SELECT * FROM oauth_clients WHERE id = ?").get(id);
}

/** SYSTEM QUERY: clients registered long ago that never got a grant (registration is open). */
export function deleteUnusedClients(db: Database, before: string): number {
  return db.run(
    `DELETE FROM oauth_clients WHERE created_at < ?
       AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)`,
    [before],
  ).changes;
}

export interface CodeRow {
  code_hash: string;
  client_id: string;
  user_id: number;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  expires_at: string;
  used_at: string | null;
}

export function insertCode(db: Database, c: Omit<CodeRow, "used_at">): void {
  db.run(
    `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope,
       resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      c.code_hash,
      c.client_id,
      c.user_id,
      c.redirect_uri,
      c.code_challenge,
      c.scope,
      c.resource,
      c.expires_at,
    ],
  );
}

/** Take a code: it works once. */
export function takeCode(db: Database, codeHash: string, at: string): CodeRow | null {
  const row = db
    .query<CodeRow, [string]>("SELECT * FROM oauth_codes WHERE code_hash = ?")
    .get(codeHash);
  if (!row || row.used_at) return row;
  db.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?", [at, codeHash]);
  return row;
}

/** SYSTEM QUERY: codes past their expiry. */
export function deleteExpiredCodes(db: Database, now: string): number {
  return db.run("DELETE FROM oauth_codes WHERE expires_at <= ?", [now]).changes;
}

export interface GrantRow {
  id: number;
  user_id: number;
  client_id: string;
  scope: string;
  resource: string;
  access_expires_at: string;
  refresh_expires_at: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const GRANT_COLUMNS = `id, user_id, client_id, scope, resource, access_expires_at,
  refresh_expires_at, created_at, last_used_at, revoked_at`;

export function insertGrant(
  db: Database,
  g: {
    userId: number;
    clientId: string;
    scope: string;
    resource: string;
    accessHash: string;
    accessExpiresAt: string;
    refreshHash: string;
    refreshExpiresAt: string;
    at: string;
  },
): number {
  const row = db
    .query<{ id: number }, (string | number)[]>(
      `INSERT INTO oauth_grants (user_id, client_id, scope, resource, access_hash, access_expires_at,
         refresh_hash, refresh_expires_at, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(
      g.userId,
      g.clientId,
      g.scope,
      g.resource,
      g.accessHash,
      g.accessExpiresAt,
      g.refreshHash,
      g.refreshExpiresAt,
      g.at,
      g.at,
    );
  if (!row) throw new Error("insert into oauth_grants returned no id");
  return row.id;
}

export function grantByAccess(db: Database, accessHash: string): GrantRow | null {
  return db
    .query<GrantRow, [string]>(`SELECT ${GRANT_COLUMNS} FROM oauth_grants WHERE access_hash = ?`)
    .get(accessHash);
}

export function grantByRefresh(db: Database, refreshHash: string): GrantRow | null {
  return db
    .query<GrantRow, [string]>(`SELECT ${GRANT_COLUMNS} FROM oauth_grants WHERE refresh_hash = ?`)
    .get(refreshHash);
}

/** Rotate a grant's tokens (each refresh replaces both). */
export function rotateGrant(
  db: Database,
  id: number,
  t: {
    accessHash: string;
    accessExpiresAt: string;
    refreshHash: string;
    refreshExpiresAt: string;
    at: string;
  },
): void {
  db.run(
    `UPDATE oauth_grants SET access_hash = ?, access_expires_at = ?, refresh_hash = ?,
       refresh_expires_at = ?, last_used_at = ? WHERE id = ?`,
    [t.accessHash, t.accessExpiresAt, t.refreshHash, t.refreshExpiresAt, t.at, id],
  );
}

export function touchGrant(db: Database, id: number, at: string): void {
  db.run("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?", [at, id]);
}

export function listGrants(
  db: Database,
  userId: number,
): (GrantRow & { client_name: string; redirect_uris_json: string })[] {
  return db
    .query<GrantRow & { client_name: string; redirect_uris_json: string }, [number]>(
      `SELECT g.id, g.user_id, g.client_id, g.scope, g.resource, g.access_expires_at,
              g.refresh_expires_at, g.created_at, g.last_used_at, g.revoked_at,
              c.name AS client_name, c.redirect_uris_json
       FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
       WHERE g.user_id = ? AND g.revoked_at IS NULL ORDER BY g.id`,
    )
    .all(userId);
}

export function revokeGrant(db: Database, userId: number, id: number, at: string): boolean {
  return (
    db.run(
      "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      [at, id, userId],
    ).changes > 0
  );
}

export function revokeGrantsOf(db: Database, userId: number, at: string): number {
  return db.run("UPDATE oauth_grants SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", [
    at,
    userId,
  ]).changes;
}
