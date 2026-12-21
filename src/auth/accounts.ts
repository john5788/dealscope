// SPDX-License-Identifier: AGPL-3.0-or-later
// Accounts and sign-in (design §4.1, §4.2, §4.5).
//   - Sign-in is set up once the owner has a password. Until then, on this computer only, every
//     request acts as the owner ("local convenience"), refused once a second user exists.
//   - Sessions (the web UI), personal access tokens (Claude Code, scripts), invites and password
//     reset links are random secrets shown once and stored only as SHA-256 hashes.
//   - Disabling someone ends their sessions and revokes their tokens and connected apps at once.
import type { Database } from "bun:sqlite";
import {
  apiTokenByHash,
  countSessions,
  deleteSession,
  deleteSessionsOf,
  getPasswordHash,
  getUserByUsername,
  insertApiToken,
  insertInvite,
  insertMember,
  insertReset,
  insertSession,
  inviteByHash,
  listApiTokens,
  listInvites,
  listUsers,
  ownerHasPassword,
  resetByHash,
  revokeApiToken,
  revokeApiTokensOf,
  revokeInvite,
  revokeResetsOf,
  sessionByHash,
  setLastLogin,
  setPasswordHash,
  setUserNames,
  setUserStatus,
  touchApiToken,
  touchSession,
  useInvite,
  useReset,
} from "../db/repo/auth.ts";
import { revokeGrantsOf } from "../db/repo/oauth.ts";
import { countUsers, findOwner, getUser, type UserRow } from "../db/repo/users.ts";
import { ServiceError } from "../services/service-error.ts";

export const SESSION_DAYS = 30;
export const INVITE_DAYS = 7;
export const RESET_HOURS = 24;
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
/** Personal access tokens start with this, so they're easy to spot (and to scan for in leaks). */
export const TOKEN_PREFIX = "dsp_";

const DAY = 24 * 3600_000;

/** A random secret: 32 bytes, base64url. */
export function newSecret(prefix = ""): string {
  return prefix + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

export function hashSecret(secret: string): string {
  return new Bun.CryptoHasher("sha256").update(secret).digest("hex");
}

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id" });
}

/** Spent on unknown usernames too, so timing doesn't say which names exist. */
const DUMMY_HASH = Bun.password.hashSync("not a real password", { algorithm: "argon2id" });

