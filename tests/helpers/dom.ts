// SPDX-License-Identifier: AGPL-3.0-or-later
// A browser-like DOM for the web UI's tests (happy-dom), registered for one test file at a time:
// it replaces globals such as fetch, so it's removed again when the file is done.
import { afterAll, beforeAll } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

export function useDom(url = "http://127.0.0.1:8780/"): void {
  // The app under test runs in this process too: keep Bun's own HTTP classes (happy-dom's drop the
  // Host header, which the app checks). The UI itself only needs the DOM from happy-dom.
  const native = { Request, Response, Headers, fetch };
  beforeAll(() => {
    GlobalRegistrator.register({ url });
    Object.assign(globalThis, {
      Request: native.Request,
      Response: native.Response,
      Headers: native.Headers,
    });
  });
  afterAll(async () => {
    await GlobalRegistrator.unregister();
    Object.assign(globalThis, native);
  });
}

/** Wait until a condition holds (the UI loads asynchronously); fails after `ms`. */
export async function until<T>(check: () => T | null | undefined | false, ms = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${check.toString()}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const text = (el: Element | null | undefined): string =>
  (el?.textContent ?? "").replace(/\s+/g, " ").trim();

/** The value, or a failed test saying what was missing. */
export function must<T>(v: T | null | undefined, what = "element"): T {
  if (v === null || v === undefined) throw new Error(`no ${what}`);
  return v;
}
