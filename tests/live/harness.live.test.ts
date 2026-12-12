// SPDX-License-Identifier: AGPL-3.0-or-later
// Live checks hit real sites. They run only with `bun run test:live`, never in CI (design §16).
// Source checks arrive in milestone 2.
import { describe, expect, test } from "bun:test";

export const LIVE = process.env.DEALSCOPE_LIVE === "1";

describe.skipIf(!LIVE)("live harness", () => {
  test("is enabled by bun run test:live", () => {
    expect(LIVE).toBe(true);
  });
});
