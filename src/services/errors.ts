// SPDX-License-Identifier: AGPL-3.0-or-later
// Which errors a caller can act on, and how they read (design §9.1: errors explain how to fix the
// call). Anything not listed here is a bug: the adapters report it as an internal error.
import { ZodError } from "zod";
import { RunInProgressError } from "../db/repo/runs.ts";
import {
  SourceBlocked,
  SourceBudgetExhausted,
  SourceError,
  SourceNotConfigured,
} from "../sources/types.ts";
import { CatalogError } from "./catalog-admin.ts";
import { ClaimError } from "./claims.ts";
import { FeedbackError } from "./feedback.ts";
import { MarketError } from "./market.ts";
import { PreferenceError } from "./preferences.ts";
import { SearchNotFoundError } from "./runs.ts";
import { SearchError } from "./searches.ts";
import { ServiceError } from "./service-error.ts";
import { WantError } from "./wants.ts";

export { ServiceError };

export interface UserFacingError {
  status: 400 | 403 | 404 | 409 | 502;
  message: string;
}

const NOT_FOUND = /^(no such|no search|that isn't one of your|model \d+ isn't a live)/i;

export function userFacing(err: unknown): UserFacingError | null {
  if (err instanceof ServiceError) {
    const status = { invalid: 400, not_found: 404, conflict: 409, forbidden: 403 } as const;
    return { status: status[err.kind], message: err.message };
  }
  if (err instanceof SearchNotFoundError) return { status: 404, message: "No such search." };
  if (err instanceof RunInProgressError)
    return { status: 409, message: "That search is already running; wait for it to finish." };
  if (
    err instanceof SearchError ||
    err instanceof WantError ||
    err instanceof ClaimError ||
    err instanceof FeedbackError ||
    err instanceof MarketError ||
    err instanceof PreferenceError ||
    err instanceof CatalogError
  ) {
    if (/^only the owner/i.test(err.message)) return { status: 403, message: err.message };
    return { status: NOT_FOUND.test(err.message) ? 404 : 400, message: err.message };
  }
  if (err instanceof ZodError) {
    return {
      status: 400,
      message: err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
    };
  }
  // The instance's own limit, not the site failing.
  if (err instanceof SourceBudgetExhausted) return { status: 409, message: err.message };
  if (
    err instanceof SourceNotConfigured ||
    err instanceof SourceBlocked ||
    err instanceof SourceError
  )
    return { status: 502, message: err.message };
  return null;
}
