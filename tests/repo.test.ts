// SPDX-License-Identifier: AGPL-3.0-or-later
// Repository rules: module boundaries (design §4) and license headers (design §14).
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_ROOT } from "./helpers/tmp.ts";

test("dependency-cruiser: module boundaries hold", () => {
  const p = Bun.spawnSync(
    [
      process.execPath,
      join(REPO_ROOT, "node_modules", ".bin", "depcruise"),
      "src",
      "--config",
      ".dependency-cruiser.cjs",
    ],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  if (p.exitCode !== 0) console.error(p.stdout.toString(), p.stderr.toString());
  expect(p.exitCode).toBe(0);
}, 60_000);

test("every source file carries the SPDX license header", () => {
  const missing: string[] = [];
  for (const dir of ["src", "tests", "scripts"]) {
    for (const e of readdirSync(join(REPO_ROOT, dir), { withFileTypes: true, recursive: true })) {
      if (!e.isFile() || !/\.(ts|sql)$/.test(e.name) || e.parentPath.includes("fixtures")) continue;
      const file = join(e.parentPath, e.name);
      const head = readFileSync(file, "utf8").split("\n", 1)[0];
      if (!head?.includes("SPDX-License-Identifier: AGPL-3.0-or-later"))
        missing.push(relative(REPO_ROOT, file));
    }
  }
  expect(missing).toEqual([]);
});
