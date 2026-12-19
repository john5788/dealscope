// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests write only inside the repo (design §4.4): each gets its own folder under .test-tmp/.
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..");
export const TEST_TMP = join(REPO_ROOT, ".test-tmp");

const made: string[] = [];
const closers: Array<() => void> = [];

/** Register something to close (e.g. a SQLite handle) before the temp folders are deleted. */
export function onTempCleanup(close: () => void): void {
  closers.push(close);
}

/**
 * Close registered handles, then delete the temp folders. Wired to a global afterAll by the
 * test preload (tests/preload.ts): Bun loads this module once per run, so an afterAll declared
 * here would fire only for the first test file that imports it.
 */
export function cleanupTempDirs(): void {
  // Windows refuses to delete files that are still open, so close handles first.
  for (const close of closers.splice(0)) {
    try {
      close();
    } catch {
      // already closed
    }
  }
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Leftovers are ignored by git and swept by the next run; cleanup must not fail the tests.
    }
  }
}
export function makeTempDir(label = "t"): string {
  const dir = join(
    TEST_TMP,
    `${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