export function checkPassword(password: string): void {
  if (password.length < PASSWORD_MIN)
    throw new ServiceError(`Use a password of at least ${PASSWORD_MIN} characters.`);
  if (password.length > PASSWORD_MAX) throw new ServiceError("That password is too long.");
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/;

export function checkUsername(db: Database, username: string, self?: number): string {
  const u = username.trim().toLowerCase();
  if (!USERNAME.test(u))
    throw new ServiceError(
      "Usernames are 2 to 32 characters: letters, digits, dots, dashes and underscores.",
    );
  const taken = getUserByUsername(db, u);
  if (taken && taken.id !== self) throw new ServiceError("That username is taken.", "conflict");
  return u;
}

export function signInEnabled(db: Database): boolean {
  return ownerHasPassword(db);
}

/** Local convenience (design §4.2) applies only while sign-in is off and there's one user. */
export function localModeAllowed(db: Database): boolean {
  return !ownerHasPassword(db) && countUsers(db) === 1;
}

export interface Account {
  userId: number;
  username: string;
  displayName: string;
  role: "owner" | "member";
}

function accountOf(u: UserRow): Account {
  return { userId: u.id, username: u.username, displayName: u.display_name, role: u.role };
}

function activeUser(db: Database, userId: number): UserRow | null {
  const u = getUser(db, userId);
  return u && u.status === "active" ? u : null;
}

// -------------------------------------------------------------------------------------- sign-in

export class SignInError extends Error {}

/** Check a username and password; a wrong one gets the same answer as an unknown name. */
export async function verifySignIn(
  db: Database,
  username: string,
  password: string,
): Promise<Account> {
  const u = getUserByUsername(db, username.trim().toLowerCase());
  const hash = u ? getPasswordHash(db, u.id) : null;
  const ok = await Bun.password.verify(password, hash ?? DUMMY_HASH);
  if (!u || !hash || !ok || u.status !== "active")
    throw new SignInError("That username and password don't match.");
  return accountOf(u);
}

/** Start a session; the returned secret goes in the cookie and nowhere else. */
export function startSession(db: Database, userId: number, now: Date): string {
  const token = newSecret();
  const at = now.toISOString();
  insertSession(db, {
    userId,
    tokenHash: hashSecret(token),
    at,
    expiresAt: new Date(now.getTime() + SESSION_DAYS * DAY).toISOString(),
  });
  setLastLogin(db, userId, at);
  return token;
}

/** The session's account, or null. Sessions slide: each use (at most once a minute) extends them. */
export function sessionAccount(
  db: Database,
  token: string,
  now: Date,
): (Account & { sessionId: number }) | null {
  const s = sessionByHash(db, hashSecret(token));
  if (!s) return null;
  if (s.expires_at <= now.toISOString()) {
    deleteSession(db, s.id);
    return null;
  }
  const u = activeUser(db, s.user_id);
  if (!u) return null;
  if (!s.last_seen_at || now.getTime() - Date.parse(s.last_seen_at) > 60_000) {
    touchSession(
      db,
      s.id,
      now.toISOString(),
      new Date(now.getTime() + SESSION_DAYS * DAY).toISOString(),
    );
  }
  return { ...accountOf(u), sessionId: s.id };
}

export function endSession(db: Database, token: string): void {
  const s = sessionByHash(db, hashSecret(token));
  if (s) deleteSession(db, s.id);
}

/** "Sign out of other sessions" on the Account page. */
export function endOtherSessions(db: Database, userId: number, keepSessionId: number): number {
  return deleteSessionsOf(db, userId, keepSessionId);
}

/**
 * Set or change your password. Changing one needs the current one; the owner's first password
 * (turning sign-in on) can be set from this computer while sign-in is still off, and may pick the
 * username at the same time. Other sessions are signed out.
 */
export async function changePassword(
  db: Database,
  userId: number,
  input: { current?: string; next: string; username?: string; displayName?: string },
  keepSessionId: number | null,
): Promise<{ firstPassword: boolean }> {
  const u = activeUser(db, userId);
  if (!u) throw new ServiceError("No such account.", "not_found");
  const hash = getPasswordHash(db, userId);
  if (hash) {
    if (!input.current || !(await Bun.password.verify(input.current, hash)))
      throw new ServiceError("Your current password isn't right.", "forbidden");
  }
  checkPassword(input.next);
  const next = await hashPassword(input.next);
  const username =
    input.username !== undefined ? checkUsername(db, input.username, userId) : undefined;
  db.transaction(() => {
    setPasswordHash(db, userId, next);
    setUserNames(db, userId, {
      ...(username !== undefined ? { username } : {}),
      ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
    });
    deleteSessionsOf(db, userId, keepSessionId ?? undefined);
  })();
  return { firstPassword: !hash };
}

/**
 * The owner's password from the command line (`dealscope set-password`, design §4.5): the first
 * one, which turns sign-in on, or a new one when it's forgotten. Whoever can run the executable
 * here can read its database anyway, so the current password isn't asked for. Every session of
 * the owner's is signed out and their unused reset links are revoked; tokens and connected apps
 * stay.
 */
export async function setOwnerPassword(
  db: Database,
  input: { password: string; username?: string },
  now: Date,
): Promise<{ username: string; firstPassword: boolean }> {
  const owner = findOwner(db);
  if (!owner) throw new ServiceError("There's no owner account yet.", "not_found");
  checkPassword(input.password);
  const username =
    input.username !== undefined ? checkUsername(db, input.username, owner.id) : owner.username;
  const hash = await hashPassword(input.password);
  const firstPassword = !getPasswordHash(db, owner.id);
  db.transaction(() => {
    setPasswordHash(db, owner.id, hash);
    setUserNames(db, owner.id, { username });
    deleteSessionsOf(db, owner.id);
    revokeResetsOf(db, owner.id, now.toISOString());
  })();
  return { username, firstPassword };
}

// -------------------------------------------------------------------------- access tokens (PATs)

export interface TokenView {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function createToken(
  db: Database,
  userId: number,
  name: string,
  at: string,
): { token: string; view: TokenView } {
  const n = name.trim();
  if (!n || n.length > 60) throw new ServiceError("Give the token a name of up to 60 characters.");
  if (listApiTokens(db, userId).some((t) => t.name === n))
    throw new ServiceError("You already have a token with that name.", "conflict");
  const token = newSecret(TOKEN_PREFIX);
  const id = insertApiToken(db, { userId, name: n, tokenHash: hashSecret(token), at });
  return { token, view: { id, name: n, createdAt: at, lastUsedAt: null } };
}

/** The token's account and name, or null if it's unknown, revoked or its owner is disabled. */
export function tokenAccount(
  db: Database,
  token: string,
  now: Date,
): (Account & { tokenName: string }) | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const t = apiTokenByHash(db, hashSecret(token));
  if (!t || t.revoked_at) return null;
  const u = activeUser(db, t.user_id);
  if (!u) return null;
  if (!t.last_used_at || now.getTime() - Date.parse(t.last_used_at) > 60_000)
    touchApiToken(db, t.id, now.toISOString());
  return { ...accountOf(u), tokenName: t.name };
}

export function listTokens(db: Database, userId: number): TokenView[] {
  return listApiTokens(db, userId).map((t) => ({
    id: t.id,
    name: t.name,
    createdAt: t.created_at,
    lastUsedAt: t.last_used_at,
  }));
}

export function revokeToken(db: Database, userId: number, id: number, at: string): TokenView {
  const t = listApiTokens(db, userId).find((x) => x.id === id);
  if (!t || !revokeApiToken(db, userId, id, at))
    throw new ServiceError("No such token.", "not_found");
  return { id: t.id, name: t.name, createdAt: t.created_at, lastUsedAt: t.last_used_at };
}

// -------------------------------------------------------------------------------------- account

export interface AccountView extends Account {
  /** Whether you have a password (members always do; the owner once sign-in is set up). */
  hasPassword: boolean;
  signInEnabled: boolean;
  sessions: number;
  createdAt: string;
  lastLoginAt: string | null;
}

export function accountView(db: Database, userId: number, now: string): AccountView {
  const u = getUser(db, userId);
  if (!u) throw new ServiceError("No such account.", "not_found");
  return {
    ...accountOf(u),
    hasPassword: getPasswordHash(db, userId) !== null,
    signInEnabled: signInEnabled(db),
    sessions: countSessions(db, userId, now),
    createdAt: u.created_at,
    lastLoginAt: u.last_login_at,
  };
}

// ---------------------------------------------------------------------------- users and invites

export interface UserView {
  id: number;
  username: string;
  displayName: string;
  role: "owner" | "member";
  status: "active" | "disabled";
  createdAt: string;
  lastLoginAt: string | null;
}

export function userViews(db: Database): UserView[] {
  return listUsers(db).map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    role: u.role,
    status: u.status,
    createdAt: u.created_at,
    lastLoginAt: u.last_login_at,
  }));
}

