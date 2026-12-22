// SPDX-License-Identifier: AGPL-3.0-or-later
// A scripted HttpClient for source tests: no network, no delays, every request recorded.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHttpClient, type HttpClient, type HttpRequest } from "../../src/sources/http.ts";
import type { SourceContext, SourceEnv } from "../../src/sources/types.ts";
import { REPO_ROOT } from "./tmp.ts";

export interface FakeReply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  /** Final URL after redirects, if different. */
  url?: string;
}

export type Route = (req: HttpRequest) => FakeReply | undefined;

export function fixture(...parts: string[]): string {
  return readFileSync(join(REPO_ROOT, "tests", "fixtures", ...parts), "utf8");
}

export function fakeHttp(route: Route): { http: HttpClient; requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  const http = createHttpClient({
    source: "test",
    minIntervalMs: 0,
    retries: 0,
    sleep: async () => {},
    fetch: async (url, init) => {
      const req: HttpRequest = {
        url,
        method: (init.method as "GET" | "POST") ?? "GET",
        headers: (init.headers as Record<string, string>) ?? {},
      };
      if (typeof init.body === "string") req.body = init.body;
      requests.push(req);
      const reply = route(req);
      if (!reply) return new Response("no route", { status: 404 });
      const res = new Response(reply.body ?? "", {
        status: reply.status ?? 200,
        headers: reply.headers ?? {},
      });
      Object.defineProperty(res, "url", { value: reply.url ?? url });
      return res;
    },
  });
  return { http, requests };
}

export const TEST_ENV: SourceEnv = {
  facebook: { docId: "1234567890" },
  ebay: { clientId: "test-client", clientSecret: "test-secret", marketplaceIds: ["EBAY_US"] },
};

export function ctx(http: HttpClient, env: SourceEnv = TEST_ENV): SourceContext {
  return { http, env };
}
