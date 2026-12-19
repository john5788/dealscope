// SPDX-License-Identifier: AGPL-3.0-or-later
// The UI's only way to the server (design §4: the UI talks to /api only). Each operation's route
// comes from the page's boot data, and its input and output types from the registry (type-only:
// none of the server's code reaches the browser).
import type { OpInput, OpName, OpOutput } from "../ops/registry.ts";

export type { OpInput, OpName, OpOutput };

/** Operation name → [method, path], as the page's boot data lists them. */
export type Routes = Readonly<Record<string, readonly [string, string]>>;

/** A refused or failed call: the server's own message, which says how to fix it. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Call = <N extends OpName>(name: N, input: OpInput<N>) => Promise<OpOutput<N>>;

/** A value as a query parameter: lists as comma lists, objects as JSON. */
function queryValue(v: unknown): string {
  if (Array.isArray(v)) return v.join(",");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export function createClient(routes: Routes, fetchFn: FetchFn = (u, i) => fetch(u, i)): Call {
  return async <N extends OpName>(name: N, input: OpInput<N>): Promise<OpOutput<N>> => {
    const route = routes[name];
    if (!route) throw new ApiError(0, `This server has no ${name} operation.`);
    const [method, pattern] = route;
    const rest: Record<string, unknown> = { ...(input as object) };
    const path = pattern.replace(/:([A-Za-z]+)/g, (_, key: string) => {
      const v = rest[key];
      if (v === undefined || v === null) throw new ApiError(0, `${name} needs ${key}.`);
      delete rest[key];
      return encodeURIComponent(String(v));
    });
    let url = path;
    const init: RequestInit = { method, headers: { accept: "application/json" } };
    if (method === "GET") {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined && v !== null) q.set(k, queryValue(v));
      }
      const qs = q.toString();
      if (qs) url += `?${qs}`;
    } else {
      init.headers = { accept: "application/json", "content-type": "application/json" };
      init.body = JSON.stringify(rest);
    }
    let res: Response;
    try {
      res = await fetchFn(url, init);
    } catch {
      throw new ApiError(0, "Dealscope isn't answering. Is it still running?");
    }
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const msg = (body as { error?: unknown } | null)?.error;
      throw new ApiError(res.status, typeof msg === "string" ? msg : `HTTP ${res.status}`);
    }
    return body as OpOutput<N>;
  };
}