export interface InviteView {
  id: number;
  status: "open" | "used" | "expired" | "revoked";
  expiresAt: string;
  usedBy: string | null;
  usedAt: string | null;
}

function inviteStatus(
  i: { used_at: string | null; revoked_at: string | null; expires_at: string },
  now: string,
) {
  if (i.used_at) return "used" as const;
  if (i.revoked_at) return "revoked" as const;
  return i.expires_at <= now ? ("expired" as const) : ("open" as const);
}

export function inviteViews(db: Database, now: string): InviteView[] {
  const names = new Map(listUsers(db).map((u) => [u.id, u.username]));
  return listInvites(db).map((i) => ({
    id: i.id,
    status: inviteStatus(i, now),
    expiresAt: i.expires_at,
    usedBy: i.used_by !== null ? (names.get(i.used_by) ?? null) : null,
    usedAt: i.used_at,
  }));
}

/** The owner invites someone: a link valid for 7 days and one use (design §4.5). */
export function createInvite(
  db: Database,
  ownerId: number,
  now: Date,
): { token: string; view: InviteView } {
  if (!signInEnabled(db))
    throw new ServiceError(
      "Set your own password first (Account page): with a second person, everyone has to sign in.",
      "conflict",
    );
  const token = newSecret();
  const expiresAt = new Date(now.getTime() + INVITE_DAYS * DAY).toISOString();
  const id = insertInvite(db, { tokenHash: hashSecret(token), createdBy: ownerId, expiresAt });
  return { token, view: { id, status: "open", expiresAt, usedBy: null, usedAt: null } };
}

export function revokeInviteById(db: Database, id: number, at: string): void {
  if (!revokeInvite(db, id, at))
    throw new ServiceError("No open invite with that id.", "not_found");
}

