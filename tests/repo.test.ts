// SPDX-License-Identifier: AGPL-3.0-or-later
// Repository rules: module boundaries (design §4), license headers, dependency licenses and their
// notices, and the checks that keep secrets and personal data out (design §14).
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { secretsIn } from "../scripts/check-repo.ts";
import { ALLOWED_LICENSES, productionDependencies, thirdPartyNotices } from "../scripts/notices.ts";
import { sourceUrl } from "../src/version.ts";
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

test("everything the executable bundles has an AGPL-compatible license, with its notice", () => {
  const deps = productionDependencies(REPO_ROOT);
  expect(deps.length).toBeGreaterThan(5);
  const bad = deps.filter((d) => !ALLOWED_LICENSES.has(d.license));
  expect(bad.map((d) => `${d.name}@${d.version}: ${d.license}`)).toEqual([]);
  const notices = thirdPartyNotices(REPO_ROOT);
  for (const d of deps) expect(notices).toContain(`${d.name} ${d.version} (${d.license})`);
  expect(notices).toContain("Bun runtime");
  expect(notices).toContain("Census");
});

test("the secret check spots real-looking keys and tokens, not placeholders", () => {
  const fake = (n: number) => "a1b2c3d4e5f6".repeat(8).slice(0, n);
  expect(secretsIn(`appid = "Someone-MyApp-PRD-${fake(9)}-${fake(8)}"`)).toEqual([
    "an eBay production App ID",
  ]);
  expect(secretsIn(`PRD-${fake(12)}-${fake(4)}-${fake(4)}`)).toEqual([
    "an eBay production Cert ID",
  ]);
  expect(secretsIn(`Bearer dsp_${"Ab3_-".repeat(9).slice(0, 43)}`)).toEqual(["a Dealscope token"]);
  expect(secretsIn("DEALSCOPE_EBAY_CLIENT_SECRET=hunter2")).toEqual(["an eBay key in a .env line"]);
  for (const ok of [
    "# DEALSCOPE_EBAY_CLIENT_ID=your-production-client-id",
    "DEALSCOPE_EBAY_CLIENT_ID=your-production-client-id",
    'claude mcp add ... --header "Authorization: Bearer dsp_..."',
    "dsp_short",
  ])
    expect(secretsIn(ok)).toEqual([]);
});

test("the repo's tracked files pass the commit check", () => {
  const p = Bun.spawnSync([process.execPath, "scripts/check-repo.ts"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (p.exitCode !== 0) console.error(p.stderr.toString());
  expect(p.exitCode).toBe(0);
});

test(".gitignore keeps runtime, personal and build files out", () => {
  const ignored = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8").split(/\r?\n/);
  for (const entry of [
    ".env",
    "/dev-home/",
    "/data/",
    "/logs/",
    "/.test-tmp/",
    "/.cache/",
    "/node_modules/",
    "/dist/",
    "*.db",
  ])
    expect(ignored).toContain(entry);
});

test("the Source link names the exact commit when there is one", () => {
  const repo = "https://github.com/someone/dealscope";
  expect(sourceUrl(repo, "0123456789ab")).toBe(`${repo}/tree/0123456789ab`);
  expect(sourceUrl(`git+${repo}.git`, "0123456789ab-dirty")).toBe(repo);
  expect(sourceUrl(repo, "dev")).toBe(repo);
});
