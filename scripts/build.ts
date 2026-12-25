// SPDX-License-Identifier: AGPL-3.0-or-later
// Release build (design §4.6): one executable per platform, all built from Linux, packaged with
// README, LICENSE, THIRD-PARTY-NOTICES.txt, config.example.toml and .env.example (Linux also with
// install.sh and dealscope.service from deploy/), plus SHA256SUMS.
//
//   bun run build                     all targets
//   bun run build bun-linux-x64       just these targets
//   bun run build --no-package        executables only (dist/build/<target>/)
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { thirdPartyNotices } from "./notices.ts";

export const TARGETS = [
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-linux-x64-musl",
  "bun-windows-x64",
] as const;
type Target = (typeof TARGETS)[number];

const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");

function run(cmd: string[], cwd = root): string {
  const p = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    // Keep Bun's downloads (cross-compile runtimes) inside the project (design §4.4).
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(root, ".cache", "bun") },
  });
  if (p.exitCode !== 0) {
    throw new Error(
      `${cmd.join(" ")} failed (${p.exitCode}):\n${p.stderr.toString()}${p.stdout.toString()}`,
    );
  }
  return p.stdout.toString().trim();
}

function gitCommit(): string {
  try {
    const sha = run(["git", "rev-parse", "--short=12", "HEAD"]);
    const dirty = run(["git", "status", "--porcelain", "--untracked-files=no"]) !== "";
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return "unknown";
  }
}

/**
 * The version to stamp. On a tag build, GITHUB_REF_NAME is the tag (1.2.3 or v1.2.3). A release
 * tag must be package.json's version. A beta tag (1.3.0-beta.4) needs no version bump: it may be
 * a beta of package.json's version or of any later one, so after releasing 1.2.3 you can tag
 * 1.3.0-beta.1 straight away.
 */
export function releaseVersion(
  tag: string | undefined = process.env.GITHUB_REF_TYPE === "tag"
    ? process.env.GITHUB_REF_NAME
    : undefined,
  version: string = pkg.version,
): string {
  if (!tag) return version;
  const v = tag.replace(/^v/, "");
  if (v === version) return version;
  const beta = /^(\d+)\.(\d+)\.(\d+)-beta\.\d+$/.exec(v);
  const base = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (beta && base) {
    const cmp = [1, 2, 3].map((i) => Number(beta[i]) - Number(base[i])).find((d) => d !== 0) ?? 0;
    if (cmp >= 0) return v;
  }
  throw new Error(
    `tag ${tag} is neither package.json's version ${version} nor a beta of it or a later version (${version}-beta.1)`,
  );
}

function buildTarget(target: Target, version: string, commit: string): string {
  const exe = target.startsWith("bun-windows") ? "dealscope.exe" : "dealscope";
  const out = join(dist, "build", target, exe);
  run([
    process.execPath,
    "build",
    "src/main.ts",
    "--compile",
    "--minify",
    "--sourcemap",
    `--target=${target}`,
    `--outfile=${out}`,
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--define",
    `__DEALSCOPE_VERSION__=${JSON.stringify(version)}`,
    "--define",
    `__DEALSCOPE_COMMIT__=${JSON.stringify(commit)}`,
    "--define",
    "__DEALSCOPE_COMPILED__=true",
    // Which archive `dealscope upgrade` fetches: the platform part of the archive's name.
    "--define",
    `__DEALSCOPE_TARGET__=${JSON.stringify(target.replace(/^bun-/, ""))}`,
  ]);
  return out;
}

function packageTarget(target: Target, exePath: string, version: string, notices: string): string {
  const platform = target.replace(/^bun-/, "");
  const name = `dealscope-${version}-${platform}`;
  const staging = join(dist, "staging");
  const dir = join(staging, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const exeName = exePath.endsWith(".exe") ? "dealscope.exe" : "dealscope";
  copyFileSync(exePath, join(dir, exeName));
  for (const f of ["README.md", "LICENSE", "config.example.toml", ".env.example"])
    copyFileSync(join(root, f), join(dir, f));
  writeFileSync(join(dir, "THIRD-PARTY-NOTICES.txt"), notices);
  if (!target.startsWith("bun-windows")) {
    for (const f of ["install.sh", "dealscope.service"])
      copyFileSync(join(root, "deploy", f), join(dir, f));
    chmodSync(join(dir, "install.sh"), 0o755);
  }

  const releaseDir = join(dist, "release");
  mkdirSync(releaseDir, { recursive: true });
  if (target.startsWith("bun-windows")) {
    const archive = join(releaseDir, `${name}.zip`);
    rmSync(archive, { force: true });
    run(["zip", "-qr", archive, name], staging);
    return archive;
  }
  const archive = join(releaseDir, `${name}.tar.gz`);
  run(["tar", "-czf", archive, name], staging);
  return archive;
}

async function writeChecksums(releaseDir: string): Promise<void> {
  const lines: string[] = [];
  for (const f of readdirSync(releaseDir).sort()) {
    if (f === "SHA256SUMS") continue;
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(await Bun.file(join(releaseDir, f)).arrayBuffer());
    lines.push(`${hasher.digest("hex")}  ${f}`);
  }
  writeFileSync(join(releaseDir, "SHA256SUMS"), `${lines.join("\n")}\n`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const noPackage = args.includes("--no-package");
  const requested = args.filter((a) => !a.startsWith("--"));
  const unknown = requested.filter((t) => !(TARGETS as readonly string[]).includes(t));
  if (unknown.length) {
    console.error(`unknown target(s): ${unknown.join(", ")}\nknown: ${TARGETS.join(", ")}`);
    process.exit(2);
  }
  const targets = (requested.length ? requested : TARGETS) as Target[];
  const version = releaseVersion();
  const commit = gitCommit();
  if (!noPackage) rmSync(join(dist, "release"), { recursive: true, force: true });
  const notices = noPackage ? "" : thirdPartyNotices(root);

  for (const target of targets) {
    process.stdout.write(`building ${target} … `);
    const exe = buildTarget(target, version, commit);
    if (noPackage) {
      console.log(exe);
      continue;
    }
    console.log(packageTarget(target, exe, version, notices));
  }
  if (!noPackage && existsSync(join(dist, "release"))) {
    await writeChecksums(join(dist, "release"));
    console.log(`checksums: ${join(dist, "release", "SHA256SUMS")}`);
  }
}
