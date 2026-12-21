// SPDX-License-Identifier: AGPL-3.0-or-later
// Refuse files that must never be committed (design §14): secrets, personal data, build output.
// Checks file names, then file contents for things that look like real secrets (eBay production
// keys, Dealscope tokens, private keys).
//
//   bun scripts/check-repo.ts            tracked files (run by `bun run check` and CI)
//   bun scripts/check-repo.ts --staged   what's about to be committed (the pre-commit hook;
//                                        `bun run hooks` turns it on)
const FORBIDDEN_PATHS = [
  /(^|\/)\.env(\.(?!example$)[^/]*)?$/,
  /^(dev-home|data|logs|\.test-tmp|\.cache|node_modules|dist)\//,
  /\.db(-wal|-shm)?$/,
];

export const SECRET_PATTERNS: { what: string; re: RegExp }[] = [
  { what: "an eBay production App ID", re: /\b[\w-]+-PRD-[0-9a-f]{8,9}-[0-9a-f]{8}\b/ },
  { what: "an eBay production Cert ID", re: /\bPRD-[0-9a-f]{12}-[0-9a-f]{4}-/ },
  { what: "a Dealscope token", re: /\bds[par]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/ },
  { what: "a private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  {
    what: "an eBay key in a .env line",
    re: /^\s*DEALSCOPE_EBAY_CLIENT_(ID|SECRET)\s*=\s*(?!your-)\S/m,
  },
];

/** What in this text looks like a real secret, if anything. */
export function secretsIn(text: string): string[] {
  return SECRET_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.what);
}

function git(args: string[]): Uint8Array {
  const p = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) {
    console.error(p.stderr.toString());
    process.exit(1);
  }
  return p.stdout;
}

const isBinary = (bytes: Uint8Array) => bytes.subarray(0, 8000).includes(0);

if (import.meta.main) {
  const staged = process.argv.includes("--staged");
  const files = new TextDecoder()
    .decode(
      git(
        staged
          ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]
          : ["ls-files", "-z"],
      ),
    )
    .split("\0")
    .filter(Boolean);

  const problems: string[] = [];
  for (const f of files) {
    if (FORBIDDEN_PATHS.some((re) => re.test(f))) {
      problems.push(`${f}: must never be committed`);
      continue;
    }
    // The staged content is what gets committed, which may differ from the working tree.
    const file = Bun.file(f);
    const bytes = staged
      ? git(["show", `:${f}`])
      : (await file.exists())
        ? new Uint8Array(await file.arrayBuffer())
        : null;
    if (!bytes || isBinary(bytes)) continue;
    for (const what of secretsIn(new TextDecoder().decode(bytes)))
      problems.push(`${f}: looks like it contains ${what}`);
  }
  if (problems.length) {
    console.error(
      `Refusing: these files must not be committed (design §14).\n  ${problems.join("\n  ")}\n` +
        "Secrets go in the home folder's .env; fixtures must be sanitized (see CONTRIBUTING.md).",
    );
    process.exit(1);
  }
}
