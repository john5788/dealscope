// SPDX-License-Identifier: AGPL-3.0-or-later
import pkg from "../package.json" with { type: "json" };

// Replaced at build time by scripts/build.ts (Bun.build "define").
declare const __DEALSCOPE_VERSION__: string | undefined;
declare const __DEALSCOPE_COMMIT__: string | undefined;
declare const __DEALSCOPE_COMPILED__: boolean | undefined;
declare const __DEALSCOPE_TARGET__: string | undefined;

export const VERSION: string =
  typeof __DEALSCOPE_VERSION__ === "string" ? __DEALSCOPE_VERSION__ : pkg.version;
export const COMMIT: string =
  typeof __DEALSCOPE_COMMIT__ === "string" ? __DEALSCOPE_COMMIT__ : "dev";
/** True in the release executable, false under `bun run`. */
export const COMPILED: boolean =
  typeof __DEALSCOPE_COMPILED__ === "boolean" ? __DEALSCOPE_COMPILED__ : false;
/** The release platform this executable was built for, e.g. "linux-x64-musl"; null under `bun run`. */
export const TARGET: string | null =
  typeof __DEALSCOPE_TARGET__ === "string" ? __DEALSCOPE_TARGET__ : null;
/** The repository releases and source come from (package.json). */
export const REPOSITORY: string = pkg.repository;
/**
 * Where the running version's source lives (the AGPL "Source" link, design §14): the exact commit
 * for a build from a clean checkout, otherwise the repository. A fork that runs a modified copy as
 * a service sets `repository` in package.json to its own.
 */
export function sourceUrl(repository: string, commit: string): string {
  const repo = repository.replace(/^git\+/, "").replace(/\.git$/, "");
  return /^[0-9a-f]{7,40}$/.test(commit) ? `${repo}/tree/${commit}` : repo;
}
export const SOURCE_URL: string = sourceUrl(pkg.repository, COMMIT);
