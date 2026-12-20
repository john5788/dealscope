// SPDX-License-Identifier: AGPL-3.0-or-later
// The security steps that stay with the person (design §9): signing in and out, accepting an
// invite or a reset link, changing a password, creating a token, and OAuth consent. They're routes
// of their own under /auth and /oauth, not operations, so they have this small client.
import { ApiError } from "./api.ts";

async function post<T>(path: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError(0, "Dealscope isn't answering. Is it still running?");
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data as { error?: unknown } | null)?.error;
    throw new ApiError(res.status, typeof msg === "string" ? msg : `HTTP ${res.status}`);
  }
  return data as T;
}

export const signIn = (username: string, password: string) =>
  post<{ ok: true }>("/auth/signin", { username, password });

export const signOut = () => post<{ ok: true }>("/auth/signout", {});

export const signOutOthers = () => post<{ signedOut: number }>("/auth/signout-others", {});

export const setPassword = (body: {
  password: string;
  current?: string;
  username?: string;
  displayName?: string;
}) => post<{ ok: true; firstPassword: boolean }>("/auth/password", body);

export const createToken = (name: string) =>
  post<{ token: string; id: number; name: string; createdAt: string }>("/auth/tokens", { name });

export const checkInvite = (token: string) =>
  post<{ ok: boolean; reason?: string }>("/auth/invite/check", { token });

export const acceptInvite = (body: {
  token: string;
  username: string;
  displayName?: string;
  password: string;
}) => post<{ ok: true }>("/auth/invite/accept", body);

export const useReset = (token: string, password: string) =>
  post<{ ok: true }>("/auth/reset", { token, password });

export interface AuthorizeInfo {
  clientName: string;
  redirectHost: string;
  loopbackOnly: boolean;
}

export const authorizeInfo = (params: Record<string, string>) =>
  post<AuthorizeInfo>("/oauth/authorize/info", params);

export const authorize = (params: Record<string, string>, approve: boolean) =>
  post<{ redirect: string }>("/oauth/authorize", { params, approve });
