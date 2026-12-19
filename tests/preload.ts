// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs once before the tests; its hooks apply to every test file.
import { afterAll } from "bun:test";
import { cleanupTempDirs } from "./helpers/tmp.ts";

afterAll(cleanupTempDirs);
