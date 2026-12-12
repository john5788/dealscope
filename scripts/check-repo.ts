// SPDX-License-Identifier: AGPL-3.0-or-later
// Refuse tracked files that must never be committed (design §14): secrets, personal data, build output.
// Run by `bun run check`; also usable as a pre-commit hook.
const FORBIDDEN = [
  /(^|\/)\.env(\.(?!example$)[^/]*)?$/,
  /(^|\/)(dev-home|data|logs|\.test-tmp|\.cache|node_modules|dist)\//,
  /\.db(-wal|-shm)?$/,
];

const staged = process.argv.includes("--staged");
const cmd = staged
  ? ["git", "diff", "--cached", "--name-only", "--diff-filter=ACMR"]
  : ["git", "ls-files"];
const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
if (p.exitCode !== 0) {
  console.error(p.stderr.toString());
  process.exit(1);
}
const bad = p.stdout
  .toString()
  .split("\n")
  .filter((f) => f && FORBIDDEN.some((re) => re.test(f)));
if (bad.length) {
  console.error(`These files must not be committed:\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
