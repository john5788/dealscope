// SPDX-License-Identifier: AGPL-3.0-or-later
// Third-party notices (design §14). The release executable bundles the production dependencies
// and the Bun runtime; their licenses (MIT, ISC, BSD) require their notices to travel with every
// copy, so the build writes THIRD-PARTY-NOTICES.txt into each archive. The repo test checks every
// bundled dependency uses a license on the AGPL-compatible allowlist.
//
//   bun scripts/notices.ts            print the notices
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Permissive licenses known to be compatible with AGPL-3.0-or-later. */
export const ALLOWED_LICENSES = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "0BSD",
  "BlueOak-1.0.0",
  "Unlicense",
  "CC0-1.0",
]);

export interface Dependency {
  name: string;
  version: string;
  license: string;
  repository?: string;
  /** The package's own license file, when it ships one. */
  licenseText?: string;
}

interface PackageJson {
  name: string;
  version: string;
  license?: unknown;
  repository?: string | { url?: string };
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function findPackage(name: string, from: string): string | null {
  let dir = from;
  for (;;) {
    const p = join(dir, "node_modules", name, "package.json");
    if (existsSync(p)) return p;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function licenseOf(pkg: PackageJson): string {
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license && typeof pkg.license === "object" && "type" in pkg.license)
    return String((pkg.license as { type: unknown }).type);
  return "UNKNOWN";
}

function licenseText(dir: string): string | undefined {
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
  return file ? readFileSync(join(dir, file), "utf8").trim() : undefined;
}

/** Every production dependency, transitively, as installed in node_modules. */
export function productionDependencies(root = resolve(import.meta.dir, "..")): Dependency[] {
  const seen = new Map<string, Dependency>();
  const walk = (name: string, from: string, optional: boolean) => {
    const path = findPackage(name, from);
    if (!path) {
      if (optional) return; // a platform-specific optional package that isn't installed here
      throw new Error(`dependency ${name} is not installed (run bun install)`);
    }
    const pkg = JSON.parse(readFileSync(path, "utf8")) as PackageJson;
    const key = `${pkg.name}@${pkg.version}`;
    if (seen.has(key)) return;
    const dir = dirname(path);
    const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    const text = licenseText(dir);
    seen.set(key, {
      name: pkg.name,
      version: pkg.version,
      license: licenseOf(pkg),
      ...(repo ? { repository: repo } : {}),
      ...(text ? { licenseText: text } : {}),
    });
    for (const d of Object.keys(pkg.dependencies ?? {})) walk(d, dir, false);
    for (const d of Object.keys(pkg.optionalDependencies ?? {})) walk(d, dir, true);
  };
  const top = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageJson;
  for (const d of Object.keys(top.dependencies ?? {})) walk(d, root, false);
  return [...seen.values()].sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version) : a.name.localeCompare(b.name),
  );
}

const RULE = "-".repeat(78);

/** The text of THIRD-PARTY-NOTICES.txt. */
export function thirdPartyNotices(root?: string): string {
  const deps = productionDependencies(root);
  const parts = [
    "Dealscope is licensed under the GNU Affero General Public License v3.0 or later (LICENSE).",
    "The Dealscope executable also contains the following third-party software and data, under",
    "their own licenses.",
    "",
    RULE,
    "Bun runtime (https://bun.com), MIT License.",
    "The executable is built with `bun build --compile` and embeds the Bun runtime, which",
    "statically links JavaScriptCore and other libraries under their own licenses, including",
    "the LGPL-2.0 for JavaScriptCore. See https://bun.com/docs/project/licensing for the full",
    "list and how to obtain their source.",
    "",
    RULE,
    "US places and ZIP areas: US Census Bureau Gazetteer Files (public domain).",
    "https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html",
    "",
    RULE,
    "ZIP mailing names: GeoNames US postal codes, licensed under Creative Commons Attribution 4.0",
    "(https://creativecommons.org/licenses/by/4.0/). https://www.geonames.org",
    "Dealscope keeps the names, states, ZIPs and positions of ZIPs whose name isn't a Census place.",
  ];
  for (const d of deps) {
    parts.push("", RULE, `${d.name} ${d.version} (${d.license})`);
    if (d.repository) parts.push(d.repository.replace(/^git\+/, ""));
    parts.push(
      "",
      d.licenseText ?? `Licensed under ${d.license}; the package ships no license file.`,
    );
  }
  return `${parts.join("\n")}\n`;
}

if (import.meta.main) process.stdout.write(thirdPartyNotices());
