// SPDX-License-Identifier: AGPL-3.0-or-later
// A request a service refuses, with what to do instead (design §9.1: errors explain how to fix the
// call). On its own so any service can throw it without import cycles.

export class ServiceError extends Error {
  constructor(
    message: string,
    readonly kind: "invalid" | "not_found" | "conflict" | "forbidden" = "invalid",
  ) {
    super(message);
  }
}
