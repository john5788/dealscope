// SPDX-License-Identifier: AGPL-3.0-or-later
// The Dealscope home folder (design §4.4): everything Dealscope reads or writes lives under it.
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export class HomePathError extends Error {}

export interface HomeLocation {
  root: string;
  /** How the root was chosen, for the startup log. */
  origin: "flag" | "env" | "executable" | "dev";
}

export interface ResolveHomeInput {
  flag?: string | undefined;
  env: Record<string, string | undefined>;
  compiled: boolean;
  execPath: string;
  /** The repository root, used for the gitignored dev-home/ under `bun run`. */
  repoRoot: string;
}

/** --home beats DEALSCOPE_HOME beats the executable's folder (release) or dev-home/ (development). */
export function resolveHomeLocation(input: ResolveHomeInput): HomeLocation {
  if (input.flag) return { root: resolve(input.flag), origin: "flag" };
  const fromEnv = input.env.DEALSCOPE_HOME;
  if (fromEnv) return { root: resolve(fromEnv), origin: "env" };
  if (input.compiled) return { root: dirname(resolve(input.execPath)), origin: "executable" };
  return { root: join(input.repoRoot, "dev-home"), origin: "dev" };
}

/** True when `child` is `parent` or lies inside it. */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Every path Dealscope writes to comes from here. `path()` refuses anything that would
 * resolve outside the home folder, so no code path can write elsewhere.
 */
export class Home {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  path(...segments: string[]): string {
    for (const s of segments) {
      if (isAbsolute(s)) throw new HomePathError(`absolute path segment not allowed: ${s}`);
    }
    const p = resolve(this.root, ...segments);
    if (!isInside(this.root, p)) throw new HomePathError(`path escapes the home folder: ${p}`);
    return p;
  }

  get configFile(): string {
    return this.path("config.toml");
  }
  get envFile(): string {
    return this.path(".env");
  }
  get dataDir(): string {
    return this.path("data");
  }
  get dbFile(): string {
    return this.path("data", "dealscope.db");
  }
  get imagesDir(): string {
    return this.path("data", "images");
  }
  get backupsDir(): string {
    return this.path("data", "backups");
  }
  get tmpDir(): string {
    return this.path("data", "tmp");
  }
  get logsDir(): string {
    return this.path("logs");
  }

  /** Create the folder layout. Safe to call on every start. */
  ensureLayout(): void {
    for (const dir of [
      this.root,
      this.dataDir,
      this.imagesDir,
      this.backupsDir,
      this.tmpDir,
      this.logsDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
  }
}
