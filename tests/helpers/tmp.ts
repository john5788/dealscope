// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests write only inside the repo (design §4.4): each gets its own folder under .test-tmp/.
import type { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..");
export const TEST_TMP = join(REPO_ROOT, ".test-tmp");

const made: string[] = [];
const closers: Array<() => void> = [];

/**
 * Close a test's database before the temp folders are deleted. It's thrown away, so it never waits
 * for the disk: hundreds of them closing at the end took over 5 seconds on a slow one.
 */
export function closeAtCleanup(db: Database): void {
  db.run("PRAGMA synchronous = OFF");
  closers.push(() => db.close());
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
