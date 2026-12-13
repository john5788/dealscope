// SPDX-License-Identifier: AGPL-3.0-or-later
// One tiny real query against a source (design §16): the live tests, the Sources page's
// "test now" and the agent's test_source all use this.
import type { SearchLocation } from "../domain/location.ts";
import {
  type RawListing,
  type Source,
  SourceBlocked,
  type SourceContext,
  SourceNotConfigured,
} from "./types.ts";

export interface SourceTestResult {
  source: string;
  status: "ok" | "empty" | "blocked" | "not_configured" | "error";
  count: number;
  sample: Pick<RawListing, "sourceListingId" | "title" | "price" | "url">[];
  message?: string;
  ms: number;
}

export async function testSource<S>(
  source: Source<S>,
  ctx: SourceContext,
  opts: { text: string; location: SearchLocation | null; settings?: unknown; limit?: number },
): Promise<SourceTestResult> {
  const started = Date.now();
  const base = { source: source.name, count: 0, sample: [] };
  const configured = source.configured(ctx.env);
  if (!configured.ok) {
    return {
      ...base,
      status: "not_configured",
      message: configured.reason ?? "not configured",
      ms: 0,
    };
  }
  try {
    const settings = source.settings.parse(opts.settings ?? {});
    const page = await source.search(
      {
        text: opts.text,
        condition: "any",
        location: opts.location,
        settings,
        limit: opts.limit ?? 5,
      },
      ctx,
    );
    const sample = page.listings
      .slice(0, 3)
      .map(({ sourceListingId, title, price, url }) => ({ sourceListingId, title, price, url }));
    return {
      ...base,
      status: page.listings.length ? "ok" : "empty",
      count: page.listings.length,
      sample,
      ms: Date.now() - started,
    };
  } catch (err) {
    const status =
      err instanceof SourceBlocked
        ? "blocked"
        : err instanceof SourceNotConfigured
          ? "not_configured"
          : "error";
    return {
      ...base,
      status,
      message: err instanceof Error ? err.message : String(err),
      ms: Date.now() - started,
    };
  }
}
