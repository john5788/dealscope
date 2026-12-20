// SPDX-License-Identifier: AGPL-3.0-or-later
// Source errors (design §6.1). The run executor records these in source_health.

export class SourceError extends Error {
  override name = "SourceError";
}

/** A 403, challenge page or login wall. Never retried or worked around (design §2.6). */
export class SourceBlocked extends SourceError {
  override name = "SourceBlocked";
}

/**
 * The instance's request budget for this source is used up (design §12). Not the site's fault:
 * it doesn't count against the source's health.
 */
export class SourceBudgetExhausted extends SourceError {
  override name = "SourceBudgetExhausted";
}

/** The source can't run as configured (missing keys, no region, no location). */
export class SourceNotConfigured extends SourceError {
  override name = "SourceNotConfigured";
}
