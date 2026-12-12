// SPDX-License-Identifier: AGPL-3.0-or-later
import pkg from "../package.json" with { type: "json" };

// Replaced at build time by scripts/build.ts (Bun.build "define").
declare const __DEALSCOPE_VERSION__: string | undefined;
declare const __DEALSCOPE_COMMIT__: string | undefined;
declare const __DEALSCOPE_COMPILED__: boolean | undefined;

export const VERSION: string =
  typeof __DEALSCOPE_VERSION__ === "string" ? __DEALSCOPE_VERSION__ : pkg.version;
export const COMMIT: string =
  typeof __DEALSCOPE_COMMIT__ === "string" ? __DEALSCOPE_COMMIT__ : "dev";
/** True in the release executable, false under `bun run`. */
export const COMPILED: boolean =
  typeof __DEALSCOPE_COMPILED__ === "boolean" ? __DEALSCOPE_COMPILED__ : false;
/** Where the running version's source lives (AGPL "Source" link). */
export const SOURCE_URL: string = pkg.repository;
