// SPDX-License-Identifier: AGPL-3.0-or-later
// `dealscope upgrade` (design §4.6): replace the executable with the latest GitHub release, or
// with --beta the newest release or beta (a GitHub pre-release, tagged x.y.z-beta.n).
//   - Runs only when asked: Dealscope never checks for updates on its own (design §2, no telemetry).
//   - Asks GitHub for the latest release of the repository this build came from, picks the archive
//     for this build's own platform, and checks it against the release's SHA256SUMS.
//   - Runs the new executable's --version before installing it, so a wrong or broken download
//     never replaces a working one.
//   - Writes only next to the executable: the new one goes in .dealscope-upgrade/ there, then is
//     renamed over the old one (atomic, and fine while Dealscope runs; Windows moves the running
//     one aside first). config.toml, data/, logs/ and .env aren't touched; the archive's reference
//     files (README, LICENSE, notices, config.example.toml, .env.example) are refreshed.
//   - Never downgrades: an older version can't open a database a newer one migrated.
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readTarGz, readZip } from "./archive.ts";

export const STAGING = ".dealscope-upgrade";
/** Where Windows keeps the replaced executable until it's no longer running. */
export const OLD_EXE = "dealscope.old.exe";
const REFERENCE_FILES = [
  "README.md",
  "LICENSE",
  "THIRD-PARTY-NOTICES.txt",
  "config.example.toml",
  ".env.example",
];
const MAX_DOWNLOAD = 500 * 1024 * 1024;

const ReleaseSchema = z.object({
  tag_name: z.string(),
  html_url: z.string(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
  assets: z.array(z.object({ name: z.string(), browser_download_url: z.string() })),
});
type Release = z.infer<typeof ReleaseSchema>;

export interface UpgradeOptions {
  /** Only say whether there's a newer version. */
  check?: boolean;
  /** Consider betas (GitHub pre-releases) too: the newest of those and the releases. */
  beta?: boolean;
}

export interface UpgradeDeps {
  version: string;
  /** The build's platform, e.g. "linux-x64-musl"; null under `bun run`. */
  target: string | null;
  /** The repository the build came from (package.json), e.g. https://github.com/owner/repo. */
  repository: string;
  execPath: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Runs an executable with --version and returns what it printed, or null if it failed. */
  probe: (exe: string) => string | null;
  say: (line: string) => void;
  error: (line: string) => void;
}

class UpgradeError extends Error {}

/** A version: x.y.z, or a beta of one, x.y.z-beta.n, which comes before x.y.z itself. */
export interface Version {
  core: [number, number, number];
  /** The beta number; null for a release. */
  beta: number | null;
}

/** x.y.z or x.y.z-beta.n (with or without a v), or null. */
export function parseVersion(v: string): Version | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(v.trim());
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    beta: m[4] === undefined ? null : Number(m[4]),
  };
}

export const isBeta = (v: string) => parseVersion(v)?.beta != null;

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new UpgradeError(`can't compare versions ${a} and ${b}`);
  for (let i = 0; i < 3; i++)
    if (x.core[i] !== y.core[i]) return (x.core[i] as number) - (y.core[i] as number);
  // 3.2.0-beta.2 comes after 3.2.0-beta.1 and before 3.2.0.
  if (x.beta === y.beta) return 0;
  if (x.beta === null) return 1;
  if (y.beta === null) return -1;
  return x.beta - y.beta;
}

export function archiveName(version: string, target: string): string {
  return `dealscope-${version}-${target}.${target.startsWith("windows") ? "zip" : "tar.gz"}`;
}

/** Leftovers of an earlier upgrade: the staging folder, and on Windows the replaced executable. */
function removeUpgradeLeftovers(execPath: string): void {
  rmSync(join(dirname(execPath), STAGING), { recursive: true, force: true });
  removeReplacedExecutable(execPath);
}

