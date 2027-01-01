// SPDX-License-Identifier: AGPL-3.0-or-later
// fetch wrapper for sources (design §6.1): one request at a time per source, a minimum gap
// between requests, timeouts, retries with backoff for transient failures, and block detection.
// A block (403, challenge page) is reported, never retried or worked around (design §2.6).
import { SourceBlocked, SourceError } from "./errors.ts";

export interface HttpRequest {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** "manual" returns 3xx responses as they are. Default "follow". */
  redirect?: "follow" | "manual";
  timeoutMs?: number;
  /** Return a 429 instead of trying again: where it means a daily limit, more tries only count. */
  returns429?: boolean;
}

export interface HttpResponse {
  status: number;
  /** The final URL after redirects. */
  url: string;
  headers: Headers;
  text: string;
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}

export interface HttpOptions {
  source: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Minimum gap between the starts of two requests. */
  minIntervalMs?: number;
  /** Requests that may be going at once (1). */
  concurrent?: number;
  timeoutMs?: number;
  /** Retries for network errors, 5xx and 429. */
  retries?: number;
  backoffMs?: number;
  maxBytes?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Called before every request, retries included: counts it against the instance's request
   * budget, and throws SourceBudgetExhausted when that's used up (design §12).
   */
  onRequest?: () => void;
}

const CHALLENGE_MARKERS = [
  /<title>\s*Just a moment\.\.\.\s*<\/title>/i,
  /\/cdn-cgi\/challenge-platform\//,
  /captcha-delivery\.com/,
];

/** A challenge page or bot wall, whatever the status code. */
/** For the server log: what a refusing response said, briefly. */
/**
 * A URL without its query string or fragment, for messages and the log. Searches carry the
 * person's words (and sometimes their location) there, and those are never logged or shown to
 * anyone else; the path never holds them.
 */
export function withoutQuery(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? "";
  }
}

/**
 * What the log keeps about a refused response. Not the body: a block or error page can echo the
 * search words back.
 */
function responseDetail(res: HttpResponse): Record<string, unknown> {
  const retryAfter = res.headers.get("retry-after");
  const type = res.headers.get("content-type");
  return {
    status: res.status,
    url: withoutQuery(res.url),
    ...(retryAfter ? { retryAfter } : {}),
    ...(type ? { contentType: type } : {}),
  };
}

export function looksLikeChallenge(status: number, headers: Headers, text: string): boolean {
  if (headers.get("cf-mitigated") === "challenge") return true;
  if (![200, 403, 429, 503].includes(status)) return false;
  const head = text.slice(0, 20_000);
  return CHALLENGE_MARKERS.some((re) => re.test(head));
}

export function createHttpClient(opts: HttpOptions): HttpClient {
  const doFetch = opts.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const minInterval = opts.minIntervalMs ?? 1500;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const retries = opts.retries ?? 2;
  const backoff = opts.backoffMs ?? 1000;
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());

  const concurrent = opts.concurrent ?? 1;
  let going = 0;
  const waiting: (() => void)[] = [];
  let lastStart = Number.NEGATIVE_INFINITY;

  const once = async (req: HttpRequest): Promise<HttpResponse> => {
    // Taken before waiting, so requests going at once keep the gap between them too.
    const start = Math.max(now(), lastStart + minInterval);
    lastStart = start;
    const wait = start - now();
    if (wait > 0) await sleep(wait);
    opts.onRequest?.();
    const init: RequestInit = {
      method: req.method ?? "GET",
      headers: req.headers ?? {},
      redirect: req.redirect ?? "follow",
      signal: AbortSignal.timeout(req.timeoutMs ?? timeoutMs),
    };
    if (req.body !== undefined) init.body = req.body;
    const res = await doFetch(req.url, init);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) {
      throw new SourceError(`${opts.source}: response over ${maxBytes} bytes`);
    }
    return {
      status: res.status,
      url: res.url || req.url,
      headers: res.headers,
      text: new TextDecoder().decode(buf),
    };
  };

  const withRetries = async (req: HttpRequest): Promise<HttpResponse> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await sleep(backoff * 2 ** (attempt - 1));
      let res: HttpResponse;
      try {
        res = await once(req);
      } catch (err) {
        if (err instanceof SourceError) throw err;
        lastError = err;
        continue;
      }
      if (looksLikeChallenge(res.status, res.headers, res.text)) {
        throw new SourceBlocked(
          `${opts.source}: challenge page at ${withoutQuery(res.url)}`,
          responseDetail(res),
        );
      }
      if (res.status === 403) {
        throw new SourceBlocked(
          `${opts.source}: HTTP 403 at ${withoutQuery(res.url)}`,
          responseDetail(res),
        );
      }
      if ((res.status === 429 && !req.returns429) || res.status >= 500) {
        lastError = new SourceError(
          `${opts.source}: HTTP ${res.status} at ${withoutQuery(res.url)}`,
          responseDetail(res),
        );
        continue;
      }
      return res;
    }
    if (lastError instanceof SourceError) throw lastError;
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new SourceError(`${opts.source}: request failed: ${message}`);
  };

  return {
    async request(req) {
      // In order, one at a time for this source unless it allows more.
      if (going < concurrent) going++;
      else await new Promise<void>((r) => waiting.push(r));
      try {
        return await withRetries(req);
      } finally {
        // Whoever waits next takes this one's place.
        const next = waiting.shift();
        if (next) next();
        else going--;
      }
    },
  };
}
