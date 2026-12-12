// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests write only inside the repo (design §4.4): each gets its own folder under .test-tmp/.
import { afterAll } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..");
export const TEST_TMP = join(REPO_ROOT, ".test-tmp");

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function makeTempDir(label = "t"): string {
  const dir = join(
    TEST_TMP,
    `${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