/** Windows' replaced executable, once it's no longer running (at startup, or the next upgrade). */
export function removeReplacedExecutable(execPath: string): void {
  try {
    rmSync(join(dirname(execPath), OLD_EXE), { force: true });
  } catch {
    // Still running: next time.
  }
}

export async function upgradeCommand(deps: UpgradeDeps, opts: UpgradeOptions = {}) {
  try {
    return await upgrade(deps, opts);
  } catch (err) {
    if (err instanceof UpgradeError) {
      deps.error(`dealscope upgrade: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

async function upgrade(deps: UpgradeDeps, opts: UpgradeOptions): Promise<number> {
  const { version, target } = deps;
  if (!target)
    throw new UpgradeError(
      "this isn't a release executable. In a checkout, update with git pull instead.",
    );
  const repo = /^(?:git\+)?https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(
    deps.repository,
  )?.[1];
  if (!repo) throw new UpgradeError(`releases come from GitHub, not ${deps.repository}`);

  const release = opts.beta ? await newestRelease(deps, repo) : await latestRelease(deps, repo);
  const latest = release.tag_name.replace(/^v/, "");
  if (!parseVersion(latest))
    throw new UpgradeError(`the latest release's tag isn't a version: ${release.tag_name}`);
  const kind = opts.beta ? "release or beta" : "release";
  const diff = compareVersions(latest, version);
  if (diff <= 0) {
    deps.say(
      diff === 0
        ? `dealscope ${version} is the latest ${opts.beta ? "version, betas included" : "version"}.`
        : `dealscope ${version} is newer than the latest ${kind} (${latest}); nothing to do.`,
    );
    if (!opts.beta && isBeta(version))
      deps.say("This is a beta: `dealscope upgrade --beta` also looks for newer betas.");
    return 0;
  }
  if (opts.check) {
    deps.say(`dealscope ${latest} is available (this is ${version}): ${release.html_url}`);
    deps.say(`Run \`dealscope upgrade${opts.beta ? " --beta" : ""}\` to install it.`);
    return 0;
  }

  const name = archiveName(latest, target);
  const asset = release.assets.find((a) => a.name === name);
  const sums = release.assets.find((a) => a.name === "SHA256SUMS");
  if (!asset) throw new UpgradeError(`release ${latest} has no ${name}`);
  if (!sums) throw new UpgradeError(`release ${latest} has no SHA256SUMS`);

  deps.say(`dealscope ${version} → ${latest} (${target})`);
  const expected = new RegExp(`^([0-9a-f]{64}) [ *]?${escapeRegExp(name)}$`, "m").exec(
    new TextDecoder().decode(await download(deps, sums.browser_download_url)),
  )?.[1];
  if (!expected) throw new UpgradeError(`SHA256SUMS doesn't list ${name}`);
  deps.say(`Downloading ${name} …`);
  const archive = await download(deps, asset.browser_download_url);
  const actual = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (actual !== expected)
    throw new UpgradeError(`${name} doesn't match its checksum; nothing was changed`);
  deps.say("Checksum OK.");

  let files: Map<string, Uint8Array>;
  try {
    files = name.endsWith(".zip") ? readZip(archive) : readTarGz(archive);
  } catch (err) {
    throw new UpgradeError(`can't read ${name}: ${(err as Error).message}`);
  }
  const folder = `dealscope-${latest}-${target}/`;
  const exeName = target.startsWith("windows") ? "dealscope.exe" : "dealscope";
  const exe = files.get(folder + exeName);
  if (!exe) throw new UpgradeError(`${name} has no ${folder}${exeName}`);

  const dir = dirname(deps.execPath);
  removeUpgradeLeftovers(deps.execPath);
  const staging = join(dir, STAGING);
  try {
    mkdirSync(staging);
  } catch (err) {
    throw new UpgradeError(`can't write in ${dir}: ${(err as Error).message}`);
  }
  try {
    const fresh = join(staging, exeName);
    writeFileSync(fresh, exe);
    chmodSync(fresh, 0o755);
    const printed = deps.probe(fresh);
    if (!printed?.startsWith(`dealscope ${latest} `))
      throw new UpgradeError(
        `the new executable doesn't run here${printed ? ` (it printed: ${printed.trim()})` : ""}; nothing was changed`,
      );
    for (const f of REFERENCE_FILES) {
      const body = files.get(folder + f);
      if (body) writeFileSync(join(staging, f), body);
    }
    replaceExecutable(deps.execPath, fresh, target.startsWith("windows"));
    for (const f of REFERENCE_FILES) {
      if (existsSync(join(staging, f))) renameSync(join(staging, f), join(dir, f));
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  deps.say(`Upgraded to ${latest}. Restart Dealscope to use it.`);
  deps.say(`What's new: ${release.html_url}`);
  return 0;
}

function replaceExecutable(current: string, fresh: string, windows: boolean): void {
  try {
    if (!windows) {
      renameSync(fresh, current);
      return;
    }
    // Windows can't replace a running executable, but can rename it.
    const old = join(dirname(current), OLD_EXE);
    renameSync(current, old);
    try {
      renameSync(fresh, current);
    } catch (err) {
      renameSync(old, current);
      throw err;
    }
  } catch (err) {
    throw new UpgradeError(`can't replace ${current}: ${(err as Error).message}`);
  }
}

async function latestRelease(deps: UpgradeDeps, repo: string) {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  let res: Response;
  try {
    res = await deps.fetch(url, {
      headers: { accept: "application/vnd.github+json", "user-agent": userAgent(deps) },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new UpgradeError(`can't reach GitHub: ${(err as Error).message}`);
  }
  if (res.status === 404) throw new UpgradeError(`${repo} has no releases yet`);
  if (!res.ok) throw new UpgradeError(`GitHub answered ${res.status} for ${url}`);
  const parsed = ReleaseSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new UpgradeError("GitHub's answer about the release wasn't readable");
  return parsed.data;
}

/**
 * With --beta: the newest of the repository's recent releases and betas (GitHub's "latest"
 * leaves pre-releases out). Drafts and tags that aren't versions are skipped.
 */
async function newestRelease(deps: UpgradeDeps, repo: string): Promise<Release> {
  const url = `https://api.github.com/repos/${repo}/releases?per_page=30`;
  let res: Response;
  try {
    res = await deps.fetch(url, {
      headers: { accept: "application/vnd.github+json", "user-agent": userAgent(deps) },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new UpgradeError(`can't reach GitHub: ${(err as Error).message}`);
  }
  if (!res.ok) throw new UpgradeError(`GitHub answered ${res.status} for ${url}`);
  const parsed = z.array(ReleaseSchema).safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new UpgradeError("GitHub's answer about the releases wasn't readable");
  const usable = parsed.data.filter((r) => !r.draft && parseVersion(r.tag_name));
  if (usable.length === 0) throw new UpgradeError(`${repo} has no releases yet`);
  return usable.reduce((a, b) => (compareVersions(b.tag_name, a.tag_name) > 0 ? b : a));
}

async function download(deps: UpgradeDeps, url: string): Promise<Uint8Array> {
  if (!url.startsWith("https://"))
    throw new UpgradeError(`refusing a download that isn't https: ${url}`);
  let res: Response;
  try {
    res = await deps.fetch(url, {
      headers: { "user-agent": userAgent(deps) },
      signal: AbortSignal.timeout(10 * 60_000),
    });
  } catch (err) {
    throw new UpgradeError(`download failed: ${(err as Error).message}`);
  }
  if (!res.ok) throw new UpgradeError(`download failed: ${res.status} for ${url}`);
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > MAX_DOWNLOAD) throw new UpgradeError(`refusing a ${length}-byte download`);
  const body = new Uint8Array(await res.arrayBuffer());
  if (body.length > MAX_DOWNLOAD) throw new UpgradeError(`refusing a ${body.length}-byte download`);
  return body;
}

const userAgent = (deps: UpgradeDeps) => `dealscope/${deps.version}`;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
