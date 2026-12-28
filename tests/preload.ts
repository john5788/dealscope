// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs once before the tests; its hooks apply to every test file.
import { afterAll } from "bun:test";
import { cleanupTempDirs } from "./helpers/tmp.ts";

// Longer than Bun's 5 seconds: it closes and deletes what every test made.
afterAll(cleanupTempDirs, 60_000);
