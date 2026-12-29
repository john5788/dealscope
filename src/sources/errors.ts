// SPDX-License-Identifier: AGPL-3.0-or-later
// Source errors (design §6.1). The run executor records these in source_health.

export class SourceError extends Error {
  override name = "SourceError";
  /**
   * What the site sent back, for the server log only (an error code, an HTTP status, the start of
   * the body): never shown in the UI, and never anyone's search text or location.
   */
  readonly detail: Record<string, unknown> | undefined;
  constructor(message: string, detail?: Record<string, unknown>) {
    super(message);
    this.detail = detail;
  }
}

/** A source failure as one log line's fields: its kind, message and the site's details. */
export function failureFields(source: string, err: unknown): Record<string, unknown> {
  return {
    source,
    kind: err instanceof Error ? err.name : "Error",
    error: err instanceof Error ? err.message : String(err),
    ...(err instanceof SourceError && err.detail ? { detail: err.detail } : {}),
  };
}

/** A 403, challenge page or login wall. Never retried or worked around (design §2.6). */
export class SourceBlocked extends SourceError {
  override name = "SourceBlocked";
}

/**
 * The instance's request budget for this source is used up, or the site's own daily limit
 * (design §12). Not the site failing: it doesn't count against the source's health.
 */
export class SourceBudgetExhausted extends SourceError {
  override name = "SourceBudgetExhausted";
}

/** The source can't run as configured (missing keys, no region, no location). */
export class SourceNotConfigured extends SourceError {
  override name = "SourceNotConfigured";
}