/** Whether an invite link still works, for the page that opens it. */
export function checkInvite(
  db: Database,
  token: string,
  now: string,
): { ok: boolean; reason?: string } {
  const i = inviteByHash(db, hashSecret(token));
  if (!i) return { ok: false, reason: "This invite link isn't valid." };
  const status = inviteStatus(i, now);
  if (status === "open") return { ok: true };
  return {
    ok: false,
    reason:
      status === "used"
        ? "This invite has already been used."
        : status === "expired"
          ? "This invite has expired; ask for a new one."
          : "This invite was withdrawn.",
  };
}

/** Accept an invite: a new member with their own username and password, signed in. */
export async function acceptInvite(
  db: Database,
  input: { token: string; username: string; displayName?: string; password: string },
  now: Date,
): Promise<{ account: Account; session: string }> {
  const at = now.toISOString();
  const check = checkInvite(db, input.token, at);
  if (!check.ok) throw new ServiceError(check.reason ?? "This invite can't be used.", "forbidden");
  const username = checkUsername(db, input.username);
  checkPassword(input.password);
  const hash = await hashPassword(input.password);
  const invite = inviteByHash(db, hashSecret(input.token));
  if (!invite) throw new ServiceError("This invite link isn't valid.", "forbidden");
  const userId = db.transaction(() => {
    const id = insertMember(db, {
      username,
      displayName: input.displayName?.trim() || username,
      passwordHash: hash,
      role: "member",
      at,
    });
    if (!useInvite(db, invite.id, id, at))
      throw new ServiceError("This invite has already been used.", "forbidden");
    return id;
  })();
  const u = getUser(db, userId) as UserRow;
  return { account: accountOf(u), session: startSession(db, userId, now) };
}

/** Disable or re-enable someone. Disabling ends their sessions, tokens and connected apps. */
export function setStatus(
  db: Database,
  userId: number,
  status: "active" | "disabled",
  at: string,
): UserView {
  const u = getUser(db, userId);
  if (!u) throw new ServiceError("No such user.", "not_found");
  if (u.role === "owner") throw new ServiceError("The owner can't be disabled.", "forbidden");
  db.transaction(() => {
    setUserStatus(db, userId, status);
    if (status === "disabled") {
      deleteSessionsOf(db, userId);
      revokeApiTokensOf(db, userId, at);
      revokeGrantsOf(db, userId, at);
      revokeResetsOf(db, userId, at);
    }
  })();
  return userViews(db).find((x) => x.id === userId) as UserView;
}

/** A one-use link (24 h) for someone who forgot their password; a new one replaces the old. */
export function createPasswordReset(
  db: Database,
  ownerId: number,
  userId: number,
  now: Date,
): { token: string; expiresAt: string } {
  const u = getUser(db, userId);
  if (!u) throw new ServiceError("No such user.", "not_found");
  if (u.status !== "active") throw new ServiceError("Re-enable this person first.", "conflict");
  if (u.role === "owner" && u.id !== ownerId)
    throw new ServiceError("Only the owner can reset the owner's password.", "forbidden");
  const token = newSecret();
  const at = now.toISOString();
  const expiresAt = new Date(now.getTime() + RESET_HOURS * 3600_000).toISOString();
  insertReset(db, { tokenHash: hashSecret(token), userId, createdBy: ownerId, at, expiresAt });
  return { token, expiresAt };
}

/** Use a reset link: a new password, every session signed out, then signed in here. */
export async function useResetLink(
  db: Database,
  token: string,
  password: string,
  now: Date,
): Promise<{ account: Account; session: string }> {
  const at = now.toISOString();
  const r = resetByHash(db, hashSecret(token));
  if (!r || r.used_at || r.revoked_at || r.expires_at <= at)
    throw new ServiceError("This reset link isn't valid any more; ask for a new one.", "forbidden");
  const u = activeUser(db, r.user_id);
  if (!u) throw new ServiceError("This account is disabled.", "forbidden");
  checkPassword(password);
  const hash = await hashPassword(password);
  db.transaction(() => {
    if (!useReset(db, r.id, at))
      throw new ServiceError("This reset link was already used.", "forbidden");
    setPasswordHash(db, u.id, hash);
    deleteSessionsOf(db, u.id);
  })();
  return { account: accountOf(u), session: startSession(db, u.id, now) };
}
